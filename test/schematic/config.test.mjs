import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_SCHEMATICS_DIR, RUNTIME_ROOT, resolveSchematicsDirectory } from '../../src/agent/library/schematic/config.js';
import { discoverSchematics } from '../../src/agent/library/schematic/catalog.js';
import { createActiveRegistryAdapter, requireExactJavaRelease } from '../../src/agent/library/schematic/registry.js';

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
