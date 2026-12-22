import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';
import { validateMcEditStructure, validateSpongeStructure } from '../../src/agent/library/schematic/formats.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';

const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values.map((value) => value & 0xff))));
const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));
const compoundList = (name, entries) => tag(9, name,
    concat(byte(10), int(entries.length), ...entries.map((children) => concat(...children, byte(0)))));

function shoppingEntry(state, count, { stateType = 8, countType = 3 } = {}) {
    return [tag(stateType, 'State', stateType === 8 ? string(state) : int(7)),
        tag(countType, 'Count', int(count))];
}

function shoppingMetadata({ schema = 1, target = '1.21.6', dataVersion = 1234,
    entries = [['minecraft:stone', 1]], listType = 10 } = {}) {
    const entryList = compoundList('Entries', entries.map(([state, count, options]) => shoppingEntry(state, count, options)));
    const summary = compound('MindcraftShoppingList', [tag(3, 'SchemaVersion', int(schema)),
        tag(8, 'TargetVersion', string(target)), tag(3, 'DataVersion', int(dataVersion)),
        ...(listType === 10 ? [entryList] : [tag(listType, 'Entries', int(0))])]);
    return [summary];
}

function spongeDocument({ dataVersion = 1234, blockData = [0], palette = ['minecraft:stone'],
    compiler = false, dims = [1, 1, 1], metadata = null } = {}) {
    const paletteTag = compound('Palette', palette.map((state, index) => tag(3, state, int(index))));
    return compound('', [
        tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(dataVersion)),
        tag(2, 'Width', short(dims[0])), tag(2, 'Height', short(dims[1])), tag(2, 'Length', short(dims[2])),
        tag(3, 'PaletteMax', int(palette.length)), paletteTag, byteArray('BlockData', blockData),
        ...(metadata === null ? [] : [compound('Metadata', metadata)]),
        ...(compiler ? [intArray('Offset', [0, 0, 0]), tag(9, 'BlockEntities', concat(byte(10), int(0))),
            tag(9, 'Entities', concat(byte(10), int(0)))] : []),
    ]);
}

function mceditDocument({ dataVersion = 1234, id = 1, metadata = 0, addBlocks = null, offsets = false } = {}) {
    const tags = [tag(3, 'DataVersion', int(dataVersion)), tag(2, 'Width', short(1)),
        tag(2, 'Height', short(1)), tag(2, 'Length', short(1)), byteArray('Blocks', [id]),
        byteArray('Data', [metadata])];
    if (addBlocks) tags.push(byteArray('AddBlocks', addBlocks));
    if (offsets) tags.push(tag(3, 'WEOffsetX', int(0)), tag(3, 'WEOffsetY', int(0)), tag(3, 'WEOffsetZ', int(0)));
    return compound('', tags);
}

async function parsed(bytes) {
    return (await parseBoundedNbt(bytes, 'big')).parsed;
}

const states = [
    { name: 'axis', values: ['x', 'y', 'z'] },
    { name: 'waterlogged', type: 'bool' },
];
function activeRegistry(dataVersion = 1234, release = '1.21.6') {
    return { release, dataVersion, blocksByName: {
        stone: { states: [] }, oak_log: { states }, air: { states: [] },
        cave_air: { states: [] }, void_air: { states: [] },
    } };
}

test('selected Sponge v2 validates default shape and preserves palette voxel semantics', async () => {
    const tree = await parsed(spongeDocument());
    const result = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
    assert.deepEqual(result, {
        format: 'sponge', version: '1.21.6', dataVersion: 1234, dims: [1, 1, 1],
        states: [{ name: 'stone', properties: {} }], indices: [0], warnings: [],
    });
    assert.equal(validateSpongeStructure(tree).format, 'sponge');
    assert.throws(() => validateSpongeStructure(tree, { compilerShape: true }), /compiler Offset/);
    assert.equal(validateSpongeStructure(await parsed(spongeDocument({ compiler: true })),
        { compilerShape: true }).format, 'sponge');
});

