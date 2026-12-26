// Tests configuration, catalogs, registries, NBT, schematic formats, and transforms.

// Original source: config.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const { DEFAULT_SCHEMATICS_DIR, RUNTIME_ROOT, resolveSchematicsDirectory } = await import('../../src/agent/library/schematic/config.js');
    const { discoverSchematics } = await import('../../src/agent/library/schematic/catalog.js');
    const { createActiveRegistryAdapter, requireExactJavaRelease } = await import('../../src/agent/library/schematic/registry.js');

    test('SCHEMATICS_DIR environment value overrides configuration', () => {
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: 'external-content' },
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'external-content'));
    });

    test('configured relative paths resolve from the runtime root', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'configured-content' },
        }), path.join(RUNTIME_ROOT, 'configured-content'));
    });

    test('default content path is rooted at the runtime repository rather than the working directory', () => {
        const alternateRuntimeRoot = path.join(RUNTIME_ROOT, 'test-fixture-runtime-root');
        assert.equal(DEFAULT_SCHEMATICS_DIR, path.join(RUNTIME_ROOT, 'schematics', 'packs'));
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: {},
            projectRoot: alternateRuntimeRoot,
        }), path.join(alternateRuntimeRoot, 'schematics', 'packs'));
    });

    test('blank overrides fall through to the tracked runtime pack directory', () => {
        assert.equal(resolveSchematicsDirectory({ env: {}, config: {} }), DEFAULT_SCHEMATICS_DIR);
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: '   ' },
            config: { schematics_dir: '' },
        }), DEFAULT_SCHEMATICS_DIR);
    });

    test('the empty default pack directory stays empty and never searches the former scratch path', async (t) => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-default-root-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const defaultDirectory = path.join(root, 'schematics', 'packs');
        const formerDirectory = path.join(root, 'tmp', 'schematics');
        await fs.mkdir(defaultDirectory, { recursive: true });
        await fs.writeFile(path.join(defaultDirectory, '.gitkeep'), '');
        await fs.mkdir(formerDirectory, { recursive: true });
        await fs.mkdir(path.join(formerDirectory, 'legacy-pack', 'legacy-schematic'), { recursive: true });

        const catalog = await discoverSchematics({ env: {}, config: {}, projectRoot: root });
        assert.equal(catalog.directory, defaultDirectory);
        assert.deepEqual(catalog.entries, []);
        assert.equal(catalog.warnings[0].code, 'empty-directory');
    });

    test('the former scratch directory remains selectable explicitly through settings', () => {
        assert.equal(resolveSchematicsDirectory({
            env: {},
            config: { schematics_dir: 'tmp/schematics' },
        }), path.join(RUNTIME_ROOT, 'tmp', 'schematics'));
    });

    test('absolute overrides are preserved', () => {
        const absoluteDirectory = path.resolve(RUNTIME_ROOT, '..', 'external-schematics');
        assert.equal(resolveSchematicsDirectory({
            env: { SCHEMATICS_DIR: absoluteDirectory },
            config: {},
        }), absoluteDirectory);
    });

    test('exact Java release validation rejects aliases and non-release identifiers', () => {
        assert.equal(requireExactJavaRelease('1.21.6'), '1.21.6');
        assert.equal(requireExactJavaRelease('1.21'), '1.21');
        assert.equal(requireExactJavaRelease('1.8.9'), '1.8.9');
        assert.equal(requireExactJavaRelease('9.123.45'), '9.123.45');
        for (const version of ['auto', 'latest', '1.21.x', '1.21.6-pre1', '24w14a', '767',
            '01.21', '1.021', '1.21.6.1', '1.21\n', '', null]) {
            assert.throws(() => requireExactJavaRelease(version), /exact Java release required/);
        }
    });

    test('active registry adapter retains the bot registry identity and reads its own entries', () => {
        const stone = { name: 'stone', id: 1 };
        const registry = {
            blocksByName: Object.assign(Object.create({ inherited: { name: 'wrong' } }), { stone }),
            blocksByStateId: [stone],
        };
        const adapter = createActiveRegistryAdapter({ version: '1.21.6', registry });

        assert.equal(adapter.release, '1.21.6');
        assert.equal(adapter.registry, registry);
        assert.equal(adapter.getBlockByName('stone'), stone);
        assert.equal(adapter.getBlockByName('inherited'), undefined);
        assert.equal(adapter.getBlockByStateId(0), stone);
        assert.equal(adapter.getBlockByStateId(-1), undefined);
        assert.equal(Object.isFrozen(adapter), true);
    });

    test('active registry adapter accepts an exact two-component release', () => {
        const registry = {};
        const adapter = createActiveRegistryAdapter({ version: '1.21', registry });
        assert.equal(adapter.release, '1.21');
        assert.equal(adapter.registry, registry);
    });

    test('active registry adapter rejects a missing or invalid bot release or registry', () => {
        for (const version of [undefined, 'auto', '1.21.x', '1.21\n']) {
            assert.throws(() => createActiveRegistryAdapter({ version, registry: {} }), /exact Java release required/);
        }
        assert.throws(() => createActiveRegistryAdapter({ version: '1.21.6' }), /active bot registry required/);
    });
})();

