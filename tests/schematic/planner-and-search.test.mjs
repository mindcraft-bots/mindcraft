import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import settings from '../../settings.js';
import { candidateOffsets, generateCandidateOrigins, generateSurfaceCandidateOrigins } from '../../src/agent/library/schematic/candidate-generator.js';
import { clearingCandidateOffsets, clearingPlannerLimits, createSchematicScanContext, planClearingSchematicSite,
    planRaiseSchematicSite, planSchematicSite }
    from '../../src/agent/library/schematic/planner.js';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS, resolveSchematicPlacementOptions }
    from '../../src/agent/library/schematic/placement-options.js';
import { createSchematicRejectionEvidence } from '../../src/agent/library/schematic/site-validation.js';
import { createRaiseSiteEvaluator } from '../../src/agent/library/schematic/raise-planner.js';

// Consolidated from candidate-generator.test.mjs; local declarations preserve fixture isolation.
{
test('candidate generation is lazy, origin-first, disk ordered, and stably deduplicated', () => {
    const stream = generateCandidateOrigins({ origin: { x: 10, y: 64, z: -4 },
        scopes: ['origin', 'disk', 'disk'], radius: 1, strategy: 'all' });
    assert.equal(typeof stream.next, 'function');
    assert.deepEqual([...stream].map(({ x, y, z }) => [x, y, z]), [
        [10, 64, -4], [9, 64, -4], [10, 64, -5], [10, 64, -3], [11, 64, -4],
    ]);
});

test('all, stepped, and bisect preserve their deterministic horizontal samples', () => {
    assert.deepEqual(candidateOffsets({ radius: 1, strategy: 'all' }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-1, 0], [0, -1], [0, 1], [1, 0]]);
    assert.deepEqual(candidateOffsets({ radius: 2, strategy: 'stepped', step: 2 }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-2, 0], [0, -2], [0, 2], [2, 0]]);
    assert.deepEqual(candidateOffsets({ radius: 2, strategy: 'bisect', step: 2, bisectDepth: 1 }).map(({ dx, dz }) => [dx, dz]),
        [[0, 0], [-1, -1], [-1, 1], [1, -1], [1, 1]]);
});

test('vertical scopes increase absolute displacement, prefer positive ties, and respect Y bounds', () => {
    const candidates = [...generateCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, scopes: ['origin', 'vertical'],
        maxVerticalShift: 3, strategy: 'all', minY: 63, maxY: 66 })];
    assert.deepEqual(candidates.map(({ y, dy, scope }) => [y, dy, scope]), [
        [64, 0, 'origin'], [65, 1, 'vertical'], [63, -1, 'vertical'], [66, 2, 'vertical'],
    ]);
});

test('raise-style vertical generation can be constrained to upward shifts', () => {
    const candidates = [...generateCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, scopes: ['vertical'],
        maxVerticalShift: 5, step: 2, strategy: 'stepped', allowNegativeVertical: false, minY: 64, maxY: 68 })];
    assert.deepEqual(candidates.map(({ dy }) => dy), [2, 4]);
});

test('surface anchors rank height before distance and preserve signed endpoint and X/Z ties', () => {
    const candidates = [...generateSurfaceCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, radius: 1,
        strategy: 'all', minY: 61, maxY: 67 })];
    assert.deepEqual(candidates.slice(0, 5).map(({ dx, dy, dz }) => [dx, dy, dz]), [
        [0, 0, 0], [-1, 0, 0], [0, 0, -1], [0, 0, 1], [1, 0, 0],
    ]);
    assert.deepEqual(candidates.slice(5, 10).map(({ dx, dy, dz }) => [dx, dy, dz]), [
        [0, -1, 0], [0, 1, 0], [-1, -1, 0], [0, -1, -1], [0, -1, 1],
    ]);
    assert.deepEqual(candidates.slice(25, 30).map(({ dx, dy, dz }) => [dx, dy, dz]), [
        [0, -3, 0], [0, 3, 0], [-1, -3, 0], [0, -3, -1], [0, -3, 1],
    ]);
    assert.ok(candidates.some(({ dx, dy, dz }) => dx === 0 && dy === 3 && dz === 0));
    assert.equal(candidates.some(({ dy }) => Math.abs(dy) > 3), false);
});

test('radius zero retains all signed anchors, bounds filter endpoints, and the origin is unique', () => {
    const candidates = [...generateSurfaceCandidateOrigins({ origin: { x: 0, y: 64, z: 0 }, radius: 0,
        strategy: 'all', minY: 62, maxY: 67 })];
    assert.deepEqual(candidates.map(({ dy }) => dy), [0, -1, 1, -2, 2, 3]);
    assert.equal(candidates.filter(({ x, y, z }) => x === 0 && y === 64 && z === 0).length, 1);
});
}

// Consolidated from planner.test.mjs; local declarations preserve fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest', 'dirt', 'torch', 'water'].map((name, stateId) =>
    [name, { name, stateId, boundingBox: name === 'air' ? 'empty' : 'block' }]));
definitions.dirt.defaultState = definitions.dirt.stateId;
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

function supportFixture(size, occupied, values = new Map()) {
    const f = fixture(1, values);
    const origin = { x: 0, y: 64, z: 0 };
    const occupiedKeys = new Set(occupied.map(({ x, y, z }) => `${x},${y},${z}`));
    const cells = [];
    for (let y = 0; y < size.y; y++) {
        for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
                const name = occupiedKeys.has(`${x},${y},${z}`) ? 'stone' : 'air';
                cells.push({ index: cells.length, position: { x, y: origin.y + y, z },
                    name, stateId: definitions[name].stateId, properties: {} });
            }
        }
    }
    f.schematic = { version: '1.21.6', origin, size, cells };
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (values.has(key(position))) return values.get(key(position));
        return block('air');
    };
    return f;
}

function raiseFixture(size, occupied, values = new Map()) {
    const origin = { x: 0, y: 64, z: 0 };
    const occupiedKeys = new Set(occupied.map(({ x, y, z }) => `${x},${y},${z}`));
    const cells = [];
    for (let y = 0; y < size.y; y++) {
        for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
                const name = occupiedKeys.has(`${x},${y},${z}`) ? 'stone' : 'air';
                const position = { x: origin.x + x, y: origin.y + y, z: origin.z + z };
                cells.push({ index: cells.length, position, name, stateId: definitions[name].stateId, properties: {} });
            }
        }
    }
    const f = fixture(1, values);
    f.schematic = { version: '1.21.6', origin, size, cells };
    f.bot.entities = {};
    f.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (values.has(key(position))) return values.get(key(position));
        const target = cells.find((cell) => key(cell.position) === key(position));
        return target ? block(target.name) : block('air');
    };
    return f;
}

function raiseWorld(entries) {
    return new Map(entries.map(([position, name]) => [position, name === null ? null : block(name)]));
}

function raiseEvaluator(f) {
    const scanContext = createSchematicScanContext(f.bot, options());
    scanContext.enableSnapshotReuse();
    return createRaiseSiteEvaluator(f.bot, f.schematic, { ...options(), scanContext });
}

const options = (extra = {}) => ({ Vec3Class: Vec3, now: () => 0, yieldControl: async () => {}, ...extra });
const completePlan = (obstructions = 0) => ({ complete: true, obstructions,
    site: { complete: true, plan: { obstructions } } });