test('Sponge exposes only isolated complete shopping metadata validated against mandatory wire frequencies', async () => {
    const metadata = shoppingMetadata({ entries: [['minecraft:stone', 2]] });
    const tree = await parsed(spongeDocument({ dims: [2, 1, 1], blockData: [0, 0], metadata }));
    const structure = validateSpongeStructure(tree, { release: '1.21.6' });
    assert.deepEqual(structure.shoppingList, {
        targetVersion: '1.21.6', dataVersion: 1234,
        entries: [{ state: 'minecraft:stone', count: 2 }],
    });
    assert.ok(Object.isFrozen(structure.shoppingList));
    assert.ok(Object.isFrozen(structure.shoppingList.entries));
    const validated = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
    assert.deepEqual(validated.shoppingList, structure.shoppingList);
    assert.deepEqual(validated.warnings, []);
});

test('malformed, legacy, duplicate, air, and same-volume-stale summaries are nonfatal structured fallbacks', async () => {
    const cases = [
        ['wrong summary tag', [tag(3, 'MindcraftShoppingList', int(1))]],
        ['wrong schema', shoppingMetadata({ schema: 2 })],
        ['wrong target release', shoppingMetadata({ target: '1.21.5' })],
        ['wrong summary DataVersion', shoppingMetadata({ dataVersion: 1235 })],
        ['wrong State tag', shoppingMetadata({ entries: [['minecraft:stone', 1, { stateType: 3 }]] })],
        ['wrong Entries tag', shoppingMetadata({ listType: 3 })],
        ['duplicate states', shoppingMetadata({ entries: [['minecraft:stone', 1], ['minecraft:stone', 1]] })],
        ['air state', shoppingMetadata({ entries: [['minecraft:air', 1]] })],
        ['empty entries for occupied volume', shoppingMetadata({ entries: [] })],
        ['same-volume wrong state/count', shoppingMetadata({ entries: [['minecraft:dirt', 1]] })],
    ];
    for (const [label, metadata] of cases) {
        const tree = await parsed(spongeDocument({ metadata }));
        const result = readValidatedSchematicTree(tree, '1.21.6', 'sponge', { registry: activeRegistry() });
        assert.equal(result.shoppingList, undefined, label);
        assert.equal(result.warnings[0]?.code, 'shopping-list-invalid', label);
        assert.match(result.warnings[0]?.reason ?? '', /.+/, label);
        assert.equal(result.states[0].name, 'stone', label);
    }
    const legacy = readValidatedSchematicTree(await parsed(spongeDocument()),
        '1.21.6', 'sponge', { registry: activeRegistry() });
    assert.equal(legacy.shoppingList, undefined);
    assert.deepEqual(legacy.warnings, []);
});

test('empty summary is valid for an all-air grid, while malformed optional metadata cannot bypass fatal validation', async () => {
    const allAir = await parsed(spongeDocument({ palette: ['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air'],
        blockData: [0, 1, 2], dims: [3, 1, 1], metadata: shoppingMetadata({ entries: [] }) }));
    const valid = readValidatedSchematicTree(allAir, '1.21.6', 'sponge', { registry: activeRegistry() });
    assert.deepEqual(valid.shoppingList.entries, []);
    assert.deepEqual(valid.warnings, []);

    const badSummary = await parsed(spongeDocument({ metadata: [tag(3, 'MindcraftShoppingList', int(1))] }));
    const badWire = await parsed(spongeDocument({ blockData: [1],
        metadata: [tag(3, 'MindcraftShoppingList', int(1))] }));
    assert.throws(() => readValidatedSchematicTree(badWire, '1.21.6', 'sponge', {
        registry: activeRegistry(),
    }), /out-of-range palette index/);
    const wrongRegistry = activeRegistry();
    delete wrongRegistry.blocksByName.stone;
    assert.throws(() => readValidatedSchematicTree(badSummary, '1.21.6', 'sponge', {
        registry: wrongRegistry,
    }), /absent from the active registry/);
    const wrongRootMetadata = await parsed(spongeDocument());
    wrongRootMetadata.value.Metadata = { type: 'int', value: 1 };
    assert.throws(() => validateSpongeStructure(wrongRootMetadata), /Metadata must be a compound/);
});

