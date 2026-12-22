import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSchematicSite, schematicSiteEvaluatorPolicies } from '../../src/agent/library/schematic/site-evaluators.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const names = ['air', 'stone', 'poppy', 'chest', 'dirt', 'water'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
    name, stateId, defaultState: stateId, diggable: true,
    boundingBox: name === 'air' ? 'empty' : 'block',
}]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name) {
    const definition = definitions[name];
    return { ...definition, properties: {}, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
}

function fixture({ mode = 'delicate', world = new Map(), cells = ['stone'] } = {}) {
    const reads = [];
    let writes = 0;
    const bot = {
        world: {}, game: { dimension: 'overworld', minY: 0, height: 128 }, _client: { socket: {} },
        entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
        entities: {}, version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { reads.push(key(position)); return world.get(key(position)) ?? block('air'); },
        dig() { writes++; throw new Error('planning must not dig'); },
        placeBlock() { writes++; throw new Error('planning must not place'); },
    };
    const origin = { x: 0, y: 64, z: 0 };
    const schematic = { version: '1.21.6', origin, size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name, stateId: definitions[name].stateId, properties: {} })) };
    return { bot, schematic, reads, writes: () => writes, options: { policy: mode, Vec3Class: Vec3,
        now: () => 0, yieldControl: async () => {} } };
}

test('the evaluator boundary exposes only the three core policies', async () => {
    const f = fixture();
    assert.deepEqual(schematicSiteEvaluatorPolicies, ['delicate', 'clearing', 'raise']);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        { ...f.options, policy: 'destructive' }), /unsupported schematic evaluation policy/);
    assert.deepEqual(f.reads, []);
});

test('delicate remains fixed-origin, rejects protected mismatches, and proves placement support', async () => {
    const protectedSite = fixture({ world: new Map([['0,64,0', block('chest')]]) });
    await assert.rejects(evaluateSchematicSite(protectedSite.bot, protectedSite.schematic, protectedSite.options),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(protectedSite.reads, ['0,64,0']);
    assert.equal(protectedSite.writes(), 0);

    const supported = fixture({ world: new Map([['0,63,0', block('stone')]]) });
    const candidate = await evaluateSchematicSite(supported.bot, supported.schematic, supported.options);
    assert.deepEqual([candidate.dx, candidate.dz], [0, 0]);
    assert.deepEqual(candidate.site.plan.origin, supported.schematic.origin);
    assert.ok(supported.reads.includes('0,63,0'));
    assert.equal(supported.writes(), 0);
});

test('clearing planning recognizes reviewed vegetation without storing consent and rejects protected blocks', async () => {
    const vegetation = fixture({ mode: 'clearing', world: new Map([['0,64,0', block('poppy')]]) });
    const candidate = await evaluateSchematicSite(vegetation.bot, vegetation.schematic,
        { ...vegetation.options, radius: 0, threshold: 2 });
    assert.equal(candidate.obstructions, 1);
    assert.equal(candidate.site.snapshots[0].name, 'poppy');
    assert.equal(Object.hasOwn(candidate, 'consent'), false);
    assert.equal(Object.hasOwn(candidate.site, 'consent'), false);
    assert.equal(vegetation.writes(), 0);

    const protectedSite = fixture({ mode: 'clearing', world: new Map([['0,64,0', block('chest')]]) });
    await assert.rejects(evaluateSchematicSite(protectedSite.bot, protectedSite.schematic,
        { ...protectedSite.options, radius: 0, threshold: 2 }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(protectedSite.writes(), 0);
});

test('raise evaluates the lowest supported origin and rejects intersecting entities without mutation', async () => {
    const supported = fixture({ mode: 'raise', world: new Map([['0,63,0', block('stone')]]) });
    const candidate = await evaluateSchematicSite(supported.bot, supported.schematic, supported.options);
    assert.equal(candidate.complete, true);
    assert.equal(candidate.dy, 0);
    assert.equal(candidate.search.selection, 'lowest_safe_y');
    assert.equal(supported.writes(), 0);

    const occupied = fixture({ mode: 'raise', world: new Map([['0,63,0', block('stone')]]) });
    occupied.bot.entities = { 1: { position: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 } };
    await assert.rejects(evaluateSchematicSite(occupied.bot, occupied.schematic, occupied.options),
        { code: 'SCHEMATIC_NO_SITE' });
    assert.equal(occupied.writes(), 0);
});

test('planning results are request-scoped and deterministic without retaining site-selection state', async () => {
    const create = () => fixture({ mode: 'clearing', world: new Map([['0,64,0', block('poppy')]]) });
    const first = create();
    const second = create();
    const [left, right] = await Promise.all([
        evaluateSchematicSite(first.bot, first.schematic, { ...first.options, radius: 1, strategy: 'all', threshold: 2 }),
        evaluateSchematicSite(second.bot, second.schematic, { ...second.options, radius: 1, strategy: 'all', threshold: 2 }),
    ]);
    assert.deepEqual([left.dx, left.dz, left.obstructions], [right.dx, right.dz, right.obstructions]);
    assert.deepEqual(left.search, right.search);
    assert.equal(Object.hasOwn(left, 'selectionSnapshot'), false);
    assert.equal(first.writes() + second.writes(), 0);
});
