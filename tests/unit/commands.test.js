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
    const message = 'On it!\n' + block('{"name": "goTo", "params": {"target": {"block_loc": [1, 64.5, -3]}, "closeness": 2}}');
    const command = parseCommandBlock(message);
    assert.equal(command.commandName, '!goTo');
    assert.deepEqual(command.args, [{ block_loc: [1, 64, -3] }, 2, 64]);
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
    assert.match(parseCommandBlock(block('{"name": "blockAt", "params": {"x": 1, "y": 2}}')).error, /missing param 'z'.*x \(integer\), y \(integer\), z \(integer\)/);
    assert.match(parseCommandBlock(block('{"name": "goTo", "params": {"closeness": 2}}')).error, /missing param 'target'.*target \(target: .*\), closeness \(number, optional, default 3\)/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": {"distance": 5, "speed": 2}}')).error, /has no param 'speed'/);
    assert.match(parseCommandBlock(block('{"name": "digDown", "params": {"distance": 0}}')).error, /must be in \[1, /);
    assert.match(parseCommandBlock(block('{"name": "digDown", "params": {"distance": 2.5}}')).error, /whole number/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": {"distance": "far"}}')).error, /must be a number/);
    assert.match(parseCommandBlock(block('{"name": "stats",}')).error, /not valid JSON/);
    assert.match(parseCommandBlock(block('["stats"]')).error, /one JSON object/);
    assert.match(parseCommandBlock(block('{"name": "moveAway", "params": [5]}')).error, /must be an object/);
});

test('fills in optional params with their defaults', () => {
    assert.deepEqual(buildCommand('getCraftingPlan', { item_name: 'hopper' }).args, ['hopper', 1]);
    assert.deepEqual(parseLegacyCommand('!getCraftingPlan("hopper")').args, ['hopper', 1]);
    assert.deepEqual(buildCommand('goTo', { target: { player: 'bob' } }).args, [{ player: 'bob' }, 3, 64]);
    assert.deepEqual(buildCommand('goTo', { target: { player: 'bob' }, closeness: 0 }).args, [{ player: 'bob' }, 0, 64]);
    assert.deepEqual(buildCommand('collectBlocks', { type: 'oak_log', num: null }).args, ['oak_log', 1]);
    assert.deepEqual(buildCommand('follow', { target: { player: 'bob' }, seconds: -1 }).args, [{ player: 'bob' }, -1, 4]);
    assert.deepEqual(buildCommand('follow', { target: { entity_type: 'cow' }, seconds: 30, follow_dist: 2 }).args, [{ entity_type: 'cow' }, 30, 2]);
    assert.deepEqual(parseLegacyCommand('!goTo("oak_log")').args, [{ block_type: 'oak_log' }, 3, 64]);
    // a default is not shown in chat as if it had been written
    assert.equal(formatCommand(buildCommand('goTo', { target: { player: 'bob' } })), 'goTo target=bob');
    assert.match(getCommandDocs({}), /closeness: \(number, optional, default 3\)/);
});

test('takes several items and their counts as one object', () => {
    const put = parseCommandBlock(block('{"name": "putInChest", "params": {"items": {"oak_log": 5, "cobblestone": "32", "oak_plank": 2}}}'));
    assert.deepEqual(put.args, [{ oak_log: 5, cobblestone: 32, oak_planks: 2 }, undefined]);
    assert.equal(formatCommand(put), 'putInChest items=5 oak_log, 32 cobblestone, 2 oak_planks');
    // a target is shown as the thing it names
    assert.equal(formatCommand(buildCommand('putInChest', { items: { dirt: 1 }, chest: { block_loc: [1, 64, -3] } })), 'putInChest items=1 dirt chest=(1, 64, -3)');
    assert.equal(formatCommand(buildCommand('attack', { target: { entity_type: 'zombie' } })), 'attack target=zombie');
    assert.equal(formatCommand(buildCommand('attack', { target: { entity_id: 4312 } })), 'attack target=entity 4312');
    assert.equal(formatCommand(buildCommand('useOn', { tool_name: 'hand', target: { player: 'bob' } })), 'useOn tool_name="hand" target=bob');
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
    assert.deepEqual(parseLegacyCommand('!putInChest("oak_log", 5)').args, [{ oak_log: 5 }, undefined]);
    assert.deepEqual(parseLegacyCommand('!takeFromChest("oak_log", 5, "cobblestone", 32)').args, [{ oak_log: 5, cobblestone: 32 }, undefined]);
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
    assert.deepEqual(parseLegacyCommand('!blockAt(1, 64, -3)').args, [1, 64, -3]);
    assert.deepEqual(parseLegacyCommand('!goTo("1, 64.5, -3", 2)').args, [{ block_loc: [1, 64, -3] }, 2, 64]);
    assert.deepEqual(parseLegacyCommand("!setMode('hunting', false)").params, { mode_name: 'hunting', on: false });
    assert.deepEqual(parseLegacyCommand('!fillBlocks("oak_stairs[facing=north]", 0, 64, 0, 4, 64, 4)').args, ['oak_stairs[facing=north]', 0, 64, 0, 4, 64, 4]);
    assert.deepEqual(parseLegacyCommand('!stats').args, []);
    assert.match(parseLegacyCommand('!blockAt(1, 2)').error, /given 2 args, but requires 3 args/);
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
    const docs = getCommandDocs({ blocked_actions: ['!scanBlocks'] });
    for (const name of ['newAction', 'fillBlocks', 'blockAt', 'stats'])
        assert.ok(docs.includes('\n' + name + ':'), `${name} is missing from the docs`);
    assert.ok(!docs.includes('scanBlocks:'));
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

// ---- targets ----
import { Vec3 } from 'vec3';
import { resolveTarget, targetParam } from '../../src/agent/commands/target.js';

test('a target is an object with one of the fields its param accepts', () => {
    assert.deepEqual(buildCommand('attack', { target: { entity_type: 'zombie' } }).args, [{ entity_type: 'zombie' }, 1]); // and how many, one unless said
    assert.deepEqual(buildCommand('attack', { target: { entity_id: 12 } }).args, [{ entity_id: 12 }, 1]);
    assert.deepEqual(buildCommand('attack', { target: { player: 'bob' } }).args, [{ player: 'bob' }, 1]);
    assert.deepEqual(buildCommand('attack', { target: { entity_type: 'cow' }, num: 4 }).args, [{ entity_type: 'cow' }, 4]);
    assert.match(buildCommand('attack', { target: { block_type: 'chest' } }).error, /does not take "block_type"/);
    assert.equal(commandExists('attackPlayer'), false, 'attack takes a player now');
    assert.match(buildCommand('attack', { target: { entity_type: 'zombie', entity_id: 3 } }).error, /only one/);
    assert.match(buildCommand('attack', { target: {} }).error, /given none/);
    assert.match(buildCommand('attack', { target: { entity: 'zombie' } }).error, /no field "entity"/);
    assert.match(buildCommand('attack', { target: { entity_type: 'zombee' } }).error, /Invalid entity type: zombee/);
    assert.match(buildCommand('attack', { target: { entity_id: 'the big one' } }).error, /whole number/);
    assert.match(buildCommand('attack', {}).error, /missing param 'target'/);
    // the old param name says what the params are now
    assert.match(buildCommand('attack', { type: 'zombie' }).error, /no param 'type'.*target: entity_type or entity_id or player/);
});

test('a block target is a position or a type, held to the blocks the param takes', () => {
    const put = buildCommand('putInChest', { items: { dirt: 2 }, chest: { block_loc: [1, 2.9, -3] } });
    assert.deepEqual(put.args, [{ dirt: 2 }, { block_loc: [1, 2, -3] }]);
    assert.deepEqual(buildCommand('putInChest', { items: { dirt: 2 } }).args, [{ dirt: 2 }, undefined], 'the chest can be left out');
    assert.match(buildCommand('viewChest', { chest: { block_type: 'chest' } }).error, /does not take "block_type"/);
    assert.match(buildCommand('viewChest', { chest: { block_loc: [1, 2] } }).error, /\[x, y, z\]/);
    assert.deepEqual(buildCommand('useOn', { tool_name: 'bucket', target: { block_type: 'water' } }).args, ['bucket', { block_type: 'water' }]);
    assert.match(buildCommand('useOn', { tool_name: 'bucket', target: { block_type: 'watr' } }).error, /Invalid block type/);
});

test('players and forms can give a target as text', () => {
    assert.deepEqual(parseLegacyCommand('!attack("sheep")').args, [{ entity_type: 'sheep' }, 1]);
    assert.deepEqual(parseLegacyCommand('!showVillagerTrades(12)').args, [{ entity_id: 12 }]);
    assert.deepEqual(buildCommand('viewChest', { chest: '1, 64, -3' }).args, [{ block_loc: [1, 64, -3] }]);
    assert.deepEqual(buildCommand('viewChest', { chest: 'block_loc: 1 64 -3' }).args, [{ block_loc: [1, 64, -3] }]);
    assert.deepEqual(buildCommand('useOn', { tool_name: 'hand', target: 'player: bob' }).args, ['hand', { player: 'bob' }]);
    // a plain word is only what the param says it may be: an entity type first for useOn, then a block type, never a player
    assert.deepEqual(buildCommand('useOn', { tool_name: 'shears', target: 'sheep' }).args, ['shears', { entity_type: 'sheep' }]);
    assert.deepEqual(buildCommand('useOn', { tool_name: 'bucket', target: 'water' }).args, ['bucket', { block_type: 'water' }]);
    assert.match(buildCommand('useOn', { tool_name: 'hand', target: 'bob' }).error, /Invalid entity type: bob/);
    assert.deepEqual(buildCommand('useOn', { tool_name: 'bucket', target: 'nothing' }).args, ['bucket', undefined]);
    // the items and counts still take the rest of what a player types
    assert.deepEqual(parseLegacyCommand('!putInChest("oak_log", 5)').args, [{ oak_log: 5 }, undefined]);
});

test('the docs say how a target is written and what each one accepts', () => {
    const docs = getCommandDocs({});
    assert.match(docs, /A param of type target|类型为 target 的参数/); // docs may be localized
    assert.match(docs, /target: \(target: entity_type or entity_id or player\)/);
    assert.match(docs, /chest: \(target: block_loc, optional\)/);
    assert.deepEqual(getCommandSpec().find(c => c.name === 'attack').params[0].accepts, ['entity_type', 'entity_id', 'player']);
    assert.ok(commandExists('describeBlocks'));
    assert.match(buildCommand('describeBlocks', { type: 'chest', num: 11 }).error, /\[1, 10\]/);
});

test('a target is found in the world, or the reason it is not is given', () => {
    const blocks = { '1,64,1': 'chest', '2,64,1': 'stone' };
    const me = { position: new Vec3(0, 64, 0) };
    const zombie = { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(3, 64, 0) };
    const far = { id: 8, name: 'zombie', type: 'hostile', position: new Vec3(30, 64, 0) };
    const cow = { id: 9, name: 'cow', type: 'animal', position: new Vec3(1, 64, 0) };
    const bob = { id: 10, name: 'player', type: 'player', username: 'bob', position: new Vec3(2, 64, 2) };
    const bot = {
        entity: me,
        entities: { 1: me, 7: zombie, 8: far, 9: cow, 10: bob },
        players: { bob: { entity: bob }, gone: {} },
        blockAt: (p) => p.y > 300 ? null : { name: blocks[`${p.x},${p.y},${p.z}`] ?? 'air', position: p },
        findBlocks: () => [],
        nearestEntity: (match) => [zombie, far, cow].filter(match).sort((a, b) => a.position.distanceTo(me.position) - b.position.distanceTo(me.position))[0] ?? null,
    };
    const CHEST = targetParam({ accepts: ['block_loc'], blocks: ['chest', 'barrel'], wanted: 'a chest or barrel', description: '' });
    const MOB = targetParam({ accepts: ['entity_type', 'entity_id'], entities: ['zombie'], wanted: 'a zombie', range: 16, description: '' });
    const ANY = targetParam({ accepts: ['entity_type', 'entity_id', 'player', 'block_type', 'block_loc'], description: '' });

    assert.equal(resolveTarget(bot, { block_loc: [1, 64, 1] }, CHEST).block.name, 'chest');
    assert.match(resolveTarget(bot, { block_loc: [2, 64, 1] }, CHEST).error, /\(2, 64, 1\) is stone, not a chest or barrel/);
    assert.match(resolveTarget(bot, { block_loc: [0, 999, 0] }, CHEST).error, /too far away/);
    assert.match(resolveTarget(bot, { block_type: 'chest' }, ANY).error, /Could not find any chest/);

    assert.equal(resolveTarget(bot, { entity_id: 7 }, MOB).entity, zombie);
    assert.match(resolveTarget(bot, { entity_id: 9 }, MOB).error, /is a cow, not a zombie/);
    assert.match(resolveTarget(bot, { entity_id: 55 }, MOB).error, /No entity with id 55/);
    assert.match(resolveTarget(bot, { entity_id: 1 }, MOB).error, /No entity with id 1/, 'the bot itself is no target');
    assert.match(resolveTarget(bot, { entity_id: 10 }, MOB).error, /is the player bob/);
    assert.equal(resolveTarget(bot, { entity_id: 10 }, ANY).entity, bob);
    assert.equal(resolveTarget(bot, { entity_type: 'zombie' }, MOB).entity, zombie, 'the nearest of the type');
    assert.match(resolveTarget(bot, { entity_type: 'sheep' }, MOB).error, /Could not find any sheep within 16/);

    assert.equal(resolveTarget(bot, { player: 'bob' }, ANY).entity, bob);
    assert.match(resolveTarget(bot, { player: 'gone' }, ANY).error, /Could not find player gone/);
});

test('goTo, locate and lookAt take any kind of target, and the commands they replace are gone', () => {
    for (const name of ['goTo', 'locate', 'lookAt']) {
        assert.deepEqual(buildCommand(name, { target: { player: 'bob' } }).args[0], { player: 'bob' });
        assert.deepEqual(buildCommand(name, { target: { entity_type: 'cow' } }).args[0], { entity_type: 'cow' });
        assert.deepEqual(buildCommand(name, { target: { entity_id: 7 } }).args[0], { entity_id: 7 });
        assert.deepEqual(buildCommand(name, { target: { block_type: 'chest' } }).args[0], { block_type: 'chest' });
        assert.deepEqual(buildCommand(name, { target: { block_loc: [1, 64, -3] } }).args[0], { block_loc: [1, 64, -3] });
    }
    assert.deepEqual(buildCommand('goTo', { target: { block_type: 'oak_log' }, search_range: 512 }).args, [{ block_type: 'oak_log' }, 3, 512]);
    assert.deepEqual(buildCommand('locate', { target: { block_type: 'oak_log' } }).args, [{ block_type: 'oak_log' }, 64]);
    // what a player types: an entity type, then a block type, then a player's name
    assert.deepEqual(parseLegacyCommand('!goTo("cow")').args[0], { entity_type: 'cow' });
    assert.deepEqual(parseLegacyCommand('!goTo("chest", 2)').args, [{ block_type: 'chest' }, 2, 64]);
    assert.deepEqual(parseLegacyCommand('!goTo("sumixam0")').args[0], { player: 'sumixam0' });
    assert.deepEqual(parseLegacyCommand('!locate("player: cow")').args[0], { player: 'cow' });
    for (const gone of ['goToPlayer', 'searchForBlock', 'searchForEntity', 'lookAtPlayer', 'lookAtPosition'])
        assert.equal(commandExists(gone), false, gone);
    assert.equal(commandExists('goToCoordinates'), false, 'a position is a target of goTo');
});

test('params have one name for one thing', () => {
    assert.deepEqual(buildCommand('messageBot', { recipient: '*', message: 'hi' }).args, ['*', 'hi', false]);
    assert.match(buildCommand('messageBot', { target: '*', message: 'hi' }).error, /no param 'target'.*recipient/);
    assert.deepEqual(buildCommand('goal', { prompt: 'Get wood.' }).args, ['Get wood.']);
    assert.deepEqual(buildCommand('getCraftingPlan', { item_name: 'hopper', num: 2 }).args, ['hopper', 2]);
    assert.deepEqual(buildCommand('tradeWithVillager', { villager: { entity_id: 5 }, index: 1, num: 3 }).args, [{ entity_id: 5 }, 1, 3]);
});