function runPolicySearch(f, extra, evaluate) {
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
    (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        assert.equal(error.evidence.evaluatedCandidates, 1);
        assert.equal(error.evidence.blocker, null);
        return true;
    });
    assert.equal(context.stats.reads, 3);
    assert.equal(context.stats.candidatesVisited, 2);
    assert.equal(f.writes(), 0);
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
    const selected = await runPolicySearch(f, { radius: 1, strategy: 'all' }, (schematic) => {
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
    const negativeEndpoint = await runPolicySearch(endpoint, { radius: 0, strategy: 'all' }, (schematic) => {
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
        const result = await runPolicySearch(f, { ...sampling, selection: 'exhaustive' }, (schematic) => {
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
    const tie = await runPolicySearch(tied, { radius: 0, strategy: 'all', selection: 'exhaustive' }, (schematic) =>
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
    await assert.rejects(runPolicySearch(bounded, { radius: 0, strategy: 'all' }, (schematic) => {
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

test('unavailable observations retain only bounded evidence from the closest evaluated candidate', async () => {
    const f = fixture();
    const read = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        return position.y === 64 ? null : read(position);
    };
    await assert.rejects(runPolicySearch(f, { radius: 0, strategy: 'all' }, async (schematic, scan) => {
        await scan.readSnapshot(Vec3, schematic.origin);
        return { complete: false };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_NO_SITE');
        assert.deepEqual(error.evidence.requestedOrigin, { x: 0, y: 64, z: 0 });
        assert.deepEqual(error.evidence.placementOrigin, { x: 0, y: 64, z: 0 });
        assert.equal(error.evidence.reason, 'unavailable');
        assert.deepEqual(error.evidence.observationPosition, { x: 0, y: 64, z: 0 });
        assert.equal(error.evidence.blocker, null);
        assert.equal(error.evidence.missingSupportCount, null);
        assert.equal(error.evidence.candidateDistanceSquared, 0);
        return true;
    });
});

test('nearest rejection evidence uses squared three-dimensional distance then candidate rank', async () => {
    const f = fixture();
    await assert.rejects(runPolicySearch(f, { radius: 1, strategy: 'all' }, (schematic) => {
        const { x, y, z } = schematic.origin;
        if (x === -1 && y === 64 && z === 0 || x === 0 && y === 63 && z === 0) {
            return { complete: false, evidence: { reason: 'obstruction',
                blocker: { name: 'chest', position: { x, y, z } },
                remedy: { clearing: 'cannot_help', destructive: 'unavailable' } } };
        }
        return { complete: false };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_NO_SITE');
        assert.deepEqual(error.evidence.placementOrigin, { x: -1, y: 64, z: 0 });
        assert.equal(error.evidence.candidateDistanceSquared, 1);
        assert.equal(error.evidence.candidateRank, 1);
        assert.deepEqual(error.evidence.blocker, { name: 'chest', position: { x: -1, y: 64, z: 0 } });
        assert.equal(error.evidence.remedy.clearing, 'cannot_help');
        assert.equal(error.evidence.remedy.destructive, 'unavailable');
        return true;
    });
});

test('nearest rejection ranks the evaluated placement coordinate instead of the candidate anchor', async () => {
    const f = fixture();
    await assert.rejects(runPolicySearch(f, { radius: 1, strategy: 'all' }, (schematic) => {
        const { x, y, z } = schematic.origin;
        if (x === -1 && y === 64 && z === 0) {
            return { complete: false, evidence: { placementOrigin: { x: 0, y: 64, z: 0 }, reason: 'missing_support',
                observationPosition: { x: 0, y: 63, z: 0 }, missingSupportCount: 2,
                remedy: { clearing: 'does_not_resolve', destructive: 'does_not_resolve' } } };
        }
        if (x === 0 && y === 63 && z === 0) {
            return { complete: false, evidence: { placementOrigin: { x: 2, y: 64, z: 0 }, reason: 'obstruction',
                blocker: { name: 'chest', position: { x: 2, y: 64, z: 0 } } } };
        }
        return { complete: false };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_NO_SITE');
        assert.deepEqual(error.evidence.placementOrigin, { x: 0, y: 64, z: 0 });
        assert.equal(error.evidence.candidateDistanceSquared, 0);
        assert.equal(error.evidence.candidateRank, 1);
        assert.equal(error.evidence.missingSupportCount, 2);
        return true;
    });
});

test('resource shortages keep nearest geometric rejection priority and do not stop later buildable search', async (t) => {
    const resourceEvidence = createSchematicRejectionEvidence({ baseOrigin: { x: -1, y: 64, z: 0 },
        placementOrigin: { x: -1, y: 66, z: 0 }, elevation: 2, reason: 'insufficient_resources',
        resourceShortfall: { required: 2, available: 0, missing: 2,
            diagnostic: 'Elevated survival pillar requires 2 eligible disposable blocks after schematic reservations; 0 are available.' } });

    await t.test('nearer geometry rejection remains selected over a farther resource rejection', async () => {
        const f = fixture();
        await assert.rejects(runPolicySearch(f, { radius: 1, strategy: 'all' }, (schematic) => {
            const { x, y, z } = schematic.origin;
            if (x === 0 && y === 64 && z === 0) return { complete: false, evidence: { placementOrigin: schematic.origin,
                reason: 'missing_support', observationPosition: { x: 0, y: 63, z: 0 }, missingSupportCount: 1 } };
            if (x === -1 && y === 64 && z === 0) return { complete: false, evidence: resourceEvidence };
            return { complete: false };
        }), (error) => {
            assert.equal(error.evidence.reason, 'missing_support');
            assert.deepEqual(error.evidence.placementOrigin, { x: 0, y: 64, z: 0 });
            return true;
        });
    });

    await t.test('a resource-rejected candidate does not prevent a later buildable candidate', async () => {
        const f = fixture();
        const result = await runPolicySearch(f, { radius: 1, strategy: 'all' }, (schematic) => {
            if (schematic.origin.x === 0 && schematic.origin.y === 64 && schematic.origin.z === 0) {
                return { complete: false, evidence: resourceEvidence };
            }
            return completePlan();
        });
        assert.equal(result.complete, true);
        assert.equal(result.search.candidatesVisited, 2);
        assert.deepEqual([result.dx, result.dz], [-1, 0]);
    });
});

test('resource rejection evidence normalizes bounded candidate context and freezes nested counts', () => {
    const evidence = createSchematicRejectionEvidence({ requestedOrigin: { x: 0, y: 64, z: 0 },
        baseOrigin: { x: 4, y: 61, z: -2 }, placementOrigin: { x: 4, y: 67, z: -2 }, elevation: 6,
        reason: 'insufficient_resources', resourceShortfall: { required: 12, available: 5, missing: 7,
            diagnostic: `Missing 7 eligible blocks after schematic reservations. ${'x'.repeat(600)}`, inventory: ['raw'] } });

    assert.equal(evidence.reason, 'insufficient_resources');
    assert.deepEqual(evidence.baseOrigin, { x: 4, y: 61, z: -2 });
    assert.deepEqual(evidence.placementOrigin, { x: 4, y: 67, z: -2 });
    assert.equal(evidence.elevation, 6);
    assert.deepEqual(evidence.resourceShortfall, { required: 12, available: 5, missing: 7,
        diagnostic: `Missing 7 eligible blocks after schematic reservations. ${'x'.repeat(512 - 'Missing 7 eligible blocks after schematic reservations. '.length)}` });
    assert.equal(Object.isFrozen(evidence), true);
    assert.equal(Object.isFrozen(evidence.baseOrigin), true);
    assert.equal(Object.isFrozen(evidence.resourceShortfall), true);
    assert.equal('inventory' in evidence.resourceShortfall, false);
});

test('malformed resource rejection context is downgraded to unavailable evidence', () => {
    const base = { x: 1, y: 60, z: 2 };
    const valid = { requestedOrigin: { x: 0, y: 64, z: 0 }, baseOrigin: base,
        placementOrigin: { x: 1, y: 64, z: 2 }, elevation: 4, reason: 'insufficient_resources',
        resourceShortfall: { required: 8, available: 3, missing: 5, diagnostic: '5 eligible blocks are needed' } };
    const malformed = [
        { ...valid, resourceShortfall: { ...valid.resourceShortfall, required: -1 } },
        { ...valid, resourceShortfall: { ...valid.resourceShortfall, missing: 4 } },
        { ...valid, baseOrigin: null },
        { ...valid, placementOrigin: { x: 1, y: 65, z: 2 } },
        { ...valid, elevation: 33 },
        { ...valid, resourceShortfall: { ...valid.resourceShortfall, diagnostic: '' } },
    ];

    for (const context of malformed) {
        const evidence = createSchematicRejectionEvidence(context);
        assert.equal(evidence.reason, 'unavailable');
        assert.equal(evidence.baseOrigin, null);
        assert.equal(evidence.elevation, null);
        assert.equal(evidence.resourceShortfall, null);
    }
});

test('ranked and search-stop rejection evidence preserve normalized resource context', async () => {
    const resourceEvidence = createSchematicRejectionEvidence({
        baseOrigin: { x: 0, y: 64, z: 0 }, placementOrigin: { x: 0, y: 66, z: 0 }, elevation: 2,
        reason: 'insufficient_resources', resourceShortfall: { required: 9, available: 4, missing: 5,
            diagnostic: '5 eligible blocks are needed after schematic reservations' },
    });
    const rankedFixture = fixture();
    await assert.rejects(runPolicySearch(rankedFixture, { radius: 0 }, () => ({ complete: false, evidence: resourceEvidence })),
        (error) => {
            assert.equal(error.code, 'SCHEMATIC_NO_SITE');
            assert.equal(error.evidence.reason, 'insufficient_resources');
            assert.deepEqual(error.evidence.baseOrigin, { x: 0, y: 64, z: 0 });
            assert.equal(error.evidence.elevation, 2);
            assert.deepEqual(error.evidence.resourceShortfall, resourceEvidence.resourceShortfall);
            assert.equal(Object.isFrozen(error.evidence.resourceShortfall), true);
            return true;
        });

    const stoppedFixture = fixture();
    const scanContext = createSchematicScanContext(stoppedFixture.bot, options({ maxWorldReads: 1 }));
    await assert.rejects(runPolicySearch(stoppedFixture, { radius: 1, scanContext }, async (schematic, scan) => {
        if (schematic.origin.x === 0 && schematic.origin.y === 64 && schematic.origin.z === 0) {
            return { complete: false, evidence: resourceEvidence };
        }
        await scan.readBlock(Vec3, schematic.origin);
        await scan.readBlock(Vec3, { ...schematic.origin, x: schematic.origin.x + 1 });
        return { complete: false };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        assert.equal(error.evidence.reason, 'insufficient_resources');
        assert.deepEqual(error.evidence.baseOrigin, { x: 0, y: 64, z: 0 });
        assert.equal(error.evidence.elevation, 2);
        assert.deepEqual(error.evidence.resourceShortfall, resourceEvidence.resourceShortfall);
        assert.equal(Object.isFrozen(error.evidence.resourceShortfall), true);
        return true;
    });
});

test('budget-truncated search preserves its budget code and marks evaluated-only evidence', async () => {
    const f = fixture();
    const context = createSchematicScanContext(f.bot, options({ maxWorldReads: 2 }));
    await assert.rejects(runPolicySearch(f, { radius: 0, strategy: 'all', scanContext: context }, async (schematic, scan) => {
        await scan.readBlock(Vec3, schematic.origin);
        return { complete: false, evidence: { reason: 'policy_rejection' } };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.match(error.message, /world-read budget/);
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        assert.equal(error.evidence.evaluatedCandidates, 2);
        assert.equal(error.evidence.candidateDistanceSquared, 0);
        assert.equal(error.evidence.blocker, null);
        assert.equal(error.evidence.missingSupportCount, null);
        return true;
    });
    assert.equal(context.stats.reads, 2);
});

test('budget evidence excludes an interrupted first candidate and does not select an earlier policy incumbent', async () => {
    const partial = fixture();
    const firstContext = createSchematicScanContext(partial.bot, options({ maxWorldReads: 1 }));
    await assert.rejects(runPolicySearch(partial, { radius: 0, scanContext: firstContext }, async (schematic, scan) => {
        await scan.readBlock(Vec3, schematic.origin);
        await scan.readBlock(Vec3, { ...schematic.origin, x: schematic.origin.x + 1 });
        return { complete: false };
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.evaluatedCandidates, 0);
        assert.deepEqual(error.evidence.requestedOrigin, partial.schematic.origin);
        assert.equal(error.evidence.blocker, null);
        assert.equal(error.evidence.missingSupportCount, null);
        return true;
    });
    assert.equal(firstContext.stats.candidatesVisited, 1);
    assert.equal(firstContext.stats.reads, 1);

    const later = fixture();
    const laterContext = createSchematicScanContext(later.bot, options({ maxWorldReads: 1 }));
    await assert.rejects(runPolicySearch(later, { radius: 0, selection: 'exhaustive', scanContext: laterContext },
        async (schematic, scan) => {
            await scan.readBlock(Vec3, schematic.origin);
            return completePlan(1);
        }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.evaluatedCandidates, 1);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        return true;
    });
    assert.equal(laterContext.stats.candidatesVisited, 2);
    assert.equal(laterContext.stats.reads, 1);
    assert.equal(later.writes(), 0);
});

test('deadline between candidates reports completed rejections without counting the next candidate', async () => {
    const f = fixture();
    let time = 0;
    const context = createSchematicScanContext(f.bot, options({ now: () => time, maxDurationMs: 1,
        yieldControl: () => { time = 1; return Promise.resolve(); } }));
    await assert.rejects(runPolicySearch(f, { radius: 0, scanContext: context }, (schematic) => {
        throw Object.assign(new Error('unsafe site'), { code: 'SCHEMATIC_SITE_UNSAFE',
            evidence: { reason: 'obstruction', blocker: { name: 'chest', position: schematic.origin } } });
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.truncationReason, 'deadline');
        assert.equal(error.evidence.evaluatedCandidates, 1);
        assert.equal(error.evidence.blocker.name, 'chest');
        return true;
    });
    assert.equal(context.stats.candidatesVisited, 1);
});

test('clearing rejection evidence distinguishes consented vegetation from unavailable destructive removal', async () => {
    const f = fixture(1, new Map([['0,64,0', block('poppy')]]));
    await assert.rejects(planClearingSchematicSite(f.bot, f.schematic, options({ radius: 0, threshold: 1 })), (error) => {
        assert.equal(error.code, 'SCHEMATIC_NO_SITE');
        assert.equal(error.evidence.reason, 'obstruction');
        assert.deepEqual(error.evidence.placementOrigin, { x: 0, y: 64, z: 0 });
        assert.deepEqual(error.evidence.blocker, { name: 'poppy', position: { x: 0, y: 64, z: 0 } });
        assert.equal(error.evidence.remedy.clearing, 'could_help_with_consent');
        assert.equal(error.evidence.remedy.destructive, 'unavailable');
        return true;
    });
});

test('search-disabled policy planning evaluates only the exact requested origin', async () => {
    const f = fixture();
    f.bot.registry = { ...registry, dimensionsByName: undefined };
    f.bot.game.minY = undefined;
    f.bot.game.height = undefined;
    const visited = [];
    const result = await planSchematicSite(f.bot, f.schematic, { ...options(), policy: 'test', search: false,
        radius: 4, evaluate: (schematic) => {
            visited.push(schematic.origin);
            return completePlan();
        } });
    assert.deepEqual(visited, [{ x: 0, y: 64, z: 0 }]);
    assert.deepEqual([result.dx, result.dy, result.dz], [0, 0, 0]);
});

test('site search applies elevation once after each candidate base origin', async () => {
    const f = fixture();
    const visited = [];
    const result = await planSchematicSite(f.bot, f.schematic, { ...options(), policy: 'test', search: true,
        radius: 0, strategy: 'all', elevation: 2, evaluate: (schematic) => {
            visited.push({ origin: schematic.origin, baseOrigin: schematic.baseOrigin });
            return completePlan();
        } });
    assert.deepEqual(visited, [{ origin: { x: 0, y: 66, z: 0 }, baseOrigin: { x: 0, y: 64, z: 0 } }]);
    assert.deepEqual([result.dx, result.dy, result.dz], [0, 2, 0]);
});

test('raise terrain support and foundation columns follow sparse occupied base cells', async () => {
    const f = raiseFixture({ x: 3, y: 1, z: 3 }, [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 2 }],
        raiseWorld([['0,63,0', 'stone'], ['2,63,2', 'stone']]));
    const candidate = await raiseEvaluator(f).evaluate(f.schematic.origin);
    assert.deepEqual(candidate.site.columns.map(({ x, z }) => [x, z]), [[0, 0], [2, 2]]);
    assert.deepEqual(candidate.site.foundation, []);
    assert.deepEqual(candidate.site.plan.origin, f.schematic.origin);
    assert.equal(candidate.dy, 0);
});

test('leading air uses the occupied base elevation and creates only its foundation column', async () => {
    const f = raiseFixture({ x: 1, y: 3, z: 1 }, [{ x: 0, y: 2, z: 0 }],
        raiseWorld([['0,63,0', 'stone']]));
    const candidate = await raiseEvaluator(f).evaluate(f.schematic.origin);
    assert.deepEqual(candidate.site.columns.map(({ x, z, groundY }) => [x, z, groundY]), [[0, 0, 63]]);
    assert.deepEqual(candidate.site.foundation.map(({ position }) => key(position)), ['0,64,0', '0,65,0']);
    assert.ok(f.reads.includes('0,63,0'));
    assert.equal(f.reads.filter((position) => position === '0,65,0').length, 1);
});

test('raise support uses only the globally lowest occupied layer, not every column minimum', async () => {
    const f = raiseFixture({ x: 2, y: 2, z: 1 }, [{ x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 0 }],
        raiseWorld([['0,63,0', 'stone']]));
    const candidate = await raiseEvaluator(f).evaluate(f.schematic.origin);
    assert.deepEqual(candidate.site.columns.map(({ x, z }) => [x, z]), [[0, 0]]);
    assert.ok(!f.reads.includes('1,63,0'));
});

test('all-air raise schematics fail closed without accepting an empty support footprint', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, []);
    await assert.rejects(raiseEvaluator(f).evaluate(f.schematic.origin), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(f.reads.length, 0);
});

test('raise fails closed when occupied-base support is unavailable', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }], raiseWorld([['0,63,0', null]]));
    await assert.rejects(raiseEvaluator(f).evaluate(f.schematic.origin), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_UNSAFE');
        assert.equal(error.evidence.reason, 'unavailable');
        assert.deepEqual(error.evidence.placementOrigin, f.schematic.origin);
        assert.deepEqual(error.evidence.observationPosition, { x: 0, y: 63, z: 0 });
        return true;
    });
});

test('raise search preserves completed missing-support evidence when observations remain available', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }]);
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        return block('air');
    };
    await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, options()), (error) => {
        assert.equal(error.code, 'SCHEMATIC_NO_SITE');
        assert.deepEqual(error.evidence.requestedOrigin, f.schematic.origin);
        assert.deepEqual(error.evidence.placementOrigin, f.schematic.origin);
        assert.equal(error.evidence.reason, 'missing_support');
        assert.equal(error.evidence.missingSupportCount, 1);
        assert.deepEqual(error.evidence.observationPosition, { x: 0, y: 63, z: 0 });
        assert.equal(error.evidence.remedy.clearing, 'does_not_resolve');
        assert.equal(error.evidence.remedy.destructive, 'does_not_resolve');
        return true;
    });
});

