import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseCommandBlock, parseLegacyCommand, containsLegacyCommand, buildCommand, commandBlock, formatCommand,
    commandExists, getCommandDocs, getCommandSpec,
} from '../../src/agent/commands/index.js';

import { useVersion } from '../../src/utils/mcdata.js';

useVersion('1.21.1'); // block and item names are checked against the game data

const block = (json, label = 'command') => '```' + label + '\n' + json + '\n```';

test('runs the command in a block labeled command', () => {
    const message = 'On it!\n' + block('{"name": "goToCoordinates", "params": {"x": 1, "y": 64.5, "z": -3, "closeness": 2}}');
    const command = parseCommandBlock(message);
    assert.equal(command.commandName, '!goToCoordinates');
    assert.deepEqual(command.args, [1, 64.5, -3, 2]);
    assert.equal(message.substring(0, command.start), 'On it!\n');
    assert.equal(command.end, message.length);
});

test('puts params in the order the command takes them, whatever order they are written in', () => {
    const command = parseCommandBlock(block('{"name": "setMode", "params": {"on": false, "mode_name": "hunting"}}'));
    assert.deepEqual(command.args, ['hunting', false]);
});

test('leaves out params for a command without any', () => {
    assert.deepEqual(parseCommandBlock(block('{"name": "stats"}')).args, []);
    assert.deepEqual(parseCommandBlock(block('{"name": "stats", "params": {}}')).args, []);
});

test('does not run commands that are only mentioned', () => {
    assert.equal(parseCommandBlock('I can use the !goToPlayer command to come to you, or goToPlayer("bob", 3).'), null);
    assert.equal(parseCommandBlock('Here is some code:\n```js\nawait skills.goToPlayer(bot, "bob");\n```'), null);
    assert.equal(parseCommandBlock('Data:\n```json\n{"name": "not a command"}\n```'), null);
});

test('accepts a json or unlabeled block that names a command', () => {
    assert.equal(parseCommandBlock(block('{"name": "inventory"}', 'json')).commandName, '!inventory');
    assert.equal(parseCommandBlock(block('{"name": "inventory"}', '')).commandName, '!inventory');
    assert.equal(parseCommandBlock(block('{"name": "!inventory"}')).commandName, '!inventory');
    assert.equal(parseCommandBlock(block('{"command": "inventory"}', 'COMMAND')).commandName, '!inventory');
});

test('uses the last command block when there are several', () => {
    const message = 'For example:\n' + block('{"name": "stats"}') + '\nBut really:\n' + block('{"name": "inventory"}') + '\nand more text';
    const command = parseCommandBlock(message);
    assert.equal(command.commandName, '!inventory');
    assert.ok(message.substring(command.end).startsWith('\nand more text'));
});

test('accepts numbers and booleans written as strings', () => {
    assert.deepEqual(parseCommandBlock(block('{"name": "setMode", "params": {"mode_name": "hunting", "on": "false"}}')).args, ['hunting', false]);
    assert.deepEqual(parseCommandBlock(block('{"name": "moveAway", "params": {"distance": "5"}}')).args, [5]);
});

