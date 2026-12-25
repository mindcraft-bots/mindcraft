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
import { buildCommand, executeCommand } from '../../src/agent/commands/index.js';
import { createSchematicReachAccessAdapter } from '../../src/agent/commands/actions.js';
import { validateSpongeStructure } from '../../src/agent/library/schematic/formats.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';
import { transformBlockState, transformSchematic } from '../../src/agent/library/schematic/transforms.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';
import { cancelSchematicExecution, executeSchematic } from '../../src/agent/library/schematic/executor.js';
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


{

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

}