test('raise budget truncation retains only completed support evidence', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }]);
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        return block('air');
    };
    const scanContext = createSchematicScanContext(f.bot, options({ maxWorldReads: 33 }));
    await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, options({ maxWorldReads: 33, scanContext })), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.reason, 'missing_support');
        assert.deepEqual(error.evidence.placementOrigin, f.schematic.origin);
        assert.equal(error.evidence.missingSupportCount, 1);
        assert.equal(error.evidence.evaluatedCandidates, 2);
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        return true;
    });
    assert.equal(scanContext.stats.reads, 33);
});

test('raise budget before the first completed rejection reports the requested coordinate only', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }]);
    const requestedOrigin = { x: 4, y: 62, z: -3 };
    await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic,
        options({ maxWorldReads: 1, requestedOrigin })), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.deepEqual(error.evidence.requestedOrigin, requestedOrigin);
        assert.equal(error.evidence.placementOrigin, null);
        assert.equal(error.evidence.blocker, null);
        assert.equal(error.evidence.missingSupportCount, null);
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.evaluatedCandidates, 0);
        assert.equal(error.evidence.truncationReason, 'read_budget');
        return true;
    });
});

test('raise evaluator budget before candidate inspection retains requested-origin stop evidence', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }]);
    f.bot.entities = Object.fromEntries(Array.from({ length: 4_097 }, (_, index) => [index, {}]));
    await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, options()), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.match(error.message, /entity inspection/);
        assert.deepEqual(error.evidence.requestedOrigin, f.schematic.origin);
        assert.equal(error.evidence.placementOrigin, null);
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.evaluatedCandidates, 0);
        assert.equal(error.evidence.truncationReason, 'budget');
        return true;
    });
});