test('reports bad commands clearly, so the model can fix them', () => {
    assert.match(parseCommandBlock(block('{"name": "flyToTheMoon"}')).error, /flyToTheMoon is not a command/);
    assert.match(parseCommandBlock(block('{"name": "goToCoordinates", "params": {"x": 1, "y": 2}}')).error, /missing param 'z'.*x \(number\), y \(number\), z \(number\), closeness \(number, optional, default 2\)/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": {"distance": 5, "speed": 2}}')).error, /has no param 'speed'/);
    assert.match(parseCommandBlock(block('{"name": "digDown", "params": {"distance": 0}}')).error, /must be in \[1, /);
    assert.match(parseCommandBlock(block('{"name": "digDown", "params": {"distance": 2.5}}')).error, /whole number/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": {"distance": "far"}}')).error, /must be a number/);
    assert.match(parseCommandBlock(block('{"name": "stats",}')).error, /not valid JSON/);
    assert.match(parseCommandBlock(block('["stats"]')).error, /one JSON object/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": [5]}')).error, /must be an object/);
});

test('fills in optional params with their defaults', () => {
    assert.deepEqual(buildCommand('getCraftingPlan', { targetItem: 'hopper' }).args, ['hopper', 1]);
    assert.deepEqual(parseLegacyCommand('!getCraftingPlan("hopper")').args, ['hopper', 1]);
    assert.deepEqual(buildCommand('goToPlayer', { player_name: 'bob' }).args, ['bob', 3]);
    assert.deepEqual(buildCommand('goToPlayer', { player_name: 'bob', closeness: 0 }).args, ['bob', 0]);
    assert.deepEqual(buildCommand('goToCoordinates', { x: 1, y: 2, z: 3 }).args, [1, 2, 3, 2]);
    assert.deepEqual(buildCommand('collectBlocks', { type: 'oak_log', num: null }).args, ['oak_log', 1]);
    assert.deepEqual(buildCommand('lookAtPlayer', { player_name: 'bob' }).args, ['bob', 'at']);
    assert.deepEqual(parseLegacyCommand('!followPlayer("bob")').args, ['bob', 4]);
    assert.deepEqual(parseLegacyCommand('!searchForBlock("oak_log")').args, ['oak_log', 64]);
    // a default is not shown in chat as if it had been written
    assert.equal(formatCommand(buildCommand('goToPlayer', { player_name: 'bob' })), 'goToPlayer player_name="bob"');
    assert.match(getCommandDocs({}), /closeness: \(number, optional, default 3\)/);
});

test('takes several items and their counts as one object', () => {
    const put = parseCommandBlock(block('{"name": "putInChest", "params": {"items": {"oak_log": 5, "cobblestone": "32", "oak_plank": 2}}}'));
    assert.deepEqual(put.args, [{ oak_log: 5, cobblestone: 32, oak_planks: 2 }]);
    assert.equal(formatCommand(put), 'putInChest items={"oak_log":5,"cobblestone":32,"oak_planks":2}');
    assert.deepEqual(buildCommand('givePlayer', { player_name: 'bob', items: { stone: 10 } }).args, ['bob', { stone: 10 }]);
    // what a form field gives
    assert.deepEqual(buildCommand('discard', { items: 'dirt 64, rotten_flesh: 3' }).args, [{ dirt: 64, rotten_flesh: 3 }]);
    assert.deepEqual(buildCommand('discard', { items: '{"dirt": 64}' }).args, [{ dirt: 64 }]);

    assert.match(buildCommand('putInChest', { items: { not_an_item: 1 } }).error, /Invalid item type: not_an_item/);
    assert.match(buildCommand('putInChest', { items: { dirt: 0 } }).error, /count of dirt .* whole number of 1 or more, but was given 0/);
    assert.match(buildCommand('putInChest', { items: { dirt: 'all' } }).error, /whole number/);
    assert.match(buildCommand('putInChest', { items: {} }).error, /it was empty/);
    assert.match(buildCommand('putInChest', { items: ['dirt', 5] }).error, /must be an object of item names/);
    assert.match(buildCommand('putInChest', { items: 'some dirt' }).error, /must be an object of item names/);
    // the params these commands had before
    assert.match(buildCommand('putInChest', { item_name: 'dirt', num: 5 }).error, /has no param 'item_name', 'num'.*items \(object of item name to count\)/);
});

test('players give items and counts in the old syntax as pairs', () => {
    assert.deepEqual(parseLegacyCommand('!putInChest("oak_log", 5)').args, [{ oak_log: 5 }]);
    assert.deepEqual(parseLegacyCommand('!takeFromChest("oak_log", 5, "cobblestone", 32)').args, [{ oak_log: 5, cobblestone: 32 }]);
    assert.deepEqual(parseLegacyCommand('!givePlayer("bob", "stone", 10, "stick", 2)').args, ['bob', { stone: 10, stick: 2 }]);
    assert.deepEqual(parseLegacyCommand('!discard("dirt", 3, "dirt", 4)').args, [{ dirt: 7 }]);
    assert.match(parseLegacyCommand('!discard("dirt")').error, /then an item name and a count/);
    assert.match(parseLegacyCommand('!discard').error, /!discard\("oak_log", 5, "cobblestone", 32\)/);
    assert.match(parseLegacyCommand('!givePlayer("bob")').error, /takes player_name, then an item name and a count/);
    assert.match(parseLegacyCommand('!discard("dirt", "lots")').error, /"lots" as the count of dirt/);
    assert.match(parseLegacyCommand('!discard("dirt", 2.5)').error, /whole number/);
});

test('still parses the old syntax that players type, matching arguments to params by order', () => {
    assert.equal(containsLegacyCommand('Hey !stop that'), '!stop');
    assert.equal(containsLegacyCommand('Nothing to do here.'), null);
    assert.deepEqual(parseLegacyCommand('!goToCoordinates(1, 64.5, -3, 2)').args, [1, 64.5, -3, 2]);
    assert.deepEqual(parseLegacyCommand("!setMode('hunting', false)").params, { mode_name: 'hunting', on: false });
    assert.deepEqual(parseLegacyCommand('!fillBlocks("oak_stairs[facing=north]", 0, 64, 0, 4, 64, 4)').args, ['oak_stairs[facing=north]', 0, 64, 0, 4, 64, 4]);
    assert.deepEqual(parseLegacyCommand('!stats').args, []);
    assert.match(parseLegacyCommand('!goToCoordinates(1, 2)').error, /given 2 args, but requires 3 to 4/);
    assert.match(parseLegacyCommand('!flyToTheMoon(1)').error, /is not a command/);
    assert.equal(commandExists('!flyToTheMoon'), false);
});

test('writes blocks and chat text that read back the same', () => {
    const written = commandBlock('setMode', { mode_name: 'hunting', on: false });
    assert.equal(written, '```command\n{"name": "setMode", "params": {"mode_name": "hunting", "on": false}}\n```');
    const command = parseCommandBlock(written);
    assert.deepEqual(command.args, ['hunting', false]);
    assert.equal(formatCommand(command), 'setMode mode_name="hunting" on=false');
    const long = formatCommand({ commandName: '!newAction', params: { prompt: 'x'.repeat(2000) } });
    assert.equal(long, `newAction prompt="${'x'.repeat(250)}..."`);
});

test('documents every command that is not blocked, in the new syntax', () => {
    const docs = getCommandDocs({ blocked_actions: ['!scanRegion'] });
    for (const name of ['newAction', 'fillBlocks', 'blockAt', 'stats'])
        assert.ok(docs.includes('\n' + name + ':'), `${name} is missing from the docs`);
    assert.ok(!docs.includes('scanRegion:'));
    assert.ok(docs.includes('```command\n{"name": "collectBlocks"'));
    assert.ok(!/\n![a-z]/.test(docs), 'the docs still list a command with a "!"');
});

test('keeps operator commands for players, out of the model\'s docs and blocks', () => {
    const docs = getCommandDocs({});
    for (const name of ['restart', 'clearChat', 'stfu']) {
        assert.ok(!docs.includes('\n' + name + ':'), `${name} is in the docs`);
        assert.match(parseCommandBlock(block(`{"name": "${name}"}`)).error, new RegExp(`${name} can only be used by a player`));
        assert.equal(parseLegacyCommand('!' + name).commandName, '!' + name);
        assert.ok(getCommandSpec().find(c => c.name === name), `${name} is missing from the forms`);
    }
    assert.ok(docs.includes('\nstop:'));
    for (const name of ['searchWiki', 'help', 'rememberHere', 'goToRememberedPlace', 'savedPlaces'])
        assert.equal(commandExists(name), false, name);
});

test('describes every command as data, with what a form needs for each param', () => {
    const spec = getCommandSpec();
    const collect = spec.find(c => c.name === 'collectBlocks');
    assert.equal(collect.action, true);
    assert.deepEqual(collect.params.map(p => [p.name, p.type, p.optional]), [['type', 'BlockName', false], ['num', 'int', true]]);
    assert.equal(collect.params[1].default, 1);
    assert.equal(spec.find(c => c.name === 'putInChest').params[0].type, 'ItemCounts');
    assert.ok(collect.params.every(p => p.description));
    assert.equal(spec.find(c => c.name === 'stats').action, false);
    for (const command of spec) {
        // each one builds from the spec's own param names, so a form made from it can run it
        const params = Object.fromEntries(command.params.filter(p => !p.optional).map(p => [p.name, null]));
        assert.ok(!buildCommand(command.name, {}).error?.includes('is not a command'), command.name);
        assert.deepEqual(Object.keys(params).filter(name => !command.params.find(p => p.name === name)), []);
    }
});
