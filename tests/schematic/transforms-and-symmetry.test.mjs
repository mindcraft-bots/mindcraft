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
        boundingBox: cell.name === 'air' ? 'empty' : 'block', getProperties: () => cell.properties,
        entity: null, blockEntity: null, nbt: null });
    const air = makeBlock({ name: 'air', stateId: 0, properties: {} });
    const world = new Map();
    const blocked = { x: transformed.origin.x + transformed.size.x - 1, y: transformed.origin.y, z: transformed.origin.z };
    world.set(key(blocked), makeBlock({ name: 'chest', stateId: 5, properties: {} }));
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld', minY: 0, height: 256 }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry: { ...registry.registry,
            dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 256 } } },
        health: 20, blockAt: (position) => world.get(key(position)) ?? air });
    class Vec3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }
    const writes = [];
    const result = await executeSchematic(bot, transformed, {
        Vec3Class: Vec3, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        planOptions: { search: true },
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


// Site planning and preparation cases use isolated fixtures.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { createActiveRegistryAdapter } = await import('../../src/agent/library/schematic/registry.js');
    const { analyzeSymmetry } = await import('../../src/agent/library/schematic/symmetry.js');

    function fixture() {
        const air = { name: 'air', schematicStates: [{ stateId: 0, properties: {} }] };
        const stone = { name: 'stone', schematicStates: [{ stateId: 1, properties: {} }] };
        const sign = { name: 'oak_sign', schematicStates: ['north', 'east', 'south', 'west']
            .map((facing, stateId) => ({ stateId: stateId + 2, properties: { facing } })) };
        const blocksByName = { air, stone, oak_sign: sign };
        const blocksByStateId = [air, stone, ...sign.schematicStates.map(() => sign)];
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: { blocksByName, blocksByStateId } });
        const cell = (definition, stateId = definition.schematicStates[0].stateId) => {
            const state = definition.schematicStates.find((candidate) => candidate.stateId === stateId);
            return { name: definition.name, stateId: state.stateId, properties: { ...state.properties } };
        };
        return { adapter, air, stone, sign, cell };
    }

    test('symmetry analysis reflects directional state and reports mismatches without rejecting asymmetry', () => {
        const { adapter, air, stone, sign, cell } = fixture();
        const size = { x: 3, y: 1, z: 1 };
        const schematic = { version: '1.21.6', size, origin: { x: 10, y: 64, z: -3 }, intentionalAsymmetry: true,
            cells: [cell(sign, 3), cell(stone), cell(sign, 5)] };
        const mirrored = analyzeSymmetry(schematic, { axis: 'x', registry: adapter });
        assert.equal(mirrored.mismatchCount, 0, 'east/west facing states reflect to their matching counterpart');
        assert.equal(mirrored.diagnosticOnly, true);
        assert.equal(mirrored.intentionalOrNaturalAsymmetryAllowed, true);
        assert.equal(mirrored.repairProposal, null);

        const asymmetric = { ...schematic, cells: [cell(sign, 3), cell(stone), cell(sign, 3)] };
        const diagnostic = analyzeSymmetry(asymmetric, { axis: 'x', registry: adapter, maxDifferences: 1 });
        assert.equal(diagnostic.mismatchCount, 1);
        assert.deepEqual(diagnostic.differences[0].sourcePosition, { x: 10, y: 64, z: -3 });
        assert.deepEqual(diagnostic.differences[0].mirroredPosition, { x: 12, y: 64, z: -3 });
        assert.equal(diagnostic.diagnosticOnly, true);
        assert.equal(diagnostic.repairProposal, null, 'diagnostics never produce an automatic repair');
        assert.equal(diagnostic.intentionalOrNaturalAsymmetryAllowed, true);
        assert.equal(cell(air).name, 'air');
    });

    test('symmetry supports a bounded local region and rejects invalid planes or bounds', () => {
        const { adapter, stone, sign, cell } = fixture();
        const schematic = { version: '1.21.6', size: { x: 5, y: 1, z: 1 }, origin: { x: 0, y: 0, z: 0 },
            cells: [cell(sign, 3), cell(stone), cell(stone), cell(stone), cell(sign, 2)] };
        const local = analyzeSymmetry(schematic, { axis: 'x', registry: adapter,
            region: { min: { x: 1, y: 0, z: 0 }, max: { x: 3, y: 0, z: 0 } } });
        assert.equal(local.plane, 2);
        assert.equal(local.comparedPairs, 2);
        assert.equal(local.mismatchCount, 0);
        assert.throws(() => analyzeSymmetry(schematic, { axis: 'y', registry: adapter }), /axis must be x or z/);
        assert.throws(() => analyzeSymmetry(schematic, { axis: 'x', plane: 1, registry: adapter }), /exact center/);
        assert.throws(() => analyzeSymmetry(schematic, { axis: 'x', registry: adapter,
            region: { min: { x: -1, y: 0, z: 0 }, max: { x: 2, y: 0, z: 0 } } }), /outside schematic bounds/);
    });
})();

