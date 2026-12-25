import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import test from 'node:test';
import process from 'node:process';
import minecraftData from 'minecraft-data';
import pathfinderPlugin from 'mineflayer-pathfinder';
import { buildCommand, executeCommand, getCommand } from '../../src/agent/commands/index.js';
import { createSchematicReachAccessAdapter } from '../../src/agent/commands/actions.js';
import { validateSpongeStructure } from '../../src/agent/library/schematic/formats.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';
import { transformBlockState, transformSchematic } from '../../src/agent/library/schematic/transforms.js';
import { analyzeSchematicContinuation, continueRememberedSchematic, reconstructSchematicGridMinimum,
    resolveSchematicContinuationPolicy } from '../../src/agent/library/schematic/continuation.js';
import { createSchematicOperationMemory, SCHEMATIC_OPERATION_MEMORY_MAX_BYTES,
    SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS, SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES,
    validateSchematicOperationRecord } from '../../src/agent/library/schematic/operation-memory.js';
import { cancelSchematicExecution, executeSchematic, executeSchematicContinuation,
    reconcileSchematicTemporaryBlocks } from '../../src/agent/library/schematic/executor.js';
import { evaluateSchematicSite, schematicSiteEvaluatorPolicies } from '../../src/agent/library/schematic/site-evaluators.js';

// Migrated from anchor-placement.test.mjs; block scope preserves that module's fixture isolation.
{
const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));
const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));

const palette = [
    'minecraft:air', 'minecraft:stone', 'minecraft:oak_log[axis=x]',
    'minecraft:oak_log[axis=y]', 'minecraft:oak_log[axis=z]',
];
const blockIndices = [0, 1, 2, 3, 4, 0, 1, 2, 3, 4, 0, 1];

function spongeDocument({ offset = [2, -1, 3], anchor = [1, 0, 1], metadata = true } = {}) {
    const paletteTag = compound('Palette', palette.map((state, index) => tag(3, state, int(index))));
    const tags = [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(3)), tag(2, 'Height', short(2)), tag(2, 'Length', short(2)),
        tag(3, 'PaletteMax', int(palette.length)), paletteTag, byteArray('BlockData', blockIndices),
        intArray('Offset', offset)];
    if (metadata) tags.push(compound('Metadata', anchor === null ? [] : [intArray('MindcraftAnchor', anchor)]));
    return compound('', tags);
}

async function readSponge(options = {}) {
    const parsed = await parseBoundedNbt(spongeDocument(options), 'big');
    return readValidatedSchematicTree(parsed.parsed, '1.21.6', 'sponge', { registry: activeRegistry() });
}

function activeRegistry() {
    const blocksByName = Object.create(null);
    const blocksByStateId = [];
    let nextStateId = 0;
    function addBlock(name, propertiesList) {
        const propertyNames = [...new Set(propertiesList.flatMap((properties) => Object.keys(properties)))];
        const definition = { name, states: propertyNames.map((property) => ({ name: property,
            values: [...new Set(propertiesList.map((properties) => String(properties[property])))] })), schematicStates: [] };
        for (const properties of propertiesList) {
            const state = { stateId: nextStateId++, properties: { ...properties } };
            definition.schematicStates.push(state);
            blocksByStateId[state.stateId] = definition;
        }
        blocksByName[name] = definition;
    }
    addBlock('air', [{}]);
    addBlock('stone', [{}]);
    addBlock('oak_log', [{ axis: 'x' }, { axis: 'y' }, { axis: 'z' }]);
    const canonical = { blocksByName, blocksByStateId };
    const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: canonical });
    return { release: '1.21.6', dataVersion: 1234, registry: canonical, adapter, blocksByName };
}

function canonicalCells(validated, registry) {
    return validated.indices.map((paletteIndex) => {
        const source = validated.states[paletteIndex];
        const definition = registry.blocksByName[source.name];
        const state = definition.schematicStates.find((candidate) =>
            Object.entries(candidate.properties).length === Object.entries(source.properties).length
            && Object.entries(candidate.properties).every(([key, value]) => source.properties[key] === value));
        assert.ok(state, `missing canonical state for ${source.name}`);
        return { name: source.name, stateId: state.stateId, properties: { ...state.properties } };
    });
}

function vectorTransform(vector, operations) {
    let { x, y, z } = vector;
    for (const operation of operations) {
        if (operation === 'rotate90') [x, z] = [-z, x];
        else if (operation === 'rotate180') [x, z] = [-x, -z];
        else if (operation === 'rotate270') [x, z] = [z, -x];
        else if (operation === 'reflectX') x = -x;
        else z = -z;
    }
    return { x, y, z };
}

function sourceCoordinates(size) {
    return Array.from({ length: size.x * size.y * size.z }, (_, index) => {
        const y = Math.floor(index / (size.x * size.z));
        const withinLayer = index % (size.x * size.z);
        return { x: withinLayer % size.x, y, z: Math.floor(withinLayer / size.x) };
    });
}

test('strict Sponge v2 reader preserves supported Offset and optional declared-grid anchor', async () => {
    const result = await readSponge();
    assert.deepEqual(result.offset, [2, -1, 3]);
    assert.deepEqual(result.anchor, [1, 0, 1]);
    assert.equal(result.indices.length, 12);
    assert.deepEqual(result.warnings, []);
});

test('third-party Sponge v2 without custom anchor uses implicit grid origin; malformed metadata rejects', async () => {
    const noAnchor = await readSponge({ offset: [-4, 2, 7], anchor: null, metadata: true });
    assert.deepEqual(noAnchor.offset, [-4, 2, 7]);
    assert.equal(Object.hasOwn(noAnchor, 'anchor'), false);

    const absentMetadata = await readSponge({ metadata: false });
    assert.equal(Object.hasOwn(absentMetadata, 'anchor'), false);
    const outsideGrid = await parseBoundedNbt(spongeDocument({ anchor: [3, 0, 0] }), 'big');
    assert.throws(() => readValidatedSchematicTree(outsideGrid.parsed, '1.21.6', 'sponge', {
        registry: activeRegistry(),
    }), /MindcraftAnchor must be within the declared grid/);
    const malformedAnchor = await parseBoundedNbt(spongeDocument({ anchor: [1, 0] }), 'big');
    assert.throws(() => readValidatedSchematicTree(malformedAnchor.parsed, '1.21.6', 'sponge', {
        registry: activeRegistry(),
    }), /Metadata\.MindcraftAnchor.*intArray of three signed integers/);
});

test('anchor placement remains a coordinate/state bijection for supported rotations and reflections', async () => {
    const validated = await readSponge();
    const registry = activeRegistry();
    const sourceSize = { x: 3, y: 2, z: 2 };
    const sourceCells = canonicalCells(validated, registry);
    const anchor = { x: 1, y: 0, z: 1 };
    const target = { x: 40, y: 70, z: -12 };
    const operationsToCheck = [
        ['rotate90'], ['rotate180'], ['rotate270'], ['reflectX'], ['reflectZ'],
        ['rotate90', 'reflectX'], ['rotate270', 'reflectZ'], ['reflectX', 'rotate180', 'reflectZ'],
    ];

    for (const operations of operationsToCheck) {
        const transformed = transformSchematic({ version: '1.21.6', size: sourceSize, cells: sourceCells,
            offset: { x: 2, y: -1, z: 3 }, anchor }, { registry: registry.adapter, operations, origin: target });
        const actual = new Map(transformed.cells.map((cell) =>
            [`${cell.position.x},${cell.position.y},${cell.position.z}`, cell]));
        assert.equal(actual.size, sourceCells.length, `coordinate multiplicity for ${operations}`);
        for (let index = 0; index < sourceCells.length; index++) {
            const relative = vectorTransform({ x: sourceCoordinates(sourceSize)[index].x - anchor.x,
                y: sourceCoordinates(sourceSize)[index].y - anchor.y,
                z: sourceCoordinates(sourceSize)[index].z - anchor.z }, operations);
            const position = { x: target.x + relative.x, y: target.y + relative.y, z: target.z + relative.z };
            const cell = actual.get(`${position.x},${position.y},${position.z}`);
            assert.ok(cell, `missing transformed coordinate ${JSON.stringify(position)} for ${operations}`);
            const expected = transformBlockState(sourceCells[index], {
                registry: registry.adapter, version: '1.21.6', operations,
            });
            assert.deepEqual({ name: cell.name, stateId: cell.stateId, properties: cell.properties }, expected);
        }
    }
});

test('no-anchor transformed grids retain the existing transformed minimum corner', async () => {
    const validated = await readSponge({ anchor: null, metadata: false });
    const registry = activeRegistry();
    const size = { x: 3, y: 2, z: 2 };
    const target = { x: -9, y: 50, z: 6 };
    for (const operations of [['rotate90'], ['rotate180'], ['reflectX'], ['reflectZ']]) {
        const cells = canonicalCells(validated, registry);
        const transformed = transformSchematic({ version: '1.21.6', size,
            cells, offset: { x: 9, y: -2, z: 4 } },
        { registry: registry.adapter, operations, origin: target });
        const zeroOffset = transformSchematic({ version: '1.21.6', size, cells,
            offset: { x: 0, y: 0, z: 0 } }, { registry: registry.adapter, operations, origin: target });
        assert.deepEqual(transformed.origin, target);
        assert.deepEqual(transformed.cells.map((cell) => cell.position), zeroOffset.cells.map((cell) => cell.position));
        assert.equal(Math.min(...transformed.cells.map((cell) => cell.position.x)), target.x);
        assert.equal(Math.min(...transformed.cells.map((cell) => cell.position.y)), target.y);
        assert.equal(Math.min(...transformed.cells.map((cell) => cell.position.z)), target.z);
    }
});

test('clearing relocation preserves rotated authored anchor and Offset coordinates', async () => {
    const validated = await readSponge();
    const registry = activeRegistry();
    const target = { x: 40, y: 70, z: -12 };
    const transformed = transformSchematic({ version: '1.21.6', size: { x: 3, y: 2, z: 2 },
        cells: canonicalCells(validated, registry), offset: { x: 2, y: -1, z: 3 },
        anchor: { x: 1, y: 0, z: 1 } }, { registry: registry.adapter, operations: ['rotate90'], origin: target });
    assert.notDeepEqual(transformed.origin, target);

    const chest = { name: 'chest' };
    registry.registry.blocksByName.chest = chest;
    registry.registry.blocksByStateId[5] = chest;
    const key = ({ x, y, z }) => `${x},${y},${z}`;
    const makeBlock = (cell) => ({ name: cell.name, stateId: cell.stateId, diggable: true,
        boundingBox: cell.name === 'air' ? 'empty' : 'block', getProperties: () => cell.properties });
    const air = makeBlock({ name: 'air', stateId: 0, properties: {} });
    const world = new Map();
    const blocked = { x: transformed.origin.x + transformed.size.x - 1, y: transformed.origin.y, z: transformed.origin.z };
    world.set(key(blocked), makeBlock({ name: 'chest', stateId: 5, properties: {} }));
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry: registry.registry, health: 20, blockAt: (position) => world.get(key(position)) ?? air });
    class Vec3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }
    const writes = [];
    const result = await executeSchematic(bot, transformed, {
        Vec3Class: Vec3, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'clearing', radius: 1, strategy: 'all', threshold: 32 },
        placeCell: ({ cell, position }) => {
            assert.deepEqual(cell.position, position);
            writes.push(key(position));
            world.set(key(position), makeBlock(cell));
        },
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(result.origin, { x: transformed.origin.x - 1, y: transformed.origin.y, z: transformed.origin.z });
    assert.deepEqual(writes, transformed.cells.filter((cell) => cell.name !== 'air').map((cell) =>
        key({ x: cell.position.x - 1, y: cell.position.y, z: cell.position.z })));
    assert.equal(world.get(key(blocked)).name, 'chest');
});
}

