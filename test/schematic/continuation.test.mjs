import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { analyzeSchematicContinuation, continueRememberedSchematic, reconstructSchematicGridMinimum,
    resolveSchematicContinuationPolicy } from '../../src/agent/library/schematic/continuation.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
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
    let asks = 0;
    const result = await continueRememberedSchematic({ bot: f.bot, memory, explicitRequest: true,
        explicitPolicy: 'ask', loadSchematic: f.loadSchematic, Vec3Class: Vec3,
        requestConfirmation: ({ firstMissingIndex }) => { asks++; assert.equal(firstMissingIndex, 2); return true; },
        validateContinuationSupport: () => true,
        placeCell: ({ cell }) => { placed.push(cell.index); f.world.set(key(cell.position), block(cell.name)); },
        settle: async () => {}, cleanup: async () => {}, now: () => 0, yieldControl: async () => {} });
    assert.equal(asks, 1);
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