test('outer search retains the inner raise budget reason and evaluated placement', async () => {
    const f = fixture();
    await assert.rejects(runPolicySearch(f, { radius: 0 }, () => {
        throw Object.assign(new Error('Raise inspection exceeded its two-second budget'), {
            code: 'SCHEMATIC_SITE_BUDGET', evidence: { requestedOrigin: f.schematic.origin,
                placementOrigin: { x: 0, y: 65, z: 0 }, reason: 'missing_support', missingSupportCount: 1,
                evaluatedCandidates: 1, searchStopped: true, truncationReason: 'deadline' },
        });
    }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.truncationReason, 'deadline');
        assert.equal(error.evidence.evaluatedCandidates, 1);
        assert.deepEqual(error.evidence.placementOrigin, { x: 0, y: 65, z: 0 });
        assert.equal(error.evidence.missingSupportCount, 1);
        return true;
    });
});

test('raise deadline between candidates counts the completed rejection', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }]);
    f.bot.blockAt = () => block('air');
    let time = 0;
    const extra = { now: () => time, maxDurationMs: 1, yieldControl: () => { time = 1; return Promise.resolve(); } };
    await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, options(extra)), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
        assert.equal(error.evidence.searchStopped, true);
        assert.equal(error.evidence.truncationReason, 'deadline');
        assert.equal(error.evidence.evaluatedCandidates, 1);
        assert.equal(error.evidence.reason, 'missing_support');
        assert.deepEqual(error.evidence.placementOrigin, f.schematic.origin);
        assert.equal(error.evidence.missingSupportCount, 1);
        return true;
    });
});

test('reduced terrain footprint retains full declared-air obstruction checks', async () => {
    const f = raiseFixture({ x: 2, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }],
        raiseWorld([['0,63,0', 'stone'], ['1,64,0', 'chest']]));
    await assert.rejects(raiseEvaluator(f).evaluate(f.schematic.origin), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.ok(f.reads.includes('1,64,0'));
});


test('raise exact-origin planning and maximum upward displacement remain bounded', async () => {
    const f = raiseFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }], raiseWorld([['0,63,0', 'stone']]));
    const evaluator = raiseEvaluator(f);
    assert.equal(evaluator.maxY, f.schematic.origin.y + 32);
    const candidate = await evaluator.evaluate(f.schematic.origin);
    assert.deepEqual(candidate.site.plan.origin, f.schematic.origin);
    await assert.rejects(evaluator.evaluate({ ...f.schematic.origin, y: evaluator.maxY + 1 }), RangeError);
});
}

// Consolidated from placement-options.test.mjs; local declarations preserve fixture isolation.
{
const SEARCH_SETTING_KEYS = [
    'schematic_search_radius',
    'schematic_search_threshold',
    'schematic_search_strategy',
    'schematic_search_step',
    'schematic_search_policy',
    'schematic_search_bisect_depth',
];

const FEATURE_SETTING_KEYS = ['schematic_continuation_policy', 'schematic_search_options', 'schematic_search_max_tier',
    'schematic_search_min_spacing', 'schematic_grading_max_cut', 'schematic_grading_max_fill',
    'schematic_grading_max_reads', 'schematic_grading_max_edits'];
const CORE_SETTING_KEYS = ['schematics_dir', 'schematic_placement_mode', ...SEARCH_SETTING_KEYS, ...FEATURE_SETTING_KEYS];

test('schematic settings remain inert and the resolver uses the complete feature defaults', () => {
    assert.ok(CORE_SETTING_KEYS.every((key) => !Object.hasOwn(settings, key)));
    assert.deepEqual(resolveSchematicPlacementOptions(), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        modeSource: 'default',
        sources: Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS).map((key) => [key, 'default'])),
        allowsReviewedVegetationClearing: false,
    });
});

test('settings.js documents the content root and complete schematic feature settings', async () => {
    const source = await readFile(new URL('../../settings.js', import.meta.url), 'utf8');
    const options = {
        schematic_placement_mode: 'mode',
        schematic_search_radius: 'radius',
        schematic_search_threshold: 'threshold',
        schematic_search_strategy: 'strategy',
        schematic_search_step: 'step',
        schematic_search_policy: 'selection',
        schematic_search_bisect_depth: 'bisectDepth',
        schematic_continuation_policy: 'continuationPolicy',
        schematic_search_options: 'options',
        schematic_search_max_tier: 'maxTier',
        schematic_search_min_spacing: 'minSpacing',
        schematic_grading_max_cut: 'gradingMaxCut',
        schematic_grading_max_fill: 'gradingMaxFill',
        schematic_grading_max_reads: 'gradingMaxReads',
        schematic_grading_max_edits: 'gradingMaxEdits',
    };
    assert.match(source, /^\s*\/\/ "schematics_dir": "schematics\/packs", \/\//m);
    for (const [setting, option] of Object.entries(options)) {
        const line = source.match(new RegExp(`^\\s*// "${setting}": ([^,]+), //`, 'm'));
        assert.ok(line, `settings.js is missing the inert ${setting} reference`);
        assert.equal(JSON.parse(line[1]), DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[option]);
    }
    const documentedSchematicKeys = [...source.matchAll(/^\s*\/\/ "(schematic[^"]*)":/gm)]
        .map(([, key]) => key);
    assert.deepEqual(new Set(documentedSchematicKeys), new Set([...Object.keys(options), 'schematics_dir']));
});

test('the six search settings resolve independently and record their source', () => {
    const configured = {
        schematic_placement_mode: 'clearing',
        schematic_search_radius: 6,
        schematic_search_threshold: 21,
        schematic_search_strategy: 'bisect',
        schematic_search_step: 5,
        schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 3,
        schematics_dir: 'schematics/packs',
    };
    const result = resolveSchematicPlacementOptions({}, configured);
    assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map((key) => [key, result[key]])), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        mode: 'clearing', radius: 6, threshold: 21, strategy: 'bisect', step: 5,
        selection: 'exhaustive', bisectDepth: 3,
    });
    assert.equal(result.modeSource, 'settings');
    assert.ok(['mode', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth']
        .every((key) => result.sources[key] === 'settings'));
    assert.equal(result.allowsReviewedVegetationClearing, true);
});

test('named arguments override settings and defaults without losing zero radius', () => {
    const result = resolveSchematicPlacementOptions({
        mode: 'raise', radius: 0, threshold: 2, strategy: 'all', step: 1,
        selection: 'first_valid', bisectDepth: 0,
    }, {
        schematic_placement_mode: 'clearing', schematic_search_radius: 6,
        schematic_search_threshold: 19, schematic_search_strategy: 'stepped',
        schematic_search_step: 4, schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 1,
    });
    assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map((key) => [key, result[key]])), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        mode: 'raise', radius: 0, threshold: 2, strategy: 'all', step: 1,
        selection: 'first_valid', bisectDepth: 0,
    });
    assert.equal(result.modeSource, 'argument');
    assert.ok(['mode', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth']
        .every((key) => result.sources[key] === 'argument'));
    assert.equal(result.allowsReviewedVegetationClearing, false);
    assert.equal(resolveSchematicPlacementOptions({ radius: null }, { schematic_search_radius: 8 }).radius, 8);
});

test('elevation and lift resolve to one bounded canonical integer', () => {
    assert.equal(resolveSchematicPlacementOptions({}, {}).elevation, 0);
    assert.equal(resolveSchematicPlacementOptions({ elevation: 128 }, {}).elevation, 128);
    assert.equal(resolveSchematicPlacementOptions({ lift: '7' }, {}).elevation, 7);
    assert.deepEqual(resolveSchematicPlacementOptions({ elevation: '8', lift: 8 }, {}).elevation, 8);
    assert.equal(resolveSchematicPlacementOptions({ lift: 3 }, {}).sources.elevation, 'argument');

    for (const invalid of [-1, 129, 1.5, Number.NaN, Number.POSITIVE_INFINITY,
        '-1', '1.5', '1e2', ' 2', '', 'not-a-number']) {
        assert.throws(() => resolveSchematicPlacementOptions({ elevation: invalid }, {}),
            (error) => error.code === 'SCHEMATIC_INVALID_OPTION');
        assert.throws(() => resolveSchematicPlacementOptions({ lift: invalid }, {}),
            (error) => error.code === 'SCHEMATIC_INVALID_OPTION');
    }
    assert.throws(() => resolveSchematicPlacementOptions({ elevation: 4, lift: 5 }, {}),
        { code: 'SCHEMATIC_CONFLICTING_OPTION', field: 'elevation' });
});

test('every policy is distinct and only clearing enables reviewed vegetation clearing', () => {
    for (const mode of ['delicate', 'raise', 'clearing', 'grading', 'destructive']) {
        const result = resolveSchematicPlacementOptions({ mode }, {});
        assert.equal(result.mode, mode);
        assert.equal(result.allowsReviewedVegetationClearing, mode === 'clearing');
    }
    for (const mode of ['unknown', 'balanced']) {
        assert.throws(() => resolveSchematicPlacementOptions({ mode }, {}),
            { code: 'SCHEMATIC_INVALID_OPTION', field: 'mode' });
        assert.throws(() => resolveSchematicPlacementOptions({}, { schematic_placement_mode: mode }),
            { code: 'SCHEMATIC_INVALID_CONFIG', field: 'mode' });
    }
});

test('all search bounds and enum values are validated for settings and arguments', () => {
    const accepted = resolveSchematicPlacementOptions({}, {
        schematic_search_radius: 16,
        schematic_search_threshold: 4097,
        schematic_search_strategy: 'bisect',
        schematic_search_step: 16,
        schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 3,
    });
    assert.deepEqual([accepted.radius, accepted.threshold, accepted.strategy, accepted.step,
        accepted.selection, accepted.bisectDepth], [16, 4097, 'bisect', 16, 'exhaustive', 3]);

    for (const [key, value] of [
        ['radius', -1], ['radius', 17], ['threshold', 0], ['threshold', 4098],
        ['strategy', 'random'], ['step', 0], ['step', 17], ['selection', 'best'],
        ['bisectDepth', -1], ['bisectDepth', 4], ['radius', 1.5],
    ]) assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}));

    for (const [setting, value] of [
        ['schematic_search_radius', -1], ['schematic_search_threshold', 4098],
        ['schematic_search_strategy', 'random'], ['schematic_search_step', 1.5],
        ['schematic_search_policy', 'best'], ['schematic_search_bisect_depth', 4],
    ]) assert.throws(() => resolveSchematicPlacementOptions({}, { [setting]: value }),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG');
});