// Migrated from compiler-shopping-list.test.mjs; block scope preserves that module's fixture isolation.
{
const here = path.dirname(fileURLToPath(import.meta.url));
const compilerRoot = path.resolve(here, '../../../mindcraft-schems');
const fixtureProducer = path.join(compilerRoot, 'tests', 'emit_runtime_fixture.py');

function discoverPython() {
    const candidates = process.env.SCHEMATIC_COMPILER_PYTHON
        ? [process.env.SCHEMATIC_COMPILER_PYTHON] : ['python3', 'python'];
    for (const command of candidates) {
        const result = spawnSync(command, ['--version'], { encoding: 'utf8' });
        if (!result.error && result.status === 0) return command;
    }
    throw new Error(`Python interpreter unavailable; set SCHEMATIC_COMPILER_PYTHON or install python3 (checked: ${candidates.join(', ')})`);
}

function emitFixture(args = [], input = '') {
    const python = discoverPython();
    const result = spawnSync(python, [fixtureProducer, ...args], {
        cwd: compilerRoot,
        input,
        maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0,
        `compiler fixture producer failed (${python}): ${result.stderr?.toString('utf8') ?? ''}`);
    assert.ok(result.stdout.length > 0, 'fixture producer returns schematic bytes on stdout');
    return result.stdout;
}

function discoverSupportedActiveRegistry() {
    const releases = minecraftData.versions?.pc ?? [];
    for (const declared of releases) {
        const release = declared.minecraftVersion;
        if (typeof release !== 'string' || !/^\d+\.\d+(?:\.\d+)?$/.test(release)) continue;
        const data = minecraftData(release);
        const dataVersion = data?.version?.dataVersion ?? declared.dataVersion;
        if (!data || !Number.isSafeInteger(dataVersion) || dataVersion <= 0) continue;
        const blocks = Object.values(data.blocksByName ?? {}).filter((block) =>
            block && typeof block.name === 'string' && Array.isArray(block.states) && block.states.length === 0 &&
            Number.isSafeInteger(block.defaultState) && Array.isArray(block.drops) && block.drops.length === 1 &&
            data.items?.[block.drops[0]]?.name === block.name &&
            data.itemsByName?.[block.name] === data.items[block.drops[0]])
            .sort((left, right) => left.name.localeCompare(right.name));
        if (!blocks.length) continue;

        const source = blocks[0];
        const block = { ...source, schematicStates: [{ stateId: source.defaultState, properties: {} }] };
        const registry = {
            version: data.version ?? { dataVersion },
            items: data.items,
            itemsByName: data.itemsByName,
            blocksByName: Object.assign(Object.create(null), { [block.name]: block }),
            blocksByStateId: Object.assign(Object.create(null), { [block.defaultState]: block }),
        };
        return { release, dataVersion, block, registry };
    }
    throw new Error('No installed minecraft-data release has a canonical one-state block with an exact matching item drop');
}

function corruptOnlySummaryTarget(encoded, release) {
    const compressed = encoded[0] === 0x1f && encoded[1] === 0x8b;
    const nbt = compressed ? gunzipSync(encoded) : encoded;
    const text = nbt.toString('latin1');
    const index = text.lastIndexOf(release);
    assert.ok(index >= 0, 'production output contains its exact target release in summary metadata');
    const final = release.at(-1);
    const replacement = `${release.slice(0, -1)}${final === '9' ? '8' : '9'}`;
    const changed = Buffer.from(`${text.slice(0, index)}${replacement}${text.slice(index + release.length)}`, 'latin1');
    return compressed ? gzipSync(changed) : changed;
}

function withCountedBlockLookup(registry) {
    const definitions = registry.blocksByName;
    let reads = 0;
    const counted = { ...registry };
    Object.defineProperty(counted, 'blocksByName', {
        enumerable: true,
        get() { reads++; return definitions; },
    });
    return { registry: counted, get reads() { return reads; } };
}

async function runPreview(root, bytes, fixture) {
    const directory = path.join(root, 'compiler-integration', 'encoder-output');
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, `${fixture.release}.schem`), bytes);

    const counted = withCountedBlockLookup(fixture.registry);
    const bot = {
        version: fixture.release,
        registry: counted.registry,
        game: { gameMode: 'survival' },
        entity: { position: { x: 0, y: 64, z: 0 } },
        inventory: { items: () => [{ type: fixture.block.drops[0], name: fixture.block.name, count: 1 }] },
        output: '',
        blockAt() { assert.fail('materials preview must not query world blocks'); },
        placeBlock() { assert.fail('materials preview must not place blocks'); },
    };
    const agent = { bot, actions: { async runAction(_label, action) {
        bot.output = '';
        await action();
        const message = bot.output;
        bot.output = '';
        return { message: `Action output:\n${message}`, interrupted: false, timedout: false };
    } } };
    const result = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'compiler-integration', name: 'encoder-output',
    }));
    return { result, reads: counted.reads };
}

test('production compiler output parses as Sponge v2 and synthetic identity remains release-rejected', async () => {
    const bytes = emitFixture(['--target-version', 'fixture_gamma']);
    const { parsed } = await parseBoundedNbt(bytes, 'big');
    const structure = validateSpongeStructure(parsed, { release: 'fixture_gamma' });
    assert.equal(structure.version, 2);
    assert.equal(structure.dataVersion, 1003);
    assert.equal(structure.shoppingList.targetVersion, 'fixture_gamma');
    assert.equal(structure.shoppingList.dataVersion, structure.dataVersion);

    const frequencies = new Map();
    for (const paletteIndex of structure.indices) {
        const state = structure.states[paletteIndex];
        if (!/^minecraft:(?:air|cave_air|void_air)(?:\[|$)/.test(state)) {
            frequencies.set(state, (frequencies.get(state) ?? 0) + 1);
        }
    }
    const expected = [...frequencies].sort(([left], [right]) => left.localeCompare(right))
        .map(([state, count]) => ({ state, count }));
    assert.deepEqual(structure.shoppingList.entries, expected,
        'summary counts equal independently recounted migrated target cells, not palette membership');
    assert.ok(expected.length > 0, 'fixture exercises at least one non-air migrated target state');
    assert.throws(() => readValidatedSchematicTree(parsed, 'fixture_gamma', 'sponge', {
        registry: { release: 'fixture_gamma', dataVersion: structure.dataVersion },
    }), /exact Java release required/);
});

test('production encoder exact-release fixture matches the full-grid fallback through runtime preview', async (t) => {
    const fixture = discoverSupportedActiveRegistry();
    const adapter = createActiveRegistryAdapter({ version: fixture.release, registry: fixture.registry });
    assert.equal(adapter.release, fixture.release);
    assert.equal(adapter.registry, fixture.registry);

    const structure = {
        size: [2, 1, 1],
        blocks: [0, 1].map((x) => ({ pos: [x, 0, 0], state: {
            Name: `minecraft:${fixture.block.name}`, Properties: {},
        } })),
    };
    const encoded = emitFixture([
        '--target-version', fixture.release, '--data-version', String(fixture.dataVersion),
    ], JSON.stringify(structure));
    const parsed = await parseBoundedNbt(encoded, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, fixture.release, 'sponge', {
        registry: { release: fixture.release, registry: fixture.registry },
    });
    assert.deepEqual(validated.shoppingList, {
        targetVersion: fixture.release,
        dataVersion: fixture.dataVersion,
        entries: [{ state: `minecraft:${fixture.block.name}`, count: 2 }],
    });

    const fallbackBytes = corruptOnlySummaryTarget(encoded, fixture.release);
    const fallbackParsed = await parseBoundedNbt(fallbackBytes, 'big');
    const fallbackValidated = readValidatedSchematicTree(fallbackParsed.parsed, fixture.release, 'sponge', {
        registry: { release: fixture.release, registry: fixture.registry },
    });
    assert.equal(fallbackValidated.shoppingList, undefined);
    assert.deepEqual(fallbackValidated.warnings.map(({ code }) => code), ['shopping-list-invalid']);

    const originalSchematicsDir = process.env.SCHEMATICS_DIR;
    const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'compiler-shopping-runtime-'));
    process.env.SCHEMATICS_DIR = temporaryRoot;
    t.after(async () => {
        if (originalSchematicsDir === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = originalSchematicsDir;
        await fs.rm(temporaryRoot, { recursive: true, force: true });
    });

    const fast = await runPreview(temporaryRoot, encoded, fixture);
    const fallback = await runPreview(temporaryRoot, fallbackBytes, fixture);
    assert.match(fast.result, new RegExp(`required 2, available 1, shortfall 1`));
    assert.match(fallback.result, new RegExp(`required 2, available 1, shortfall 1`));
    assert.equal(fast.result, fallback.result, 'summary and scanner previews render equivalent requirements');
    assert.equal(fast.reads, 3, 'fast path validates palette and resolves the summary without per-cell scanning');
    assert.ok(fallback.reads > fast.reads, 'metadata fallback performs the complete per-cell registry scan');
});
}

// Migrated from continuation.test.mjs; block scope preserves that module's fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = {};
for (const [stateId, name] of ['air', 'stone', 'dirt'].entries()) {
    const definition = { name, stateId, schematicStates: [{ stateId, properties: {} }] };
    definitions[name] = definition;
}
const registry = { blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };

function block(name) {
    const definition = definitions[name];
    return { name, stateId: definition.stateId, diggable: true,
        boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
}

function fixture({ mode = 'delicate', orientation = 'north', states = ['stone', 'air', 'stone', 'stone'] } = {}) {
    const world = new Map();
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = {};
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.blockAt = (position) => world.get(key(position)) ?? block('air');
    const source = { version: '1.21.6', size: { x: 2, y: 1, z: 2 }, offset: { x: 5, y: 0, z: -3 },
        anchor: { x: 1, y: 0, z: 0 }, cells: states.map((name) => ({ name,
            stateId: definitions[name].stateId, properties: {} })) };
    const record = Object.freeze({ schemaVersion: 1, pack: 'local', name: 'test', release: '1.21.6',
        format: 'sponge', origin: Object.freeze({ x: 10, y: 64, z: 20 }), orientation, mode });
    const loaded = { schematic: source, registry: createActiveRegistryAdapter(bot), sourceIdentity: 'reloaded-source' };
    const loadSchematic = (selectedRecord) => {
        assert.deepEqual(selectedRecord, record);
        return loaded;
    };
    return { bot, world, source, record, loaded, loadSchematic };
}

test('reconstructs the stored grid minimum once across anchor, Offset, and cardinal rotation', () => {
    const f = fixture({ orientation: 'east' });
    const plan = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
    assert.deepEqual(plan.origin, f.record.origin);
    assert.deepEqual(plan.size, { x: 2, y: 1, z: 2 });
    assert.deepEqual(plan.cells.map(({ index, position }) => [index, position.x, position.y, position.z]), [
        [0, 10, 64, 20], [1, 11, 64, 20], [2, 10, 64, 21], [3, 11, 64, 21],
    ]);
    assert.equal(plan.cells[3].name, 'air');
});

test('analyzes the full grid in deterministic order and executes only missing cells after one ask', async () => {
    const f = fixture();
    const initial = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
    f.world.set(key(initial.cells[0].position), block('stone'));
    f.world.set(key(initial.cells[3].position), block('stone'));
    const memory = { read: () => ({ record: f.record, identity: {} }),
        isCurrent: () => true, delete: () => true };
    const inspected = [];
    const originalBlockAt = f.bot.blockAt;
    f.bot.blockAt = (position) => { inspected.push(key(position)); return originalBlockAt(position); };
    const placed = [];
    const accessed = [];
    let asks = 0;
    const result = await continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        requestConfirmation: ({ firstMissingIndex }) => { asks++; assert.equal(firstMissingIndex, 2); return true; },
        validateContinuationSupport: () => true,
        placeCell: ({ cell }) => { placed.push(cell.index); f.world.set(key(cell.position), block(cell.name)); },
        ensureAccess: ({ cell, purpose }) => { assert.equal(purpose, 'schematic-placement'); accessed.push(cell.index); return true; },
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} });
    assert.equal(asks, 1);
    assert.deepEqual(accessed, [2], 'eligible continuation passes every missing cell through the bounded access hook');
    assert.deepEqual(inspected.slice(0, 4), initial.cells.map(({ position }) => key(position)));
    assert.deepEqual(placed, [2]);
    assert.equal(result.status, 'completed');
    assert.equal(result.firstMissingIndex, 2);
});

test('a later occupied mismatch rejects before any placement', async () => {
    const f = fixture();
    const plan = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
    f.world.set(key(plan.cells[3].position), block('dirt'));
    let writes = 0;
    const memory = { read: () => ({ record: f.record, identity: {} }),
        isCurrent: () => true, delete: () => true };
    await assert.rejects(continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        placeCell: () => { writes++; }, validateContinuationSupport: () => true,
        now: () => 0, yieldControl: async () => {} }),
    { code: 'SCHEMATIC_CONTINUATION_CONFLICT' });
    assert.equal(writes, 0);
});

test('an occupied intended-air cell is rejected and missing-cell support is mandatory', async () => {
    const f = fixture();
    const plan = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
    f.world.set(key(plan.cells[1].position), block('stone'));
    const memory = { read: () => ({ record: f.record, identity: {} }),
        isCurrent: () => true, delete: () => true };
    let writes = 0;
    await assert.rejects(continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        placeCell: () => { writes++; }, settle: async () => {}, cleanup: async () => {},
        now: () => 0, yieldControl: async () => {} }), { code: 'SCHEMATIC_CONTINUATION_CONFLICT' });
    assert.equal(writes, 0);

    const second = fixture();
    await assert.rejects(continueRememberedSchematic({ bot: second.bot,
        memory: { read: () => ({ record: second.record, identity: {} }), isCurrent: () => true, delete: () => true },
        explicitRequest: true, explicitPolicy: 'allow', loadSchematic: second.loadSchematic, Vec3Class: Vec3,
        placeCell: () => { writes++; }, settle: async () => {}, cleanup: async () => {},
        now: () => 0, yieldControl: async () => {} }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(writes, 0);
});

test('fully exact volume reports already complete without placement', async () => {
    const f = fixture();
    const plan = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
    for (const cell of plan.cells) f.world.set(key(cell.position), block(cell.name));
    let writes = 0;
    const result = await continueRememberedSchematic({ bot: f.bot,
        memory: { read: () => ({ record: f.record, identity: {} }), isCurrent: () => true, delete: () => true },
        explicitRequest: true, explicitPolicy: 'allow', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        placeCell: () => { writes++; }, validateContinuationSupport: () => true,
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} });
    assert.equal(result.status, 'already-complete');
    assert.equal(result.firstMissingIndex, null);
    assert.equal(writes, 0);
});

