import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { discoverSchematics, selectSchematic, selectSchematicByPrefix } from '../../src/agent/library/schematic/catalog.js';
import { RUNTIME_ROOT } from '../../src/agent/library/schematic/config.js';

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