test('excluded and unknown command parameters are rejected rather than ignored', () => {
    for (const key of [
        'siteFinder', 'unknownOption',
    ]) assert.throws(() => resolveSchematicPlacementOptions({ [key]: 1 }, {}),
        (error) => error.code === 'SCHEMATIC_INVALID_OPTION' && error.field === key);
});

test('excluded and unknown schematic settings are rejected rather than ignored', () => {
    for (const key of [
        'schematic_balanced_radius', 'schematic_unknown_setting',
    ]) assert.throws(() => resolveSchematicPlacementOptions({}, { [key]: 1 }),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.field === key);
});

test('the content root is accepted only through the core directory setting', () => {
    assert.equal(resolveSchematicPlacementOptions({}, { schematics_dir: 'custom/packs' }).mode, 'delicate');
    assert.throws(() => resolveSchematicPlacementOptions({}, { schematics_dir: 4 }),
        { code: 'SCHEMATIC_INVALID_CONFIG', field: 'schematics_dir' });
    assert.throws(() => resolveSchematicPlacementOptions({}, { schematic_content_root: 'custom/packs' }),
        { code: 'SCHEMATIC_INVALID_CONFIG', field: 'schematic_content_root' });
});
}

// Migrated unique cases from modes.spec.mjs; the fixture remains request-local.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { assertSchematicExecutableMode, executeSchematic } = await import('../../src/agent/library/schematic/executor.js');
    const { resolveSchematicPlacementOptions } = await import('../../src/agent/library/schematic/placement-options.js');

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

    test('grading and destructive are executable policy choices while unknown policies fail closed', () => {
        for (const mode of ['grading', 'destructive']) {
            assert.doesNotThrow(() => assertSchematicExecutableMode(mode));
            assert.equal(resolveSchematicPlacementOptions({ mode }, {}).mode, mode);
        }
        const f = fixture();
        assert.throws(() => executeSchematic(f.bot, f.schematic, { placementOptions: { mode: 'unsupported' } }),
            { code: 'SCHEMATIC_INVALID_OPTION' });
        assert.deepEqual(f.reads, []);
        assert.equal(f.writes(), 0);
    });

    test('executor validates and accepts complete feature provenance', async () => {
        const f = fixture({ world: new Map([['0,64,0', block('stone')], ['0,63,0', block('stone')]]) });
        const placementOptions = resolveSchematicPlacementOptions({ gradingMaxReads: 100, continuationPolicy: 'deny' }, {});
        const options = { config: {}, placementOptions, Vec3Class: Vec3, placeCell: () => {},
            cleanup: () => {}, now: () => 0, yieldControl: async () => {} };
        assert.throws(() => executeSchematic(f.bot, f.schematic, { ...options,
            placementOptions: { ...placementOptions, sources: { ...placementOptions.sources, gradingMaxReads: 'invalid' } },
        }), /invalid provenance metadata/);
        assert.throws(() => executeSchematic(f.bot, f.schematic, { ...options,
            placementOptions: { ...placementOptions, gradingMaxReads: 0 },
        }), { code: 'SCHEMATIC_INVALID_OPTION', field: 'gradingMaxReads' });
        assert.deepEqual(f.reads, []);
        const result = await executeSchematic(f.bot, f.schematic, options);
        assert.equal(result.status, 'completed');
        assert.ok(f.reads.length > 0);
        assert.equal(f.writes(), 0);
    });
})();

// Migrated unique placement-option coverage from placement-options.spec.mjs.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS, resolveSchematicPlacementOptions } =
        await import('../../src/agent/library/schematic/placement-options.js');

    test('shared settings resolve independently and record their source', () => {
        const configured = {
            schematic_placement_mode: 'clearing',
            schematic_continuation_policy: 'allow',
            schematic_search_radius: 6,
            schematic_search_threshold: 21,
            schematic_search_strategy: 'bisect',
            schematic_search_step: 5,
            schematic_search_policy: 'exhaustive',
            schematic_search_bisect_depth: 3,
            schematic_search_options: 4,
            schematic_search_max_tier: 'destructive',
            schematic_search_min_spacing: 12,
            schematic_grading_max_cut: 1,
            schematic_grading_max_fill: 3,
            schematic_grading_max_reads: 5000,
            schematic_grading_max_edits: 200,
            schematics_dir: 'schematics/packs',
        };
        const result = resolveSchematicPlacementOptions({}, configured);
        assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
            .map((key) => [key, result[key]])), {
            mode: 'clearing', continuationPolicy: 'allow', radius: 6, threshold: 21, strategy: 'bisect',
            step: 5, selection: 'exhaustive', bisectDepth: 3, options: 4, maxTier: 'destructive', minSpacing: 12,
            gradingMaxCut: 1, gradingMaxFill: 3, gradingMaxReads: 5000, gradingMaxEdits: 200,
        });
        assert.equal(result.modeSource, 'settings');
        assert.ok(Object.values(result.sources).every((source) => source === 'settings'));
        assert.equal(result.allowsReviewedVegetationClearing, true);
    });

    test('named arguments override settings and defaults without losing zero radius', () => {
        const result = resolveSchematicPlacementOptions({
            mode: 'raise', radius: 0, threshold: 2, strategy: 'all', step: 1,
            selection: 'first_valid', bisectDepth: 0, continuationPolicy: 'deny', options: 2,
            maxTier: 'raise', minSpacing: 3, gradingMaxCut: 0, gradingMaxFill: 1,
            gradingMaxReads: 2, gradingMaxEdits: 3,
        }, {
            schematic_placement_mode: 'clearing', schematic_search_radius: 6,
            schematic_search_threshold: 19, schematic_search_strategy: 'stepped',
            schematic_search_step: 4, schematic_search_policy: 'exhaustive',
            schematic_search_bisect_depth: 1, schematic_continuation_policy: 'allow',
            schematic_search_options: 5, schematic_search_max_tier: 'destructive',
            schematic_search_min_spacing: 8, schematic_grading_max_cut: 2,
            schematic_grading_max_fill: 2, schematic_grading_max_reads: 4096,
            schematic_grading_max_edits: 128,
        });
        assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
            .map((key) => [key, result[key]])), {
            mode: 'raise', continuationPolicy: 'deny', radius: 0, threshold: 2, strategy: 'all',
            step: 1, selection: 'first_valid', bisectDepth: 0, options: 2, maxTier: 'raise', minSpacing: 3,
            gradingMaxCut: 0, gradingMaxFill: 1, gradingMaxReads: 2, gradingMaxEdits: 3,
        });
        assert.equal(result.modeSource, 'argument');
        assert.ok(Object.values(result.sources).every((source) => source === 'argument'));
        assert.equal(result.allowsReviewedVegetationClearing, false);
        assert.equal(resolveSchematicPlacementOptions({ radius: null }, { schematic_search_radius: 8 }).radius, 8);
    });

    test('excluded and unknown command parameters are rejected rather than ignored', () => {
        for (const key of ['siteFinder', 'balancedRadius']) {
            assert.throws(() => resolveSchematicPlacementOptions({ [key]: 1 }, {}),
                (error) => error.code === 'SCHEMATIC_INVALID_OPTION' && error.field === key);
        }
    });

    test('excluded and unknown schematic settings are rejected rather than ignored', () => {
        for (const key of ['schematic_balanced_radius', 'schematic_balanced_mode', 'schematic_unknown_option']) {
            assert.throws(() => resolveSchematicPlacementOptions({}, { [key]: 1 }),
                (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.field === key);
        }
    });
})();

// Migrated unique generic selection case from planner.spec.mjs.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { planSchematicSite } = await import('../../src/agent/library/schematic/planner.js');

    class Vec3 {
        constructor(x, y, z) { Object.assign(this, { x, y, z }); }
    }

    const key = ({ x, y, z }) => `${x},${y},${z}`;
    const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest'].map((name, stateId) =>
        [name, { name, stateId }]));
    const registry = {
        blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
        dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
    };
    function block(name) {
        const definition = definitions[name];
        return { name, stateId: definition.stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
            entity: null, getProperties: () => ({}) };
    }
    function fixture(length = 1, values = new Map()) {
        let writes = 0;
        const bot = {
            world: {}, game: { dimension: 'overworld', minY: 0, height: 128 }, _client: { socket: {} }, entity: {},
            version: '1.21.6', registry, health: 20, interrupt_code: false,
            blockAt(position) { return values.has(key(position)) ? values.get(key(position)) : block('stone'); },
            dig() { writes++; throw new Error('planner must not dig'); },
            placeBlock() { writes++; throw new Error('planner must not place'); },
        };
        const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: length, y: 1, z: 1 },
            cells: Array.from({ length }, (_, index) => ({ index, position: { x: index, y: 64, z: 0 },
                name: 'stone', stateId: definitions.stone.stateId, properties: {} })) };
        return { bot, schematic, writes: () => writes };
    }

    test('generic site selection scores grading candidates by bounded preparation edits', async () => {
        const f = fixture(1);
        const result = await planSchematicSite(f.bot, f.schematic, {
            policy: 'grading', search: true, radius: 1, strategy: 'all', step: 1, selection: 'exhaustive',
            evaluate: (candidate) => ({ complete: true, site: { complete: true,
                plan: candidate, grading: { editCount: candidate.origin.x === 0 && candidate.origin.z === 0 ? 2 : 1 } } }),
        });

        assert.equal(result.site.grading.editCount, 1);
        assert.equal(result.search.candidatesVisited, 5);
        assert.equal(result.complete, true);
        assert.equal(f.writes(), 0);
    });
})();