test('ask revalidates after yes and refuses a changed site without writing', async () => {
    const f = fixture();
    const memory = { read: () => ({ record: f.record, identity: {} }),
        isCurrent: () => true, delete: () => true };
    let writes = 0;
    await assert.rejects(continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        requestConfirmation: () => {
            const plan = reconstructSchematicGridMinimum(f.source, f.record, f.loaded.registry);
            f.world.set(key(plan.cells[0].position), block('dirt'));
            return true;
        }, validateContinuationSupport: () => true,
        placeCell: () => { writes++; }, settle: async () => {}, cleanup: async () => {},
        now: () => 0, yieldControl: async () => {} }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.equal(writes, 0);
});

test('raise continuation is refused without an independently verifiable foundation plan', async () => {
    const f = fixture({ mode: 'raise' });
    await assert.rejects(analyzeSchematicContinuation({ bot: f.bot, record: f.record,
        loadSchematic: f.loadSchematic, Vec3Class: Vec3 }),
    { code: 'SCHEMATIC_CONTINUATION_FOUNDATION_UNVERIFIABLE' });
});

test('policy precedence is explicit input, config, then ask; off/deny never inspect memory', async () => {
    assert.equal(resolveSchematicContinuationPolicy({ explicitPolicy: 'allow', config: { schematic_continuation_policy: 'deny' } }), 'allow');
    assert.equal(resolveSchematicContinuationPolicy({ config: { schematic_continuation_policy: 'off' } }), 'off');
    assert.equal(resolveSchematicContinuationPolicy({ config: {} }), 'ask');
    let reads = 0;
    const memory = { read: () => { reads++; return { record: null }; }, isCurrent: () => true, delete: () => true };
    const result = await continueRememberedSchematic({ bot: {}, memory, explicitRequest: true, explicitPolicy: 'off' });
    assert.equal(result.status, 'refused');
    assert.equal(reads, 0);
});

test('continuation requires an explicit request and cannot run from a startup-style call', async () => {
    await assert.rejects(continueRememberedSchematic({}), { code: 'SCHEMATIC_CONTINUATION_REQUEST_REQUIRED' });
});

test('replacement during the one-shot ask cancels stale continuation without deleting newer memory', async () => {
    const f = fixture();
    let current = true;
    let deletes = 0;
    const memory = { read: () => ({ record: f.record, identity: 'old' }),
        isCurrent: () => current, delete: (identity) => { if (identity === 'old' && current) deletes++; return false; } };
    await assert.rejects(continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        requestConfirmation: () => { current = false; return true; },
        validateContinuationSupport: () => true, placeCell: () => {},
        now: () => 0, yieldControl: async () => {} }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(deletes, 0);
});
}

// Migrated from modes.test.mjs; block scope preserves that module's fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const names = ['air', 'stone', 'poppy', 'chest', 'dirt', 'water'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
    name, stateId, defaultState: stateId, diggable: true,
    boundingBox: name === 'air' ? 'empty' : 'block',
}]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name) {
    const definition = definitions[name];
    return { ...definition, properties: {}, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
}

function fixture({ mode = 'delicate', world = new Map(), cells = ['stone'] } = {}) {
    const reads = [];
    let writes = 0;
    const bot = {
        world: {}, game: { dimension: 'overworld', minY: 0, height: 128 }, _client: { socket: {} },
        entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
        entities: {}, version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { reads.push(key(position)); return world.get(key(position)) ?? block('air'); },
        dig() { writes++; throw new Error('planning must not dig'); },
        placeBlock() { writes++; throw new Error('planning must not place'); },
    };
    const origin = { x: 0, y: 64, z: 0 };
    const schematic = { version: '1.21.6', origin, size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name, stateId: definitions[name].stateId, properties: {} })) };
    return { bot, schematic, reads, writes: () => writes, options: { policy: mode, Vec3Class: Vec3,
        now: () => 0, yieldControl: async () => {} } };
}

test('the evaluator boundary exposes only the three core policies', async () => {
    const f = fixture();
    assert.deepEqual(schematicSiteEvaluatorPolicies, ['delicate', 'clearing', 'raise']);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        { ...f.options, policy: 'destructive' }), /unsupported schematic evaluation policy/);
    assert.deepEqual(f.reads, []);
});

test('delicate remains fixed-origin, rejects protected mismatches, and proves placement support', async () => {
    const protectedSite = fixture({ world: new Map([['0,64,0', block('chest')]]) });
    await assert.rejects(evaluateSchematicSite(protectedSite.bot, protectedSite.schematic, protectedSite.options),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(protectedSite.reads, ['0,64,0']);
    assert.equal(protectedSite.writes(), 0);

    const supported = fixture({ world: new Map([['0,63,0', block('stone')]]) });
    const candidate = await evaluateSchematicSite(supported.bot, supported.schematic, supported.options);
    assert.deepEqual([candidate.dx, candidate.dz], [0, 0]);
    assert.deepEqual(candidate.site.plan.origin, supported.schematic.origin);
    assert.ok(supported.reads.includes('0,63,0'));
    assert.equal(supported.writes(), 0);
});

test('clearing planning recognizes reviewed vegetation without storing consent and rejects protected blocks', async () => {
    const vegetation = fixture({ mode: 'clearing', world: new Map([['0,64,0', block('poppy')]]) });
    const candidate = await evaluateSchematicSite(vegetation.bot, vegetation.schematic,
        { ...vegetation.options, radius: 0, threshold: 2 });
    assert.equal(candidate.obstructions, 1);
    assert.equal(candidate.site.snapshots[0].name, 'poppy');
    assert.equal(Object.hasOwn(candidate, 'consent'), false);
    assert.equal(Object.hasOwn(candidate.site, 'consent'), false);
    assert.equal(vegetation.writes(), 0);

    const protectedSite = fixture({ mode: 'clearing', world: new Map([['0,64,0', block('chest')]]) });
    await assert.rejects(evaluateSchematicSite(protectedSite.bot, protectedSite.schematic,
        { ...protectedSite.options, radius: 0, threshold: 2 }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(protectedSite.writes(), 0);
});

test('raise evaluates the lowest supported origin and rejects intersecting entities without mutation', async () => {
    const supported = fixture({ mode: 'raise', world: new Map([['0,63,0', block('stone')]]) });
    const candidate = await evaluateSchematicSite(supported.bot, supported.schematic, supported.options);
    assert.equal(candidate.complete, true);
    assert.equal(candidate.dy, 0);
    assert.equal(candidate.search.selection, 'lowest_safe_y');
    assert.equal(supported.writes(), 0);

    const occupied = fixture({ mode: 'raise', world: new Map([['0,63,0', block('stone')]]) });
    occupied.bot.entities = { 1: { position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 } };
    await assert.rejects(evaluateSchematicSite(occupied.bot, occupied.schematic, occupied.options),
        { code: 'SCHEMATIC_NO_SITE' });
    assert.equal(occupied.writes(), 0);
});

test('planning results are request-scoped and deterministic without retaining site-selection state', async () => {
    const create = () => fixture({ mode: 'clearing', world: new Map([['0,64,0', block('poppy')]]) });
    const first = create();
    const second = create();
    const [left, right] = await Promise.all([
        evaluateSchematicSite(first.bot, first.schematic, { ...first.options, radius: 1, strategy: 'all', threshold: 2 }),
        evaluateSchematicSite(second.bot, second.schematic, { ...second.options, radius: 1, strategy: 'all', threshold: 2 }),
    ]);
    assert.deepEqual([left.dx, left.dz, left.obstructions], [right.dx, right.dz, right.obstructions]);
    assert.deepEqual(left.search, right.search);
    assert.equal(Object.hasOwn(left, 'selectionSnapshot'), false);
    assert.equal(first.writes() + second.writes(), 0);
});
}

// Migrated from operation-memory.test.mjs; block scope preserves that module's fixture isolation.
{
const record = Object.freeze({
    schemaVersion: 1,
    pack: 'example-pack',
    name: 'small-house',
    release: '1.21.6',
    format: 'sponge-v2',
    origin: Object.freeze({ x: -12, y: 64, z: 35 }),
    orientation: 'west',
    mode: 'clearing',
    owner: 'Builder',
    worldIdentity: 'a'.repeat(64),
    dimension: 'overworld',
    contentFingerprint: 'b'.repeat(64),
});

const temporaryBlock = (index, overrides = {}) => ({
    position: { x: index, y: 64, z: 35 },
    priorState: 'minecraft:air',
    expectedState: 'minecraft:stone',
    status: 'planned',
    ...overrides,
});

const version2Record = (overrides = {}) => ({
    ...record,
    schemaVersion: 2,
    origin: { x: -12, y: 68, z: 35 },
    baseOrigin: { x: -12, y: 64, z: 35 },
    elevation: 4,
    operationId: 'operation-1',
    phase: 'execution',
    temporaryBlocks: [temporaryBlock(1)],
    ...overrides,
});

async function temporaryRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-operation-memory-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function warningSink() {
    const warnings = [];
    return { warnings, warn: (warning) => warnings.push(warning) };
}

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;

function executionFixture({ names = ['stone'], mode = 'delicate' } = {}) {
    const allNames = [...new Set(['air', 'stone', 'dirt', 'poppy', 'chest', ...names])];
    const definitions = Object.fromEntries(allNames.map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const block = (name) => ({ ...definitions[name], properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { return world.get(pointKey(position)) ?? block('air'); },
        pathfinder: { setGoal() {} }, stopDigging() {} });
    world.set('0,63,0', block('stone'));
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 },
        size: { x: names.length, y: 1, z: 1 }, cells: names.map((name, index) => ({ index,
            position: { x: index, y: 64, z: 0 }, name, stateId: definitions[name].stateId, properties: {} })) };
    return { bot, world, schematic, block, mode, Vec3Class: Vec3 };
}

test('explicit restart read returns the compact record and never runs it', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const identity = first.beginOperation();
    assert.equal(await first.update(identity, record), true);

    const persisted = await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(persisted)), [
        'schemaVersion', 'pack', 'name', 'release', 'format', 'origin', 'orientation', 'mode',
        'owner', 'worldIdentity', 'dimension', 'contentFingerprint',
    ]);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.deepEqual((await restarted.read()).record, record);
});

test('version 2 temporary-block records require exact fields, stable identity, and unique bounded positions', () => {
    const validated = validateSchematicOperationRecord(version2Record());
    assert.equal(validated.schemaVersion, 2);
    assert.deepEqual(validated.baseOrigin, { x: -12, y: 64, z: 35 });
    assert.deepEqual(validated.origin, { x: -12, y: 68, z: 35 });
    assert.deepEqual(validated.temporaryBlocks[0], {
        position: { x: 1, y: 64, z: 35 }, priorState: 'minecraft:air',
        expectedState: 'minecraft:stone', status: 'planned',
    });
    assert.throws(() => validateSchematicOperationRecord({ ...version2Record(), extra: true }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...version2Record(), schemaVersion: 3 }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ operationId: '' })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ worldIdentity: 'other-world' })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ elevation: 129 })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ origin: { x: -12, y: 69, z: 35 } })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ phase: 'unknown' })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ temporaryBlocks: [
        temporaryBlock(4), temporaryBlock(4),
    ] })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ temporaryBlocks: [
        temporaryBlock(4, { position: { x: 1.5, y: 64, z: 35 } }),
    ] })), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord(version2Record({ temporaryBlocks: [
        temporaryBlock(4, { status: 'placed' }),
    ] })), { kind: 'corrupt' });

    const maxEntries = Array.from({ length: SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS }, (_, index) =>
        temporaryBlock(index, { position: { x: index, y: 64, z: 35 } }));
    assert.equal(validateSchematicOperationRecord(version2Record({ temporaryBlocks: maxEntries })).temporaryBlocks.length,
        SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS);
    assert.throws(() => validateSchematicOperationRecord(version2Record({
        temporaryBlocks: [...maxEntries, temporaryBlock(129, { position: { x: 129, y: 64, z: 35 } })],
    })), { kind: 'corrupt' });
});

function configureRecoveryDimension(bot) {
    bot.game.minY = -64;
    bot.game.height = 384;
    bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
}

function recoveryPlan(position = { x: 0, y: 68, z: 0 }, name = 'stone') {
    return { origin: position, cells: [{ position, name, stateId: name === 'sand' ? 5 : 1, properties: {} }] };
}

function recoveryContinuationFixture() {
    const definitions = {};
    for (const [stateId, name] of ['air', 'stone', 'dirt'].entries()) {
        definitions[name] = { name, stateId, defaultState: stateId, schematicStates: [{ stateId, properties: {} }],
            boundingBox: name === 'air' ? 'empty' : 'block', diggable: true };
    }
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const block = (name) => ({ ...definitions[name], getProperties: () => ({}), entity: null, blockEntity: null, nbt: null });
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld', minY: -64, height: 384 }, _client: new EventEmitter(),
        entity: {}, version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt: (position) => world.get(pointKey(position)) ?? block('air'), pathfinder: { setGoal() {} }, stopDigging() {} });
    registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
    const schematic = { version: '1.21.6', size: { x: 2, y: 1, z: 2 }, offset: { x: 5, y: 0, z: -3 },
        anchor: { x: 1, y: 0, z: 0 }, cells: ['stone', 'air', 'stone', 'stone'].map((name) => ({
            name, stateId: definitions[name].stateId, properties: {},
        })) };
    const record = { schemaVersion: 1, pack: 'local', name: 'test', release: '1.21.6', format: 'sponge',
        origin: { x: 10, y: 64, z: 20 }, orientation: 'north', mode: 'delicate' };
    const loaded = { schematic, registry: createActiveRegistryAdapter(bot), sourceIdentity: 'reloaded-source' };
    return { bot, world, block, record, loaded, loadSchematic: () => loaded };
}

