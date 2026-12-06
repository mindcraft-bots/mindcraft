import assert from 'assert';
const MAX_OUTPUT_CHARS = 2000;

/**
 * Shortens the log of an action for the model. Runs of lines that only differ in their numbers, like repeated
 * block placements, are collapsed first. If that is not enough, the middle is cut and most of the end is kept,
 * since results and errors are logged last.
 * @param {string} output - everything logged during the action.
 * @returns {string} the summary to show the model.
 */
export function summarizeOutput(output) {
    output = output.toString();
    if (output.length <= MAX_OUTPUT_CHARS)
        return 'Action output:\n' + output;

    const shape = (line) => line.replace(/-?\d+(\.\d+)?/g, '#');
    const lines = output.split('\n');
    let collapsed = [];
    for (let i = 0; i < lines.length;) {
        let end = i;
        while (end + 1 < lines.length && shape(lines[end + 1]) === shape(lines[i])) end++;
        if (end - i >= 3) {
            collapsed.push(lines[i], `(...${end - i - 1} more lines like this...)`, lines[end]);
        } else {
            collapsed.push(...lines.slice(i, end + 1));
        }
        i = end + 1;
    }
    let summary = collapsed.join('\n');
    if (summary.length > MAX_OUTPUT_CHARS) {
        const head = Math.floor(MAX_OUTPUT_CHARS / 4);
        summary = summary.substring(0, head) + '\n(...skipping the middle of the output...)\n' + summary.substring(summary.length - (MAX_OUTPUT_CHARS - head));
    }
    return `Action output was long (${output.length} chars) and has been shortened:\n${summary}`;
}

export class ActionManager {
    constructor(agent) {
        this.agent = agent;
        this.executing = false;
        this.currentActionLabel = '';
        this.currentActionFn = null;
        this.starting = Promise.resolve(); // settles when the last action that asked to start has taken over
        this.waiting = 0; // actions that asked to start and have not taken over yet
        this.timedout = false;
        this.resume_func = null;
        this.resume_name = '';
        this.last_action_time = 0;
        this.recent_action_counter = 0;
    }

    async resumeAction(actionFn, timeout) {
        return this._executeResume(actionFn, timeout);
    }

    async runAction(actionLabel, actionFn, { timeout, resume = false } = {}) {
        if (resume) {
            return this._executeResume(actionLabel, actionFn, timeout);
        } else {
            return this._executeAction(actionLabel, actionFn, timeout);
        }
    }