// Original source: catalog.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const { discoverSchematics, selectSchematic, selectSchematicByPrefix } = await import('../../src/agent/library/schematic/catalog.js');
    const { RUNTIME_ROOT } = await import('../../src/agent/library/schematic/config.js');

    const byte = (value) => Buffer.from([value & 0xff]);
    const int = (value) => { const out = Buffer.alloc(4); out.writeInt32BE(value); return out; };
    const short = (value) => { const out = Buffer.alloc(2); out.writeInt16BE(value); return out; };
    const string = (value) => {
        const data = Buffer.from(value);
        const length = Buffer.alloc(2);
        length.writeUInt16BE(data.length);
        return Buffer.concat([length, data]);
    };
    const tag = (type, name, payload) => Buffer.concat([byte(type), string(name), payload]);
    const compound = (name, children) => tag(10, name, Buffer.concat([...children, byte(0)]));
    const byteArray = (name, values) => tag(7, name, Buffer.concat([int(values.length), Buffer.from(values)]));

    async function createFixture(t) {
        const tempParent = path.join(RUNTIME_ROOT, 'tmp');
        await fs.mkdir(tempParent, { recursive: true });
        const root = await fs.mkdtemp(path.join(tempParent, 'schematic-catalog-test-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        return root;
    }

    async function addSchematic(root, pack, name, release, extension = '.schem') {
        const file = path.join(root, pack, name, `${release}${extension}`);
        await fs.mkdir(path.dirname(file), { recursive: true });
        const document = extension === '.schematic'
            ? compound('', [tag(3, 'DataVersion', int(1234)), tag(2, 'Width', short(1)),
                tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                byteArray('Blocks', [1]), byteArray('Data', [0])])
            : compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
                tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
                tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
                byteArray('BlockData', [0])]);
        await fs.writeFile(file, document);
        return file;
    }

    test('environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases', async (t) => {
        const root = await createFixture(t);
        const environmentDirectory = path.join(root, 'environment');
        const configuredDirectory = path.join(root, 'configured');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.20.4');
        await addSchematic(environmentDirectory, 'pack-alpha', 'house', '1.21.6');
        await addSchematic(environmentDirectory, 'pack-beta', 'tower', '1.21');
        await addSchematic(configuredDirectory, 'ignored-pack', 'wrong-source', '1.21.6');

        const catalog = await discoverSchematics({
            env: { SCHEMATICS_DIR: environmentDirectory },
            config: { schematics_dir: configuredDirectory },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(environmentDirectory));
        assert.deepEqual(catalog.entries.map(({ pack, name, version }) => `${pack}/${name}@${version}`), [
            'pack-alpha/house@1.20.4',
            'pack-alpha/house@1.21.6',
            'pack-beta/tower@1.21',
        ]);
        assert.deepEqual(catalog.warnings, []);
        assert.equal(selectSchematic(catalog, { pack: 'pack-alpha', name: 'house', version: '1.21.6' }).version, '1.21.6');
    });

    test('configured relative paths resolve through the shared directory configuration', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-three', 'bridge', '1.20');
        const relative = path.relative(RUNTIME_ROOT, root);

        const catalog = await discoverSchematics({
            env: {},
            config: { schematics_dir: relative },
            projectRoot: RUNTIME_ROOT,
        });

        assert.equal(catalog.directory, await fs.realpath(root));
        assert.equal(catalog.entries[0].pack, 'pack-three');
    });

    test('missing and empty optional directories return distinct structured warnings', async (t) => {
        const root = await createFixture(t);
        const missing = await discoverSchematics({ env: { SCHEMATICS_DIR: path.join(root, 'missing') }, config: {}, projectRoot: RUNTIME_ROOT });
        const empty = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.deepEqual(missing.entries, []);
        assert.equal(missing.warnings[0].code, 'missing-directory');
        assert.deepEqual(empty.entries, []);
        assert.equal(empty.warnings[0].code, 'empty-directory');
    });

    test('selection honors pack, exact release and format without fallback', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', 'hall', '1.20.4', '.schematic');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20.4' }), /ambiguous/);
        assert.equal(selectSchematic(catalog, {
            pack: 'pack-one', name: 'hall', version: '1.20.4', format: 'mcedit',
        }).format, 'mcedit');
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: '1.20' }), /unavailable/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: 'hall', version: 'latest' }), /exact Java release required/);
        assert.throws(() => selectSchematic(catalog, { pack: '../pack-one', name: 'hall', version: '1.20.4' }), /safe pack name required/);
        assert.throws(() => selectSchematic(catalog, { pack: 'pack-one', name: '../hall', version: '1.20.4' }), /safe schematic name required/);
    });

    test('catalog ingress rejects symlink roots, pack paths and schematic files', async (t) => {
        const root = await createFixture(t);
        const outside = path.join(root, 'outside');
        await addSchematic(outside, 'pack-outside', 'house', '1.21.6');
        const content = path.join(root, 'content');
        await fs.mkdir(content);
        const linkedRoot = path.join(root, 'linked-root');
        await fs.symlink(content, linkedRoot, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: linkedRoot }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);

        const linkedPack = path.join(content, 'pack-link');
        await fs.symlink(outside, linkedPack, 'dir');
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
        await fs.unlink(linkedPack);

        const packPath = path.join(content, 'pack-file');
        const assetPath = path.join(packPath, 'house');
        await fs.mkdir(assetPath, { recursive: true });
        await fs.symlink(path.join(outside, 'pack-outside', 'house', '1.21.6.schem'), path.join(assetPath, '1.21.6.schem'));
        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: content }, config: {}, projectRoot: RUNTIME_ROOT }), /symbolic link/);
    });

    test('catalog ingress rejects version aliases instead of treating them as variants', async (t) => {
        const root = await createFixture(t);
        const alias = path.join(root, 'pack-one', 'house', 'latest.schem');
        await fs.mkdir(path.dirname(alias), { recursive: true });
        await fs.writeFile(alias, 'not a release variant');

        await assert.rejects(discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT }), /exact Java release required/);
    });


    test('catalog validates each configured root and child path once', async (t) => {
        const root = await createFixture(t);
        const file = await addSchematic(root, 'pack-two', 'tower', '1.20.4');
        const asset = path.dirname(file);
        const pack = path.dirname(asset);
        const ignored = path.join(asset, 'notes.txt');
        await fs.writeFile(ignored, 'not a schematic');
        const calls = new Map();
        const lstat = fs.lstat.bind(fs);
        t.mock.method(fs, 'lstat', (candidate, ...args) => {
            calls.set(candidate, (calls.get(candidate) ?? 0) + 1);
            return lstat(candidate, ...args);
        });

        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.equal(catalog.entries.length, 1);
        for (const candidate of [root, pack, asset, file, ignored]) {
            assert.equal(calls.get(candidate), 1, `expected one lstat for ${candidate}`);
        }
    });

    test('catalog rejects symlink ancestors, asset directories and ignored or dangling entries', async (t) => {
        const root = await createFixture(t);
        const content = path.join(root, 'content');
        const pack = path.join(content, 'pack-two');
        const asset = path.join(pack, 'tower');
        await fs.mkdir(asset, { recursive: true });
        const options = (directory) => ({ env: { SCHEMATICS_DIR: directory }, config: {}, projectRoot: RUNTIME_ROOT });
        const linkedAncestor = path.join(root, 'linked-ancestor');
        await fs.symlink(content, linkedAncestor, 'dir');
        await assert.rejects(discoverSchematics(options(path.join(linkedAncestor, 'pack-two'))), /symbolic link/);

        const linkedAsset = path.join(pack, 'linked-asset');
        await fs.symlink(asset, linkedAsset, 'dir');
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
        await fs.unlink(linkedAsset);

        const ignoredLink = path.join(asset, 'notes.txt');
        await fs.symlink(path.join(root, 'missing'), ignoredLink);
        await assert.rejects(discoverSchematics(options(content)), /symbolic link/);
    });

    test('numeric filename prefixes are pack-scoped strings with leading zeros preserved', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack1', '02_bee_hot_air_balloon', '1.21.6');
        await addSchematic(root, 'pack1', '020_wrong_prefix', '1.21.6');
        await addSchematic(root, 'pack1', '2_without_zero', '1.21.6');
        await addSchematic(root, 'pack2', '02_other_pack', '1.21.6');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        const selected = selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '02' });
        assert.equal(selected.pack, 'pack1');
        assert.equal(selected.name, '02_bee_hot_air_balloon');
        assert.equal(selected.version, '1.21.6');
        assert.equal(selected.format, 'sponge');
        assert.equal(selectSchematic(catalog, {
            pack: 'pack1', name: '02_bee_hot_air_balloon', version: '1.21.6',
        }).name, '02_bee_hot_air_balloon');
        assert.equal(selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '2' }).name, '2_without_zero');
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: '03' }), /no schematic filename/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'missing-pack', prefix: '02' }), /in pack missing-pack/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack1', prefix: 2 }), /prefix required as a string/);
        assert.throws(() => selectSchematicByPrefix(catalog, { pack: '../pack1', prefix: '02' }), /safe pack name required/);
    });

    test('numeric prefix resolution refuses filename collisions and lists actionable variants', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '04_pagoda', '1.20.4');
        await addSchematic(root, 'pack-one', '04_tower', '1.20.4');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '04' }), (error) => {
            assert.match(error.message, /ambiguous/);
            assert.match(error.message, /specify a release and\/or format/);
            assert.match(error.message, /04_pagoda@1\.20\.4 \(sponge\)/);
            assert.match(error.message, /04_tower@1\.20\.4 \(sponge\)/);
            return true;
        });
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '04', release: '1.20.4', format: 'sponge',
        }), /ambiguous/);
    });

    test('numeric prefix collisions across releases and formats require explicit filters', async (t) => {
        const root = await createFixture(t);
        await addSchematic(root, 'pack-one', '07_gazebo', '1.20.4', '.schem');
        await addSchematic(root, 'pack-one', '07_gazebo', '1.21.6', '.schem');
        await addSchematic(root, 'pack-one', '07_bridge', '1.21.6', '.schem');
        const catalog = await discoverSchematics({ env: { SCHEMATICS_DIR: root }, config: {}, projectRoot: RUNTIME_ROOT });

        assert.throws(() => selectSchematicByPrefix(catalog, { pack: 'pack-one', prefix: '07' }), /ambiguous.*specify a release and\/or format/);
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', format: 'sponge',
        }), /ambiguous/);
        const releaseSelected = selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.20.4', format: 'sponge',
        });
        assert.equal(releaseSelected.name, '07_gazebo');
        assert.equal(releaseSelected.version, '1.20.4');
        assert.equal(releaseSelected.format, 'sponge');
        assert.throws(() => selectSchematicByPrefix(catalog, {
            pack: 'pack-one', prefix: '07', release: '1.19', format: 'sponge',
        }), /no schematic filename.*release 1\.19.*format sponge/);

        const formatRoot = await createFixture(t);
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schem');
        await addSchematic(formatRoot, 'pack-two', '08_shed', '1.21.6', '.schematic');
        const formatCatalog = await discoverSchematics({ env: { SCHEMATICS_DIR: formatRoot }, config: {}, projectRoot: RUNTIME_ROOT });
        assert.throws(() => selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6',
        }), /ambiguous.*specify a release and\/or format/);
        assert.equal(selectSchematicByPrefix(formatCatalog, {
            pack: 'pack-two', prefix: '08', release: '1.21.6', format: 'mcedit',
        }).format, 'mcedit');
    });
})();

// Original source: registry.test.mjs; local scope preserves suite-level fixture isolation.
await (async () => {
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const test = (await import('node:test')).default;
    const assert = (await import('node:assert/strict')).default;
    const minecraftData = (await import('minecraft-data')).default;
    const { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList, resolveCanonicalBlockStates } = await import('../../src/agent/library/schematic/registry.js');
    const { loadRememberedSchematic, reconstructSchematicGridMinimum } = await import('../../src/agent/library/schematic/continuation.js');
    const { transformSchematic } = await import('../../src/agent/library/schematic/transforms.js');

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
})();