async function persistedRecovery(t, fixture, overrides = {}) {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const saved = version2Record({ temporaryBlocks: [temporaryBlock(0, { position: { x: 0, y: 64, z: 0 },
        status: 'confirmed_placed' })], ...overrides });
    const writer = memory.beginOperation();
    assert.equal(await memory.update(writer, saved), true);
    const selection = await memory.read();
    return { memory, identity: selection.identity, record: selection.record };
}

test('v2 raise continuation refuses before cleanup or execution recovery', async (t) => {
    for (const phase of ['cleanup', 'execution']) {
        for (const hasTemporaryBlock of [true, false]) {
            await t.test(`${phase}, temporary block ${hasTemporaryBlock ? 'present' : 'absent'}`, async (t2) => {
                const fixture = recoveryContinuationFixture();
                const temporaryBlocks = hasTemporaryBlock ? [temporaryBlock(0, {
                    position: { x: 0, y: 64, z: 0 }, status: 'confirmed_placed',
                })] : [];
                const { memory, record: saved } = await persistedRecovery(t2, fixture, { mode: 'raise', phase, temporaryBlocks });
                fixture.world.set('0,64,0', fixture.block('stone'));
                const calls = [];
                const blockAt = fixture.bot.blockAt;
                fixture.bot.blockAt = (position) => { calls.push('world read'); return blockAt(position); };
                await assert.rejects(continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
                    explicitPolicy: 'ask', requestConfirmation: () => { calls.push('confirmation'); return true; },
                    loadSchematic: () => { calls.push('load'); return fixture.loaded; }, Vec3Class: Vec3,
                    validateRecoveryContext: () => { calls.push('recovery'); return true; },
                    verifyTemporaryOwnership: () => { calls.push('ownership'); return true; },
                    removeTemporaryBlock: ({ position }) => {
                        calls.push('remove'); fixture.world.set(pointKey(position), fixture.block('air'));
                    }, placeCell: () => { calls.push('place'); }, settle: async () => {}, cleanup: async () => {},
                    now: () => 0, yieldControl: async () => {} }),
                { code: 'SCHEMATIC_CONTINUATION_FOUNDATION_UNVERIFIABLE' });
                assert.deepEqual(calls, []);
                assert.equal(fixture.world.get('0,64,0').name, 'stone');
                assert.deepEqual((await memory.read()).record, saved);
            });
        }
    }
});

test('v2 cleanup-phase continuation reconciles temporary state without applying elevation twice', async (t) => {
    const fixture = recoveryContinuationFixture();
    const saved = { ...fixture.record, schemaVersion: 2, origin: { x: 10, y: 68, z: 20 },
        baseOrigin: { x: 10, y: 64, z: 20 }, elevation: 4, operationId: 'recovery-cleanup', phase: 'cleanup',
        owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64),
        temporaryBlocks: [{ position: { x: 10, y: 64, z: 20 }, priorState: 'minecraft:air',
            expectedState: 'minecraft:stone', status: 'removal_pending' }] };
    fixture.world.set('10,64,20', fixture.block('stone'));
    fixture.world.set('10,68,20', fixture.block('stone'));
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const token = memory.beginOperation();
    assert.equal(await memory.update(token, saved), true);
    const selection = await memory.read();
    let asks = 0;
    let removals = 0;
    const result = await continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', requestConfirmation: () => { asks++; return true; }, loadSchematic: fixture.loadSchematic,
        Vec3Class: Vec3, removeTemporaryBlock: ({ position }) => {
            removals++;
            fixture.world.set(pointKey(position), fixture.block('air'));
        }, verifyTemporaryOwnership: () => true, settle: async () => {}, cleanup: async () => {},
        validateRecoveryContext: () => true,
        now: () => 0, yieldControl: async () => {} });
    assert.equal(selection.record.origin.y, 68);
    assert.equal(result.status, 'cleaned');
    assert.equal(asks, 0, 'cleanup-only recovery does not ask permission to remove recorded temporary state');
    assert.equal(removals, 1);
    assert.equal(fixture.world.get('10,64,20').name, 'air');
    assert.equal(fixture.world.get('10,68,20').name, 'stone', 'final blocks survive recovery');
    assert.equal((await memory.read()).record.temporaryBlocks[0].status, 'removed');
});

test('v2 execution resume cleans prior supports before continuing at the saved effective origin', async (t) => {
    const fixture = recoveryContinuationFixture();
    const saved = { ...fixture.record, schemaVersion: 2, origin: { x: 10, y: 68, z: 20 },
        baseOrigin: { x: 10, y: 64, z: 20 }, elevation: 4, operationId: 'recovery-execution', phase: 'execution',
        owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64),
        temporaryBlocks: [{ position: { x: 10, y: 64, z: 20 }, priorState: 'minecraft:air',
            expectedState: 'minecraft:stone', status: 'confirmed_placed' }] };
    const plan = reconstructSchematicGridMinimum(fixture.loaded.schematic, saved, fixture.loaded.registry);
    fixture.world.set(pointKey(plan.cells[0].position), fixture.block('stone'));
    fixture.world.set('10,64,20', fixture.block('stone'));
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const token = memory.beginOperation();
    assert.equal(await memory.update(token, saved), true);
    const placements = [];
    const removals = [];
    const result = await continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: fixture.loadSchematic, Vec3Class: Vec3,
        validateRecoveryContext: () => true, verifyTemporaryOwnership: () => true,
        removeTemporaryBlock: ({ position }) => {
            removals.push(pointKey(position));
            fixture.world.set(pointKey(position), fixture.block('air'));
        },
        validateContinuationSupport: () => true,
        placeCell: ({ cell, position }) => {
            placements.push({ index: cell.index, y: position.y });
            fixture.world.set(pointKey(position), fixture.block(cell.name));
        }, settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} });
    assert.equal(result.status, 'completed');
    assert.deepEqual(removals, ['10,64,20'], 'old supports are reconciled before resumed construction');
    assert.ok(placements.length > 0);
    assert.ok(placements.every(({ y }) => y === 68), 'resume retains the effective origin and never applies elevation again');
});

test('v2 recovery refuses stale world/dimension and retains changed or ambiguous entries', async (t) => {
    const scenarios = [
        ['stale dimension', async (f, saved, args) => {
            f.bot.game.dimension = 'the_nether';
            await assert.rejects(reconcileSchematicTemporaryBlocks(args), { code: 'SCHEMATIC_CLEANUP_IDENTITY' });
        }],
        ['stale world context', async (_f, _saved, args) => {
            await assert.rejects(reconcileSchematicTemporaryBlocks({ ...args, validateRecoveryContext: () => false }),
                { code: 'SCHEMATIC_CLEANUP_IDENTITY' });
        }],
        ['changed block', async (f, saved, args) => {
            f.world.set('0,64,0', f.block('chest'));
            await assert.rejects(reconcileSchematicTemporaryBlocks(args), (error) =>
                error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && error.message.includes('0,64,0'));
            assert.equal((await args.memory.read()).record.temporaryBlocks[0].status, saved.temporaryBlocks[0].status);
        }],
        ['placement-pending ambiguity', async (f, _saved, args) => {
            const pending = { ...args, record: validateSchematicOperationRecord({ ...args.record,
                temporaryBlocks: [{ ...args.record.temporaryBlocks[0], status: 'placement_pending' }] }) };
            assert.equal(await args.memory.update(args.memoryIdentity, pending.record), true);
            f.world.set('0,64,0', f.block('stone'));
            await assert.rejects(reconcileSchematicTemporaryBlocks(pending), (error) =>
                error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && /ambiguous/.test(error.message));
        }],
    ];
    for (const [label, run] of scenarios) {
        await t.test(label, async (t2) => {
            const fixture = executionFixture();
            configureRecoveryDimension(fixture.bot);
            fixture.world.set('0,64,0', fixture.block('stone'));
            const { memory, identity, record } = await persistedRecovery(t2, fixture);
            const args = { bot: fixture.bot, memory, memoryIdentity: identity, record, Vec3Class: Vec3,
                finalPlan: recoveryPlan(), removeTemporaryBlock: ({ position }) => {
                    fixture.world.set(pointKey(position), fixture.block('air'));
                }, verifyTemporaryOwnership: () => true, validateRecoveryContext: () => true };
            await run(fixture, record, args);
        });
    }
});

test('v2 recovery preserves anchors, final cells, dependencies, and unresolved diagnostics', async (t) => {
    const fixture = executionFixture();
    configureRecoveryDimension(fixture.bot);
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const token = memory.beginOperation();
    const entries = [
        temporaryBlock(0, { position: { x: 0, y: 63, z: 0 }, status: 'confirmed_placed' }),
        temporaryBlock(1, { position: { x: 1, y: 68, z: 0 }, status: 'confirmed_placed' }),
        temporaryBlock(2, { position: { x: 2, y: 64, z: 0 }, status: 'confirmed_placed' }),
    ];
    const saved = version2Record({ origin: { x: 0, y: 68, z: 0 }, baseOrigin: { x: 0, y: 64, z: 0 },
        temporaryBlocks: entries });
    assert.equal(await memory.update(token, saved), true);
    const identity = (await memory.read()).identity;
    for (const [key, name] of [['0,63,0', 'stone'], ['1,68,0', 'stone'], ['2,64,0', 'stone']]) {
        fixture.world.set(key, fixture.block(name));
    }
    fixture.bot.registry.blocksByName.sand = { name: 'sand', stateId: 5, gravity: true, boundingBox: 'block' };
    fixture.bot.registry.blocksByStateId[5] = fixture.bot.registry.blocksByName.sand;
    const removed = [];
    await assert.rejects(reconcileSchematicTemporaryBlocks({ bot: fixture.bot, memory, memoryIdentity: identity,
        record: saved, Vec3Class: Vec3, finalPlan: { origin: { x: 0, y: 64, z: 0 }, cells: [
            { position: { x: 1, y: 68, z: 0 }, name: 'stone', stateId: 1, properties: {} },
            { position: { x: 2, y: 65, z: 0 }, name: 'sand', stateId: 5, properties: {} },
        ] }, removeTemporaryBlock: ({ position }) => { removed.push(pointKey(position)); },
        verifyTemporaryOwnership: () => true, validateRecoveryContext: () => true }),
    (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' &&
        error.unresolved.length === 3 && /anchor/.test(error.message) && /final schematic/.test(error.message) && /dependent final/.test(error.message));
    assert.deepEqual(removed, [], 'anchor, final block, and support dependency are never deleted');
    const unresolved = (await memory.read()).record.temporaryBlocks;
    assert.deepEqual(unresolved.map(({ status }) => status), ['confirmed_placed', 'confirmed_placed', 'confirmed_placed']);
});

test('v2 recovery retains a temporary block that currently supports bot footing', async (t) => {
    const fixture = executionFixture();
    configureRecoveryDimension(fixture.bot);
    fixture.bot.entity.position = { x: 0.5, y: 65, z: 0.5 };
    fixture.world.set('0,64,0', fixture.block('stone'));
    const { memory, identity, record } = await persistedRecovery(t, fixture);
    let removals = 0;
    await assert.rejects(reconcileSchematicTemporaryBlocks({ bot: fixture.bot, memory, memoryIdentity: identity,
        record, Vec3Class: Vec3, finalPlan: recoveryPlan(), removeTemporaryBlock: () => { removals++; },
        verifyTemporaryOwnership: () => true, validateRecoveryContext: () => true }), (error) =>
        error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && /bot footing/.test(error.message));
    assert.equal(removals, 0);
    assert.equal((await memory.read()).record.temporaryBlocks[0].status, 'confirmed_placed');
});

test('v2 recovery reruns footing validation after access and retains its removal intent', async (t) => {
    const fixture = executionFixture();
    configureRecoveryDimension(fixture.bot);
    fixture.world.set('0,64,0', fixture.block('stone'));
    const { memory, identity, record } = await persistedRecovery(t, fixture);
    let removals = 0;
    await assert.rejects(reconcileSchematicTemporaryBlocks({ bot: fixture.bot, memory, memoryIdentity: identity,
        record, Vec3Class: Vec3, finalPlan: recoveryPlan(), removeTemporaryBlock: async ({ validateBeforeDig }) => {
            fixture.bot.entity.position = { x: 0.5, y: 65, z: 0.5 };
            await validateBeforeDig();
            removals++;
        }, verifyTemporaryOwnership: () => true, validateRecoveryContext: () => true }), (error) =>
        error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && /bot footing after cleanup approach/.test(error.message));
    assert.equal(removals, 0);
    assert.equal((await memory.read()).record.temporaryBlocks[0].status, 'removal_pending');
});

test('already-air removal is idempotent and a crash during teardown is recoverable', async (t) => {
    const fixture = executionFixture();
    configureRecoveryDimension(fixture.bot);
    const { memory, identity, record } = await persistedRecovery(t, fixture, {
        temporaryBlocks: [temporaryBlock(0, { position: { x: 0, y: 64, z: 0 }, status: 'removal_pending' })],
    });
    const common = { bot: fixture.bot, memory, memoryIdentity: identity, record, Vec3Class: Vec3,
        finalPlan: recoveryPlan(), verifyTemporaryOwnership: () => true, validateRecoveryContext: () => true };
    const first = await reconcileSchematicTemporaryBlocks({ ...common,
        removeTemporaryBlock: () => { throw new Error('must not remove already-air block'); } });
    assert.equal(first.status, 'cleaned');
    assert.equal((await memory.read()).record.temporaryBlocks[0].status, 'removed');

    const secondFixture = executionFixture();
    configureRecoveryDimension(secondFixture.bot);
    secondFixture.world.set('0,64,0', secondFixture.block('stone'));
    const second = await persistedRecovery(t, secondFixture, {
        temporaryBlocks: [temporaryBlock(0, { position: { x: 0, y: 64, z: 0 }, status: 'confirmed_placed' })],
    });
    const retryArgs = { bot: secondFixture.bot, memory: second.memory, memoryIdentity: second.identity,
        record: second.record, Vec3Class: Vec3, finalPlan: recoveryPlan(), verifyTemporaryOwnership: () => true,
        validateRecoveryContext: () => true };
    await assert.rejects(reconcileSchematicTemporaryBlocks({ ...retryArgs, removeTemporaryBlock: ({ position }) => {
        secondFixture.world.set(pointKey(position), secondFixture.block('air'));
        throw new Error('simulated crash after world removal');
    } }), /simulated crash/);
    assert.equal((await second.memory.read()).record.temporaryBlocks[0].status, 'removal_pending');
    const recovered = await reconcileSchematicTemporaryBlocks({ ...retryArgs,
        removeTemporaryBlock: () => { throw new Error('already-air retry must be a no-op'); } });
    assert.equal(recovered.status, 'cleaned');
    assert.equal((await second.memory.read()).record.temporaryBlocks[0].status, 'removed');
});

test('legacy continuation remains compatible and ordinary execution cannot overwrite an unresolved v2 journal', async (t) => {
    const f = recoveryContinuationFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const token = memory.beginOperation();
    assert.equal(await memory.update(token, record), true);
    const legacy = await memory.read();
    assert.equal(legacy.record.schemaVersion, 1);
    const current = executionFixture();
    const savedV2 = version2Record({ temporaryBlocks: [temporaryBlock(1, { status: 'confirmed_placed' })] });
    await assert.rejects(executeSchematic(current.bot, current.schematic, { config: {}, operationMemory: memory,
        operationRecord: savedV2, Vec3Class: Vec3, placeCell: () => {} }), { code: 'SCHEMATIC_RECOVERY_UNAVAILABLE' });
});

test('legacy journals retain 4 KiB decoding while version 2 persists up to the 64 KiB bound', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const identity = memory.beginOperation();
    assert.equal(await memory.update(identity, record), true);
    assert.deepEqual((await memory.read()).record, record);

    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(journal, `${JSON.stringify(record)}${' '.repeat(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES)}`);
    assert.equal((await memory.read()).record, null, 'legacy records cannot use the larger version 2 read allowance');

    const fullEntries = Array.from({ length: SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS }, (_, index) =>
        temporaryBlock(index, { position: { x: index, y: 64, z: 35 },
            priorState: 'p'.repeat(256), expectedState: 'e' }));
    let deltaRecord = version2Record({ temporaryBlocks: fullEntries });
    let delta = SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES - Buffer.byteLength(`${JSON.stringify(deltaRecord)}\n`);
    assert.ok(delta > 0 && delta <= fullEntries.length * 255);
    const expandedEntries = fullEntries.map((entry, index) => {
        const increment = Math.min(delta, 255);
        delta -= increment;
        return { ...entry, expectedState: `e${'x'.repeat(increment)}` };
    });
    deltaRecord = version2Record({ temporaryBlocks: expandedEntries });
    assert.equal(Buffer.byteLength(`${JSON.stringify(deltaRecord)}\n`), SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES);
    assert.equal(await memory.update(memory.beginOperation(), deltaRecord), true);
    const persisted = await fs.readFile(journal);
    assert.equal(persisted.length, SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES);
    assert.deepEqual((await memory.read()).record, validateSchematicOperationRecord(deltaRecord));
    const overLimit = { ...deltaRecord, operationId: `${deltaRecord.operationId}x` };
    assert.throws(() => validateSchematicOperationRecord(overLimit), { kind: 'corrupt' });
});