    async stop() {
        if (!this.executing) return;
        // prevent modes from starting a new action during the poll gap while stop() waits for executing to clear
        this.waiting++;
        const timeout = setTimeout(() => {
            this.agent.cleanKill('Code execution refused stop after 10 seconds. Killing process.');
        }, 10000);
        try {
            while (this.executing) {
                this.agent.requestInterrupt();
                console.log('waiting for code to finish executing...');
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        } finally {
            clearTimeout(timeout);
            this.waiting--;
        }
    } 

    cancelResume() {
        this.resume_func = null;
        this.resume_name = null;
    }

    async _executeResume(actionLabel = null, actionFn = null, timeout = 10) {
        const new_resume = actionFn != null;
        if (new_resume) { // start new resume
            this.resume_func = actionFn;
            assert(actionLabel != null, 'actionLabel is required for new resume');
            this.resume_name = actionLabel;
        }
        if (this.resume_func != null && (this.agent.isIdle() || new_resume) && (!this.agent.self_prompter.isActive() || new_resume)) {
            this.currentActionLabel = this.resume_name;
            let res = await this._executeAction(this.resume_name, this.resume_func, timeout);
            this.currentActionLabel = '';
            return res;
        } else {
            return { success: false, message: null, interrupted: false, timedout: false };
        }
    }

    async _executeAction(actionLabel, actionFn, timeout = 10) {
        let TIMEOUT;
        try {
            if (this.last_action_time > 0) {
                let time_diff = Date.now() - this.last_action_time;
                if (time_diff < 20) {
                    this.recent_action_counter++;
                }
                else {
                    this.recent_action_counter = 0;
                }
                if (this.recent_action_counter > 3) {
                    console.warn('Fast action loop detected, cancelling resume.');
                    this.cancelResume(); // likely cause of repetition
                }
                if (this.recent_action_counter > 5) {
                    console.error('Infinite action loop detected, shutting down.');
                    this.agent.cleanKill('Infinite action loop detected, shutting down.');
                    return { success: false, message: 'Infinite action loop detected, shutting down.', interrupted: false, timedout: false };
                }
            }
            this.last_action_time = Date.now();
            console.log('executing code...\n');

            // await current action to finish (executing=false), with 10 seconds timeout
            // also tell agent.bot to stop various actions
            // actions take over in the order they asked to. stop() only looks every 300 ms, and without the line a
            // mode that sees an idle agent in that gap gets in first, again and again, while the action still waits
            const ahead = this.starting;
            let started;
            this.starting = new Promise(resolve => { started = resolve; });
            this.waiting++;
            try {
                await ahead;
                // a command does not cut in on the bot saving its own life. self_preservation only runs to get to
                // air, out of lava or fire, or away at low health, and a command that ended it was taking the place of
                // the swim to air every few seconds: the bot drowned with both of them unfinished. The command
                // waits for it, for twelve seconds at most
                if (this.executing && this.currentActionLabel === 'mode:self_preservation' && !this.agent.bot?.in_combat && !actionLabel.startsWith('mode:')) {
                    const waited_from = Date.now();
                    while (this.executing && this.currentActionLabel === 'mode:self_preservation' && !this.agent.bot?.in_combat && Date.now() - waited_from < 12000)
                        await new Promise(resolve => setTimeout(resolve, 100));
                }
                // do not drop the shield mid-creeper-fuse or cut off an active self-defense action mid-fight/retreat
                // (z1) a fight is a fight whichever of the three modes it runs as (modes.js, `combat`)
                const fighting = () => this.executing && !!this.agent.bot?.in_combat && ['mode:aggression', 'mode:self_defense', 'mode:self_preservation'].includes(this.currentActionLabel);
                if (fighting() && !actionLabel.startsWith('mode:')) {
                    const is_combat = actionLabel === 'action:attack';
                    const waited_from = Date.now();
                    const max_wait = is_combat ? 2500 : 8000;
                    while (fighting() && !this.agent.bot?.interrupt_code && Date.now() - waited_from < max_wait) {
                        if (is_combat && !this.agent.bot?.shielding_creeper) break;
                        await new Promise(resolve => setTimeout(resolve, 100));
                    }
                }
                if (this.executing) {
                    console.log(`action "${actionLabel}" trying to interrupt current action "${this.currentActionLabel}"`);
                }
                await this.stop();
            } finally {
                this.waiting--;
                started();
            }

            // clear bot logs and reset interrupt code
            this.agent.clearBotLogs();

            this.executing = true;
            this.currentActionLabel = actionLabel;
            this.currentActionFn = actionFn;

            // timeout in minutes
            if (timeout > 0) {
                TIMEOUT = this._startTimeout(timeout);
            }

            // start the action
            await actionFn();

            // mark action as finished + cleanup
            this.executing = false;
            this.agent.bot.modes?.unPauseAll(); // what the action paused was paused for the action
            this.currentActionLabel = '';
            this.currentActionFn = null;
            clearTimeout(TIMEOUT);

            // get bot activity summary
            let output = this.getBotOutputSummary();
            let interrupted = this.agent.bot.interrupt_code;
            let timedout = this.timedout;
            this.agent.clearBotLogs();

            // if not interrupted and not generating, emit idle event
            if (!interrupted) {
                this.agent.bot.emit('idle');
            }

            // return action status report
            return { success: true, message: output, interrupted, timedout };
        } catch (err) {
            this.executing = false;
            this.agent.bot.modes?.unPauseAll();
            this.currentActionLabel = '';
            this.currentActionFn = null;
            clearTimeout(TIMEOUT);
            this.cancelResume();
            console.error("Code execution triggered catch:", err);
            // Log the full stack trace
            console.error(err.stack);
            await this.stop();
            const stack = err.stack;
            err = err.toString();

            let message = this.getBotOutputSummary() +
                '!!Code threw exception!!\n' +
                'Error: ' + err + '\n' +
                'Stack trace:\n' + stack+'\n';

            let interrupted = this.agent.bot.interrupt_code;
            this.agent.clearBotLogs();
            if (!interrupted) {
                this.agent.bot.emit('idle');
            }
            return { success: false, message, interrupted, timedout: false };
        }
    }

    getBotOutputSummary() {
        const { bot } = this.agent;
        if (bot.interrupt_code && !this.timedout) return '';
        let output = summarizeOutput(bot.output);
        bot.output = '';
        return output;
    }

    _startTimeout(TIMEOUT_MINS = 10) {
        return setTimeout(async () => {
            console.warn(`Code execution timed out after ${TIMEOUT_MINS} minutes. Attempting force stop.`);
            this.timedout = true;
            this.agent.history.add('system', `Code execution timed out after ${TIMEOUT_MINS} minutes. Attempting force stop.`);
            await this.stop(); // last attempt to stop
        }, TIMEOUT_MINS * 60 * 1000);
    }

}