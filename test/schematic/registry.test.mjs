import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList,
    resolveCanonicalBlockStates } from '../../src/agent/library/schematic/registry.js';
import { loadRememberedSchematic, reconstructSchematicGridMinimum } from '../../src/agent/library/schematic/continuation.js';
import { transformSchematic } from '../../src/agent/library/schematic/transforms.js';

const activeRegistry = minecraftData('1.21.6');
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(data.length);
    return Buffer.concat([length, data]);
};
const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

function stateTag(state, index) {
    return tag(3, state, int(index));
}

test('active minecraft-data registry derives the zero-property stone_bricks state', () => {
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
    const stoneBricks = activeRegistry.blocksByName.stone_bricks;
    const cell = { name: 'stone_bricks', stateId: stoneBricks.defaultState, properties: {} };

    assert.deepEqual(stoneBricks.states, []);
    assert.deepEqual(previewSchematicMaterials({ cells: [cell] }, adapter, null), {
        items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 1, available: null, shortfall: null }],
        unresolved: [],
    });
    assert.deepEqual(previewSchematicShoppingList({ entries: [
        { state: 'minecraft:stone_bricks', count: 3 },
    ] }, adapter, null), {
        items: [{ itemId: stoneBricks.drops[0], itemName: 'stone_bricks', required: 3, available: null, shortfall: null }],
        unresolved: [],
    });
});

test('active minecraft-data registry decodes oak_door enum and bool properties in state ID order', () => {
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: activeRegistry });
    const oakDoor = activeRegistry.blocksByName.oak_door;
    const cell = {
        name: 'oak_door',
        stateId: oakDoor.maxStateId,
        properties: { facing: 'east', half: 'lower', hinge: 'right', open: 'false', powered: 'false' },
    };
    const preview = previewSchematicMaterials({ cells: [cell] }, adapter, null);

    assert.deepEqual(oakDoor.states.map(({ type }) => type), ['enum', 'enum', 'enum', 'bool', 'bool']);
    assert.equal(preview.unresolved.length, 1);
    assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');
    assert.equal(previewSchematicShoppingList({ entries: [
        { state: 'minecraft:oak_door[facing=east,half=lower,hinge=right,open=false,powered=false]', count: 1 },
    ] }, adapter, null), null);
});

test('active registry rejects derived states when the metadata range disagrees with its properties', () => {
    const source = activeRegistry.blocksByName.stone_bricks;
    const definition = { ...source, maxStateId: source.maxStateId + 1 };
    const blocksByStateId = { ...activeRegistry.blocksByStateId };
    blocksByStateId[source.defaultState] = definition;
    const registry = {
        ...activeRegistry,
        blocksByName: { ...activeRegistry.blocksByName, stone_bricks: definition },
        blocksByStateId,
    };
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });
    const result = previewSchematicMaterials({ cells: [
        { name: 'stone_bricks', stateId: source.defaultState, properties: {} },
    ] }, adapter, null);

    assert.equal(result.items.length, 0);
    assert.equal(result.unresolved[0].reason, 'active canonical block state is unavailable');
    assert.equal(previewSchematicShoppingList({ entries: [
        { state: 'minecraft:stone_bricks', count: 1 },
    ] }, adapter, null), null);
});

test('explicit schematicStates remain authoritative when registry metadata is also present', () => {
    const item = { id: 4, name: 'stone_bricks' };
    const definition = {
        name: 'stone_bricks', minStateId: 12, maxStateId: 13, states: [], drops: [item.id],
        schematicStates: [{ stateId: 12, properties: {} }],
    };
    const items = [];
    items[item.id] = item;
    const registry = {
        blocksByName: { stone_bricks: definition }, blocksByStateId: { 12: definition },
        items, itemsByName: { stone_bricks: item },
    };
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

    assert.deepEqual(previewSchematicMaterials({ cells: [
        { name: 'stone_bricks', stateId: 12, properties: {} },
    ] }, adapter, null).items, [
        { itemId: 4, itemName: 'stone_bricks', required: 1, available: null, shortfall: null },
    ]);
});

test('metadata-derived states work through remembered continuation and build transforms', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-registry-continuation-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const release = '1.21.6';
    const stoneBricks = activeRegistry.blocksByName.stone_bricks;
    const oakDoor = activeRegistry.blocksByName.oak_door;
    const doorState = resolveCanonicalBlockStates(oakDoor).at(-1);
    const paletteState = `minecraft:oak_door[${Object.entries(doorState.properties)
        .map(([name, value]) => `${name}=${value}`).join(',')}]`;
    const document = compound('', [
        tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(activeRegistry.version.dataVersion)),
        tag(2, 'Width', short(2)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(2)),
        compound('Palette', [stateTag('minecraft:stone_bricks', 0), stateTag(paletteState, 1)]),
        byteArray('BlockData', [0, 1]),
    ]);
    const filePath = path.join(root, 'registry-pack', 'mixed-blocks', `${release}.schem`);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, document);
    const record = { schemaVersion: 1, pack: 'registry-pack', name: 'mixed-blocks', release,
        format: 'sponge', origin: { x: 10, y: 64, z: 20 }, orientation: 'east', mode: 'delicate' };
    const bot = { version: release, registry: activeRegistry };
    const loaded = await loadRememberedSchematic(record, { bot, catalogOptions: {
        env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: root,
    } });
    const preview = previewSchematicMaterials(loaded.schematic, loaded.registry, null);

    assert.deepEqual(loaded.schematic.cells.map(({ name }) => name), ['stone_bricks', 'oak_door']);
    assert.equal(loaded.schematic.cells[0].stateId, stoneBricks.defaultState);
    assert.equal(loaded.schematic.cells[1].stateId, doorState.stateId);
    assert.equal(preview.items[0].itemName, 'stone_bricks');
    assert.equal(preview.unresolved[0].reason, 'variant or multipart consumption is not proven by the active registry');

    const stoneOnlySchematic = { ...loaded.schematic, size: { x: 1, y: 1, z: 1 },
        cells: [loaded.schematic.cells[0]] };
    const buildTransform = transformSchematic(stoneOnlySchematic, {
        operations: ['rotate90'], origin: { x: 0, y: 0, z: 0 }, registry: loaded.registry,
    });
    const continuation = reconstructSchematicGridMinimum(stoneOnlySchematic, record, loaded.registry);
    assert.deepEqual(buildTransform.cells.map(({ name }) => name), ['stone_bricks']);
    assert.deepEqual(continuation.cells.map(({ name }) => name), ['stone_bricks']);
});
