import { writeFile, readFile, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeCompartment, lockdown } from './library/lockdown.js';
import { makeSandbox } from './library/sandbox.js';
import {ESLint, Linter} from "eslint";
import { parseCommandBlock } from './commands/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const INTERRUPT_CHECK = '; if(bot.interrupt_code) {log(bot, "Code interrupted.");return;}';
const LOOP_TYPES = ['ForStatement', 'ForInStatement', 'ForOfStatement', 'WhileStatement', 'DoWhileStatement'];
const JUMP_TYPES = ['ReturnStatement', 'BreakStatement', 'ContinueStatement', 'ThrowStatement'];

/**
 * Makes generated code stoppable by adding an interrupt check after every statement in a block and inside every loop.
 * Works on the syntax tree, so the checks can't land inside a string or split an if/else.
 * @param {string} src - a complete script, like the filled in execTemplate.
 * @returns {string} the script with checks added.
 * @throws {SyntaxError} if the script can't be parsed.
 */
export function addInterruptChecks(src) {
    const linter = new Linter();
    const messages = linter.verify(src, { languageOptions: { ecmaVersion: 'latest', sourceType: 'script' } });
    const fatal = messages.find(m => m.fatal);
    if (fatal) throw new SyntaxError(`${fatal.message} (line ${fatal.line})`);

    // inserts at the same position keep the order they are added in, and children are visited before their parents
    const inserts = [];
    const visit = (node) => {
        for (const key in node) {
            if (key === 'parent') continue;
            const child = node[key];
            if (Array.isArray(child)) child.forEach(c => c && typeof c.type === 'string' && visit(c));
            else if (child && typeof child.type === 'string') visit(child);
        }
        if (node.type === 'BlockStatement') {
            for (const statement of node.body) {
                if (!JUMP_TYPES.includes(statement.type))
                    inserts.push({ pos: statement.range[1], text: INTERRUPT_CHECK });
            }
        }
        else if (LOOP_TYPES.includes(node.type) && node.body.type !== 'BlockStatement') {
            inserts.push({ pos: node.body.range[0], text: '{' });
            inserts.push({ pos: node.body.range[1], text: INTERRUPT_CHECK + '}' });
        }
    };
    visit(linter.getSourceCode().ast);

    inserts.forEach((insert, i) => insert.order = i);
    inserts.sort((a, b) => a.pos - b.pos || a.order - b.order);
    let result = '';
    let last = 0;
    for (const insert of inserts) {
        result += src.slice(last, insert.pos) + insert.text;
        last = insert.pos;
    }
    return result + src.slice(last);
}

export class Coder {
    constructor(agent) {
        this.agent = agent;
        this.file_counter = 0;
        this.fp = '/bots/'+agent.name+'/action-code/';
        this.code_template = '';
        this.code_lint_template = '';

        readFile(path.join(__dirname, '../../bots/execTemplate.js'), 'utf8', (err, data) => {
            if (err) throw err;
            this.code_template = data;
        });
        readFile(path.join(__dirname, '../../bots/lintTemplate.js'), 'utf8', (err, data) => {
            if (err) throw err;
            this.code_lint_template = data;
        });
        mkdirSync('.' + this.fp, { recursive: true });

        this.prewarm_promise = this._prewarmEslint();
        this.abandoned_answer = null; // a request for code that was interrupted and has not come back yet
    }

    /**
     * Waits for a promise, but no longer than until the action is interrupted. An action that has not stopped 10
     * seconds after an interrupt gets the agent killed, and the model can take much longer than that to write code.
     * @returns what the promise resolved to, or null if the interrupt came first.
     */
    async _untilInterrupted(promise) {
        const pending = Symbol('pending');
        let result = pending;
        while (result === pending && !this.agent.bot.interrupt_code)
            result = await Promise.race([promise, new Promise(resolve => setTimeout(resolve, 200, pending))]);
        return result === pending ? null : result;
    }

    async _prewarmEslint() {
        try {
            const eslint = new ESLint();
            await eslint.lintText('let mindcraft_eslint_prewarm = 0;\n');
        } catch (err) {
            console.warn('ESLint pre-warm failed (linting may fail later):', err.message);
        }
    }

