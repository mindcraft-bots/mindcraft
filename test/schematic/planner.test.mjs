import assert from 'node:assert/strict';
import test from 'node:test';
import { clearingCandidateOffsets, clearingPlannerLimits, createSchematicScanContext, planClearingSchematicSite,
    planSchematicSite } from '../../src/agent/library/schematic/planner.js';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS } from '../../src/agent/library/schematic/placement-options.js';
import { revalidateClearingSchematicSite } from '../../src/agent/library/schematic/site-validation.js';

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest'].map((name, stateId) =>
    [name, { name, stateId }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 256 } },
};

function block(name, { attached = null, diggable = true, properties = {} } = {}) {
    const definition = definitions[name];
    return { name, stateId: definition.stateId, diggable, boundingBox: name === 'air' ? 'empty' : 'block',
        entity: attached, getProperties: () => ({ ...properties }) };
}

function fixture(length = 1, values = new Map()) {
    const reads = [];
    let writes = 0;
    const bot = {
        world: {}, game: { dimension: 'overworld', minY: 0, height: 256 }, _client: { socket: {} }, entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) {
            reads.push(key(position));
            return values.has(key(position)) ? values.get(key(position)) : block('stone');
        },
        dig() { writes++; throw new Error('planner must not dig'); },
        placeBlock() { writes++; throw new Error('planner must not place'); },
    };
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: length, y: 1, z: 1 },
        cells: Array.from({ length }, (_, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name: 'stone', stateId: definitions.stone.stateId, properties: {} })) };
    return { bot, schematic, reads, writes: () => writes };
}

const options = (extra = {}) => ({ Vec3Class: Vec3, now: () => 0, yieldControl: async () => {}, ...extra });
const completePlan = (obstructions = 0) => ({ complete: true, obstructions,
    site: { complete: true, plan: { obstructions } } });

async function runPolicySearch(f, extra, evaluate) {
    return planSchematicSite(f.bot, f.schematic, { ...options(), policy: 'test', search: true, ...extra, evaluate });
}

test('default stepped offsets are deterministic, circular, nearest-first and first-valid wins', async () => {
    const offsets = clearingCandidateOffsets();
    assert.deepEqual(offsets, clearingCandidateOffsets({
        radius: DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
        step: DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
        strategy: DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy,
        bisectDepth: DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
    }));
    assert.deepEqual(offsets.slice(0, 5).map(({ dx, dz }) => [dx, dz]), [[0, 0], [-2, 0], [0, -2], [0, 2], [2, 0]]);
    assert.ok(offsets.every(({ dx, dz }) => dx * dx + dz * dz <= 16 && dx % 2 === 0 && dz % 2 === 0));

    const f = fixture(1, new Map([['0,64,0', block('poppy')]]));
    const result = await planClearingSchematicSite(f.bot, f.schematic, options({ threshold: 1 }));
    assert.deepEqual([result.dx, result.dz, result.obstructions], [-2, 0, 0]);
    assert.equal(result.search.strategy, 'stepped');
    assert.equal(result.search.step, 2);
    assert.equal(result.search.selection, 'first_valid');
    assert.deepEqual(f.reads, ['0,64,0', '-2,64,0']);
    assert.equal(result.complete, true);
    assert.equal(f.writes(), 0);
});

test('clearing with horizontal search disabled inspects only the requested origin', async () => {
    const f = fixture(1, new Map([['0,64,0', block('poppy')]]));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic,
        options({ radius: 1, strategy: 'all', threshold: 1, horizontalSearch: false })),
    { code: 'SCHEMATIC_NO_SITE' });
    assert.deepEqual(f.reads, ['0,64,0']);
    assert.equal(f.writes(), 0);
});

test('all and bisect sampling preserve deterministic distance and midpoint ties', () => {
    assert.deepEqual(clearingCandidateOffsets({ radius: 1, strategy: 'all' }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-1, 0], [0, -1], [0, 1], [1, 0]]);
    assert.deepEqual(clearingCandidateOffsets({ radius: 2, strategy: 'bisect', step: 2, bisectDepth: 0 })
        .map(({ dx, dz }) => [dx, dz]), [[0, 0]]);
    assert.deepEqual(clearingCandidateOffsets({ radius: 2, strategy: 'bisect', step: 2, bisectDepth: 1 })
        .map(({ dx, dz }) => [dx, dz]), [[0, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]]);
    assert.throws(() => clearingCandidateOffsets({ radius: 2, strategy: 'bisect', bisectDepth: 4 }), /bisect depth/);
});

