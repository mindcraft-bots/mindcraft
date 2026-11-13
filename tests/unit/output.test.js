import { test } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeOutput } from '../../src/agent/action_manager.js';

test('short output is passed through whole', () => {
    assert.equal(summarizeOutput('Placed stone at (1, 2, 3).\nCode finished.\n'), 'Action output:\nPlaced stone at (1, 2, 3).\nCode finished.\n');
});

test('repeated lines are collapsed and the final lines survive', () => {
    let output = '';
    for (let i = 0; i < 300; i++) output += `Placed oak_planks at (${i}, 64, 10).\n`;
    output += 'Wall placed: 300, failed: none\nCode finished.\n';
    const summary = summarizeOutput(output);
    assert.ok(summary.length < 600, `summary is ${summary.length} chars`);
    assert.match(summary, /Placed oak_planks at \(0, 64, 10\)\./);
    assert.match(summary, /298 more lines like this/);
    assert.match(summary, /Placed oak_planks at \(299, 64, 10\)\./);
    assert.match(summary, /Wall placed: 300, failed: none/);
});

test('output that stays long keeps its ending', () => {
    let output = '';
    for (let i = 0; i < 400; i++) output += `step ${i} ${i % 2 ? 'went fine' : 'was a little different this time'}\n`;
    output += 'FINAL RESULT: 7 failures\n';
    const summary = summarizeOutput(output);
    assert.ok(summary.length < 2300, `summary is ${summary.length} chars`);
    assert.match(summary, /skipping the middle/);
    assert.match(summary, /FINAL RESULT: 7 failures/);
});