// Site planning and preparation cases use isolated fixtures.
await (async () => {
    const assert = (await import("node:assert/strict")).default;
    const { EventEmitter } = await import("node:events");
    const test = (await import("node:test")).default;
    const { createSchematicScanContext, planSchematicSite } = await import("../../src/agent/library/schematic/planner.js");
    const { createRaiseSiteEvaluator } = await import("../../src/agent/library/schematic/raise-planner.js");
    const { findSchematicSites, schematicFinderMaximumTier } = await import("../../src/agent/library/schematic/site-finder.js");

{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest', 'dirt', 'torch', 'water'].map((name, stateId) =>
    [name, { name, stateId, boundingBox: name === 'air' ? 'empty' : 'block' }]));
definitions.dirt.defaultState = definitions.dirt.stateId;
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

function supportFixture(size, occupied, values = new Map()) {
    const f = fixture(1, values);
    const origin = { x: 0, y: 64, z: 0 };
    const occupiedKeys = new Set(occupied.map(({ x, y, z }) => `${x},${y},${z}`));
    const cells = [];
    for (let y = 0; y < size.y; y++) {
        for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
                const name = occupiedKeys.has(`${x},${y},${z}`) ? 'stone' : 'air';
                cells.push({ index: cells.length, position: { x, y: origin.y + y, z },
                    name, stateId: definitions[name].stateId, properties: {} });
            }
        }
    }
    f.schematic = { version: '1.21.6', origin, size, cells };
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (values.has(key(position))) return values.get(key(position));
        return block('air');
    };
    return f;
}

function raiseFixture(size, occupied, values = new Map()) {
    const origin = { x: 0, y: 64, z: 0 };
    const occupiedKeys = new Set(occupied.map(({ x, y, z }) => `${x},${y},${z}`));
    const cells = [];
    for (let y = 0; y < size.y; y++) {
        for (let z = 0; z < size.z; z++) {
            for (let x = 0; x < size.x; x++) {
                const name = occupiedKeys.has(`${x},${y},${z}`) ? 'stone' : 'air';
                const position = { x: origin.x + x, y: origin.y + y, z: origin.z + z };
                cells.push({ index: cells.length, position, name, stateId: definitions[name].stateId, properties: {} });
            }
        }
    }
    const f = fixture(1, values);
    f.schematic = { version: '1.21.6', origin, size, cells };
    f.bot.entities = {};
    f.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (values.has(key(position))) return values.get(key(position));
        const target = cells.find((cell) => key(cell.position) === key(position));
        return target ? block(target.name) : block('air');
    };
    return f;
}

function raiseWorld(entries) {
    return new Map(entries.map(([position, name]) => [position, name === null ? null : block(name)]));
}

function raiseEvaluator(f) {
    const scanContext = createSchematicScanContext(f.bot, options());
    scanContext.enableSnapshotReuse();
    return createRaiseSiteEvaluator(f.bot, f.schematic, { ...options(), scanContext });
}

const options = (extra = {}) => ({ Vec3Class: Vec3, now: () => 0, yieldControl: async () => {}, ...extra });
const completePlan = (obstructions = 0) => ({ complete: true, obstructions,
    site: { complete: true, plan: { obstructions } } });

function runPolicySearch(f, extra, evaluate) {
    return planSchematicSite(f.bot, f.schematic, { ...options(), policy: 'test', search: true, ...extra, evaluate });
}

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

function elevationPillarFixture({ inventory = [], shaft = new Map(), ground = true, flying = false, contactName = 'stone' } = {}) {
    const f = supportFixture({ x: 1, y: 3, z: 1 }, [{ x: 0, y: 2, z: 0 }], shaft);
    const materialNames = ['stone', 'dirt', 'cobblestone', 'oak_planks', 'sand', 'gravel', 'water',
        'chest', 'torch', 'oak_door', 'falling_stone'];
    const materialDefinitions = Object.fromEntries(materialNames.map((name, index) => {
        const special = ['water', 'torch'].includes(name);
        const stateId = definitions[name]?.stateId ?? 100 + index;
        const definition = { name, stateId, id: 200 + index, defaultState: stateId,
            states: [], material: special ? 'default' : 'mineable/pickaxe',
            boundingBox: special ? 'empty' : 'block' };
        if (name === 'chest') definition.blockEntity = true;
        if (name === 'falling_stone') definition.gravity = true;
        return [name, definition];
    }));
    const inventoryCounts = inventory.reduce((counts, name) => counts.set(name, (counts.get(name) ?? 0) + 1), new Map());
    const inventoryNames = [...inventoryCounts.keys()];
    const items = [];
    inventoryNames.forEach((name, index) => { items[300 + index] = { id: 300 + index, name }; });
    const itemsByName = Object.fromEntries(inventoryNames.map((name, index) => [name, items[300 + index]]));
    const blocksByName = { ...definitions, ...materialDefinitions };
    const blocksByStateId = Object.fromEntries(Object.values(blocksByName).map((definition) => [definition.stateId, definition]));
    f.bot.registry = { ...registry, blocksByName, blocksByStateId, items,
        itemsByName, tags: { blocks: { falling_blocks: [materialDefinitions.falling_stone.id] } } };
    f.bot.inventory = { items: () => inventoryNames.map((name, index) => ({ type: 300 + index,
        count: inventoryCounts.get(name) })) };
    if (flying) f.bot.entity = { isFlying: true };
    if (!ground) shaft.delete('0,65,0');
    if (contactName !== 'stone') {
        f.schematic = { ...f.schematic, cells: f.schematic.cells.map((cell) => cell.name === 'stone'
            ? { ...cell, name: contactName, stateId: blocksByName[contactName].stateId } : cell) };
    }
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (position.y === 65 && position.x === 0 && position.z === 0 && ground) return block('stone');
        if (shaft.has(key(position))) return shaft.get(key(position));
        return block('air');
    };
    return f;
}

;;

;;

;;

;;

;;

;;

;;

;;

;;

;;

test('finder forwards normalized elevation aliases once and reports base/effective placement read-only', async () => {
    const find = async (placement) => {
        const f = elevationPillarFixture({ inventory: ['cobblestone', 'dirt'] });
        const inventoryBefore = f.bot.inventory.items().map((item) => ({ ...item }));
        const result = await findSchematicSites(f.bot, f.schematic, {
            ...options(), ...placement, config: {}, maxTier: 'delicate', radius: 0, strategy: 'all',
        });
        assert.equal(result.status, 'found');
        assert.equal(f.writes(), 0);
        assert.deepEqual(f.bot.inventory.items(), inventoryBefore);
        return result.candidates[0];
    };

    const byElevation = await find({ elevation: 2 });
    const byLift = await find({ lift: '2' });
    assert.deepEqual(byElevation.baseOrigin, byLift.baseOrigin);
    assert.deepEqual(byElevation.effectiveOrigin, byLift.effectiveOrigin);
    assert.equal(byElevation.elevation, 2);
    assert.equal(byElevation.effectiveOrigin.y, byElevation.baseOrigin.y + byElevation.elevation);
    assert.deepEqual(byElevation.origin, byElevation.effectiveOrigin);
    assert.equal(byElevation.evaluation.site.pillar.temporaryBlocks.length, 2);
});

test('finder preserves successful candidate ordering while adding rejection diagnostics', async () => {
    const f = elevationPillarFixture({ flying: true, ground: false });
    const result = await findSchematicSites(f.bot, f.schematic, {
        ...options(), config: {}, maxTier: 'clearing', search: true, radius: 2, strategy: 'all',
        options: 3, minSpacing: 2,
    });
    assert.deepEqual(result.candidates.map(({ origin }) => [origin.x, origin.y, origin.z]), [
        [0, 64, 0], [-2, 64, 0], [0, 64, -2],
    ]);
    assert.equal(f.writes(), 0);
});