test('removed balanced operation records are rejected', () => {
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'balanced' }), { kind: 'corrupt' });
});

test('unsupported later-policy records and extra summary data are rejected', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    for (const mode of ['balanced', 'destructive', 'grading']) {
        assert.throws(() => validateSchematicOperationRecord({ ...record, mode }), { kind: 'corrupt' });
    }
    assert.throws(() => validateSchematicOperationRecord({ ...record, consent: true }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, journal: [] }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, contentFingerprint: 'unknown' }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, owner: undefined }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, worldIdentity: 'test.local:25565' }), { kind: 'corrupt' },
        'server addresses do not prove bot, connection, or world continuity');
    assert.doesNotThrow(() => validateSchematicOperationRecord({ ...record, worldIdentity: 'unavailable' }),
        'an explicitly unavailable identity remains detached but cannot authorize continuation');
    assert.throws(() => memory.update(memory.beginOperation(), {
        schemaVersion: 1, pack: 'p', name: 'n', release: '1.21.6', format: 'sponge',
        origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate',
    }), { kind: 'corrupt' }, 'new continuation records require complete persisted identity context');
    const identity = memory.beginOperation();
    assert.equal(await memory.update(identity, record), true);
    const persisted = JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8'));
    assert.equal(Object.hasOwn(persisted, 'completedWork'), false);
    assert.equal(Object.hasOwn(persisted, 'consent'), false);
    assert.equal(Object.hasOwn(persisted, 'journal'), false);
});

test('independent instances reread the latest shared record without reviving a stale generation', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const second = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const firstIdentity = first.beginOperation();
    assert.equal(await first.update(firstIdentity, record), true);
    assert.deepEqual((await first.read()).record, record);

    const latestRecord = { ...record, name: 'new-operation' };
    const latestIdentity = second.beginOperation();
    assert.equal(await second.update(latestIdentity, latestRecord), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);

    const latest = await first.read();
    assert.deepEqual(latest.record, latestRecord);
    assert.equal(latest.identity, latestIdentity);
    assert.equal(first.isCurrent(latest.identity), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8')), latestRecord);
});

test('a generation replaced during a journal read cannot select another generation record', async (t) => {
    const root = await temporaryRoot(t);
    const writer = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal(await writer.update(writer.beginOperation(), record), true);
    let started;
    let resume;
    const readStarted = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    let delayed = true;
    const filesystem = { ...fs, async lstat(target) {
        if (delayed && target === root) {
            delayed = false;
            started();
            await gate;
        }
        return fs.lstat(target);
    } };
    const reader = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const reading = reader.read();
    await readStarted;
    const latest = writer.beginOperation();
    const publishing = writer.update(latest, { ...record, name: 'new-operation' });
    resume();
    assert.equal((await reading).record, null);
    assert.equal(await publishing, true);
    assert.equal((await reader.read()).record.name, 'new-operation');
});

test('a journal replaced between validation and removal is restored instead of deleted', async (t) => {
    const root = await temporaryRoot(t);
    let startMove;
    let resumeMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) {
            startMove();
            await moveGate;
        }
        return fs.rename(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const latest = { ...record, name: 'new-operation' };
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeMove();
    await deletion;
    assert.deepEqual((await memory.read()).record, latest);
});

test('restoring a raced selection never overwrites a still newer published journal', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    let resumeMove;
    let startMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    let resumeRestore;
    let startRestore;
    const restoreStarted = new Promise((resolve) => { startRestore = resolve; });
    const restoreGate = new Promise((resolve) => { resumeRestore = resolve; });
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) { startMove(); await moveGate; }
        return fs.rename(from, to);
    }, async link(from, to) {
        startRestore();
        await restoreGate;
        return fs.link(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify({ ...record, name: 'replacement-b' }));
    await fs.rename(incoming, journal);
    resumeMove();
    await restoreStarted;
    const latest = { ...record, name: 'replacement-c' };
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeRestore();
    assert.equal(await deletion, false);
    assert.deepEqual((await memory.read()).record, latest);
});

test('each explicit read validates externally replaced or removed journal data', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    assert.equal(await memory.update(memory.beginOperation(), record), true);
    assert.deepEqual((await memory.read()).record, record);

    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(journal, JSON.stringify({ ...record, name: 'external-operation' }));
    assert.equal((await memory.read()).record.name, 'external-operation');
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    assert.equal((await memory.read()).record, null);
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1));
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    const outside = path.join(root, 'outside.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.symlink(outside, journal);
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings.map(({ code }) => code), [
        'SCHEMATIC_MEMORY_CORRUPT', 'SCHEMATIC_MEMORY_UNSAFE', 'SCHEMATIC_MEMORY_ABSENT',
    ]);
});

test('unsupported schema and malformed content disable memory with one deterministic warning', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_CORRUPT',
        message: 'Remembered schematic operation is invalid; continuation is unavailable.',
    }]);
});

test('oversized journal is rejected before an unbounded read', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1, 0x20));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('malformed UTF-8 and JSON are rejected as corrupt memory', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.from([0x7b, 0xff, 0x7d]));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('symlinked journal paths are rejected without following the link', async (t) => {
    const root = await temporaryRoot(t);
    const outside = path.join(root, 'outside.json');
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.mkdir(path.dirname(journal));
    await fs.symlink(outside, journal);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_UNSAFE');
    assert.equal(await fs.readFile(outside, 'utf8'), JSON.stringify(record));
});

test('stale updates and deletes cannot replace or remove a newer operation', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = memory.beginOperation();
    const staleUpdate = memory.update(stale, { ...record, name: 'old-operation' });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const latest = secondWriter.beginOperation();
    const latestUpdate = secondWriter.update(latest, { ...record, name: 'new-operation' });

    assert.equal(await staleUpdate, false);
    assert.equal(await latestUpdate, true);
    assert.equal(await memory.delete(stale), false);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'new-operation');
});

test('a generation claimed during atomic publication invalidates the in-flight stale write', async (t) => {
    const root = await temporaryRoot(t);
    let startRename;
    let allowRename;
    const renameStarted = new Promise((resolve) => { startRename = resolve; });
    const renameGate = new Promise((resolve) => { allowRename = resolve; });
    const delayedFilesystem = {
        ...fs,
        rename: async (from, to) => {
            startRename();
            await renameGate;
            await fs.rename(from, to);
        },
    };
    const firstWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem: delayedFilesystem });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = firstWriter.beginOperation();
    const staleWrite = firstWriter.update(stale, { ...record, name: 'stale-during-rename' });
    await renameStarted;
    const latest = secondWriter.beginOperation();
    allowRename();

    assert.equal(await staleWrite, false);
    assert.equal(await fs.stat(path.join(root, 'tmp', 'last_schematic_op.json')).then(() => true, () => false), false);
    assert.equal(await secondWriter.update(latest, { ...record, name: 'latest-operation' }), true);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'latest-operation');
});

test('write failures report deterministic memory-unavailable warnings', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const failingFilesystem = {
        ...fs,
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        rename: async () => { throw Object.assign(new Error('private OS detail'), { code: 'EIO' }); },
    };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn, filesystem: failingFilesystem });
    const identity = memory.beginOperation();

    assert.equal(await memory.update(identity, record), false);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_WRITE_FAILED',
        message: 'Remembered schematic operation could not be saved; memory is unavailable.',
    }]);
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
});

test('missing journal warns once while leaving ordinary operation writes available', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    const missing = await memory.read();
    assert.equal(missing.record, null);
    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_ABSENT');
    assert.equal(await memory.update(memory.beginOperation(), record), true);
});

test('owned execution stops before a later edit when its exact world state changes', async () => {
    const f = executionFixture({ names: ['stone', 'stone'] });
    const writes = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            writes.push(cell.index);
            f.world.set(pointKey(position), f.block(cell.name));
            if (cell.index === 0) f.world.set('1,64,0', f.block('chest'));
        } }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(writes, [0]);
});

test('owned execution stops on world identity change and never resumes automatically', async () => {
    const f = executionFixture({ names: ['stone', 'stone'] });
    const writes = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            writes.push(cell.index);
            f.world.set(pointKey(position), f.block(cell.name));
            if (cell.index === 0) f.bot.world = {};
        } }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(writes, [0]);
});

test('clearing obtains fresh per-operation consent and exact-state revalidation after consent', async () => {
    const f = executionFixture({ names: ['stone'], mode: 'clearing' });
    f.world.set('0,64,0', f.block('poppy'));
    let digs = 0;
    let placements = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'clearing', radius: 0, threshold: 2 },
        requestClearConsent: () => { f.world.set('0,64,0', f.block('chest')); return true; },
        digObstruction: () => { digs++; }, placeCell: () => { placements++; } }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.equal(digs, 0);
    assert.equal(placements, 0);
});

