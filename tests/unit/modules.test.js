import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModuleMessage, seedValue } from '../../src/agent/modules/spec.js';
import { orePositions, structureId, queryReference } from '../../src/agent/modules/seed.js';
import { itemSelector } from '../../src/agent/modules/trade.js';
import { parseAnySchematic } from '../../src/agent/building/schematic_parser.js';
import { matchesBlock } from '../../src/agent/building/schematic_builder.js';
import { loadSchematicFromFile } from '../../src/agent/building/schematic_designer.js';
import { buildCommand, getCommandSpec } from '../../src/agent/commands/index.js';
import { makeItem, useVersion } from '../../src/utils/mcdata.js';
import { basicCommand, pickAgent, slashAction, slashCommands } from '../../src/discord/modules.js';
import { settingPatch } from '../../src/discord/config.js';
import { launcher, interact, panel } from '../../src/discord/panel.js';

useVersion('1.21.11');
const parse = s => {
    const { name, params } = parseModuleMessage(s);
    return buildCommand(name, params);
};

test('in-game commands use the shared typed arguments, defaults and limits', () => {
    assert.deepEqual(parse('/farm carrots').args, ['carrots', 64, 16]);
    assert.deepEqual(parse('!pearl base 0 -61 4').args, ['base', 0, -61, 4]);
    assert.deepEqual(parse('!pearl base').args, ['base', undefined, undefined, undefined]);
    assert.deepEqual(parse('!trade minecraft:bread 2 emerald 1 false').args, ['minecraft:bread', 2, 'emerald', 1, false]);
    assert.equal(parse('!locate village').commandName, '!locateStructure');
    assert.ok(parse('/mine diamond 0').error);
    assert.ok(parse('/farm carrots 9 49').error);
    assert.ok(parseModuleMessage('/farm wheat 1 3 extra').error);
    assert.equal(parseModuleMessage('!farm("wheat")'), null);
    assert.equal(parseModuleMessage('farm carrots'), null);
});

test('seeds retain signed 64-bit precision and invalid commands never reach the console', async () => {
    assert.equal(settingPatch('world_seed', '9223372036854775807').world_seed, '9223372036854775807');
    assert.equal(seedValue('-9223372036854775808'), '-9223372036854775808');
    assert.equal(seedValue('000'), '0');
    assert.throws(() => seedValue(Number.MAX_SAFE_INTEGER + 1));
    for (const input of ['-9223372036854775809', '9223372036854775808', '', '1e3', '0\nop a'])
        assert.throws(() => seedValue(input));
    assert.equal(structureId('minecraft:village'), '#village');
    await assert.rejects(queryReference({}, 'overworld', { x: 1, y: 0, z: 3 }, { structure: 'village\nstop' }), /structure ID/);
});

test('packed ore positions handle signed words, negative chunk coordinates and section height', () => {
    const palette = Array.from({ length: 16 }, () => ({ Name: 'minecraft:stone' }));
    palette[15] = { Name: 'minecraft:diamond_ore' };
    const block_states = { palette, data: [[-268435456, 15]] };
    const found = orePositions([{ Y: -1, block_states }], -1, -1, new Set(['diamond_ore']));
    assert.deepEqual(found.map(p => [p.x, p.y, p.z]), [[-16, -16, -16], [-1, -16, -16]]);
});

test('a tagged offer requires the requested item, enchantment and level', () => {
    const name = 'enchanted_book';
    const registry = { itemsByName: { [name]: {} }, enchantmentsByName: { mending: {} }, enchantments: [{ name: 'mending' }] };
    const matches = itemSelector('minecraft:enchanted_book[minecraft:mending=1]', registry);
    const item = { name, componentMap: new Map([['stored_enchantments', { data: { enchantments: [{ id: 0, level: 1 }] } }]]) };
    assert.equal(matches(item), true);
    assert.equal(matches({ ...item, name: 'book' }), false);
    assert.equal(matches({ name, enchants: [{ name: 'mending', lvl: 2 }] }), false);
    assert.throws(() => itemSelector('enchanted_book[fake=1]', registry));
});

test('build checks explicit states, file scope and invalid creative items', async () => {
    const block = { name: 'oak_log', getProperties: () => ({ axis: 'z' }) };
    assert.equal(matchesBlock(block, 'minecraft:oak_log[axis=z]'), true);
    assert.equal(matchesBlock(block, 'oak_log[axis=y]'), false);
    assert.throws(() => makeItem('not_a_real_block'));
    await assert.rejects(loadSchematicFromFile('../keys.json', '1.21.11', 'Alex'), /saved schematic/);
});