await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { createActiveRegistryAdapter } = await import('../../src/agent/library/schematic/registry.js');
    const { executeSchematic } = await import('../../src/agent/library/schematic/executor.js');
    const { transformBlockState, transformSchematic } = await import('../../src/agent/library/schematic/transforms.js');

    const directions = ['north', 'east', 'south', 'west'];
    const propertyKey = (properties) => JSON.stringify(Object.entries(properties).sort(([left], [right]) => left.localeCompare(right)));

    function registryFixture() {
        const blocksByName = Object.create(null);
        const blocksByStateId = [];
        let nextStateId = 0;
        const add = (name, propertySets, extra = {}) => {
            const definition = { name, schematicStates: [], ...extra };
            for (const properties of propertySets) {
                const state = { stateId: nextStateId++, properties: { ...properties } };
                definition.schematicStates.push(state);
                blocksByStateId[state.stateId] = definition;
            }
            blocksByName[name] = definition;
            return definition;
        };
        const air = add('air', [{}]);
        const stone = add('stone', [{}]);
        const logs = add('oak_log', ['x', 'y', 'z'].map((axis) => ({ axis })));
        const doorStates = directions.flatMap((facing) => ['left', 'right'].flatMap((hinge) =>
            ['lower', 'upper'].map((half) => ({ facing, hinge, half }))));
        const doors = add('oak_door', doorStates,
            { schematicInvariantProperties: ['half'], schematicCoupledProperties: { hinge: 'door' } });
        const fences = add('oak_fence', Array.from({ length: 16 }, (_, mask) => Object.fromEntries(
            directions.map((direction, index) => [direction, Boolean(mask & (1 << index))]))));
        const unsupported = add('unknown_block', [{ future: 'state' }]);
        const canonical = { version: { dataVersion: 1234 }, blocksByName, blocksByStateId };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry: canonical });
        const state = (definition, properties = {}) => {
            const selected = definition.schematicStates.find((candidate) => propertyKey(candidate.properties) === propertyKey(properties));
            assert.ok(selected, `fixture state exists for ${definition.name} ${propertyKey(properties)}`);
            return { name: definition.name, stateId: selected.stateId, properties: { ...selected.properties } };
        };
        return { adapter, air, stone, logs, doors, fences, unsupported, state };
    }

    function inverse(operations) {
        return [...operations].reverse().map((operation) => ({ rotate90: 'rotate270', rotate270: 'rotate90',
            rotate180: 'rotate180', reflectX: 'reflectX', reflectZ: 'reflectZ' })[operation]);
    }

    test('rotations and reflections preserve full asymmetric volume and transform classified directional states', () => {
        const { adapter, air, stone, logs, doors, fences, state } = registryFixture();
        const size = { x: 3, y: 2, z: 2 };
        const source = Array.from({ length: size.x * size.y * size.z }, () => state(air));
        source[0] = state(logs, { axis: 'x' });
        source[1] = state(doors, { facing: 'north', hinge: 'left', half: 'lower' });
        source[2] = state(fences, { north: true, east: false, south: true, west: false });
        source[4] = state(stone);
        source[7] = state(doors, { facing: 'east', hinge: 'right', half: 'upper' });
        source[11] = state(logs, { axis: 'y' });
        const operationsToCheck = [
            ['rotate90'], ['rotate180'], ['rotate270'], ['reflectX'], ['reflectZ'],
            ['rotate90', 'reflectX'], ['rotate270', 'reflectZ'], ['reflectX', 'rotate180', 'reflectZ'],
        ];

        for (const operations of operationsToCheck) {
            const transformed = transformSchematic({ version: '1.21.6', size, cells: source },
                { registry: adapter, operations, origin: { x: -7, y: 64, z: 11 } });
            assert.equal(transformed.cells.length, source.length, `complete volume for ${operations}`);
            assert.equal(new Set(transformed.cells.map(({ position }) => `${position.x},${position.y},${position.z}`)).size,
                source.length, `coordinate bijection for ${operations}`);
            const airCount = transformed.cells.filter((cell) => cell.name === 'air').length;
            assert.equal(airCount, source.length - 6, `air cells retained for ${operations}`);

            const roundTrip = transformSchematic({ version: transformed.version, size: transformed.size,
                cells: transformed.cells, origin: transformed.origin },
            { registry: adapter, operations: inverse(operations), origin: { x: -7, y: 64, z: 11 } });
            assert.deepEqual(roundTrip.size, size, `dimensions round-trip for ${operations}`);
            assert.deepEqual(roundTrip.cells.map(({ name, stateId, properties }) => ({ name, stateId, properties })),
                transformSchematic({ version: '1.21.6', size, cells: source },
                    { registry: adapter, origin: { x: -7, y: 64, z: 11 } }).cells
                    .map(({ name, stateId, properties }) => ({ name, stateId, properties })),
                `state and volume round-trip for ${operations}`);
        }

        assert.deepEqual(transformBlockState(state(logs, { axis: 'x' }), {
            registry: adapter, version: '1.21.6', operations: ['rotate90'],
        }).properties, { axis: 'z' });
        assert.deepEqual(transformBlockState(state(doors, { facing: 'north', hinge: 'left', half: 'upper' }), {
            registry: adapter, version: '1.21.6', operations: ['reflectX'],
        }).properties, { facing: 'north', hinge: 'right', half: 'upper' });
        assert.deepEqual(transformBlockState(state(fences, { north: true, east: false, south: false, west: false }), {
            registry: adapter, version: '1.21.6', operations: ['rotate90'],
        }).properties, { east: true, south: false, west: false, north: false });
    });

    test('unsafe state properties and incomplete directional states reject rather than guessing', () => {
        const fixture = registryFixture();
        assert.throws(() => transformBlockState(fixture.state(fixture.unsupported, { future: 'state' }), {
            registry: fixture.adapter, version: '1.21.6', operations: ['rotate90'],
        }), /unclassified property future/);
        assert.throws(() => transformBlockState({ ...fixture.state(fixture.stone), properties: { facing: 'upside-down' } }, {
            registry: fixture.adapter, version: '1.21.6', operations: ['rotate90'],
        }), /input state ID\/properties mismatch/);
    });

    test('planner and executor retain rotated declared bounds and authored air without editing matching cells', async () => {
        const { adapter, air, stone, state } = registryFixture();
        const sourceSize = { x: 3, y: 1, z: 2 };
        const sourceCells = Array.from({ length: 6 }, () => state(air));
        sourceCells[0] = state(stone);
        const target = { x: -11, y: 64, z: 8 };
        const transformed = transformSchematic({ version: '1.21.6', size: sourceSize, cells: sourceCells },
            { registry: adapter, operations: ['rotate90'], origin: target });
        const key = ({ x, y, z }) => `${x},${y},${z}`;
        const world = new Map(transformed.cells.map((cell) => [key(cell.position), {
            name: cell.name, stateId: cell.stateId, properties: { ...cell.properties },
            getProperties() { return { ...this.properties }; },
            boundingBox: cell.name === 'air' ? 'empty' : 'block', diggable: true,
            entity: null, blockEntity: null, nbt: null,
        }]));
        const reads = [];
        const bot = { world: {}, game: { dimension: 'overworld' }, _client: { socket: {} },
            entity: { position: { x: target.x + 0.5, y: target.y, z: target.z + 0.5 } },
            version: '1.21.6', registry: adapter.registry, health: 20, interrupt_code: false,
            blockAt(position) { reads.push(key(position)); return world.get(key(position)); } };
        class Vec3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }
        let edits = 0;
        const result = await executeSchematic(bot, transformed, { placementOptions: { mode: 'delicate' },
            Vec3Class: Vec3, placeCell() { edits++; }, cleanup() {}, now: () => 0, yieldControl: async () => {} });
        assert.equal(result.status, 'completed');
        assert.deepEqual(result.origin, target);
        assert.equal(edits, 0, 'exact matching cells and authored air are retained');
        for (const cell of transformed.cells) assert.ok(reads.includes(key(cell.position)), `planner inspected ${key(cell.position)}`);
        assert.equal(transformed.size.x * transformed.size.y * transformed.size.z, sourceCells.length);
    });
})();