test('strict threshold pruning never qualifies an incomplete candidate', async () => {
    const f = fixture(2, new Map([['0,64,0', block('poppy')]]));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0, threshold: 1 })),
        { code: 'SCHEMATIC_NO_SITE' });
    assert.deepEqual(f.reads, ['0,64,0']);
    assert.equal(f.writes(), 0);
});

test('exhaustive selection prunes only when a partial score cannot beat its incumbent', async () => {
    const f = fixture(2, new Map([['0,64,0', block('poppy')], ['1,64,0', block('stone')], ['-2,64,0', block('poppy')]]));
    const read = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        if (position.z !== 0 || position.x < 0 || position.x >= 2) {
            f.reads.push(key(position));
            return block('poppy');
        }
        return read(position);
    };
    const result = await planClearingSchematicSite(f.bot, f.schematic,
        options({ radius: 2, threshold: 3, selection: 'exhaustive' }));
    assert.deepEqual([result.dx, result.dz, result.obstructions], [0, 0, 1]);
    assert.equal(result.search.candidatesVisited, 5);
    assert.equal(result.search.selection, 'exhaustive');
    // The center establishes a one-obstruction incumbent; every remaining candidate is pruned on its first mismatch.
    assert.equal(f.reads.length, 6);
    assert.equal(result.search.reads, f.reads.length);
});

test('excluded legacy selection policy is rejected before reading the world', async () => {
    const f = fixture(1, new Map([['0,64,0', block('poppy')]]));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic,
        options({ radius: 0, threshold: 2, strategy: 'all', selection: 'best' })), /first_valid or exhaustive/);
    assert.deepEqual(f.reads, []);
});

test('protected blocks cannot qualify and planning never mutates the world', async () => {
    const f = fixture(1, new Map([['0,64,0', block('chest')]]));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0 })),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(f.writes(), 0);
});

test('interruption and world replacement abort instead of returning partial evidence', async () => {
    const interrupted = fixture(2);
    interrupted.bot.blockAt = (position) => {
        interrupted.reads.push(key(position));
        interrupted.bot.interrupt_code = true;
        return block('stone');
    };
    await assert.rejects(planClearingSchematicSite(interrupted.bot, interrupted.schematic, options({ radius: 0 })),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(interrupted.reads.length, 1);

    const replaced = fixture(1);
    replaced.bot.blockAt = (position) => {
        replaced.reads.push(key(position));
        replaced.bot.world = {};
        return block('stone');
    };
    await assert.rejects(planClearingSchematicSite(replaced.bot, replaced.schematic, options({ radius: 0 })),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
});

test('fake monotonic clock and read limit bound the search', async () => {
    const timed = fixture(1);
    let time = 0;
    await assert.rejects(planClearingSchematicSite(timed.bot, timed.schematic,
        options({ radius: 0, now: () => (time += 600), maxDurationMs: 1_000 })), { code: 'SCHEMATIC_SITE_BUDGET' });

    const bounded = fixture(2);
    await assert.rejects(planClearingSchematicSite(bounded.bot, bounded.schematic,
        options({ radius: 0, maxWorldReads: 1 })), { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.equal(bounded.reads.length, 1);
    assert.equal(clearingPlannerLimits.maxWorldReads, 250_000);
    assert.equal(clearingPlannerLimits.maxDurationMs, 2_000);
});

test('one shared scan context accounts reads across planner calls without resetting its budget', async () => {
    const f = fixture(1);
    const context = createSchematicScanContext(f.bot, options({ maxWorldReads: 1 }));
    const first = await planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0, scanContext: context }));
    assert.equal(first.search.reads, 1);
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0, scanContext: context })),
        { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.equal(context.stats.reads, 1);
});

test('candidate orchestration yields within large candidates and between candidates', async () => {
    const f = fixture(130, new Map([['0,64,0', block('poppy')], ['129,64,0', block('poppy')]]));
    let yields = 0;
    const result = await planClearingSchematicSite(f.bot, f.schematic,
        options({ radius: 1, strategy: 'all', threshold: 2, yieldControl: () => { yields++; return Promise.resolve(); } }));
    assert.deepEqual([result.dx, result.dz, result.obstructions], [-1, 0, 1]);
    assert.equal(result.search.reads, 260);
    assert.equal(result.search.candidatesVisited, 2);
    assert.equal(yields, 3); // two 128-cell checkpoints plus a candidate-boundary yield
});