test('clearing vegetation from an authored-air cell does not place a replacement', async () => {
    const f = executionFixture({ names: ['air', 'stone'], mode: 'clearing' });
    f.world.set('0,64,0', f.block('poppy'));
    f.world.set('1,63,0', f.block('stone'));
    f.world.set('1,64,0', f.block('stone'));
    let digs = 0;
    let placements = 0;
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'clearing', radius: 0, threshold: 2 },
        requestClearConsent: () => true,
        digObstruction: ({ position }) => { digs++; f.world.set(pointKey(position), f.block('air')); },
        placeCell: () => { placements++; } });
    assert.equal(result.status, 'completed');
    assert.equal(digs, 1);
    assert.equal(placements, 0);
});

test('overlapping executions cannot authorize one another', async () => {
    const f = executionFixture();
    let release;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const first = executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: async ({ cell, position }) => { started(); await gate; f.world.set(pointKey(position), f.block(cell.name)); } });
    await startedPromise;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        cleanup: () => {}, placementOptions: { mode: 'delicate' }, placeCell: () => {} }),
    { code: 'SCHEMATIC_OPERATION_BUSY' });
    release();
    await assert.rejects(first, { code: 'SCHEMATIC_CLEAR_CANCELLED' });
});
}

// Migrated from ownership.test.mjs; block scope preserves that module's fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;

async function temporaryRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-ownership-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function executionFixture({ names = ['stone'] } = {}) {
    const allNames = [...new Set(['air', 'stone', 'dirt', 'poppy', 'chest', 'fire', 'lava', ...names])];
    const definitions = Object.fromEntries(allNames.map((name, stateId) => [name, {
        name, id: stateId, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
        blocksArray: Object.values(definitions) };
    const block = (name) => ({ ...definitions[name], properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { return world.get(pointKey(position)) ?? block('air'); },
        pathfinder: { setGoal() {} }, stopDigging() {} });
    world.set('0,63,0', block('stone'));
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 },
        size: { x: names.length, y: 1, z: 1 }, cells: names.map((name, index) => ({ index,
            position: { x: index, y: 64, z: 0 }, name, stateId: definitions[name].stateId, properties: {} })) };
    return { bot, world, schematic, block, Vec3Class: Vec3 };
}

function elevatedExecutionFixture({ inventory = 2, flying = false } = {}) {
    const fixture = executionFixture();
    const cobblestone = { name: 'cobblestone', stateId: 20, defaultState: 20, states: [],
        material: 'mineable/pickaxe', boundingBox: 'block', diggable: true };
    const items = [];
    items[40] = { id: 40, name: 'cobblestone' };
    Object.assign(fixture.bot.registry.blocksByName, { cobblestone });
    fixture.bot.registry.blocksByStateId[20] = cobblestone;
    fixture.bot.registry.items = items;
    fixture.bot.registry.itemsByName = { cobblestone: items[40] };
    fixture.bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
    fixture.bot.game.minY = -64;
    fixture.bot.game.height = 384;
    fixture.bot.inventory = { items: () => inventory > 0 ? [{ type: 40, count: inventory }] : [] };
    fixture.block = (name) => {
        const definition = fixture.bot.registry.blocksByName[name] ?? { name, stateId: 0, diggable: true, boundingBox: 'block' };
        return { ...definition, properties: {}, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
    };
    fixture.world.set('0,63,0', fixture.block('stone'));
    if (flying) fixture.bot.entity.isFlying = true;
    return fixture;
}

const testOperationRecord = (name = 'elevated-house') => ({ schemaVersion: 1, pack: 'local', name,
    release: '1.21.6', format: 'sponge-v2', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate',
    owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64) });

function continuationFixture() {
    const definitions = {};
    for (const [stateId, name] of ['air', 'stone', 'dirt'].entries()) {
        definitions[name] = { name, stateId, schematicStates: [{ stateId, properties: {} }] };
    }
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const block = (name) => ({ name, stateId: definitions[name].stateId, diggable: true,
        boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) });
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false, pathfinder: { setGoal() {} },
        stopDigging() {}, blockAt: (position) => world.get(pointKey(position)) ?? block('air') });
    const schematic = { version: '1.21.6', size: { x: 2, y: 1, z: 2 }, offset: { x: 5, y: 0, z: -3 },
        anchor: { x: 1, y: 0, z: 0 }, cells: ['stone', 'air', 'stone', 'stone'].map((name) => ({
            name, stateId: definitions[name].stateId, properties: {},
        })) };
    const record = Object.freeze({ schemaVersion: 1, pack: 'local', name: 'test', release: '1.21.6',
        format: 'sponge', origin: Object.freeze({ x: 10, y: 64, z: 20 }), orientation: 'north', mode: 'delicate' });
    const loaded = { schematic, registry: createActiveRegistryAdapter(bot), sourceIdentity: 'reloaded-source' };
    return { bot, world, block, record, loaded, loadSchematic: () => loaded };
}

function equipContinuationAccessMaterial(fixture) {
    const cobblestone = { name: 'cobblestone', stateId: 20, defaultState: 20, boundingBox: 'block', diggable: true };
    fixture.bot.registry.blocksByName.cobblestone = cobblestone;
    fixture.bot.registry.blocksByStateId[20] = cobblestone;
    const item = { id: 40, name: 'cobblestone' };
    fixture.bot.registry.items = [];
    fixture.bot.registry.items[40] = item;
    fixture.bot.registry.itemsByName = { cobblestone: item };
    fixture.block = (name) => {
        const definition = fixture.bot.registry.blocksByName[name];
        return { ...definition, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
            getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
    };
    fixture.bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
    fixture.bot.game.minY = -64;
    fixture.bot.game.height = 384;
    fixture.bot.inventory = { items: () => [{ type: 40, count: 8 }] };
    return cobblestone;
}

function continuationIdentityRecord(fixture) {
    return { ...fixture.record, owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld',
        contentFingerprint: 'b'.repeat(64) };
}

async function seedOperationMemory(memory, record) {
    const identity = memory.beginOperation();
    assert.equal(await memory.update(identity, record), true);
    return identity;
}

test('eligible continuation journals newly placed access under its live operation and cleans it', async (t) => {
    const fixture = continuationFixture();
    const accessMaterial = equipContinuationAccessMaterial(fixture);
    fixture.world.set('10,63,20', fixture.block('stone'));
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const sourceRecord = continuationIdentityRecord(fixture);
    await seedOperationMemory(memory, sourceRecord);
    const newlyOwned = new Set();
    let accessPlaced = false;
    const result = await continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: () => fixture.loaded, Vec3Class: Vec3,
        validateContinuationSupport: () => true,
        ensureAccess: async ({ placeTemporaryBlock }) => {
            if (!accessPlaced) {
                const position = { x: 9, y: 63, z: 20 };
                await placeTemporaryBlock({ position, expectedState: 'minecraft:cobblestone' });
                accessPlaced = true;
            }
            return true;
        },
        placeCell: ({ cell, position, temporary }) => {
            fixture.world.set(pointKey(position), fixture.block(cell.name));
            if (temporary) newlyOwned.add(pointKey(position));
        },
        removeTemporaryBlock: ({ position }) => fixture.world.set(pointKey(position), fixture.block('air')),
        verifyTemporaryOwnership: ({ entry, recovery }) => recovery !== true && newlyOwned.has(pointKey(entry.position)),
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} });

    assert.equal(result.status, 'completed');
    const saved = await memory.read();
    assert.equal(saved.record.schemaVersion, 2);
    assert.equal(saved.record.phase, 'cleanup');
    assert.equal(saved.record.temporaryBlocks.length, 1);
    assert.equal(saved.record.temporaryBlocks[0].status, 'removed');
    assert.equal(saved.record.temporaryBlocks[0].expectedState, `minecraft:${accessMaterial.name}`);
    assert.equal(memory.isCurrent(saved.identity), true, 'the continuation still owns its durable operation journal');
    assert.equal(fixture.world.get('9,63,20').name, 'air', 'new continuation access is cleaned after final placement');
});

test('continuation preserves a same-material temporary-block replacement after a tracked update', async (t) => {
    const fixture = continuationFixture();
    equipContinuationAccessMaterial(fixture);
    fixture.world.set('10,63,20', fixture.block('stone'));
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    await seedOperationMemory(memory, continuationIdentityRecord(fixture));
    const newlyOwned = new Set();
    let accessPlaced = false;
    let removals = 0;

    await assert.rejects(continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: () => fixture.loaded, Vec3Class: Vec3,
        validateContinuationSupport: () => true,
        ensureAccess: async ({ placeTemporaryBlock }) => {
            if (accessPlaced) return true;
            const position = { x: 9, y: 63, z: 20 };
            await placeTemporaryBlock({ position, expectedState: 'minecraft:cobblestone' });
            accessPlaced = true;
            const oldBlock = { ...fixture.block('cobblestone'), position };
            const replacement = { ...fixture.block('cobblestone'), position: { ...position } };
            fixture.world.set(pointKey(position), replacement);
            fixture.bot.emit('blockUpdate', oldBlock, replacement);
            return true;
        },
        placeCell: ({ bot, cell, position, temporary }) => {
            fixture.world.set(pointKey(position), fixture.block(cell.name));
            if (temporary) newlyOwned.add(pointKey(position));
        },
        removeTemporaryBlock: ({ position }) => {
            removals++;
            fixture.world.set(pointKey(position), fixture.block('air'));
        },
        verifyTemporaryOwnership: ({ entry, recovery }) => recovery !== true && newlyOwned.has(pointKey(entry.position)),
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} }),
    (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && /ownership is unverified/.test(error.message));

    const saved = await memory.read();
    assert.equal(removals, 0, 'same-material replacement is never sent to temporary cleanup');
    assert.equal(fixture.world.get('9,63,20').name, 'cobblestone', 'replacement remains untouched');
    assert.equal(saved.record.phase, 'cleanup');
    assert.equal(saved.record.temporaryBlocks[0].status, 'confirmed_placed', 'unresolved journal entry remains available');
});

test('restored continuation access with no process-local ownership proof is preserved and refused', async (t) => {
    const fixture = continuationFixture();
    equipContinuationAccessMaterial(fixture);
    fixture.world.set('10,63,20', fixture.block('stone'));
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const record = { ...continuationIdentityRecord(fixture), schemaVersion: 2,
        baseOrigin: { ...fixture.record.origin }, elevation: 0, operationId: 'restored-operation', phase: 'execution',
        temporaryBlocks: [{ position: { x: 9, y: 63, z: 20 }, priorState: 'minecraft:air',
            expectedState: 'minecraft:cobblestone', status: 'confirmed_placed' }] };
    const identity = await seedOperationMemory(memory, record);
    fixture.world.set('9,63,20', fixture.block('cobblestone'));
    let placements = 0;
    let removals = 0;

    await assert.rejects(continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'allow', loadSchematic: () => fixture.loaded, Vec3Class: Vec3,
        validateRecoveryContext: () => true, validateContinuationSupport: () => true,
        placeCell: () => { placements++; }, removeTemporaryBlock: () => { removals++; },
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} }),
    (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' && /ownership is unverified/.test(error.message));

    assert.equal(placements, 0, 'continuation does not resume placement while restored access ownership is unresolved');
    assert.equal(removals, 0, 'restored state equality alone cannot authorize cleanup');
    assert.equal(fixture.world.get('9,63,20').name, 'cobblestone');
    assert.equal(memory.isCurrent(identity), true, 'the unresolved restored journal remains owned and available for review');
    assert.equal((await memory.read()).record.temporaryBlocks[0].status, 'confirmed_placed');
});

