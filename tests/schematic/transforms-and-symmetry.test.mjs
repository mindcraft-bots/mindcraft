// Original source: transforms.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const minecraftData = (await import('minecraft-data')).default;
    const { createActiveRegistryAdapter, resolveCanonicalBlockStates } = await import('../../src/agent/library/schematic/registry.js');
    const { transformBlockState } = await import('../../src/agent/library/schematic/transforms.js');

    const release = '1.21.6';
    const activeRegistry = minecraftData(release);
    const adapter = createActiveRegistryAdapter({ version: release, registry: activeRegistry });

    test('rotation preserves standard invariant vanilla properties on real minecraft-data block states', () => {
        const cases = [
            ['stone_brick_stairs', { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'true' },
                ['waterlogged', 'half', 'shape']],
            ['oak_trapdoor', { facing: 'north', half: 'bottom', open: 'false', powered: 'false', waterlogged: 'true' },
                ['waterlogged', 'half', 'open', 'powered']],
            ['oak_door', { facing: 'north', half: 'lower', hinge: 'left', open: 'false', powered: 'false' },
                ['half', 'hinge', 'open', 'powered']],
            ['lantern', { hanging: 'false', waterlogged: 'true' }, ['hanging', 'waterlogged']],
            ['bell', { attachment: 'single_wall', facing: 'north', powered: 'false' }, ['attachment', 'powered']],
            ['campfire', { facing: 'north', lit: 'true', signal_fire: 'false', waterlogged: 'false' },
                ['lit', 'signal_fire', 'waterlogged']],
            ['comparator', { facing: 'north', mode: 'subtract', powered: 'false' }, ['mode', 'powered']],
            ['cobblestone_wall', { north: 'low', east: 'none', south: 'none', west: 'none', up: 'true',
                waterlogged: 'false' }, ['up', 'waterlogged']],
        ];

        for (const [name, expectedSource, invariantNames] of cases) {
            const definition = activeRegistry.blocksByName[name];
            assert.ok(definition, `${name} exists in minecraft-data ${release}`);
            assert.equal(definition.schematicStates, undefined, `${name} uses the real metadata shape`);
            const source = resolveCanonicalBlockStates(definition).find((candidate) =>
                Object.entries(expectedSource).every(([key, value]) => candidate.properties[key] === value));
            assert.ok(source, `${name} source state resolves canonically`);

            const transformed = transformBlockState({ ...source, name }, {
                operations: ['rotate90'], version: release, registry: adapter,
            });
            assert.equal(transformed.properties.facing, expectedSource.facing === undefined ? undefined : 'east');
            for (const property of invariantNames) {
                assert.equal(transformed.properties[property], expectedSource[property],
                    `${name}.${property} remains rotation-invariant`);
            }
        }
    });
})();


await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const { EventEmitter } = await import('node:events');
    const test = (await import('node:test')).default;
    const { createActiveRegistryAdapter } = await import('../../src/agent/library/schematic/registry.js');
    const { parseBoundedNbt } = await import('../../src/agent/library/schematic/nbt.js');
    const { readValidatedSchematicTree } = await import('../../src/agent/library/schematic/readers.js');
    const { transformBlockState, transformSchematic } = await import('../../src/agent/library/schematic/transforms.js');
    const { executeSchematic } = await import('../../src/agent/library/schematic/executor.js');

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
});})();