test('finder reports the deterministic closest complete rejection and never invents evidence after a budget stop', async () => {
    const findRejected = async (extra = {}) => {
        const f = elevationPillarFixture({ ground: false, inventory: [] });
        const inventoryBefore = f.bot.inventory.items().map((item) => ({ ...item }));
        const result = await findSchematicSites(f.bot, f.schematic, {
            ...options(), elevation: 2, config: {}, maxTier: 'delicate', radius: 0, strategy: 'all', ...extra,
        });
        assert.equal(f.writes(), 0);
        assert.deepEqual(f.bot.inventory.items(), inventoryBefore);
        return result;
    };

    const first = await findRejected();
    const repeated = await findRejected();
    assert.equal(first.status, 'no_safe_sites');
    assert.deepEqual(first.closestRejection, repeated.closestRejection);
    assert.equal(first.closestRejection.reason, 'policy_rejection');
    assert.match(first.closestRejection.diagnostic, /solid ground anchor/);
    assert.deepEqual(first.closestRejection.baseOrigin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(first.closestRejection.effectiveOrigin, { x: 0, y: 66, z: 0 });
    assert.equal(first.closestRejection.elevation, 2);
    assert.equal(first.closestRejection.mode, 'delicate');

    let clock = 0;
    const exhausted = await findRejected({ now: () => clock++, maxDurationMs: 1 });
    assert.equal(exhausted.complete, false);
    assert.equal(exhausted.truncation.reason, 'deadline');
    assert.equal(exhausted.closestRejection, null, 'a partially evaluated candidate is not published as rejection evidence');
});

test('finder preserves complete closest evidence while marking a later horizontal scan as truncated', async () => {
    const run = async ({ stopBetweenCandidates = false } = {}) => {
        const f = elevationPillarFixture({ ground: false, inventory: ['cobblestone', 'dirt'] });
        const baseContext = createSchematicScanContext(f.bot, options());
        let betweenCalls = 0;
        const scanContext = new Proxy({}, { get(_target, property) {
            if (property === 'betweenCandidates') return async () => {
                betweenCalls++;
                if (stopBetweenCandidates && betweenCalls === 1) {
                    throw Object.assign(new Error('Schematic search exceeded its read budget'), { code: 'SCHEMATIC_SITE_BUDGET' });
                }
                await baseContext.betweenCandidates();
            };
            const value = Reflect.get(baseContext, property, baseContext);
            return typeof value === 'function' ? value.bind(baseContext) : value;
        } });
        const result = await findSchematicSites(f.bot, f.schematic, {
            ...options(), elevation: 2, config: {}, maxTier: 'clearing', radius: 1, strategy: 'all',
            search: true, horizontalSearch: true, options: 5, minSpacing: 2, scanContext,
        });
        assert.equal(f.writes(), 0);
        return { result, betweenCalls };
    };
    const { result: completed, betweenCalls: completedCalls } = await run();
    const { result: stopped, betweenCalls: stoppedCalls } = await run({ stopBetweenCandidates: true });
    assert.ok(completedCalls > stoppedCalls);
    assert.equal(stoppedCalls, 1);
    assert.equal(stopped.complete, false);
    assert.equal(stopped.truncation.reason, 'read_budget');
    assert.ok(stopped.closestRejection);
    assert.equal(stopped.closestRejection.candidateRank, 0);
    assert.equal(stopped.closestRejection.candidateDistanceSquared, 4);
    assert.equal(stopped.closestRejection.mode, 'delicate');
    assert.equal(stopped.closestRejection.reason, completed.closestRejection.reason);
    assert.deepEqual(stopped.closestRejection.effectiveOrigin, completed.closestRejection.effectiveOrigin);
});

test('finder retains candidate-specific immutable resource evidence and complete shortage evidence across a budget stop', async () => {
    const run = async ({ stopBetweenCandidates = false } = {}) => {
        const f = elevationPillarFixture({ ground: true, inventory: [] });
        const inventoryBefore = f.bot.inventory.items().map((item) => ({ ...item }));
        const baseContext = createSchematicScanContext(f.bot, options());
        const scanContext = new Proxy({}, { get(_target, property) {
            if (property === 'betweenCandidates') return async () => {
                if (stopBetweenCandidates) {
                    throw Object.assign(new Error('Schematic search exceeded its read budget'), { code: 'SCHEMATIC_SITE_BUDGET' });
                }
                await baseContext.betweenCandidates();
            };
            const value = Reflect.get(baseContext, property, baseContext);
            return typeof value === 'function' ? value.bind(baseContext) : value;
        } });
        const result = await findSchematicSites(f.bot, f.schematic, {
            ...options(), elevation: 2, config: {}, maxTier: 'clearing', radius: 1, strategy: 'all',
            search: true, horizontalSearch: true, options: 5, minSpacing: 2, scanContext,
        });
        assert.equal(f.writes(), 0);
        assert.deepEqual(f.bot.inventory.items(), inventoryBefore);
        return result;
    };

    const complete = await run();
    const stopped = await run({ stopBetweenCandidates: true });
    for (const result of [complete, stopped]) {
        const rejection = result.closestRejection;
        assert.equal(rejection.reason, 'insufficient_resources');
        assert.deepEqual(rejection.placementOrigin, { x: 0, y: 66, z: 0 });
        assert.deepEqual(rejection.baseOrigin, { x: 0, y: 64, z: 0 });
        assert.equal(rejection.elevation, 2);
        assert.deepEqual(rejection.resourceShortfall, {
            required: 2, available: 0, missing: 2,
            diagnostic: 'Elevated survival pillar requires 2 eligible disposable blocks after schematic reservations; 0 are available. Carry ordinary full solid, non-liquid, non-gravity, non-interactive blocks not reserved for the schematic.',
        });
        assert.equal(Object.isFrozen(rejection.resourceShortfall), true);
        assert.equal(Object.isFrozen(rejection.baseOrigin), true);
    }
    assert.equal(complete.complete, true);
    assert.equal(stopped.complete, false);
    assert.equal(stopped.truncation.reason, 'read_budget');
});

test('finder retains trusted mid-air, zero/128 elevation, and rejects unsafe elevation and dimension bounds', async (t) => {
    for (const elevation of [0, 128]) {
        await t.test(`trusted flight at elevation ${elevation}`, async () => {
            const f = elevationPillarFixture({ flying: true, ground: false, inventory: [] });
            const result = await findSchematicSites(f.bot, f.schematic, {
                ...options(), elevation, config: {}, maxTier: 'delicate', radius: 0, strategy: 'all',
            });
            assert.equal(result.status, 'found');
            assert.equal(result.candidates[0].elevation, elevation);
            assert.equal(result.candidates[0].effectiveOrigin.y,
                result.candidates[0].baseOrigin.y + elevation);
            assert.equal(result.candidates[0].evaluation.site.pillar, undefined);
            assert.equal(f.writes(), 0);
        });
    }

    const invalid = elevationPillarFixture({ flying: true });
    await assert.rejects(findSchematicSites(invalid.bot, invalid.schematic, {
        ...options(), elevation: Number.MAX_SAFE_INTEGER + 1, config: {}, maxTier: 'delicate',
    }), { code: 'SCHEMATIC_INVALID_OPTION', field: 'elevation' });
    await assert.rejects(findSchematicSites(invalid.bot, invalid.schematic, {
        ...options(), elevation: 2, lift: 3, config: {}, maxTier: 'delicate',
    }), { code: 'SCHEMATIC_CONFLICTING_OPTION', field: 'elevation' });

    await t.test('effective occupied cells must remain inside verified dimension bounds', async () => {
        const f = elevationPillarFixture({ flying: true });
        f.bot.game = { dimension: 'overworld', minY: 0, height: 67 };
        f.bot.registry = { ...f.bot.registry,
            dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 67 } } };
        const result = await findSchematicSites(f.bot, f.schematic, {
            ...options(), elevation: 1, config: {}, maxTier: 'delicate', radius: 0, strategy: 'all',
        });
        assert.equal(result.status, 'no_safe_sites');
        assert.equal(f.reads.length, 0);
        assert.equal(f.writes(), 0);
    });
});

;;
}

{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'poppy', 'chest', 'dirt'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1 } ]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function makeBlock(name, position) {
    const definition = definitions[name];
    return { ...definition, position: new Vec3(position.x, position.y, position.z), properties: {}, getProperties: () => ({}) };
}

function fixture({ target = 'stone', originBlock = 'air', maxWorldReads = 250_000, yieldControl = async () => {} } = {}) {
    const world = new Map();
    const reads = [];
    const sideEffects = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', minY: 0, height: 128 };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(10.5, 65, 10.5), eyeHeight: 1.62, width: 0.6, height: 1.8 };
    bot.entities = { 1: bot.entity };
    bot.registry = registry;
    bot.version = '1.21.6';
    bot.interrupt_code = false;
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? makeBlock('air', position);
    };
    bot.dig = () => sideEffects.push('dig');
    bot.placeBlock = () => sideEffects.push('place');
    bot.equip = () => sideEffects.push('equip');
    world.set('0,64,0', makeBlock(originBlock, { x: 0, y: 64, z: 0 }));
    world.set('0,63,0', makeBlock('dirt', { x: 0, y: 63, z: 0 }));
    const schematic = { origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name: target,
            stateId: definitions[target].stateId, properties: {} }] };
    const scanContext = createSchematicScanContext(bot, { maxWorldReads, now: () => 0, yieldControl });
    return { bot, schematic, world, reads, sideEffects, scanContext };
}

const commonOptions = (f, more = {}) => ({ Vec3Class: Vec3, scanContext: f.scanContext,
    now: () => 0, yieldControl: async () => {}, ...more });

test('maximum-tier mapping preserves the six ordered reference tiers', () => {
    assert.deepEqual(schematicFinderMaximumTier, {
        delicate: 1, clearing: 3, raise: 4, grading: 5, destructive: 6,
    });
});

test('options=1 stops at the first complete site in the lightest tier and stays read-only', async () => {
    const f = fixture({ originBlock: 'stone' });
    const journal = { append: () => f.sideEffects.push('journal') };
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 1, maxTier: 'destructive', selection: 'exhaustive', journal,
        requestConsent: () => f.sideEffects.push('consent'), createConsent: () => f.sideEffects.push('consent-created'),
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.stoppedAtTier, 1);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'delicate');
    assert.deepEqual(result.candidates[0].origin, f.schematic.origin);
    assert.deepEqual(f.sideEffects, [], 'discovery must not edit, journal, equip, or create consent');
    assert.ok(f.reads.length > 0, 'delicate discovery inspects the candidate through the shared reader');
});