test('all basic Discord controls resolve to validated Minecraft commands', () => {
    for (const { value: action } of slashCommands.find(c => c.name === 'basic').options[0].choices) {
        const target = action === 'follow' ? 'player:Alex' : action === 'goTo' ? '12,65,4' : 'stone';
        const { name, params } = basicCommand({ action, target, player: 'Alex' });
        assert.equal(buildCommand(name, params).error, undefined, action);
    }
    assert.throws(() => basicCommand({ action: 'craftRecipe' }));
    assert.deepEqual(launcher().components.map(row => row.components.length), [5, 5, 5, 5, 5]);
});

test('Discord selects a single online agent and routes direct actions without the model', async () => {
    const online = { name: 'A', in_game: true };
    assert.throws(() => pickAgent([online, { ...online, name: 'B' }]));
    assert.throws(() => pickAgent([{ name: 'A', in_game: false }], 'A'));
    const server = { agents: [online], ask: (...args) => args };
    const slash = (commandName, name, value) => slashAction(server, { commandName, options: { data: [{ name, value }] } });
    assert.deepEqual(await slash('farm', 'crop', 'carrots'), ['run-command', 'A', { name: 'farm', params: { crop: 'carrots' } }]);
    assert.deepEqual(await slash('build', 'design', 'station'), ['run-task', 'A', { kind: 'building', detail: 'station' }]);
    const response = await interact({ isChatInputCommand: () => true, commandName: 'farm', user: { id: 'B' },
        guildId: 'g', channelId: 'c', reply: result => result.content }, server, { guildId: 'g', channelId: 'c', userIds: ['A'] });
    assert.match(response, /private/);
});

test('launcher buttons open working forms, including all five trade controls', async () => {
    const server = { agents: [{ name: 'Alex', in_game: true }], ask: () => ({ commands: getCommandSpec() }) };
    const config = { guildId: 'g', channelId: 'c', userIds: ['A'] };
    const controls = await panel(server, 'Alex', 'modules');
    for (const b of controls.components.flatMap(row => row.components).filter(b => b.custom_id.includes(':preset:'))) {
        let modal;
        await interact({ user: { id: 'A' }, guildId: 'g', channelId: 'c', isChatInputCommand: () => false,
            customId: b.custom_id, showModal: x => { modal = x; } }, server, config);
        const params = Object.fromEntries(modal.components.map(c => [c.component.custom_id, c.component.value]));
        if (b.label === 'All Mending') assert.equal(params.amount, 'all');
        assert.equal(buildCommand(modal.custom_id.split(':').at(-1), params).error, undefined, b.label);
    }
    const buttons = launcher().components.flatMap(row => row.components);
    for (const button of buttons.filter(b => b.custom_id.includes(':direct:') && b.label !== 'Stop')) {
        let modal;
        await interact({
            user: { id: 'A' }, guildId: 'g', channelId: 'c', isChatInputCommand: () => false,
            customId: button.custom_id, showModal: x => { modal = x; },
        }, server, config);
        assert.ok(modal.components.length > 0 && modal.components.length <= 5);
        if (button.label === 'Trade')
            assert.deepEqual(modal.components.map(c => c.component.custom_id), ['item', 'amount', 'pay', 'limit', 'continuous']);
    }
});

test('saved foundations stay below the floor and incomplete plans fail before placement', async () => {
    const blocks = [
        { x: 0, y: -1, z: 0, block: 'stone', stilt: true },
        { x: 0, y: 0, z: 0, block: 'oak_planks' },
    ];
    const saved = await parseAnySchematic(JSON.stringify({ schematic: { blocks } }));
    assert.equal(saved.blocks.find(b => b.stilt).y, -1);
    assert.equal(saved.totalPlacedBlocks, 1);
    await assert.rejects(parseAnySchematic('[[0,0,0,"stone"],[0,1,0,"bogus_block"]]'), /Unknown schematic block/);
    await assert.rejects(parseAnySchematic('[[0,0,0,"stone"],[0,1,0]]'), /integer coordinates/);
    await assert.rejects(parseAnySchematic('/fill 1e25 0 0 1e25 0 0 stone'), /coordinates/);
});