test('a read-budget stop inside a later candidate refuses the earlier incumbent as a partial scan', async () => {
    const f = fixture(2, new Map([['0,64,0', block('poppy')]]));
    const context = createSchematicScanContext(f.bot, options({ maxWorldReads: 3 }));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic,
        options({ radius: 1, strategy: 'all', threshold: 3, selection: 'exhaustive', scanContext: context })),
    { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.equal(context.stats.reads, 3);
    assert.equal(f.writes(), 0);
});

test('fresh pre-edit revalidation accepts unchanged snapshots and rejects stale terrain', async () => {
    const f = fixture(1);
    const candidate = await planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0 }));
    const fresh = await revalidateClearingSchematicSite(f.bot, candidate, options());
    assert.equal(fresh.reads, 1);

    f.bot.blockAt = () => block('poppy');
    await assert.rejects(revalidateClearingSchematicSite(f.bot, candidate, options()), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.equal(f.writes(), 0);
});

test('fresh validation rechecks interruption and refuses unreadable or protected site states', async () => {
    const interrupted = fixture(1);
    const candidate = await planClearingSchematicSite(interrupted.bot, interrupted.schematic, options({ radius: 0 }));
    interrupted.bot.interrupt_code = true;
    await assert.rejects(revalidateClearingSchematicSite(interrupted.bot, candidate, options()),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });

    const protectedSite = fixture(1);
    const protectedCandidate = await planClearingSchematicSite(protectedSite.bot, protectedSite.schematic, options({ radius: 0 }));
    const originalSnapshot = protectedCandidate.site.snapshots[0];
    const chest = block('chest');
    const forgedCandidate = { ...protectedCandidate, site: { ...protectedCandidate.site,
        snapshots: [Object.freeze({ ...originalSnapshot, name: 'chest', stateId: definitions.chest.stateId, diggable: true })] } };
    protectedSite.bot.blockAt = () => chest;
    await assert.rejects(revalidateClearingSchematicSite(protectedSite.bot, forgedCandidate, options()),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
});

test('candidate and fresh-site checks allow air placement and reviewed vegetation only', async () => {
    const airSite = fixture(1, new Map([['0,64,0', block('air')]]));
    const candidate = await planClearingSchematicSite(airSite.bot, airSite.schematic, options({ radius: 0, threshold: 2 }));
    assert.equal(candidate.obstructions, 1);
    assert.equal((await revalidateClearingSchematicSite(airSite.bot, candidate, options())).reads, 1);

    const unsafe = fixture(1, new Map([['0,64,0', block('stone')]]));
    unsafe.schematic = { ...unsafe.schematic, cells: [{ ...unsafe.schematic.cells[0], name: 'air', stateId: definitions.air.stateId }] };
    await assert.rejects(planClearingSchematicSite(unsafe.bot, unsafe.schematic, options({ radius: 0, threshold: 2 })),
        { code: 'SCHEMATIC_SITE_UNSAFE' });
});

test('planning and site revalidation retain the complete declared grid including air margins', async () => {
    const size = { x: 3, y: 2, z: 2 };
    const origin = { x: 0, y: 64, z: 0 };
    const cells = Array.from({ length: size.x * size.y * size.z }, (_, index) => {
        const y = Math.floor(index / (size.x * size.z));
        const withinLayer = index % (size.x * size.z);
        const position = { x: origin.x + withinLayer % size.x, y: origin.y + y,
            z: origin.z + Math.floor(withinLayer / size.x) };
        const name = index === 4 ? 'stone' : 'air';
        return { index, position, name, stateId: definitions[name].stateId, properties: {} };
    });
    const observed = new Map(cells.map((cell) => [key(cell.position), block(cell.name)]));
    const f = fixture(1, observed);
    f.schematic = { version: '1.21.6', origin, size, cells };

    const candidate = await planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0, threshold: 13 }));
    assert.deepEqual(candidate.site.plan.size, size);
    assert.equal(candidate.site.plan.cells.length, 12);
    assert.deepEqual(candidate.site.plan.cells[0].position, origin);
    assert.deepEqual(candidate.site.plan.cells.at(-1).position, { x: 2, y: 65, z: 1 });
    assert.equal(candidate.site.snapshots.length, 12);
    assert.equal(candidate.search.reads, 12);

    const fresh = await revalidateClearingSchematicSite(f.bot, candidate, options());
    assert.equal(fresh.reads, 12);
    assert.equal(f.reads.length, 24);
});

test('budgets cannot be raised above the hard runtime maxima', async () => {
    const f = fixture(1);
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic,
        options({ maxWorldReads: 250_001 })), /budgets may only be reduced/);
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic,
        options({ maxDurationMs: 2_001 })), /budgets may only be reduced/);
});