test('maximum tier is a ceiling and tier-3 clearing alternatives obey deterministic spacing', async () => {
    const f = fixture({ originBlock: 'chest' });
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
        if (x * x + z * z <= 9 && (x !== 0 || z !== 0)) {
            f.world.set(key({ x, y: 64, z }), makeBlock('chest', { x, y: 64, z }));
        }
    }
    for (const x of [-2, 2]) f.world.set(`${x},64,0`, makeBlock('poppy', { x, y: 64, z: 0 }));
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 2, maxTier: 'clearing', radius: 3, strategy: 'all', minSpacing: 2,
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.stoppedAtTier, 3);
    assert.deepEqual(result.candidates.map(({ stats }) => stats.tier), [3, 3]);
    assert.ok(result.candidates.every(({ recommendedMode }) => recommendedMode === 'clearing'));
    const [first, second] = result.candidates.map(({ origin }) => origin);
    assert.ok(Math.hypot(first.x - second.x, first.z - second.z) >= 2);
    assert.equal(new Set(result.candidates.map(({ origin }) => key(origin))).size, 2);
    assert.equal(result.truncation, null);
    assert.ok(f.reads.length > 0);
    assert.deepEqual(f.sideEffects, []);
});

test('each tier is reached in order and lower configured ceilings prevent its candidate', async (t) => {
    const cases = [
        { tier: 1, mode: 'delicate', originBlock: 'air', ceiling: 'delicate' },
        { tier: 2, mode: 'clearing', originBlock: 'poppy', ceiling: 'delicate' },
        { tier: 3, mode: 'clearing', originBlock: 'chest', ceiling: 'delicate' },
        { tier: 4, mode: 'raise', originBlock: 'dirt', ceiling: 'clearing' },
        { tier: 5, mode: 'grading', originBlock: 'dirt', ceiling: 'raise' },
        { tier: 6, mode: 'destructive', originBlock: 'dirt', ceiling: 'grading' },
    ];
    const setup = ({ tier, originBlock }) => {
        const f = fixture({ originBlock });
        f.world.set('10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 }));
        if (tier === 3) {
            f.world.set('-1,64,0', makeBlock('poppy', { x: -1, y: 64, z: 0 }));
            f.world.set('-1,63,0', makeBlock('dirt', { x: -1, y: 63, z: 0 }));
        }
        if (tier === 4) {
            f.bot.entity.position = new Vec3(2.5, 65, 0.5);
            f.world.set('2,64,0', makeBlock('stone', { x: 2, y: 64, z: 0 }));
        }
        if (tier === 5) {
            // Raise requires an inspectable entity set; grading independently validates terrain.
            f.bot.entities = null;
            f.bot.inventory = { items: () => [{ name: 'stone', count: 64 }, { name: 'dirt', count: 64 }] };
            for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
                for (let y = 60; y <= 64; y++) {
                    const position = { x, y, z };
                    f.world.set(key(position), { ...makeBlock('dirt', position), tags: ['minecraft:natural_terrain'] });
                }
            }
        }
        return f;
    };
    for (const scenario of cases) {
        await t.test(`tier ${scenario.tier}`, async () => {
            const options = { options: 1, radius: scenario.tier === 3 ? 1 : 0, strategy: 'all',
                requestConsent: () => assert.fail('finder requested consent'),
                journal: { append: () => assert.fail('finder wrote a journal') } };
            if (scenario.tier > 1) {
                const limited = setup(scenario);
                const result = await findSchematicSites(limited.bot, limited.schematic,
                    commonOptions(limited, { ...options, maxTier: scenario.ceiling }));
                assert.equal(result.status, 'no_safe_sites');
                assert.equal(result.stoppedAtTier, null);
                assert.equal(result.truncation, null);
                assert.deepEqual(limited.sideEffects, []);
            }
            const f = setup(scenario);
            const result = await findSchematicSites(f.bot, f.schematic,
                commonOptions(f, { ...options, maxTier: 'destructive' }));
            assert.equal(result.status, 'found');
            assert.equal(result.stoppedAtTier, scenario.tier);
            assert.equal(result.candidates[0].stats.tier, scenario.tier);
            assert.equal(result.candidates[0].recommendedMode, scenario.mode);
            assert.deepEqual(result.candidates[0].origin, scenario.tier === 3 ? { x: -1, y: 64, z: 0 } :
                scenario.tier === 4 ? { x: 0, y: 65, z: 0 } : f.schematic.origin);
            assert.equal(result.truncation, null);
            assert.ok(f.reads.length > 0 && f.reads.length <= 4096);
            assert.deepEqual(f.sideEffects, []);
        });
    }
});

test('multi-option search continues after the first site and resumes after yielding in deterministic order', async () => {
    const prepare = (yieldControl) => {
        const f = fixture({ yieldControl });
        for (const [x, z] of [[-2, 0], [0, -2], [0, 2], [2, 0]]) {
            f.world.set(`${x},64,${z}`, makeBlock('poppy', { x, y: 64, z }));
            f.world.set(`${x},63,${z}`, makeBlock('dirt', { x, y: 63, z }));
        }
        return f;
    };
    const first = prepare(async () => {});
    const options = { maxTier: 'clearing', radius: 2, strategy: 'all', minSpacing: 2, continuationPolicy: 'allow' };
    const initial = await findSchematicSites(first.bot, first.schematic, commonOptions(first, { ...options, options: 1 }));
    let resume;
    let notifyPaused;
    const paused = new Promise((resolve) => { notifyPaused = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    let yields = 0;
    const f = prepare(async () => { if (++yields === 1) { notifyPaused(); await gate; } });
    let finished = false;
    const pending = findSchematicSites(f.bot, f.schematic, commonOptions(f, { ...options, options: 3 }))
        .then((result) => { finished = true; return result; });
    await paused;
    assert.equal(finished, false);
    const readsAtPause = f.reads.length;
    resume();
    const result = await pending;
    assert.equal(result.status, 'found');
    assert.equal(result.stoppedAtTier, 3);
    assert.deepEqual(result.candidates.map(({ stats }) => stats.tier), [1, 3, 3]);
    assert.deepEqual(result.candidates.map(({ origin }) => origin), [initial.candidates[0].origin,
        { x: -2, y: 64, z: 0 }, { x: 0, y: 64, z: -2 }]);
    assert.ok(f.reads.length > readsAtPause && f.reads.length <= 250_000);
    assert.equal(result.truncation, null);
    assert.deepEqual(f.sideEffects, []);
});

test('budget exhaustion returns only complete options with deterministic truncation and shared accounting', async () => {
    const f = fixture({ originBlock: 'air', maxWorldReads: 4 });
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 2, maxTier: 'clearing', radius: 2, strategy: 'all', minSpacing: 2,
    }));

    assert.equal(result.status, 'fewer_than_requested');
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'delicate');
    assert.equal(result.stoppedAtTier, null);
    assert.equal(result.complete, false);
    assert.equal(result.truncation.code, 'SCHEMATIC_SITE_BUDGET');
    assert.equal(result.truncation.reason, 'read_budget');
    assert.equal(f.reads.length, 4);
    assert.equal(result.stats.reads, 4);
    assert.deepEqual(f.sideEffects, []);
});

test('grading allowance caps aggregate finder reads from earlier tiers onward', async () => {
    const f = fixture({ originBlock: 'air', maxWorldReads: 10_000 });
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 2, maxTier: 'grading', radius: 2, strategy: 'all', minSpacing: 2, gradingMaxReads: 4,
    }));

    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].recommendedMode, 'delicate');
    assert.equal(result.truncation?.reason, 'read_budget');
    assert.equal(result.stats.reads, 4);
    assert.equal(f.reads.length, 4, 'grading allowance caps aggregate reads rather than resetting per candidate');
});

test('destructive discovery marks confirmation as separately required without creating it', async () => {
    const f = fixture({ target: 'stone', originBlock: 'dirt' });
    f.world.set('10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 }));
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        options: 1, maxTier: 'destructive', radius: 0,
        requestConsent: () => f.sideEffects.push('consent'), createConsent: () => f.sideEffects.push('consent-created'),
        journal: { append: () => f.sideEffects.push('journal') },
    }));

    assert.equal(result.status, 'found');
    assert.equal(result.candidates[0].recommendedMode, 'destructive');
    assert.equal(result.candidates[0].requiresDemolitionConfirmation, true);
    assert.match(result.candidates[0].warnings.join(' '), /explicit confirmation/i);
    assert.deepEqual(f.sideEffects, []);
    assert.ok(f.reads.length > 0);
});

test('elevated destructive discovery preserves selected base and effective placement parity', async () => {
    const f = fixture({ target: 'stone', originBlock: 'dirt' });
    f.world.set('0,66,0', makeBlock('dirt', { x: 0, y: 66, z: 0 }));
    f.world.set('10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 }));
    const result = await findSchematicSites(f.bot, f.schematic, commonOptions(f, {
        elevation: 2, options: 1, maxTier: 'destructive', radius: 0,
    }));

    assert.equal(result.status, 'found');
    const [selected] = result.candidates;
    assert.equal(selected.recommendedMode, 'destructive');
    assert.deepEqual(selected.baseOrigin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(selected.effectiveOrigin, { x: 0, y: 66, z: 0 });
    assert.deepEqual(selected.origin, selected.effectiveOrigin);
    assert.equal(selected.elevation, 2);
    assert.deepEqual(selected.evaluation.baseOrigin, selected.baseOrigin);
    assert.deepEqual(selected.evaluation.effectiveOrigin, selected.effectiveOrigin);
    assert.deepEqual(selected.evaluation.site.plan.baseOrigin, selected.baseOrigin);
    assert.deepEqual(selected.evaluation.site.plan.origin, selected.effectiveOrigin);
    assert.deepEqual(selected.evaluation.site.plan.cells[0].position, selected.effectiveOrigin);
    assert.deepEqual(f.sideEffects, []);
});

test('cancellation rejects instead of publishing a partial result and performs no edits', async () => {
    const f = fixture();
    f.bot.interrupt_code = true;
    await assert.rejects(findSchematicSites(f.bot, f.schematic, commonOptions(f, { options: 3 })),
        { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(f.sideEffects, []);
});
}
})();
