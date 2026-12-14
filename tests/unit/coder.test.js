import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { addInterruptChecks } from '../../src/agent/coder.js';

const template = readFileSync(new URL('../../bots/execTemplate.js', import.meta.url), 'utf8');

// runs generated code the way the coder does, minus the sandbox
async function run(code, bot = {}) {
    bot.output = '';
    bot.interrupt_code = bot.interrupt_code ?? false;
    const log = (bot, message) => { bot.output += message + '\n'; };
    const src = addInterruptChecks(template.replace('/* CODE HERE */', code));
    const main = new Function('log', `return ${src}`)(log);
    await main(bot);
    return bot;
}

test('if/else keeps its meaning', async () => {
    const bot = await run(`
        let ok = 0;
        const bad = [];
        for (const n of [1, 2, 3]) {
            if (n > 0) ok++;
            else bad.push(n);
        }
        log(bot, ok + ' ok, ' + bad.length + ' bad');
    `);
    assert.match(bot.output, /3 ok, 0 bad/);
});

test('else if chains keep their meaning', async () => {
    const bot = await run(`
        const seen = [];
        for (const n of [1, 2, 3]) {
            if (n === 1) seen.push('one');
            else if (n === 2) seen.push('two');
            else seen.push('other');
        }
        log(bot, seen.join(','));
    `);
    assert.match(bot.output, /one,two,other/);
});

test('multiline strings are left alone', async () => {
    const bot = await run('const text = `first;\nsecond;\nthird`;\nlog(bot, text);\n');
    assert.match(bot.output, /first;\nsecond;\nthird/);
});

test('code without semicolons still runs', async () => {
    const bot = await run(`
        let total = 0
        for (let i = 0; i < 3; i++) total += i
        log(bot, 'total ' + total)
    `);
    assert.match(bot.output, /total 3/);
});

test('callbacks and loop headers split over lines still run', async () => {
    const bot = await run(`
        const doubled = [1, 2, 3].map(n => {
            const d = n * 2;
            return d;
        });
        let count = 0;
        for (let i = 0;
             i < doubled.length;
             i++) {
            count += doubled[i];
        }
        log(bot, 'count ' + count);
    `);
    assert.match(bot.output, /count 12/);
});

test('an interrupt stops a loop with a block body', async () => {
    const bot = { ticks: 0 };
    await run(`
        while (true) {
            bot.ticks++;
            if (bot.ticks === 5) bot.interrupt_code = true;
        }
    `, bot);
    assert.equal(bot.ticks, 5);
    assert.match(bot.output, /Code interrupted/);
});

test('an interrupt stops a loop with a single statement body', async () => {
    const bot = { ticks: 0 };
    const tick = 'bot.ticks++ === 4 ? bot.interrupt_code = true : null';
    await run(`for (;;) ${tick};`, bot);
    assert.equal(bot.ticks, 5);
});

test('an interrupt stops straight line code between statements', async () => {
    const bot = { steps: [] };
    await run(`
        bot.steps.push(1);
        bot.interrupt_code = true;
        bot.steps.push(2);
    `, bot);
    assert.deepEqual(bot.steps, [1]);
});

test('code that does not parse throws a SyntaxError', () => {
    assert.throws(() => addInterruptChecks(template.replace('/* CODE HERE */', 'let x = ;')), SyntaxError);
});