test('production continuation preserves a same-material temporary replacement after blockUpdate', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-continuation-replacement-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    const bytes = (...parts) => Buffer.concat(parts);
    const byteValue = (value) => Buffer.from([value & 0xff]);
    const shortValue = (value) => { const data = Buffer.alloc(2); data.writeInt16BE(value); return data; };
    const intValue = (value) => { const data = Buffer.alloc(4); data.writeInt32BE(value); return data; };
    const nbtString = (value) => { const data = Buffer.from(value); const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length); return bytes(length, data); };
    const tag = (type, name, payload) => bytes(byteValue(type), nbtString(name), payload);
    const compound = (name, children) => tag(10, name, bytes(...children, byteValue(0)));
    await fs.writeFile(path.join(asset, '1.21.6.schem'), compound('', [tag(3, 'Version', intValue(2)),
        tag(3, 'DataVersion', intValue(1234)), tag(2, 'Width', shortValue(1)), tag(2, 'Height', shortValue(1)),
        tag(2, 'Length', shortValue(1)), tag(3, 'PaletteMax', intValue(1)),
        compound('Palette', [tag(3, 'minecraft:stone', intValue(0))]),
        tag(7, 'BlockData', bytes(intValue(1), byteValue(0)))]));

    const definitions = Object.fromEntries(['air', 'stone', 'cobblestone'].map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: name !== 'air', boundingBox: name === 'air' ? 'empty' : 'block',
        gravity: false, falling: false, tags: [],
    }]));
    const stoneItem = { id: 1, name: 'stone' };
    const cobblestoneItem = { id: 40, name: 'cobblestone' };
    const inventoryStacks = [{ type: 1, name: 'stone', count: 8 }, { type: 40, name: 'cobblestone', count: 8 }];
    const world = new Map();
    for (let y = 0; y <= 63; y++) {
        world.set(`1,${y},0`, 'stone');
        world.set(`2,${y},0`, 'stone');
    }
    const runtimeBlock = (name, position) => ({ ...definitions[name], position: { ...position },
        getProperties: () => ({}), entity: null, blockEntity: null, nbt: null });
    const bot = new EventEmitter();
    let continuationActive = false;
    let replacementScheduled = false;
    let removals = 0;
    const positionKey = (position) => `${position.x},${position.y},${position.z}`;
    Object.assign(bot, { version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
        itemsByName: { stone: stoneItem, cobblestone: cobblestoneItem }, items: { 1: stoneItem, 40: cobblestoneItem },
        dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } } },
    world: {}, game: { dimension: 'overworld', gameMode: 'creative', minY: 0, height: 128 },
    _client: new EventEmitter(), entity: { position: { x: 2.5, y: 64, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
    interrupt_code: false, health: 20, pathfinder: { setGoal() {} },
    inventory: { items: () => inventoryStacks, findInventoryItem(name) {
        // Simulate support disappearing after continuation validation but before reference selection.
        if (continuationActive && name === 'stone') world.set('0,63,0', 'air');
        return inventoryStacks.find((item) => item.name === name);
    } },
    blockAt(position) { const name = world.get(positionKey(position)) ?? 'air'; return runtimeBlock(name, position); },
    equip(item) { bot.equippedName = item.name; }, lookAt: async () => {}, stopDigging() {}, chat() {},
    placeBlock(support, face) {
        const position = { x: support.position.x + face.x, y: support.position.y + face.y, z: support.position.z + face.z };
        world.set(positionKey(position), bot.equippedName);
        if (continuationActive && positionKey(position) === '1,64,0' && !replacementScheduled) {
            replacementScheduled = true;
            setImmediate(() => {
                const oldBlock = runtimeBlock('cobblestone', position);
                const replacement = runtimeBlock('cobblestone', position);
                world.set(positionKey(position), 'cobblestone');
                bot.emit('blockUpdate', oldBlock, replacement);
            });
        }
    },
    dig(block) { removals++; world.set(positionKey(block.position), 'air'); },
    });
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = { name: 'Andy', bot, _schematicCommandSource: 'Builder', schematicOperationMemory: memory,
        requestSchematicContinuationConsent: () => true,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };
    const build = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'delicate', x: 0, y: 64, z: 0 });
    assert.equal(build.error, undefined);
    assert.match(await executeCommand(agent, build), /completed/);
    assert.equal(world.get('0,64,0'), 'stone', 'the production build seeds a current, source-bound operation record');
    assert.equal(world.get('1,64,0'), 'air', 'the build cleanup removes its temporary ground-connected anchor');
    removals = 0;

    const completed = await memory.read();
    assert.equal(completed.record.phase, 'cleanup');
    assert.ok(completed.record.temporaryBlocks.every((entry) => entry.status === 'removed'));
    assert.equal(await memory.update(memory.beginOperation(), { ...completed.record, phase: 'execution' }), true);
    world.set('0,64,0', 'air');
    world.set('0,63,0', 'stone');
    continuationActive = true;
    const continuation = await executeCommand(agent, buildCommand('!continueSchematic', {}));
    assert.match(continuation, /Schematic continuation failed:.*cleanup remains unresolved/);
    assert.equal(replacementScheduled, true, 'the continuation observed a later same-material block update');
    assert.equal(removals, 0, 'production continuation never digs the replaced temporary block');
    assert.equal(world.get('1,64,0'), 'cobblestone', 'the same-material replacement remains untouched');
    const saved = await memory.read();
    assert.equal(saved.record.phase, 'cleanup');
    assert.equal(saved.record.temporaryBlocks[0].status, 'confirmed_placed', 'the unresolved journal entry is retained');
});

test('elevated execution journals, confirms bottom-to-top pillar placement, builds connected work, and cleans top-to-bottom', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const edits = [];
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord(),
        placeCell: ({ cell, position, temporary }) => {
            edits.push(`place:${position.y}:${temporary ? 'temporary' : 'schematic'}`);
            f.world.set(pointKey(position), f.block(cell.name));
        },
        removeTemporaryBlock: ({ position }) => {
            edits.push(`remove:${position.y}`);
            f.world.set(pointKey(position), f.block('air'));
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(edits, ['place:64:temporary', 'place:65:temporary', 'place:66:schematic', 'remove:65', 'remove:64']);
    const saved = (await memory.read()).record;
    assert.equal(saved.schemaVersion, 2);
    assert.equal(saved.phase, 'cleanup');
    assert.deepEqual(saved.temporaryBlocks.map(({ status }) => status), ['removed', 'removed']);
    assert.equal(f.world.get('0,63,0').name, 'stone', 'the ground anchor is never removed');
    assert.equal(f.world.get('0,66,0').name, 'stone', 'final schematic blocks survive temporary cleanup');
});

test('temporary cleanup rechecks footing, dependencies, lifecycle, and ownership after approach', async (t) => {
    const scenarios = [
        ['footing', (f) => { f.bot.entity.position = { x: 0.5, y: 66, z: 0.5 }; }, 'SCHEMATIC_CLEANUP_UNRESOLVED',
            /bot footing after cleanup approach/],
        ['dependent final block', (f) => { f.bot.registry.blocksByStateId[1].gravity = true; },
            'SCHEMATIC_CLEANUP_UNRESOLVED', /dependent final block after cleanup approach/],
        ['lifecycle', (f) => { f.bot.game.dimension = 'the_nether'; }, 'SCHEMATIC_CLEAR_CANCELLED', /world identity changed/],
        ['ownership', (_f, state) => { state.moved = true; }, 'SCHEMATIC_CLEANUP_UNRESOLVED', /ownership or prior state is unsafe/],
    ];
    for (const [label, mutateAfterApproach, code, message] of scenarios) {
        await t.test(label, async (t2) => {
            const f = elevatedExecutionFixture();
            const root = await temporaryRoot(t2);
            const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            const state = { moved: false, removals: 0 };
            await assert.rejects(executeSchematic(f.bot, f.schematic, {
                Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
                operationRecord: testOperationRecord(`post-approach-${label}`),
                placeCell: ({ cell, position }) => { f.world.set(pointKey(position), f.block(cell.name)); },
                removeTemporaryBlock: async ({ position, validateBeforeDig }) => {
                    mutateAfterApproach(f, state);
                    await validateBeforeDig();
                    state.removals++;
                    f.world.set(pointKey(position), f.block('air'));
                },
                verifyTemporaryOwnership: () => label !== 'ownership' || !state.moved,
            }), (error) => error.code === code && message.test(error.message));
            assert.equal(state.removals, 0, 'unsafe post-approach state must stop before the dig');
            const saved = (await memory.read()).record;
            const pending = saved.temporaryBlocks.find((entry) => entry.position.y === 65);
            assert.equal(pending.status, 'removal_pending', 'unsafe cleanup retains its write-ahead journal record');
            assert.equal(saved.temporaryBlocks.find((entry) => entry.position.y === 64).status, 'confirmed_placed');
        });
    }
});

test('preflight rejects lost capability, inventory contention, and a changed shaft before any edit', async (t) => {
    const scenarios = [
        ['capability loss', (f) => {
            f.bot.entity.isFlying = true;
            let reads = 0;
            const original = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                const result = original(position);
                if (++reads > 1) f.bot.entity.isFlying = false;
                return result;
            };
        }, 'SCHEMATIC_SITE_UNSAFE'],
        ['inventory contention', (f) => {
            let snapshots = 0;
            f.bot.inventory.items = () => [{ type: 40, count: ++snapshots === 1 ? 2 : 0 }];
        }, 'SCHEMATIC_INVENTORY_CHANGED'],
        ['shaft change', (f) => {
            let reads = 0;
            const original = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                if (pointKey(position) === '0,64,0' && ++reads > 1) return f.block('chest');
                return original(position);
            };
        }, 'SCHEMATIC_SITE_CHANGED'],
    ];
    for (const [label, mutate, code] of scenarios) {
        await t.test(label, async (t2) => {
            const f = elevatedExecutionFixture();
            await mutate(f);
            const root = await temporaryRoot(t2);
            const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            let edits = 0;
            await assert.rejects(executeSchematic(f.bot, f.schematic, {
                Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
                operationRecord: testOperationRecord(), placeCell: () => { edits++; },
                removeTemporaryBlock: () => { edits++; },
            }), { code });
            assert.equal(edits, 0, 'failed preflight must not mutate the world');
        });
    }
});

test('mid-air support-only bypass creates no pillar; capability loss pauses before unsupported edits', async (t) => {
    const airborne = elevatedExecutionFixture({ inventory: 0, flying: true });
    const airborneEdits = [];
    const success = await executeSchematic(airborne.bot, airborne.schematic, {
        Vec3Class: airborne.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 },
        placeCell: ({ position }) => { airborneEdits.push(position.y); airborne.world.set(pointKey(position), airborne.block('stone')); },
    });
    assert.equal(success.status, 'completed');
    assert.deepEqual(airborneEdits, [66]);

    const lost = elevatedExecutionFixture({ inventory: 0, flying: true });
    let observed = 0;
    const original = lost.bot.blockAt.bind(lost.bot);
    lost.bot.blockAt = (position) => {
        const block = original(position);
        if (++observed > 1) lost.bot.entity.isFlying = false;
        return block;
    };
    let edits = 0;
    await assert.rejects(executeSchematic(lost.bot, lost.schematic, {
        Vec3Class: lost.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, placeCell: () => { edits++; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(edits, 0);
});

test('a capability lost after an anchorless preview is not reused by later execution', async () => {
    const f = elevatedExecutionFixture({ inventory: 0, flying: true });
    const preview = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'delicate', elevation: 2, Vec3Class: f.Vec3Class,
    });
    assert.equal(preview.site.capabilities.canPlaceMidAir, true);
    assert.equal(preview.site.pillar, undefined, 'the authoritative flight observation avoids temporary support during preview');

    f.bot.entity.isFlying = false;
    let edits = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 },
        placeCell: () => { edits++; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(edits, 0, 'later execution applies grounded-survival requirements instead of trusting the preview');
});

test('partial pillar placement cleans confirmed entries and retains an unconfirmed write-ahead entry', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    let removals = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord(),
        placeCell: ({ cell, position, temporary }) => {
            if (temporary && position.y === 65) throw new Error('simulated movement/placement failure');
            f.world.set(pointKey(position), f.block(cell.name));
        },
        removeTemporaryBlock: ({ position }) => { removals++; f.world.set(pointKey(position), f.block('air')); },
        verifyTemporaryOwnership: () => true,
    }));
    const saved = (await memory.read()).record;
    assert.deepEqual(saved.temporaryBlocks.map(({ status }) => status), ['removed', 'placement_pending']);
    assert.equal(removals, 1);
    assert.equal(f.world.get('0,64,0').name, 'air');
    assert.equal(f.world.get('0,65,0')?.name ?? 'air', 'air');
});

test('cancel and interrupt still run bounded cleanup without deleting an ambiguous pending placement', async (t) => {
    await t.test('cancellation retains the unconfirmed intent and removes previously confirmed support', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const removals = [];
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord('cancel-recovery'),
            placeCell: ({ cell, position, temporary }) => {
                if (temporary && position.y === 65) {
                    cancelSchematicExecution(f.bot, 'test-cancel');
                    return;
                }
                f.world.set(pointKey(position), f.block(cell.name));
            },
            removeTemporaryBlock: ({ position }) => {
                removals.push(position.y);
                f.world.set(pointKey(position), f.block('air'));
            },
            verifyTemporaryOwnership: () => true,
        }), (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' ||
            error.errors?.some((nested) => nested.code === 'SCHEMATIC_CLEANUP_UNRESOLVED'));
        assert.deepEqual(removals, [64]);
        assert.deepEqual((await memory.read()).record.temporaryBlocks.map(({ status }) => status),
            ['removed', 'placement_pending']);
    });

    await t.test('interrupt after pillar confirmation does not block cleanup', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const removals = [];
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord('interrupt-recovery'),
            placeCell: ({ bot, cell, position, temporary }) => {
                if (!temporary) {
                    bot.interrupt_code = true;
                    return;
                }
                f.world.set(pointKey(position), f.block(cell.name));
            },
            removeTemporaryBlock: ({ position }) => {
                removals.push(position.y);
                f.world.set(pointKey(position), f.block('air'));
            },
            verifyTemporaryOwnership: () => true,
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.deepEqual(removals, [65, 64]);
        assert.deepEqual((await memory.read()).record.temporaryBlocks.map(({ status }) => status), ['removed', 'removed']);
    });
});

