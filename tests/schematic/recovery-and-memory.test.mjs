import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import process from 'node:process';
import { buildCommand, executeCommand, getCommand } from '../../src/agent/commands/index.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { analyzeSchematicContinuation, continueRememberedSchematic, reconstructSchematicGridMinimum,
    resolveSchematicContinuationPolicy } from '../../src/agent/library/schematic/continuation.js';
import { createSchematicOperationMemory, SCHEMATIC_OPERATION_MEMORY_MAX_BYTES,
    SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS, SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES,
    validateSchematicOperationRecord } from '../../src/agent/library/schematic/operation-memory.js';
import { cancelSchematicExecution, describeSchematicRecovery, executeSchematic,
    reconcileSchematicTemporaryBlocks } from '../../src/agent/library/schematic/executor.js';
import { snapshotSchematicRecoveryOptions } from '../../src/agent/library/schematic/recovery.js';

// Migrated from continuation.test.mjs; block scope preserves that module's fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}


// Recovery handles keep caller options detached and resume only eligible interrupted work.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone'].map((name, stateId) => [name, {
    name, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
}]));
const registry = { blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };

function block(name) {
    return { ...definitions[name], properties: {}, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
}

function fixture() {
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: Object.assign(new EventEmitter(), { socket: {} }),
        entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
        version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { return world.get(key(position)) ?? block('air'); },
        pathfinder: { setGoal() {} }, stopDigging() {} });
    world.set('0,63,0', block('stone'));
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name: 'stone', stateId: definitions.stone.stateId, properties: {} }] };
    return { bot, world, schematic };
}

test('recovery options are detached bounded plain data', () => {
    const source = { mode: 'clearing', nested: [1, { value: true }] };
    const copy = snapshotSchematicRecoveryOptions(source);
    source.nested[1].value = false;
    assert.equal(copy.nested[1].value, true);
    assert.equal(Object.isFrozen(copy.nested), true);
    const cyclic = {};
    cyclic.self = cyclic;
    assert.throws(() => snapshotSchematicRecoveryOptions(cyclic), /cyclic/);
    const accessor = Object.defineProperty({}, 'secret', { enumerable: true, get: () => 1 });
    assert.throws(() => snapshotSchematicRecoveryOptions(accessor), /accessors/);
});

test('eligible interruption cleans before returning same-source progress and can resume that site', async () => {
    const f = fixture();
    const placements = [];
    const cleanups = [];
    let cleanupComplete = false;
    const common = { config: {}, placementOptions: { mode: 'delicate' }, Vec3Class: Vec3,
        now: () => 0, yieldControl: async () => {},
        cleanup: async ({ reason }) => { await Promise.resolve(); cleanups.push(reason); cleanupComplete = true; },
        placeCell: async ({ bot, cell, position }) => {
            await Promise.resolve();
            assert.equal(cleanupComplete, placements.length > 0, 'resumption follows completed cleanup');
            placements.push(cell.index);
            f.world.set(key(position), block(cell.name));
            bot.interrupt_code = true;
        } };
    const paused = await executeSchematic(f.bot, f.schematic, { ...common, isTemporaryInterruption: () => true });
    assert.equal(paused.status, 'interrupted');
    assert.deepEqual(paused.completedWork, [0]);
    assert.deepEqual(describeSchematicRecovery(paused.recovery).origin, f.schematic.origin);
    assert.deepEqual(describeSchematicRecovery(paused.recovery).completedWork, [0]);
    assert.deepEqual(placements, [0]);

    f.bot.interrupt_code = false;
    cleanupComplete = false;
    const resumed = await executeSchematic(f.bot, f.schematic, { ...common, recovery: paused.recovery });
    assert.equal(resumed.status, 'completed');
    assert.deepEqual(resumed.completedWork, [0]);
    assert.deepEqual(placements, [0]);
    assert.deepEqual(cleanups, ['SCHEMATIC_CLEAR_CANCELLED', 'completed']);
});

test('explicitly cancelled paused work is terminal and cannot be resumed', async () => {
    const f = fixture();
    const paused = await executeSchematic(f.bot, f.schematic, { config: {}, placementOptions: { mode: 'delicate' },
        Vec3Class: Vec3, now: () => 0, yieldControl: async () => {}, isTemporaryInterruption: () => true,
        placeCell: ({ bot, cell, position }) => { f.world.set(key(position), block(cell.name)); bot.interrupt_code = true; },
        cleanup: () => {} });
    assert.equal(paused.status, 'interrupted');
    assert.equal(cancelSchematicExecution(f.bot, paused.recovery, 'explicit-stop'), true);
    f.bot.interrupt_code = false;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { config: {}, placementOptions: { mode: 'delicate' },
        Vec3Class: Vec3, now: () => 0, yieldControl: async () => {}, recovery: paused.recovery,
        placeCell: () => {}, cleanup: () => {} }), { code: 'SCHEMATIC_RECOVERY_INVALID' });
});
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
    const stoneItem = { id: fixture.bot.registry.blocksByName.stone.stateId, name: 'stone' };
    fixture.bot.registry.items = [];
    fixture.bot.registry.items[stoneItem.id] = stoneItem;
    fixture.bot.registry.items[40] = item;
    fixture.bot.registry.itemsByName = { cobblestone: item, stone: stoneItem };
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
                const placed = { ...fixture.block('cobblestone'), position };
                fixture.bot.emit('blockUpdate', placed, { ...placed, name: 'minecraft:cobblestone' });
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
    for (const [label, changedId, changedProperties] of [
        ['changed state ID and properties', true, true],
        ['changed state ID', true, false],
        ['changed properties', false, true],
    ]) await t.test(label, async (t) => {
        const fixture = continuationFixture();
        equipContinuationAccessMaterial(fixture);
        const log = { name: 'oak_log', stateId: 21, defaultState: 21, boundingBox: 'block', diggable: true };
        fixture.bot.registry.blocksByName.oak_log = log;
        fixture.bot.registry.blocksByStateId[21] = log;
        fixture.bot.registry.blocksByStateId[22] = log;
        fixture.bot.registry.items[41] = { id: 41, name: 'oak_log' };
        fixture.bot.registry.itemsByName.oak_log = fixture.bot.registry.items[41];
        fixture.bot.inventory.items = () => [{ type: 41, count: 8 }];
        const block = fixture.block;
        fixture.block = (name) => name === 'oak_log' ? { ...log, getProperties: () => ({ axis: 'y' }),
            entity: null, blockEntity: null, nbt: null } : block(name);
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
                await placeTemporaryBlock({ position, expectedState: 'minecraft:oak_log' });
                accessPlaced = true;
                const oldBlock = { ...fixture.block('oak_log'), position };
                const replacement = { ...fixture.block('oak_log'), stateId: changedId ? 22 : 21,
                    getProperties: () => ({ axis: changedProperties ? 'x' : 'y' }), position: { ...position } };
                fixture.world.set(pointKey(position), replacement);
                fixture.bot.emit('blockUpdate', oldBlock, replacement);
                fixture.world.set(pointKey(position), oldBlock);
                fixture.bot.emit('blockUpdate', replacement, oldBlock);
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
        (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' &&
            /9,63,20: ownership changed; preserving the journaled temporary block/.test(error.message));

        const saved = await memory.read();
        assert.equal(removals, 0, 'same-material replacement is never sent to temporary cleanup');
        assert.equal(fixture.world.get('9,63,20').name, 'oak_log', 'replacement remains untouched');
        assert.equal(saved.record.phase, 'cleanup');
        assert.equal(saved.record.temporaryBlocks[0].status, 'confirmed_placed', 'unresolved journal entry remains available');
    });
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
