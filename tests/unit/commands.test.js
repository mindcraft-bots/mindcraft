import { test } from 'node:test';
import assert from 'node:assert/strict';
import { containsCommand, commandExists, parseCommandMessage, truncCommandMessage, getCommandDocs } from '../../src/agent/commands/index.js';

test('finds the first command in a message', () => {
    assert.equal(containsCommand('On it! !goToCoordinates(1, 64, -3, 2)'), '!goToCoordinates');
    assert.equal(containsCommand('Let me check. !stats'), '!stats');
    assert.equal(containsCommand('Nothing to do here.'), null);
});

test('parses numbers, strings and booleans', () => {
    assert.deepEqual(parseCommandMessage('!goToCoordinates(1, 64.5, -3, 2)'), { commandName: '!goToCoordinates', args: [1, 64.5, -3, 2] });
    assert.deepEqual(parseCommandMessage('!setMode("hunting", false)'), { commandName: '!setMode', args: ['hunting', false] });
    assert.deepEqual(parseCommandMessage('!fillBlocks("oak_stairs[facing=north]", 0, 64, 0, 4, 64, 4)').args, ['oak_stairs[facing=north]', 0, 64, 0, 4, 64, 4]);
    assert.deepEqual(parseCommandMessage('!stats'), { commandName: '!stats', args: [] });
});

test('reports bad calls as text for the model', () => {
    assert.match(parseCommandMessage('!goToCoordinates(1, 2)'), /given 2 args, but requires 4/);
    assert.match(parseCommandMessage('!flyToTheMoon(1)'), /is not a command/);
    assert.match(parseCommandMessage('!digDown(0)'), /must be an element of/);
    assert.equal(commandExists('!flyToTheMoon'), false);
});

test('ignores everything after the command', () => {
    assert.equal(truncCommandMessage('Sure. !stats Then I will wait for the result.'), 'Sure. !stats');
    assert.equal(truncCommandMessage('!newAction("build a hut") and then more'), '!newAction("build a hut")');
});

test('documents every command that is not blocked', () => {
    const docs = getCommandDocs({ blocked_actions: ['!scanRegion'] });
    for (const name of ['!newAction', '!fillBlocks', '!blockAt', '!stats'])
        assert.ok(docs.includes(name + ':'), `${name} is missing from the docs`);
    assert.ok(!docs.includes('!scanRegion:'));
});