test('selected MCEdit maps own exact metadata first and discloses own zero fallback', async () => {
    const legacyBlocks = Object.assign(Object.create(null), {
        '1:0': 'minecraft:stone',
        '1:2': 'minecraft:oak_log[axis=y,waterlogged=false]',
    });
    const exact = readValidatedSchematicTree(await parsed(mceditDocument({ metadata: 2 })),
        '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks });
    assert.equal(exact.states[0].name, 'oak_log');
    assert.deepEqual(exact.warnings, []);

    const fallback = readValidatedSchematicTree(await parsed(mceditDocument({ metadata: 3 })),
        '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks });
    assert.equal(fallback.states[0].name, 'stone');
    assert.equal(fallback.warnings[0].code, 'legacy-metadata-zero-fallback');
    assert.equal(fallback.warnings[0].uncertainCells, 1);
});

test('legacy mappings must be own entries and missing mappings reject', async () => {
    const inherited = Object.create({ '1:0': 'minecraft:stone' });
    const inheritedTree = await parsed(mceditDocument());
    assert.throws(() => readValidatedSchematicTree(inheritedTree, '1.21.6', 'mcedit', {
        registry: activeRegistry(), legacyBlocks: inherited,
    }), /no own supported legacy mapping/);
    const missingTree = await parsed(mceditDocument({ id: 2, metadata: 4 }));
    assert.throws(() => readValidatedSchematicTree(missingTree,
        '1.21.6', 'mcedit', { registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:stone' } }),
    /no own supported legacy mapping/);
});

test('release, DataVersion, and active block-state mismatches fail closed', async () => {
    const tree = await parsed(spongeDocument());
    assert.throws(() => readValidatedSchematicTree(tree, '1.21.6', 'sponge', {
        registry: activeRegistry(1235),
    }), /does not match active registry DataVersion/);
    assert.throws(() => readValidatedSchematicTree(tree, '1.21.6', 'sponge', {
        registry: activeRegistry(1234, '1.21.5'),
    }), /release must exactly match/);
    const invalidState = await parsed(spongeDocument({ palette: ['minecraft:oak_log[axis=q]'] }));
    assert.throws(() => readValidatedSchematicTree(invalidState,
        '1.21.6', 'sponge', { registry: activeRegistry() }), /inactive or invalid state/);
    const missingBlock = await parsed(mceditDocument());
    assert.throws(() => readValidatedSchematicTree(missingBlock, '1.21.6', 'mcedit', {
        registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:missing' },
    }), /absent from the active registry/);
});

test('selected malformed structures never fall through to another format or injected reader', async () => {
    let spongeCalls = 0;
    let mceditCalls = 0;
    const readers = {
        sponge: () => { spongeCalls++; },
        mcedit: () => { mceditCalls++; },
    };
    const options = { registry: activeRegistry(), legacyBlocks: { '1:0': 'minecraft:stone' }, readers };
    const malformedSponge = await parsed(spongeDocument({ blockData: [1] }));
    assert.throws(() => readValidatedSchematicTree(malformedSponge,
        '1.21.6', 'sponge', options), /out-of-range palette index/);
    const wrongVersionMcedit = await parsed(mceditDocument({ dataVersion: 1235 }));
    assert.throws(() => readValidatedSchematicTree(wrongVersionMcedit,
        '1.21.6', 'mcedit', options), /does not match active registry DataVersion/);
    assert.equal(spongeCalls, 0);
    assert.equal(mceditCalls, 0);
    assert.throws(() => readValidatedSchematicTree({ type: 'compound', value: {} }, '1.21.6', 'sponge', options),
        /isolated tree returned by parseBoundedNbt/);
    const validTree = await parsed(spongeDocument());
    assert.throws(() => readValidatedSchematicTree(validTree, '1.21.6', 'legacy', options),
        /selected format must be sponge or mcedit/);
});

test('MCEdit structural validator rejects malformed arrays and incomplete WorldEdit offsets', async () => {
    const malformed = await parsed(mceditDocument({ offsets: true }));
    const offset = malformed.value.WEOffsetZ;
    delete malformed.value.WEOffsetZ;
    assert.throws(() => validateMcEditStructure(malformed), /WEOffsetZ must be an int/);
    malformed.value.WEOffsetZ = offset;
    assert.equal(validateMcEditStructure(malformed).format, 'mcedit');

    const wrongBlocks = await parsed(mceditDocument());
    wrongBlocks.value.Blocks.value.length = 0;
    assert.throws(() => validateMcEditStructure(wrongBlocks), /Blocks must be a byteArray matching/);
});