    async generateCode(agent_history) {
        this.agent.bot.modes.pause('unstuck');
        lockdown();
        // this message history is transient and only maintained in this function
        let messages = agent_history.getHistory(); 
        messages.push({role: 'system', content: 'Code generation started. Write code in codeblock in your response:'});

        const MAX_ATTEMPTS = 5;
        const MAX_NO_CODE = 3;

        let code = null;
        let no_code_failures = 0;
        for (let i=0; i<MAX_ATTEMPTS; i++) {
            if (this.agent.bot.interrupt_code)
                return null;
            const messages_copy = JSON.parse(JSON.stringify(messages));
            // the prompter answers only one request for code at a time, so one that was left behind is waited out
            if (this.abandoned_answer)
                await this._untilInterrupted(this.abandoned_answer);
            if (this.agent.bot.interrupt_code)
                return null;
            const answer = this.agent.prompter.promptCoding(messages_copy);
            let res = await this._untilInterrupted(answer);
            if (this.agent.bot.interrupt_code) {
                // the answer still arrives, and nobody reads it
                const left = answer.catch(() => {}).finally(() => { if (this.abandoned_answer === left) this.abandoned_answer = null; });
                this.abandoned_answer = left;
                return null;
            }
            const command = parseCommandBlock(res);
            if (command) {
                // a command block is not code. keep what was said before it and ask for code again
                const said = res.substring(0, command.start).trim();
                if (said)
                    messages.push({ role: 'assistant', content: said });
                if (command.commandName !== '!newAction') {
                    messages.push({ role: 'system', content: 'Error: you are writing code now, commands can not be used. Write javascript in a codeblock.' });
                    no_code_failures++;
                }
                if (no_code_failures >= MAX_NO_CODE) {
                    console.warn("Action failed, agent would not write code.");
                    return 'Action failed, agent would not write code.';
                }
                continue; // using newAction again continues the loop
            }
            let contains_code = res.indexOf('```') !== -1;
            if (!contains_code) {

                if (no_code_failures >= MAX_NO_CODE) {
                    console.warn("Action failed, agent would not write code.");
                    return 'Action failed, agent would not write code.';
                }
                messages.push({
                    role: 'system', 
                    content: 'Error: no code provided. Write code in codeblock in your response. ``` // example ```'}
                );
                console.warn("No code block generated. Trying again.");
                no_code_failures++;
                continue;
            }
            if (res.indexOf('```') === res.lastIndexOf('```')) {
                console.warn("Code block was never closed, response was likely cut off.");
                messages.push({
                    role: 'system',
                    content: 'Error: your code block was never closed, so your response was probably cut off for being too long. Write shorter code, and do the task in smaller steps if needed.'
                });
                continue;
            }
            code = res.substring(res.indexOf('```')+3, res.lastIndexOf('```'));
            const result = await this._stageCode(code);
            const lintResult = await this._lintCode(result.src_lint_copy);
            if (lintResult) {
                const message = 'Error: Code lint error:'+'\n'+lintResult+'\nPlease try again.';
                console.warn("Linting error:"+'\n'+lintResult+'\n');
                messages.push({ role: 'assistant', content: res });
                messages.push({ role: 'system', content: message });
                continue;
            }
            let executionModule;
            try {
                executionModule = this._compileCode(result.src);
            } catch (e) {
                console.warn('Generated code could not be compiled: ' + e.toString());
                messages.push({ role: 'assistant', content: res });
                messages.push({ role: 'system', content: `Error: your code could not be compiled: ${e.toString()}\nPlease try again.` });
                continue;
            }

            try {
                console.log('Executing code...');
                await executionModule.main();

                const code_output = this.agent.actions.getBotOutputSummary();
                const summary = "Agent wrote this code: \n```" + this._sanitizeCode(code) + "```\nCode Output:\n" + code_output;
                return summary;
            } catch (e) {
                if (this.agent.bot.interrupt_code)
                    return null;
                e = executionModule.unwrap(e); // an error thrown by a skill comes out of the sandbox wrapped
                
                console.warn('Generated code threw error: ' + e.toString());
                console.warn('trying again...');

                const code_output = this.agent.actions.getBotOutputSummary();

                messages.push({
                    role: 'assistant',
                    content: res
                });
                messages.push({
                    role: 'system',
                    content: `Code Output:\n${code_output}\nCODE EXECUTION THREW ERROR: ${e.toString()}\n Please try again:`
                });
            }
        }
        return `Code generation failed after ${MAX_ATTEMPTS} attempts.`;
    }
    
