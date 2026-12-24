import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import {
    createSchematicOperationMemory,
    SCHEMATIC_OPERATION_MEMORY_MAX_BYTES,
    validateSchematicOperationRecord,
} from '../../src/agent/library/schematic/operation-memory.js';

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