test('shared search ranks same-height distance before signed surface offsets and accepts both endpoints', async () => {
    const f = fixture();
    const visited = [];
    const selected = await runPolicySearch(f, { radius: 1, strategy: 'all' }, async (schematic) => {
        visited.push({ ...schematic.origin });
        const { x, y, z } = schematic.origin;
        return (x === -1 && y === 64 && z === 0) || (x === 0 && y === 63 && z === 0)
            ? completePlan() : { complete: false };
    });
    assert.deepEqual(selected.site.plan, { obstructions: 0 });
    assert.deepEqual(visited.slice(0, 2), [{ x: 0, y: 64, z: 0 }, { x: -1, y: 64, z: 0 }]);
    assert.deepEqual([selected.dx, selected.dy, selected.dz], [-1, 0, 0]);

    const endpoint = fixture();
    const endpointVisited = [];
    const negativeEndpoint = await runPolicySearch(endpoint, { radius: 0, strategy: 'all' }, async (schematic) => {
        endpointVisited.push(schematic.origin.y);
        return schematic.origin.y === 61 ? completePlan() : { complete: false };
    });
    assert.equal(negativeEndpoint.dy, -3);
    assert.deepEqual(endpointVisited, [64, 63, 65, 62, 66, 61]);
});

test('search preserves stepped and bisect sampling and exhaustive score/tie compatibility', async () => {
    for (const sampling of [
        { radius: 2, strategy: 'stepped', step: 2 },
        { radius: 2, strategy: 'bisect', step: 2, bisectDepth: 1 },
    ]) {
        const f = fixture();
        const visited = [];
        const result = await runPolicySearch(f, { ...sampling, selection: 'exhaustive' }, async (schematic) => {
            visited.push(schematic.origin);
            return completePlan(schematic.origin.y === 63 ? 1 : 2);
        });
        const horizontal = new Set(visited.map(({ x, z }) => `${x},${z}`));
        assert.deepEqual([...horizontal], clearingCandidateOffsets(sampling).map(({ dx, dz }) => `${dx},${dz}`));
        assert.equal(result.site.plan.obstructions, 1);
        assert.equal(result.dy, -1);
        assert.equal(result.search.selection, 'exhaustive');
        assert.equal(result.search.candidatesTotal, horizontal.size * 7);
    }

    const tied = fixture();
    const tie = await runPolicySearch(tied, { radius: 0, strategy: 'all', selection: 'exhaustive' }, async (schematic) =>
        schematic.origin.y === 63 || schematic.origin.y === 65 ? completePlan(1) : { complete: false });
    assert.equal(tie.dy, -1);
});

test('surface search applies verified dimension limits before evaluation and shares one read budget', async () => {
    const bounded = fixture();
    bounded.bot.registry = { ...registry, dimensionsByName: { overworld: { name: 'overworld', minY: 63, height: 2 } } };
    bounded.bot.game.minY = 63;
    bounded.bot.game.height = 2;
    bounded.schematic = { ...bounded.schematic, size: { x: 1, y: 2, z: 1 } };
    const visited = [];
    await assert.rejects(runPolicySearch(bounded, { radius: 0, strategy: 'all' }, async (schematic) => {
        visited.push(schematic.origin.y);
        return { complete: false };
    }), { code: 'SCHEMATIC_NO_SITE' });
    assert.deepEqual(visited, [63]);

    const limited = fixture();
    const context = createSchematicScanContext(limited.bot, options({ maxWorldReads: 1 }));
    await assert.rejects(runPolicySearch(limited, { radius: 0, strategy: 'all', scanContext: context },
        async (schematic, scan) => {
            await scan.readBlock(Vec3, schematic.origin);
            return { complete: false };
        }), { code: 'SCHEMATIC_SITE_BUDGET' });
    assert.equal(context.stats.reads, 1);
    assert.equal(context.stats.candidatesVisited, 2);
});

test('search-disabled policy planning evaluates only the exact requested origin', async () => {
    const f = fixture();
    f.bot.registry = { ...registry, dimensionsByName: undefined };
    f.bot.game.minY = undefined;
    f.bot.game.height = undefined;
    const visited = [];
    const result = await planSchematicSite(f.bot, f.schematic, { ...options(), policy: 'test', search: false,
        radius: 4, evaluate: async (schematic) => {
            visited.push(schematic.origin);
            return completePlan();
        } });
    assert.deepEqual(visited, [{ x: 0, y: 64, z: 0 }]);
    assert.deepEqual([result.dx, result.dy, result.dz], [0, 0, 0]);
});
