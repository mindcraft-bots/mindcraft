import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getCommand } from '../../src/agent/commands/index.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { continueRememberedSchematic } from '../../src/agent/library/schematic/continuation.js';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';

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
    return { bot, world, schematic, block, Vec3Class: Vec3 };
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
