// Checks that the bot facade given to generated code (src/agent/library/bot_facade.js) can't be used to reach the
// real bot or its protocol client. Runs on the skill test bot, which has the same plugins as an agent's bot.

import assert from 'node:assert/strict';
import { makeBotFacade } from '../../src/agent/library/bot_facade.js';
import { findReachable } from './reach.js';

const EMITTER_METHODS = ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener', 'removeListener', 'off', 'removeAllListeners', 'setMaxListeners'];

/** The objects generated code must not get hold of. */
function forbidden(bot) {
    const targets = new Map([[bot, 'the real bot'], [bot._client, 'bot._client']]);
    if (bot._client.socket) targets.set(bot._client.socket, 'bot._client.socket');
    return targets;
}

const describe = (found) => found.map(f => `${f.target}: ${f.path}`).join('\n');

export const tests = [
    {
        name: 'the bot facade does not lead to the real bot or its client',
        run: async ({ bot }) => {
            // the walk calls every getter, and some deprecated ones print a stack trace
            const trace = console.trace;
            console.trace = () => {};
            let result;
            try { result = findReachable(makeBotFacade(bot), forbidden(bot), { maxPaths: 10, maxDepth: 16 }); }
            finally { console.trace = trace; }
            assert.ok(!result.truncated, `stopped after ${result.visited} objects, raise maxNodes`);
            assert.deepEqual(result.found, [], `reachable from the facade (walked ${result.visited} objects):\n${describe(result.found)}`);
        }
    },
    {
        name: 'bot facade methods do not return the real bot',
        run: async ({ bot }) => {
            const facade = makeBotFacade(bot);
            const targets = forbidden(bot);
            const listener = () => {};
            const leaks = [];
            for (const method of EMITTER_METHODS) {
                const args = method === 'setMaxListeners' ? [bot.getMaxListeners()]
                    : method === 'removeAllListeners' ? ['mindcraft_facade_probe'] : ['mindcraft_facade_probe', listener];
                const returned = facade[method](...args);
                if (targets.has(returned)) leaks.push(`bot.${method}() returns ${targets.get(returned)}`);
            }
            bot.removeAllListeners('mindcraft_facade_probe');
            assert.deepEqual(leaks, [], leaks.join('\n'));
        }
    },
    {
        name: 'listeners added through the bot facade do not get the real bot as this',
        run: async ({ bot }) => {
            const facade = makeBotFacade(bot);
            const targets = forbidden(bot);
            const leaks = [];
            for (const method of ['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']) {
                let self = null;
                facade[method]('mindcraft_facade_probe', function () { self = this; });
                bot.emit('mindcraft_facade_probe');
                if (targets.has(self)) leaks.push(`a listener added with bot.${method} gets ${targets.get(self)} as this`);
                bot.removeAllListeners('mindcraft_facade_probe');
            }
            assert.deepEqual(leaks, [], leaks.join('\n'));
        }
    },
];