    async  _lintCode(code) {
        await this.prewarm_promise;
        let result = '#### CODE ERROR INFO ###\n';
        const codeNoComments = code.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
        const skillRegex = /((?:skills|world)\.(.*?))\(/g;
        const skills = [];
        let match;
        while ((match = skillRegex.exec(codeNoComments)) !== null) {
            skills.push(match[1]);
        }
        const allDocs = await this.agent.prompter.skill_libary.getAllSkillDocs();
        const knownSkills = new Set(allDocs.map(doc => doc.split('\n')[0]));
        const missingSkills = skills.filter(skill => !knownSkills.has(skill));
        if (missingSkills.length > 0) {
            result += 'These functions do not exist:\n';
            result += missingSkills.join('\n');
            console.log(result)
            return result;
        }

        const eslint = new ESLint();
        let results;
        try {
            results = await eslint.lintText(code);
        } catch (err) {
            console.warn('Linter infrastructure error, skipping lint gate:', err.message);
            return null;
        }
        const codeLines = code.split('\n');
        const exceptions = results.map(r => r.messages).flat();

        if (exceptions.length > 0) {
            exceptions.forEach((exc, index) => {
                if (exc.line && exc.column ) {
                    const errorLine = codeLines[exc.line - 1]?.trim() || 'Unable to retrieve error line content';
                    result += `#ERROR ${index + 1}\n`;
                    result += `Message: ${exc.message}\n`;
                    result += `Location: Line ${exc.line}, Column ${exc.column}\n`;
                    result += `Related Code Line: ${errorLine}\n`;
                }
            });
            result += 'The code contains exceptions and cannot continue execution.';
        } else {
            return null;//no error
        }

        return result ;
    }
    // write custom code to file and prepare the sources for linting and evaluation
    async _stageCode(code) {
        code = this._sanitizeCode(code);
        let src = '';
        code = code.replaceAll('console.log(', 'log(bot,');
        code = code.replaceAll('log("', 'log(bot,"');

        console.log(`Generated code: """${code}"""`);

        for (let line of code.split('\n')) {
            src += `    ${line}\n`;
        }
        let src_lint_copy = this.code_lint_template.replace('/* CODE HERE */', src);
        src = this.code_template.replace('/* CODE HERE */', src);

        let filename = this.file_counter + '.js';
        // if (this.file_counter > 0) {
        //     let prev_filename = this.fp + (this.file_counter-1) + '.js';
        //     unlink(prev_filename, (err) => {
        //         console.log("deleted file " + prev_filename);
        //         if (err) console.error(err);
        //     });
        // } commented for now, useful to keep files for debugging
        this.file_counter++;
        
        await this._writeFilePromise('.' + this.fp + filename, src);
        return { src, src_lint_copy };
    }

    // only call on code that passed linting, since code with syntax errors will throw
    _compileCode(src) {
        // The environment the agent's code is exposed to is decided in library/sandbox.js. It has only those
        // things, in addition to basic javascript objects like Array, Object, etc.
        // One sandbox for the life of the bot, so objects the code leaves on the bot are its own again next time.
        if (this.sandbox_bot !== this.agent.bot) {
            this.sandbox_bot = this.agent.bot;
            this.sandbox = makeSandbox(this.agent.bot);
        }
        const sandbox = this.sandbox;
        const compartment = makeCompartment(sandbox.endowments);
        const mainFn = compartment.evaluate(addInterruptChecks(src));
        return { main: () => mainFn(sandbox.bot), unwrap: sandbox.unwrap };
    }

    _sanitizeCode(code) {
        code = code.trim();
        const remove_strs = ['Javascript', 'javascript', 'js']
        for (let r of remove_strs) {
            if (code.startsWith(r)) {
                code = code.slice(r.length);
                return code;
            }
        }
        return code;
    }

    _writeFilePromise(filename, src) {
        // makes it so we can await this function
        return new Promise((resolve, reject) => {
            writeFile(filename, src, (err) => {
                if (err) {
                    reject(err);
                } else {
                    resolve();
                }
            });
        });
    }
}