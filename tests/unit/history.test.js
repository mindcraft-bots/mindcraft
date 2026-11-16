import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'fs';
import { setSettings } from '../../src/agent/settings.js';
import { History } from '../../src/agent/history.js';

const name = 'unit_test_history';
after(() => rmSync(`./bots/${name}`, { recursive: true, force: true }));

// summarizing prints the whole memory, which here is thousands of filler characters
const console_log = console.log;
console.log = () => {};
after(() => { console.log = console_log; });

// a history whose model answers every request for a summary with one of the given length
function historyWithSummary(length, settings = {}) {
    setSettings({ max_messages: 15, ...settings });
    const agent = { name, prompter: { promptMemSaving: async () => 'x'.repeat(length) } };
    return new History(agent);
}

test('a memory summary of the length that was asked for is kept whole', async () => {
    const history = historyWithSummary(4000);
    await history.summarizeMemories([]);
    assert.equal(history.memory.length, 4000);
});

test('a summary that overshoots a little is kept whole too', async () => {
    const history = historyWithSummary(5500);
    await history.summarizeMemories([]);
    assert.equal(history.memory.length, 5500);
});

test('a summary far over the limit is cut off and says so', async () => {
    const history = historyWithSummary(9000);
    await history.summarizeMemories([]);
    assert.ok(history.memory.startsWith('x'.repeat(6000) + '...'));
    assert.match(history.memory, /Memory truncated to 6000 chars/);
});

test('the limit comes from the max_memory_chars setting', async () => {
    const history = historyWithSummary(2000, { max_memory_chars: 1000 });
    assert.equal(history.max_memory_chars, 1000);
    await history.summarizeMemories([]);
    assert.match(history.memory, /Memory truncated to 1500 chars/);
});

test('an empty summary leaves the old memory alone', async () => {
    const history = historyWithSummary(0);
    history.memory = 'what I knew before';
    await history.summarizeMemories([]);
    assert.equal(history.memory, 'what I knew before');
});