test('reach pathfinding is no-dig/no-auto-place, uses confirmed footing, and restores the previous goal and movements', async () => {
    const originalGetNeighbors = pathfinderPlugin.Movements.prototype.getNeighbors;
    pathfinderPlugin.Movements.prototype.getNeighbors = () => [
        { x: 0, y: 68, z: 0 }, { x: 1, y: 68, z: 0 }, { x: 3, y: 68, z: 0 },
    ];
    test.after(() => { pathfinderPlugin.Movements.prototype.getNeighbors = originalGetNeighbors; });
    const reviewedSpatialPolicy = { bounds: { min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 3, y: 90, z: 3 } },
        footprint: [
            { name: 'stone', position: { x: 1, y: 68, z: 0 } },
            { name: 'stone', position: { x: 0, y: 70, z: 0 } },
            { name: 'stone', position: { x: 0, y: 80, z: 0 } },
        ] };
    const f = executionFixture();
    f.bot.registry = minecraftData('1.21.6');
    f.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    f.world.set('0,67,0', f.block('stone'));
    f.world.set('0,77,0', f.block('stone'));
    const priorMovements = { marker: 'existing-movements' };
    const priorGoal = { marker: 'existing-goal' };
    const goals = [];
    let moves = 0;
    let activeMovements = priorMovements;
    f.bot.pathfinder = {
        movements: priorMovements, goal: priorGoal,
        setMovements(value) { activeMovements = value; this.movements = value; },
        setGoal(value) { goals.push(value); this.goal = value; },
        goto(goal) {
            assert.ok(goal);
            assert.equal(activeMovements.canDig, false);
            assert.equal(activeMovements.allow1by1towers, false);
            assert.deepEqual(activeMovements.scafoldingBlocks, [], 'navigation cannot auto-place support blocks');
            assert.deepEqual(activeMovements.getNeighbors({ x: 0, y: 68, z: 1 }), [{ x: 0, y: 68, z: 0 }],
                'navigation excludes occupied schematic cells and cells outside the reviewed access envelope');
            f.bot.entity.position = { x: 0.5, y: ++moves === 1 ? 68 : 78, z: 0.5 };
        },
    };
    const access = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: Vec3 });
    assert.equal(await access({ position: { x: 0, y: 70, z: 0 }, reviewedSpatialPolicy }), true);
    assert.strictEqual(activeMovements, priorMovements);
    assert.strictEqual(f.bot.pathfinder.goal, priorGoal);
    assert.equal(goals[0], null);
    assert.strictEqual(goals[1], priorGoal);
    assert.equal(await access({ position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy }), true);
    assert.equal(moves, 2, 'a later distant action gets a separate pathfinding attempt');
    assert.strictEqual(activeMovements, priorMovements);
    assert.deepEqual(goals, [null, priorGoal, null, priorGoal]);

    const unsafe = executionFixture();
    unsafe.bot.registry = minecraftData('1.21.6');
    unsafe.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    unsafe.world.set('0,67,0', unsafe.block('lava'));
    unsafe.bot.pathfinder = {
        movements: priorMovements, setMovements(value) { activeMovements = value; }, setGoal() {},
        goto() { unsafe.bot.entity.position = { x: 0.5, y: 68, z: 0.5 }; },
    };
    await assert.rejects(createSchematicReachAccessAdapter({ bot: unsafe.bot, Vec3Class: Vec3 })({
        position: { x: 0, y: 70, z: 0 }, reviewedSpatialPolicy,
    }), /without confirmed solid footing/);
});

test('executor checks cancellation immediately after access and never edits the target', async () => {
    const f = executionFixture();
    let placements = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate' },
        ensureAccess: () => { cancelSchematicExecution(f.bot, 'reach-test-cancel'); return true; },
        placeCell: () => { placements++; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(placements, 0);
});

test('executor access timeout drains creative flight before cleanup or ownership release', async () => {
    const f = executionFixture();
    f.bot.entity = { position: { x: 0.5, y: 64, z: 10.5 }, eyeHeight: 1.62, isFlying: true };
    f.bot.game.gameMode = 'creative';
    let settleFlight;
    let signalFlightStarted;
    const flightStarted = new Promise((resolve) => { signalFlightStarted = resolve; });
    let stopped = false;
    let cleanupCalls = 0;
    f.bot.creative = {
        flyTo() {
            signalFlightStarted();
            return new Promise((resolve) => { settleFlight = resolve; });
        },
        stopFlying() { stopped = true; },
    };
    const reachAccess = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: f.Vec3Class });
    const reviewedSpatialPolicy = { bounds: { min: { x: -3, y: 60, z: -2 }, maxExclusive: { x: 4, y: 80, z: 13 } },
        footprint: f.schematic.cells.map(({ name, position }) => ({ name, position })) };
    const execution = executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, accessTimeoutMs: 20,
        placementOptions: { mode: 'delicate' },
        ensureAccess: (access) => reachAccess({ ...access, timeoutMs: 1_000, reviewedSpatialPolicy }),
        placeCell: () => assert.fail('placement must not begin after access timeout'),
        cleanup: () => { cleanupCalls++; },
    });
    await flightStarted;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(stopped, true, 'executor timeout must signal the movement adapter to stop flight');
    assert.equal(cleanupCalls, 0, 'cleanup must wait while the flight promise is unsettled');
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, placementOptions: { mode: 'delicate' },
        placeCell: () => {}, cleanup: () => {},
    }), { code: 'SCHEMATIC_OPERATION_BUSY' }, 'the timed-out operation retains ownership while flight drains');

    f.bot.entity.position = { x: 0.5, y: 64, z: 10.5 };
    settleFlight();
    await assert.rejects(execution, { code: 'SCHEMATIC_ACCESS_FAILED' });
    assert.equal(cleanupCalls, 1, 'cleanup starts only after the creative flight promise settles');
});

test('access hooks are bounded and route temporary scaffolding through the shared journal and cleanup', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const timeline = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory, operationRecord: testOperationRecord('access'),
        placeCell: ({ cell, position, temporary }) => {
            timeline.push(`place:${temporary ? 'temporary' : 'schematic'}`);
            f.world.set(pointKey(position), f.block(cell.name));
        },
        ensureAccess: async ({ placeTemporaryBlock, temporaryBlockLimit }) => {
            assert.equal(temporaryBlockLimit, 126, 'pillar reservations share the global temporary-block bound');
            await placeTemporaryBlock({ position: { x: 1, y: 64, z: 0 }, expectedState: 'cobblestone' });
            return false;
        },
        removeTemporaryBlock: ({ position }) => {
            timeline.push(`remove:${position.y}:${position.x}`);
            f.world.set(pointKey(position), f.block('air'));
        },
        verifyTemporaryOwnership: () => true,
    }), { code: 'SCHEMATIC_ACCESS_FAILED' });
    assert.deepEqual(timeline, ['place:temporary', 'place:temporary', 'place:temporary', 'remove:65:0', 'remove:64:1', 'remove:64:0']);
    const saved = (await memory.read()).record;
    assert.equal(saved.schemaVersion, 2);
    assert.equal(saved.temporaryBlocks[0].status, 'removed');
});

test('elevated pillars and later access scaffolding consume one shared disposable inventory budget', async (t) => {
    const f = elevatedExecutionFixture({ inventory: 2 });
    let available = 2;
    f.bot.inventory.items = () => available > 0 ? [{ type: 40, count: available }] : [];
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const placements = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord('shared-access-inventory'),
        placeCell: ({ cell, position, temporary }) => {
            placements.push({ position, temporary });
            if (temporary) available--;
            f.world.set(pointKey(position), f.block(cell.name));
        },
        ensureAccess: async ({ placeTemporaryBlock }) => {
            await placeTemporaryBlock({ position: { x: 1, y: 64, z: 0 }, expectedState: 'cobblestone' });
            return true;
        },
        removeTemporaryBlock: ({ position }) => f.world.set(pointKey(position), f.block('air')),
        verifyTemporaryOwnership: () => true,
    }), { code: 'SCHEMATIC_INVENTORY_CHANGED' });
    assert.equal(placements.filter(({ temporary }) => temporary).length, 2, 'only the already reserved pillar was placed');
    assert.equal((await memory.read()).record.temporaryBlocks.length, 2,
        'rejected scaffolding does not expand the durable journal after its shared inventory is exhausted');
});

test('persistence failure and post-edit state changes stop later writes', async (t) => {
    await t.test('write-ahead persistence failure', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const backing = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const originalUpdate = backing.update.bind(backing);
        let updates = 0;
        const memory = { ...backing, beginOperation: backing.beginOperation.bind(backing),
            isCurrent: backing.isCurrent.bind(backing), delete: backing.delete.bind(backing),
            update: (...args) => (++updates === 3 ? Promise.resolve(false) : originalUpdate(...args)) };
        let edits = 0;
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord(), placeCell: () => { edits++; },
            removeTemporaryBlock: () => { edits++; },
        }), (error) => error.code === 'SCHEMATIC_PERSISTENCE_FAILED' ||
            error.errors?.some((nested) => nested.code === 'SCHEMATIC_PERSISTENCE_FAILED'));
        assert.equal(edits, 0, 'the world must remain untouched when write-ahead persistence fails');
    });

    await t.test('schematic post-edit confirmation and subsequent state change', async (t2) => {
        const f = executionFixture({ names: ['stone', 'stone'] });
        let placements = 0;
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate' },
            placeCell: ({ cell, position }) => {
                placements++;
                if (cell.index === 0) f.world.set(pointKey(position), f.block('stone'));
            },
        }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
        assert.equal(placements, 2);
        assert.equal(f.world.get('1,64,0'), undefined);
        await t2.test('a changed next state is caught after one confirmed edit', async () => {
            const changed = executionFixture({ names: ['stone', 'stone'] });
            const writes = [];
            await assert.rejects(executeSchematic(changed.bot, changed.schematic, {
                Vec3Class: changed.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate' },
                placeCell: ({ cell, position }) => {
                    writes.push(cell.index);
                    changed.world.set(pointKey(position), changed.block(cell.name));
                    if (cell.index === 0) changed.world.set('1,64,0', changed.block('chest'));
                },
            }), { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(writes, [0]);
        });
    });
});

test('simultaneous bots retain their own operation data and placement callbacks', async (t) => {
    const roots = [await temporaryRoot(t), await temporaryRoot(t)];
    const runs = ['bot-a', 'bot-b'].map(async (owner, index) => {
        const fixture = executionFixture();
        const memory = createSchematicOperationMemory({ rootDir: roots[index], warn: () => {} });
        const sourceIdentity = Object.freeze({ owner });
        const calls = [];
        const result = await executeSchematic(fixture.bot, fixture.schematic, {
            Vec3Class: fixture.Vec3Class, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
            placementOptions: { mode: 'delicate' }, operationMemory: memory,
            operationRecord: { schemaVersion: 1, pack: owner, name: 'house', release: '1.21.6', format: 'sponge-v2',
                origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate', owner,
                worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64) }, sourceIdentity,
            placeCell: ({ bot, cell, position, sourceIdentity: callbackSource }) => {
                assert.strictEqual(bot, fixture.bot);
                assert.strictEqual(callbackSource, sourceIdentity);
                calls.push(owner);
                fixture.world.set(pointKey(position), fixture.block(cell.name));
            },
        });
        return { owner, memory, calls, result };
    });

    const completed = await Promise.all(runs);
    for (const run of completed) {
        assert.equal(run.result.status, 'completed');
        assert.deepEqual(run.calls, [run.owner]);
        assert.equal((await run.memory.read()).record.pack, run.owner);
    }
});

test('overlapping executions on one bot cannot borrow or resume the other operation callback', async () => {
    const fixture = executionFixture({ names: ['stone', 'stone'] });
    let release;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const first = executeSchematic(fixture.bot, fixture.schematic, { Vec3Class: fixture.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: async ({ bot, cell, position }) => {
            assert.strictEqual(bot, fixture.bot);
            calls.push(`first:${cell.index}`);
            started();
            await gate;
            fixture.world.set(pointKey(position), fixture.block(cell.name));
        } });
    await startedPromise;
    await assert.rejects(executeSchematic(fixture.bot, fixture.schematic, { Vec3Class: fixture.Vec3Class, config: {},
        cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: () => { calls.push('replacement'); } }), { code: 'SCHEMATIC_OPERATION_BUSY' });
    release();
    await assert.rejects(first, { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(calls, ['first:0']);
});

test('continuation refuses a world identity changed after the confirmation snapshot', async () => {
    const fixture = continuationFixture();
    const memory = { read: () => ({ record: fixture.record, identity: 'remembered-op' }),
        isCurrent: () => true, delete: () => true };
    let writes = 0;
    await assert.rejects(continueRememberedSchematic({ bot: fixture.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', loadSchematic: fixture.loadSchematic, Vec3Class: Vec3,
        requestConfirmation: () => { fixture.bot.world = {}; return true; },
        validateContinuationSupport: () => true, placeCell: () => { writes++; }, settle: async () => {}, cleanup: async () => {},
        now: () => 0, yieldControl: async () => {} }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(writes, 0);
});

test('explicit continuation refuses legacy records without persisted owner, world, dimension, and fingerprint', async () => {
    const fixture = continuationFixture();
    let worldReads = 0;
    fixture.bot.blockAt = (position) => {
        worldReads++;
        return fixture.world.get(pointKey(position)) ?? fixture.block('air');
    };
    fixture.bot.output = '';
    const memory = { read: () => ({ record: fixture.record, identity: 'remembered-op' }),
        isCurrent: () => true, delete: () => true };
    const agent = { name: 'Andy', bot: fixture.bot, _schematicCommandSource: 'Builder', schematicOperationMemory: memory,
        actions: { async runAction(_name, callback) { await callback(); return { message: fixture.bot.output }; } } };

    const result = await getCommand('continueSchematic').perform(agent);
    assert.match(result, /Schematic continuation failed: remembered operation owner, world, or dimension no longer matches/);
    assert.equal(worldReads, 0, 'unproven persisted identity refuses before world inspection');
});
}
