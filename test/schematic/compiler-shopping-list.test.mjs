import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import test from 'node:test';
import process from 'node:process';
import minecraftData from 'minecraft-data';
import { buildCommand, executeCommand } from '../../src/agent/commands/index.js';
import { validateSpongeStructure } from '../../src/agent/library/schematic/formats.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';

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
