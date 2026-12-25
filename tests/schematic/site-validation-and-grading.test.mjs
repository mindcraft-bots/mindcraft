import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createSchematicScanContext, planClearingSchematicSite, planRaiseSchematicSite, planSchematicSite }
    from '../../src/agent/library/schematic/planner.js';
import { planDelicateSchematicSite, revalidateClearingSchematicSite, validateDelicatePlacementSupport }
    from '../../src/agent/library/schematic/site-validation.js';
import { applySchematicElevation, resolveSchematicCapabilities }
    from '../../src/agent/library/schematic/site-validation.js';
import { createRaiseSiteEvaluator, raisePlannerLimits, revalidateRaiseSchematicSite }
    from '../../src/agent/library/schematic/raise-planner.js';
import { evaluateSchematicSite, schematicSiteEvaluatorPolicies } from '../../src/agent/library/schematic/site-evaluators.js';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';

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


test('delicate attachment support remains six-directional without a blanket floor gate', async () => {
    const values = new Map([
        ['0,64,0', block('air')], ['-1,64,0', block('air')], ['1,64,0', block('stone')],
        ['0,63,0', block('air')], ['0,65,0', block('air')], ['0,64,-1', block('air')], ['0,64,1', block('air')],
    ]);
    const f = fixture(1, values);
    f.schematic = { ...f.schematic, cells: [{ ...f.schematic.cells[0], name: 'torch', stateId: definitions.torch.stateId }] };
    const candidate = await planDelicateSchematicSite(f.bot, f.schematic, options());
    await validateDelicatePlacementSupport(f.bot, candidate, candidate.site.snapshots, options());
    assert.ok(!f.reads.includes('0,63,0'));
    assert.equal(f.writes(), 0);
});

test('delicate support evidence counts every completed unsupported placement', async () => {
    const f = fixture(2, new Map([['0,64,0', block('air')], ['1,64,0', block('air')]]));
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        return block('air');
    };
    f.schematic = { ...f.schematic, cells: f.schematic.cells.map((cell) => ({ ...cell,
        name: 'torch', stateId: definitions.torch.stateId })) };
    await assert.rejects(planDelicateSchematicSite(f.bot, f.schematic, options()), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_UNSAFE');
        assert.equal(error.evidence.reason, 'missing_support');
        assert.equal(error.evidence.missingSupportCount, 2);
        assert.equal(error.evidence.remedy.clearing, 'does_not_resolve');
        assert.equal(error.evidence.remedy.destructive, 'does_not_resolve');
        return true;
    });
});

test('shared capability resolution recognizes creative representations, active flight, zero gravity, and trusted evidence', () => {
    for (const bot of [
        { game: { gameMode: 'creative' } },
        { player: { gamemode: 1 } },
        { entity: { isFlying: true } },
        { physics: { gravity: 0 } },
    ]) {
        assert.equal(resolveSchematicCapabilities(bot).canPlaceMidAir, true);
    }
    assert.equal(resolveSchematicCapabilities({ game: { gameMode: 'survival' }, player: { gamemode: 0 } }).canPlaceMidAir, false);
    assert.equal(resolveSchematicCapabilities({}).mode, 'grounded_survival');
    const trusted = resolveSchematicCapabilities({}, { allowMidAir: true });
    assert.equal(trusted.canPlaceMidAir, true);
    const conflict = resolveSchematicCapabilities({ game: { gameMode: 'survival' }, player: { gamemode: 1 },
        entity: { isFlying: false }, physics: { gravity: 0 } });
    assert.equal(conflict.canPlaceMidAir, true);
    assert.equal(conflict.warnings[0].code, 'SCHEMATIC_CAPABILITY_CONFLICT');
    assert.deepEqual(conflict.warnings[0].positive, ['player.gamemode', 'physics.gravity']);
    assert.deepEqual(conflict.warnings[0].negative, ['game.gameMode', 'entity.isFlying']);
});

test('mid-air support bypass needs positive current or trusted capability and performs no anchor reads', async () => {
    for (const capability of [
        { entity: { isFlying: true } },
        { physics: { gravity: 0 } },
        { allowMidAir: true },
    ]) {
        const f = fixture(1, new Map([['0,64,0', block('air')]]));
        if (capability.entity) f.bot.entity = capability.entity;
        if (capability.physics) f.bot.physics = capability.physics;
        const candidate = await planDelicateSchematicSite(f.bot, f.schematic, options(capability.allowMidAir
            ? { allowMidAir: true } : {}));
        const result = await validateDelicatePlacementSupport(f.bot, candidate, candidate.site.snapshots,
            options(capability.allowMidAir ? { allowMidAir: true } : {}));
        assert.deepEqual(result.placementOrder, [0]);
        assert.equal(result.reads, 0);
        assert.deepEqual(f.reads, ['0,64,0']);
    }
});

test('grounded support sorts each discovered frontier by height then index and preserves its seed order', async () => {
    const side = supportFixture({ x: 3, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
        new Map([['-1,64,0', block('stone')]]));
    const candidate = await planDelicateSchematicSite(side.bot, side.schematic, options());
    const sidePlan = await validateDelicatePlacementSupport(side.bot, candidate, candidate.site.snapshots, options());
    assert.deepEqual(sidePlan.placementOrder, [0, 1, 2]);

    const mixed = supportFixture({ x: 3, y: 2, z: 1 }, [
        { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 },
        { x: 0, y: 1, z: 0 }, { x: 1, y: 1, z: 0 }, { x: 2, y: 1, z: 0 },
    ], new Map([['-1,64,0', block('stone')], ['3,65,0', block('stone')]]));
    const mixedCandidate = await planDelicateSchematicSite(mixed.bot, mixed.schematic, options());
    const mixedPlan = await validateDelicatePlacementSupport(mixed.bot, mixedCandidate, mixedCandidate.site.snapshots, options());
    assert.deepEqual(mixedPlan.placementOrder, [0, 5, 1, 2, 3, 4]);
    const repeatedMixedPlan = await validateDelicatePlacementSupport(mixed.bot, mixedCandidate, mixedCandidate.site.snapshots, options());
    assert.deepEqual(repeatedMixedPlan.placementOrder, mixedPlan.placementOrder);

    const tied = supportFixture({ x: 3, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
        new Map([['1,63,0', block('stone')]]));
    const tiedCandidate = await planDelicateSchematicSite(tied.bot, tied.schematic, options());
    const tiedPlan = await validateDelicatePlacementSupport(tied.bot, tiedCandidate, tiedCandidate.site.snapshots, options());
    assert.deepEqual(tiedPlan.placementOrder, [1, 0, 2]);

    const emptyLayers = supportFixture({ x: 1, y: 3, z: 1 }, [{ x: 0, y: 2, z: 0 }],
        new Map([['1,66,0', block('stone')]]));
    const elevated = await planDelicateSchematicSite(emptyLayers.bot, emptyLayers.schematic, options());
    const emptyLayerPlan = await validateDelicatePlacementSupport(emptyLayers.bot, elevated, elevated.site.snapshots, options());
    assert.deepEqual(emptyLayerPlan.placementOrder, [2]);

    const components = supportFixture({ x: 5, y: 1, z: 1 }, [
        { x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 3, y: 0, z: 0 }, { x: 4, y: 0, z: 0 },
    ], new Map([['-1,64,0', block('stone')], ['5,64,0', block('stone')]]));
    const componentsCandidate = await planDelicateSchematicSite(components.bot, components.schematic, options());
    const componentsPlan = await validateDelicatePlacementSupport(components.bot, componentsCandidate,
        componentsCandidate.site.snapshots, options());
    assert.deepEqual(componentsPlan.placementOrder, [0, 4, 1, 3]);
});

test('grounded support rejects disconnected, diagonal-only, and liquid anchors with actionable locations', async (t) => {
    const disconnected = supportFixture({ x: 3, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }, { x: 2, y: 0, z: 0 }],
        new Map([['-1,64,0', block('stone')]]));
    await assert.rejects(planDelicateSchematicSite(disconnected.bot, disconnected.schematic, options()),
        (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /2,64,0/.test(error.message) &&
            /Add a solid anchor or choose another site/.test(error.message));

    const lowerDisconnected = supportFixture({ x: 2, y: 2, z: 1 }, [
        { x: 0, y: 0, z: 0 }, { x: 1, y: 1, z: 0 },
    ], new Map([['-1,64,0', block('stone')]]));
    await assert.rejects(planDelicateSchematicSite(lowerDisconnected.bot, lowerDisconnected.schematic, options()),
        (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /1,65,0/.test(error.message));

    for (const [label, position, name] of [
        ['diagonal', '1,63,0', 'stone'],
        ['liquid', '0,63,0', 'water'],
    ]) {
        await t.test(`${label} contact does not anchor`, async () => {
            const f = supportFixture({ x: 1, y: 1, z: 1 }, [{ x: 0, y: 0, z: 0 }],
                new Map([[position, block(name)]]));
            await assert.rejects(planDelicateSchematicSite(f.bot, f.schematic, options()),
                (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /0,64,0/.test(error.message) &&
                    /Add a solid anchor or choose another site/.test(error.message));
        });
    }
});

test('elevation is applied once and complete declared grid bounds include empty layers and endpoints', async (t) => {
    const f = fixture(1);
    const elevated = applySchematicElevation(f.schematic, 2);
    assert.deepEqual(elevated.origin, { x: 0, y: 66, z: 0 });
    assert.deepEqual(applySchematicElevation(elevated, 2).origin, elevated.origin);
    assert.deepEqual(elevated.baseOrigin, { x: 0, y: 64, z: 0 });

    const makeGrid = (originY, names) => ({ ...f.schematic, origin: { x: 0, y: originY, z: 0 },
        size: { x: 1, y: names.length, z: 1 },
        cells: names.map((name, y) => ({ index: y, position: { x: 0, y: originY + y, z: 0 }, name,
            stateId: definitions[name].stateId, properties: {} })) });
    f.bot.game = { dimension: 'overworld', minY: 0, height: 4 };
    f.bot.registry = { ...registry, dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 4 } } };
    for (const originY of [0, 2]) {
        const grid = makeGrid(originY, ['stone', 'air']);
        f.bot.blockAt = (position) => {
            f.reads.push(key(position));
            const cell = grid.cells.find((entry) => key(entry.position) === key(position));
            return block(cell?.name ?? 'air');
        };
        await planDelicateSchematicSite(f.bot, grid, options());
    }
    for (const [name, grid] of [['below minimum', makeGrid(-1, ['stone'])],
        ['above maximum in empty layer', makeGrid(3, ['stone', 'air'])]]) {
        await t.test(name, async () => {
            await assert.rejects(planDelicateSchematicSite(f.bot, grid, options()),
                (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /dimension bounds/.test(error.message));
        });
    }
    await assert.rejects(planDelicateSchematicSite(f.bot, makeGrid(2, ['stone']), options({ elevation: 2 })),
        (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /dimension bounds/.test(error.message));
});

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

test('grounded elevation plans an exact anchored pillar with disjoint deterministic resource reservations', async () => {
    const f = elevationPillarFixture({ inventory: ['stone', 'stone', 'cobblestone', 'dirt', 'oak_planks'] });
    const candidate = await evaluateSchematicSite(f.bot, f.schematic, options({ policy: 'delicate', elevation: 2 }));
    assert.deepEqual(candidate.site.pillar.contact, { x: 0, y: 66, z: 0 });
    assert.deepEqual(candidate.site.pillar.anchor, { x: 0, y: 65, z: 0 });
    assert.deepEqual(candidate.site.pillar.top, { x: 0, y: 67, z: 0 });
    assert.deepEqual(candidate.site.pillar.positions, [{ x: 0, y: 66, z: 0 }, { x: 0, y: 67, z: 0 }]);
    assert.deepEqual(candidate.site.pillar.allocations, [
        { itemName: 'cobblestone', count: 1 }, { itemName: 'dirt', count: 1 },
    ]);
    assert.deepEqual(candidate.site.pillar.temporaryBlocks, [
        { position: { x: 0, y: 66, z: 0 }, priorState: 'minecraft:air',
            expectedState: 'minecraft:cobblestone', status: 'planned' },
        { position: { x: 0, y: 67, z: 0 }, priorState: 'minecraft:air',
            expectedState: 'minecraft:dirt', status: 'planned' },
    ]);
    const support = await validateDelicatePlacementSupport(f.bot, candidate, candidate.site.snapshots, options());
    assert.deepEqual(support.placementOrder, [2]);
});

test('flight elevation plans no temporary blocks and does not inspect a ground shaft', async () => {
    const f = elevationPillarFixture({ flying: true, inventory: [] });
    const candidate = await planDelicateSchematicSite(f.bot, f.schematic, options({ elevation: 2 }));
    assert.equal(candidate.site.pillar, undefined);
    assert.deepEqual(f.reads, ['0,66,0', '0,67,0', '0,68,0']);
});

test('pillar resources exclude liquids, gravity, special blocks, reserved schematic materials, and protected inventory', async () => {
    const unavailable = elevationPillarFixture({ inventory: ['stone', 'sand', 'gravel', 'water', 'chest', 'torch', 'oak_door', 'falling_stone'] });
    await assert.rejects(evaluateSchematicSite(unavailable.bot, unavailable.schematic,
        options({ policy: 'delicate', elevation: 2 })), (error) => {
        assert.equal(error.code, 'SCHEMATIC_SITE_UNSAFE');
        assert.equal(error.evidence.reason, 'insufficient_resources');
        assert.deepEqual(error.evidence.resourceShortfall, { required: 2, available: 0, missing: 2,
            diagnostic: error.message });
        return /requires 2 eligible disposable blocks after schematic reservations; 0 are available/.test(error.message);
    });

    const protectedBlock = elevationPillarFixture({ inventory: ['cobblestone', 'dirt', 'stone', 'stone'] });
    protectedBlock.bot.reserved_blocks = new Map([['cobblestone', Date.now() + 60_000]]);
    const candidate = await evaluateSchematicSite(protectedBlock.bot, protectedBlock.schematic,
        options({ policy: 'delicate', elevation: 2 }));
    assert.deepEqual(candidate.site.pillar.allocations, [{ itemName: 'dirt', count: 1 }, { itemName: 'stone', count: 1 }]);
});

test('resource shortage evidence is emitted only after full geometry and support validation', async (t) => {
    const noAnchor = elevationPillarFixture({ inventory: [], ground: false });
    await t.test('missing anchor takes precedence over zero inventory', async () => {
        await assert.rejects(evaluateSchematicSite(noAnchor.bot, noAnchor.schematic,
            options({ policy: 'delicate', elevation: 2 })), (error) => {
            assert.match(error.message, /solid ground anchor/);
            assert.notEqual(error.evidence?.reason, 'insufficient_resources');
            return true;
        });
    });

    const blockedShaft = elevationPillarFixture({ inventory: [], shaft: new Map([['0,67,0', block('chest')]]) });
    await t.test('blocked shaft takes precedence over zero inventory', async () => {
        await assert.rejects(evaluateSchematicSite(blockedShaft.bot, blockedShaft.schematic,
            options({ policy: 'delicate', elevation: 2 })), (error) => {
            assert.match(error.message, /shaft is blocked at 0,67,0/);
            assert.notEqual(error.evidence?.reason, 'insufficient_resources');
            return true;
        });
    });

    const obstructed = elevationPillarFixture({ inventory: [], shaft: new Map([['0,68,0', block('chest')]]) });
    await t.test('full schematic-volume obstruction takes precedence over zero inventory', async () => {
        await assert.rejects(evaluateSchematicSite(obstructed.bot, obstructed.schematic,
            options({ policy: 'delicate', elevation: 2 })), (error) => {
            assert.equal(error.evidence?.reason, 'obstruction');
            assert.match(error.message, /requires air or the exact target state/);
            return true;
        });
    });

    const unsupported = elevationPillarFixture({ inventory: [], contactName: 'torch' });
    await t.test('unsupported attachment takes precedence over zero inventory', async () => {
        await assert.rejects(evaluateSchematicSite(unsupported.bot, unsupported.schematic,
            options({ policy: 'delicate', elevation: 2 })), (error) => {
            assert.match(error.message, /only support for final attachment or gravity block torch/);
            assert.notEqual(error.evidence?.reason, 'insufficient_resources');
            return true;
        });
    });
});

test('partial resource shortage preserves translated candidate base and effective elevated coordinates', async () => {
    const f = elevationPillarFixture({ inventory: ['stone', 'stone', 'stone', 'cobblestone', 'dirt', 'oak_planks'] });
    f.schematic = { ...f.schematic, origin: { x: 4, y: 61, z: -2 },
        baseOrigin: undefined, cells: f.schematic.cells.map((cell) => ({ ...cell,
            position: { x: cell.position.x + 4, y: cell.position.y - 3, z: cell.position.z - 2 } })) };
    f.bot.blockAt = (position) => {
        f.reads.push(key(position));
        if (position.x === 4 && position.y === 62 && position.z === -2) return block('stone');
        return block('air');
    };
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        options({ policy: 'delicate', elevation: 6 })), (error) => {
        assert.equal(error.evidence.reason, 'insufficient_resources');
        assert.deepEqual(error.evidence.baseOrigin, { x: 4, y: 61, z: -2 });
        assert.deepEqual(error.evidence.placementOrigin, { x: 4, y: 67, z: -2 });
        assert.equal(error.evidence.elevation, 6);
        assert.deepEqual(error.evidence.resourceShortfall, { required: 6, available: 5, missing: 1,
            diagnostic: error.message });
        return true;
    });
});

test('direct and radius-zero search classify the same complete resource rejection', async () => {
    const direct = elevationPillarFixture({ inventory: [] });
    const searched = elevationPillarFixture({ inventory: [] });
    const resource = (error) => ({ reason: error.evidence.reason, baseOrigin: error.evidence.baseOrigin,
        placementOrigin: error.evidence.placementOrigin, elevation: error.evidence.elevation,
        resourceShortfall: error.evidence.resourceShortfall });
    let directEvidence;
    let searchedEvidence;
    await assert.rejects(evaluateSchematicSite(direct.bot, direct.schematic,
        options({ policy: 'delicate', elevation: 2 })), (error) => { directEvidence = resource(error); return true; });
    const resourceError = Object.assign(new Error(directEvidence.resourceShortfall.diagnostic), {
        code: 'SCHEMATIC_SITE_UNSAFE', evidence: { requestedOrigin: searched.schematic.origin,
            ...directEvidence },
    });
    await assert.rejects(runPolicySearch(searched, { radius: 0 }, () => { throw resourceError; }),
        (error) => { searchedEvidence = resource(error); return true; });
    assert.deepEqual(searchedEvidence, directEvidence);
});

test('incomplete elevated reads and shared budget stops cannot produce resource-only evidence', async (t) => {
    const unavailable = elevationPillarFixture({ inventory: [] });
    unavailable.bot.blockAt = () => null;
    await t.test('unknown world observations keep unavailable classification', async () => {
        await assert.rejects(evaluateSchematicSite(unavailable.bot, unavailable.schematic,
            options({ policy: 'delicate', elevation: 2 })), (error) => {
            assert.equal(error.evidence?.reason, 'unavailable');
            assert.notEqual(error.evidence?.reason, 'insufficient_resources');
            return true;
        });
    });

    const budgeted = elevationPillarFixture({ inventory: [] });
    const scanContext = createSchematicScanContext(budgeted.bot, options({ maxWorldReads: 1 }));
    await t.test('read-budget interruption before geometry completes is not a shortage', async () => {
        await assert.rejects(evaluateSchematicSite(budgeted.bot, budgeted.schematic,
            options({ policy: 'delicate', elevation: 2, scanContext })), (error) => {
            assert.equal(error.code, 'SCHEMATIC_SITE_BUDGET');
            assert.notEqual(error.evidence?.reason, 'insufficient_resources');
            return true;
        });
    });
});

test('elevated survival rejects missing anchors, blocked shafts, and elevation beyond the bounded pillar size', async (t) => {
    const noAnchor = elevationPillarFixture({ ground: false, inventory: ['cobblestone', 'dirt'] });
    await assert.rejects(planDelicateSchematicSite(noAnchor.bot, noAnchor.schematic, options({ elevation: 2 })),
        (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /solid ground anchor/.test(error.message));

    const blocked = elevationPillarFixture({ inventory: ['cobblestone', 'dirt'], shaft: new Map([['0,67,0', block('chest')]]) });
    await assert.rejects(planDelicateSchematicSite(blocked.bot, blocked.schematic, options({ elevation: 2 })),
        (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /shaft is blocked at 0,67,0/.test(error.message));

    const f = elevationPillarFixture({ inventory: [] });
    await assert.rejects(planDelicateSchematicSite(f.bot, f.schematic, options({ elevation: 129 })), RangeError);
    await t.test('the 128-block ceiling remains an accepted exact boundary', async () => {
        const max = elevationPillarFixture({ inventory: Array.from({ length: 128 }, () => 'cobblestone') });
        const plan = await evaluateSchematicSite(max.bot, max.schematic, options({ policy: 'delicate', elevation: 128 }));
        assert.equal(plan.site.pillar.temporaryBlocks.length, 128);
        assert.equal(plan.site.pillar.temporaryBlocks[0].position.y, 66);
        assert.equal(plan.site.pillar.temporaryBlocks.at(-1).position.y, 193);
    });
});

test('temporary pillar cannot be the only support for final gravity or attachment blocks', async () => {
    for (const name of ['torch', 'falling_stone']) {
        const f = elevationPillarFixture({ inventory: [], contactName: name });
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
            options({ policy: 'delicate', elevation: 2 })),
            (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' &&
                error.message.includes(`only support for final attachment or gravity block ${name}`));
    }
});

test('shared site search accepts only candidates with a feasible anchored pillar plan', async () => {
    const f = elevationPillarFixture({ inventory: ['cobblestone', 'dirt'] });
    const result = await evaluateSchematicSite(f.bot, f.schematic, {
        ...options({ elevation: 2, search: true, radius: 0, strategy: 'all' }),
        policy: 'delicate', search: true,
    });
    assert.deepEqual(result.site.pillar.contact, { x: 0, y: 66, z: 0 });
    assert.equal(result.site.pillar.temporaryBlocks.length, 2);
    assert.equal(result.site.plan.origin.y, result.site.plan.baseOrigin.y + 2);
});

}

// Consolidated from raise.test.mjs; local declarations preserve fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'dirt', 'stone', 'chest', 'cave_air'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name.endsWith('air') ? 'empty' : 'block', diggable: true }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name, position) {
    const definition = definitions[name];
    if (!definition) return null;
    return { ...definition, position: new Vec3(position.x, position.y, position.z),
        getProperties: () => ({}), properties: {} };
}

function fixture({ originY = 64, groundY = 61, groundName = 'dirt', cells = ['stone'] } = {}) {
    const world = new Map();
    const reads = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', minY: 0, height: 128 };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(0.5, 60, 2.5), eyeHeight: 1.62, width: 0.6, height: 1.8 };
    bot.entities = { 1: bot.entity };
    bot.version = '1.21.6';
    bot.registry = { ...registry, dimensionsByName: { ...registry.dimensionsByName } };
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block('air', position);
    };
    world.set(`2,${groundY},2`, block(groundName, { x: 2, y: groundY, z: 2 }));
    const schematic = { version: '1.21.6', origin: { x: 2, y: originY, z: 2 },
        size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: 2 + index, y: originY, z: 2 },
            name, stateId: definitions[name].stateId, properties: {} })) };
    const placed = [];
    const digs = [];
    const common = {
        Vec3Class: Vec3,
        placeCell: ({ cell, position }) => {
            placed.push({ name: cell.name, position: { ...position } });
            world.set(key(position), block(cell.name, position));
        },
        digObstruction: ({ position }) => { digs.push(key(position)); world.set(key(position), block('air', position)); },
        now: () => 0,
        yieldControl: async () => {},
    };
    return { bot, schematic, world, reads, placed, digs, common };
}

test('fixed clearing and raise evaluations apply elevation once and expose capability metadata', async (t) => {
    for (const policy of ['clearing', 'raise']) {
        await t.test(policy, async () => {
            const f = fixture();
            const candidate = await evaluateSchematicSite(f.bot, f.schematic, {
                ...f.common, policy, elevation: 2,
            });
            assert.equal(candidate.site.plan.origin.y, 66);
            assert.equal(candidate.site.plan.baseOrigin.y, 64);
            assert.equal(candidate.dy, 2);
            assert.equal(candidate.site.capabilities.mode, 'grounded_survival');
            assert.equal(candidate.site.capabilities.canPlaceMidAir, false);
        });
    }
});

test('raise evaluation uses the shared scan context and deterministic vertical origins', async () => {
    const f = fixture();
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'raise', Vec3Class: Vec3, scanContext, now: () => 0, yieldControl: async () => {},
    });

    assert.equal(candidate.complete, true);
    assert.equal(candidate.dy, 0);
    assert.equal(candidate.search.reads, scanContext.stats.reads);
    assert.equal(f.reads.length, scanContext.stats.reads);
    assert.deepEqual(f.digs, []);
});

test('raise evaluates one supplied origin and shared orchestration visits higher candidates in order', async () => {
    const f = fixture();
    f.world.set('2,64,2', block('dirt', { x: 2, y: 64, z: 2 }));
    let yields = 0;
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: () => { yields++; } });
    scanContext.enableSnapshotReuse();
    const evaluator = createRaiseSiteEvaluator(f.bot, f.schematic, { ...f.common, scanContext });
    await assert.rejects(evaluator.evaluate({ x: 2, y: 64, z: 2 }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(scanContext.stats.candidatesVisited, 0);
    assert.equal(f.reads.includes('2,65,2'), false);

    const candidate = await evaluateSchematicSite(f.bot, f.schematic, { ...f.common, policy: 'raise', scanContext });
    assert.equal(candidate.dy, 1);
    assert.equal(candidate.site.plan.origin.y, 65);
    assert.equal(candidate.search.candidatesVisited, 2);
    assert.equal(scanContext.stats.candidatesVisited, 2);
    assert.equal(yields, 1);
    assert.equal(candidate.search.reads, f.reads.length);
    assert.equal(candidate.site.tracker.reads, f.reads.length);
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('raise respects shared prior reads, execution reserve, and cancellation between candidates', async (t) => {
    await t.test('prior read leaves too little budget for an incomplete candidate', async () => {
        const f = fixture();
        const scanContext = createSchematicScanContext(f.bot, { maxWorldReads: 2, now: () => 0 });
        await scanContext.readSnapshot(Vec3, { x: 10, y: 60, z: 10 });
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, { ...f.common, policy: 'raise', scanContext }),
            { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.equal(f.reads.length, 2);
        assert.equal(scanContext.stats.reads, 2);
        assert.deepEqual(f.placed, []);
    });
    await t.test('fresh execution reserve includes the shared context ceiling', async () => {
        const f = fixture({ groundY: 63 });
        const scanContext = createSchematicScanContext(f.bot, { maxWorldReads: 5, now: () => 0 });
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, { ...f.common, policy: 'raise', scanContext }),
            { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.ok(scanContext.stats.reads <= 5);
        assert.deepEqual(f.placed, []);
    });
    await t.test('interruption on the shared candidate yield refuses selection', async () => {
        const f = fixture();
        f.world.set('2,64,2', block('dirt', { x: 2, y: 64, z: 2 }));
        const scanContext = createSchematicScanContext(f.bot, { now: () => 0,
            yieldControl: () => { f.bot.interrupt_code = true; } });
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, { ...f.common, policy: 'raise', scanContext }),
            { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(scanContext.stats.candidatesVisited, 1);
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });
    await t.test('shared deadline is not restarted when raise evaluation begins', async () => {
        const f = fixture();
        let time = 0;
        const scanContext = createSchematicScanContext(f.bot, { now: () => time, maxDurationMs: 10 });
        time = 10;
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, { ...f.common, policy: 'raise', scanContext }),
            { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.deepEqual(f.reads, []);
    });
});

test('raise selects the lowest safe higher Y at fixed X/Z and never digs', async () => {
    const f = fixture({ groundY: 61 });
    f.world.set('2,64,2', block('dirt', { x: 2, y: 64, z: 2 }));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, clearSite: true,
        placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'raise');
    assert.deepEqual(result.origin, { x: 2, y: 65, z: 2 });
    assert.deepEqual(f.placed, [{ name: 'stone', position: { x: 2, y: 65, z: 2 } }]);
    assert.deepEqual(f.digs, []);
    assert.ok(f.reads.includes('2,65,2'));
});

test('raise lays only the air foundation bottom-up, then the full schematic, with no recovery authority', async () => {
    const f = fixture({ groundY: 61 });

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {}, clearSite: true,
        isTemporaryInterruption: () => true, placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed.map(({ name, position }) => [name, position.y]), [
        ['dirt', 62], ['dirt', 63], ['stone', 64],
    ]);
    assert.deepEqual(f.digs, []);
    assert.equal(result.recovery, null);
    assert.equal(raisePlannerLimits.maxFootprint, 256);
    assert.equal(raisePlannerLimits.maxHeight, 64);
    assert.equal(raisePlannerLimits.maxRise, 32);
    assert.equal(raisePlannerLimits.maxGroundDepth, 32);
    assert.equal(raisePlannerLimits.maxPlannedEdits, 4096);
    assert.equal(raisePlannerLimits.maxWorldReads, 100000);
    assert.equal(raisePlannerLimits.maxDurationMs, 2000);
    assert.equal(raisePlannerLimits.maxEntities, 4096);
});

test('raise preserves registered alternate air states in the declared grid', async () => {
    const f = fixture({ groundY: 63, cells: ['stone', 'air'] });
    f.world.set('3,63,2', block('dirt', { x: 3, y: 63, z: 2 }));
    f.world.set('3,64,2', block('cave_air', { x: 3, y: 64, z: 2 }));

    const result = await executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
        placementOptions: { mode: 'raise' } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(f.placed, [{ name: 'stone', position: { x: 2, y: 64, z: 2 } }]);
    assert.deepEqual(f.digs, []);
});

test('raise refuses changed ground during fresh preflight before any edit', async () => {
    const f = fixture({ groundY: 61 });
    const candidate = await planRaiseSchematicSite(f.bot, f.schematic, f.common);
    f.world.set('2,61,2', block('chest', { x: 2, y: 61, z: 2 }));

    await assert.rejects(revalidateRaiseSchematicSite(f.bot, candidate, f.common), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.placed, []);
    assert.deepEqual(f.digs, []);
});

test('raise refuses occupied foundation space, unknown dimension bounds, and unreachable edits before mutation', async (t) => {
    await t.test('occupied foundation', async () => {
        const f = fixture({ groundY: 61 });
        f.world.set('2,62,2', block('chest', { x: 2, y: 62, z: 2 }));
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
            placementOptions: { mode: 'raise' } }), { code: 'SCHEMATIC_NO_SITE' });
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });
    await t.test('unverified bounds', async () => {
        const f = fixture();
        delete f.bot.registry.dimensionsByName.overworld;
        await assert.rejects(planRaiseSchematicSite(f.bot, f.schematic, { Vec3Class: Vec3, now: () => 0 }),
            { code: 'SCHEMATIC_RAISE_NOT_ENABLED' });
        assert.deepEqual(f.reads, []);
    });
    await t.test('out of reach', async () => {
        const f = fixture({ groundY: 61 });
        f.world.set('2,64,2', block('stone', { x: 2, y: 64, z: 2 }));
        f.bot.entity.position = new Vec3(40.5, 60, 40.5);
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, config: {},
            placementOptions: { mode: 'raise' } }), { code: 'SCHEMATIC_NO_SITE' });
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });
});
}


{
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

test('all five policies are exposed through one evaluator boundary', async () => {
    const f = fixture();
    assert.deepEqual(schematicSiteEvaluatorPolicies, ['delicate', 'clearing', 'raise', 'grading', 'destructive']);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        { ...f.options, policy: 'unsupported' }), /unsupported schematic evaluation policy/);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        { ...f.options, policy: 'invalid' }), /unsupported schematic evaluation policy/);
    assert.deepEqual(f.reads, []);
});

test('the evaluator boundary exposes all five placement policies', async () => {
    const f = fixture();
    assert.deepEqual(schematicSiteEvaluatorPolicies, ['delicate', 'clearing', 'raise', 'grading', 'destructive']);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
        { ...f.options, policy: 'invalid' }), /unsupported schematic evaluation policy/);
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
}


// Site planning and preparation cases use isolated fixtures.
await (async () => {
    const assert = (await import("node:assert/strict")).default;
    const { EventEmitter } = await import("node:events");
    const test = (await import("node:test")).default;
    const { createSchematicScanContext } = await import("../../src/agent/library/schematic/planner.js");
    const { evaluateSchematicSite, planDestructiveSchematicSite } = await import("../../src/agent/library/schematic/site-evaluators.js");
    const { planTerrainGradingSite } = await import("../../src/agent/library/schematic/terrain-grading.js");
    const { isClearableSiteObstruction, isProtectedSiteObstruction, isSafeDestructiveSiteCell, isSafeGradingSiteCell, isUnsafeSchematicPreparationHazard } = await import("../../src/agent/library/schematic/site-validation.js");
    const { captureSchematicAttemptIdentity } = await import("../../src/agent/library/schematic/site-validation.js");
    const { executeSchematic } = await import("../../src/agent/library/schematic/executor.js");

{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'dirt', 'stone', 'chest', 'cave_air'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name.endsWith('air') ? 'empty' : 'block',
        diggable: true, hardness: name.endsWith('air') ? 0 : 1 }]));
definitions.dirt.tags = ['natural'];
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 128 } },
};

function block(name, position) {
    const definition = definitions[name];
    if (!definition) return null;
    return { ...definition, position: new Vec3(position.x, position.y, position.z),
        getProperties: () => ({}), properties: {} };
}

function fixture({ originY = 64, groundY = 61, groundName = 'dirt', cells = ['stone'] } = {}) {
    const world = new Map();
    const reads = [];
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld', minY: 0, height: 128 };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(0.5, 60, 2.5), eyeHeight: 1.62, width: 0.6, height: 1.8 };
    bot.entities = { 1: bot.entity };
    bot.version = '1.21.6';
    bot.registry = { ...registry, dimensionsByName: { ...registry.dimensionsByName } };
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block('air', position);
    };
    world.set(`2,${groundY},2`, block(groundName, { x: 2, y: groundY, z: 2 }));
    const schematic = { version: '1.21.6', origin: { x: 2, y: originY, z: 2 },
        size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: 2 + index, y: originY, z: 2 },
            name, stateId: definitions[name].stateId, properties: {} })) };
    const placed = [];
    const digs = [];
    const common = {
        Vec3Class: Vec3,
        placeCell: ({ cell, position }) => {
            placed.push({ name: cell.name, position: { ...position } });
            world.set(key(position), block(cell.name, position));
        },
        digObstruction: ({ position }) => { digs.push(key(position)); world.set(key(position), block('air', position)); },
        now: () => 0,
        yieldControl: async () => {},
    };
    return { bot, schematic, world, reads, placed, digs, common };
}

;;

test('grading applies elevation once, honors authorized mid-air without a full floor, and retains grading safeguards', async (t) => {
    const prepare = () => {
        const f = fixture({ originY: 64, groundY: 64, cells: ['stone', 'stone'] });
        f.world.delete('3,64,2');
        f.world.set('2,63,2', block('dirt', { x: 2, y: 63, z: 2 }));
        f.world.set('2,62,2', block('dirt', { x: 2, y: 62, z: 2 }));
        f.world.set('0,59,2', block('stone', { x: 0, y: 59, z: 2 }));
        f.bot.inventory = { items: () => [{ name: 'stone', count: 2 }, { name: 'dirt', count: 1 }] };
        return f;
    };

    await t.test('trusted mid-air accepts a partial natural footprint and grades only verified terrain', async () => {
        const f = prepare();
        const candidate = await evaluateSchematicSite(f.bot, f.schematic, {
            ...f.common, policy: 'grading', elevation: 2, allowMidAir: true,
        });

        assert.equal(candidate.site.plan.origin.y, 66);
        assert.equal(candidate.site.plan.baseOrigin.y, 64);
        assert.deepEqual(candidate.baseOrigin, { x: 2, y: 64, z: 2 });
        assert.deepEqual(candidate.effectiveOrigin, { x: 2, y: 66, z: 2 });
        assert.equal(candidate.dy, 2);
        assert.equal(candidate.site.capabilities.canPlaceMidAir, true);
        assert.deepEqual(candidate.site.grading.fills.map(({ position }) => position), [{ x: 2, y: 65, z: 2 }]);
        assert.equal(candidate.site.grading.cuts.length, 0);
        assert.ok(candidate.site.grading.reads <= 4096);
        assert.deepEqual(f.placed, []);
        assert.deepEqual(f.digs, []);
    });

    await t.test('capability does not waive natural-terrain provenance or replace grading with raise', async () => {
        const unsafe = prepare();
        unsafe.world.set('3,64,2', block('stone', { x: 3, y: 64, z: 2 }));
        await assert.rejects(evaluateSchematicSite(unsafe.bot, unsafe.schematic, {
            ...unsafe.common, policy: 'grading', elevation: 2, allowMidAir: true,
        }), (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /provenance/.test(error.message));

        const graded = prepare();
        const gradingCandidate = await evaluateSchematicSite(graded.bot, graded.schematic, {
            ...graded.common, policy: 'grading', elevation: 2, allowMidAir: true,
        });
        assert.ok(gradingCandidate.site.grading.fills.length > 0);
        assert.equal(gradingCandidate.site.pillar, undefined);
        assert.deepEqual(graded.placed, []);
        assert.deepEqual(graded.digs, []);
    });

    await t.test('elevated grading rejects an envelope outside verified dimension bounds', async () => {
        const f = prepare();
        f.schematic.origin.y = 125;
        f.schematic.cells = f.schematic.cells.map((cell) => ({ ...cell,
            position: { ...cell.position, y: 125 } }));
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, {
            ...f.common, policy: 'grading', elevation: 2, allowMidAir: true,
        }), (error) => error.code === 'SCHEMATIC_SITE_UNSAFE' && /dimension bounds/.test(error.message));
    });
});

;;

;;

;;

;;

;;

;;

;;

;;
}

{
class Vec3 { constructor(x, y, z) { Object.assign(this, { x, y, z }); } }

const key = ({ x, y, z }) => `${x},${y},${z}`;
const naturalTag = 'minecraft:natural_terrain';

function fixture(surfaces = [63], { sizeX = surfaces.length, sizeY = 1, readFailure = null, tags = {} } = {}) {
    const names = ['air', 'stone', 'dirt', 'water', 'chest', 'sand', 'gravel'];
    const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
        name, stateId, id: stateId, boundingBox: name === 'air' ? 'empty' : 'block',
        tags: tags[name] ?? (name === 'dirt' || name === 'stone' ? [naturalTag] :
            ['sand', 'gravel'].includes(name) ? [naturalTag, 'minecraft:gravity'] : []),
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const world = new Map();
    const reads = [];
    const block = (name) => {
        const definition = definitions[name];
        return definition && { name, stateId: definition.stateId, diggable: true, hardness: 1,
            boundingBox: definition.boundingBox, tags: definition.tags, getProperties: () => ({}) };
    };
    const bot = {
        world: {}, game: { dimension: 'overworld', gameMode: 'survival' }, _client: { socket: {} },
        entity: { position: { x: 20.5, y: 64, z: 20.5 } }, version: '1.21.6', registry,
        health: 20, interrupt_code: false, inventory: { items: () => [{ name: 'stone', count: 64 }, { name: 'dirt', count: 64 }] },
        blockAt(position) {
            const positionKey = key(position);
            reads.push(positionKey);
            if (positionKey === readFailure) return null;
            return world.get(positionKey) ?? block('air');
        },
    };
    const origin = { x: 0, y: 64, z: 0 };
    const size = { x: sizeX, y: sizeY, z: 1 };
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= sizeX; x++) {
        const surface = surfaces[x] ?? 63;
        for (let y = 60; y <= surface; y++) world.set(`${x},${y},${z}`, block('dirt'));
    }
    world.set('20,63,20', block('stone'));
    const schematic = { version: bot.version, origin, size, cells: Array.from({ length: sizeX * sizeY }, (_, index) => {
        const x = index % sizeX;
        const y = Math.floor(index / sizeX);
        return { index, position: { x, y: 64 + y, z: 0 }, name: 'stone', stateId: definitions.stone.stateId, properties: {} };
    }) };
    const options = { Vec3Class: Vec3, attemptIdentity: captureSchematicAttemptIdentity(bot),
        gradingMaxCut: 2, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128,
        now: () => 0, yieldControl: async () => {} };
    return { bot, world, reads, block, schematic, options };
}

async function executeGrading(f, afterPlacement = () => {}) {
    const placements = [];
    const result = await executeSchematic(f.bot, f.schematic, { ...f.options, config: {},
        placementOptions: { mode: 'grading' }, placeCell({ cell, position }) {
            placements.push(key(position));
            f.world.set(key(position), f.block(cell.name));
            afterPlacement({ cell, position, placements });
        }, digObstruction({ position }) { f.world.set(key(position), f.block('air')); },
        validateDigTool: () => true, settle: async () => {}, cleanup: () => {},
    });
    return { result, placements };
}

test('grading uses a stable fixed origin and accounts bounded cuts, fills, reads, and edits', async () => {
    const f = fixture([65, 63, 61]);
    const candidate = await planTerrainGradingSite(f.bot, f.schematic, f.options);

    assert.deepEqual([candidate.dx, candidate.dz, candidate.complete], [0, 0, true]);
    assert.deepEqual(candidate.site.plan.origin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(candidate.site.grading.cuts.map(({ position }) => key(position)), ['0,65,0', '0,64,0']);
    assert.deepEqual(candidate.site.grading.fills.map(({ position }) => key(position)), ['2,62,0', '2,63,0']);
    assert.equal(candidate.site.grading.editCount, 4);
    assert.equal(candidate.search.reads, f.reads.length);
    assert.equal(candidate.site.complete, true);
    assert.ok(candidate.site.grading.naturalCells.length > 0);
});

test('grading routes observations through the shared scan context and does not edit', async () => {
    const f = fixture([63]);
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await evaluateSchematicSite(f.bot, f.schematic, { ...f.options,
        policy: 'grading', scanContext });

    assert.equal(candidate.complete, true);
    assert.equal(candidate.search.reads, scanContext.stats.reads);
    assert.equal(f.reads.length, scanContext.stats.reads);
    assert.equal(candidate.site.grading.editCount, 0);
});

test('grading enforces its own read budget with an unconstrained shared context', async (t) => {
    await t.test('preflight rejects before any shared reads', async () => {
        const f = fixture();
        const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, scanContext, attemptIdentity: scanContext.identity, gradingMaxReads: 63 }),
        { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.equal(scanContext.stats.reads, 0);
        assert.equal(f.reads.length, 0);
    });
    await t.test('gravity dependencies cannot exceed the local ceiling', async () => {
        const f = fixture();
        f.world.set('-1,60,-1', f.block('sand'));
        f.world.set('-1,59,-1', f.block('dirt'));
        const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, scanContext, attemptIdentity: scanContext.identity, gradingMaxReads: 64 }),
        { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.equal(scanContext.stats.reads, 64);
        assert.equal(f.reads.length, 64);
        assert.ok(!f.reads.includes('-1,59,-1'));
    });
    await t.test('a tighter shared ceiling still fails closed', async () => {
        const f = fixture();
        const scanContext = createSchematicScanContext(f.bot,
            { maxWorldReads: 63, now: () => 0, yieldControl: async () => {} });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, scanContext, attemptIdentity: scanContext.identity, gradingMaxReads: 64 }),
        { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.equal(scanContext.stats.reads, 63);
        assert.equal(f.reads.length, 63);
    });
    await t.test('the exact ceiling permits a complete plan and preserves shared accounting', async () => {
        const f = fixture();
        f.world.set('-1,60,-1', f.block('sand'));
        f.world.set('-1,59,-1', f.block('dirt'));
        const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
        scanContext.enableSnapshotReuse();
        await scanContext.readWorld(Vec3, { x: 20, y: 63, z: 20 });
        const candidate = await planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, scanContext, attemptIdentity: scanContext.identity, gradingMaxReads: 65 });
        assert.equal(candidate.complete, true);
        assert.equal(scanContext.stats.reads, 65);
        assert.equal(f.reads.length, 65);
        assert.equal(scanContext.stats.scannedCells, 66);
    });
});

test('grading read, edit, cut, and fill bounds reject before producing a plan', async (t) => {
    await t.test('read ceiling', async () => {
        const f = fixture([63]);
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, gradingMaxReads: 63 }), { code: 'SCHEMATIC_SITE_BUDGET' });
        assert.deepEqual(f.reads, []);
    });
    await t.test('edit ceiling', async () => {
        const f = fixture([65, 63, 61]);
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, gradingMaxEdits: 3 }), { code: 'SCHEMATIC_SITE_BUDGET' });
    });
    await t.test('cut elevation ceiling', async () => {
        const f = fixture([65]);
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, gradingMaxCut: 1 }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    });
    await t.test('fill elevation ceiling', async () => {
        const f = fixture([61]);
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic,
            { ...f.options, gradingMaxFill: 1 }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    });
});

test('grading fails closed for player-built or ambiguous provenance and unsafe terrain', async (t) => {
    await t.test('player-placed registry classification', async () => {
        const f = fixture([63], { tags: { dirt: [naturalTag, 'minecraft:player_placed'] } });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), { code: 'SCHEMATIC_SITE_UNSAFE' });
    });
    await t.test('missing natural provenance tags', async () => {
        const f = fixture([63], { tags: { dirt: [] } });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), /provenance|classification/i);
    });
    await t.test('cavity in the support column', async () => {
        const f = fixture([63]);
        f.world.set('0,61,0', f.block('air'));
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), /cavity|unsupported/i);
    });
    await t.test('liquid in the observed terrain', async () => {
        const f = fixture([63]);
        f.world.set('0,62,0', f.block('water'));
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), { code: 'SCHEMATIC_SITE_UNSAFE' });
    });
    await t.test('unreadable required observation', async () => {
        const f = fixture([63], { readFailure: '0,60,0' });
        await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), { code: 'SCHEMATIC_SITE_UNSAFE' });
    });
});

test('grading fill requires natural, stable support and rejects gravity-unstable material', async () => {
    const f = fixture([61]);
    for (const z of [-1, 0, 1]) f.world.set(`0,61,${z}`, f.block('sand'));
    await assert.rejects(planTerrainGradingSite(f.bot, f.schematic, f.options), /stable fill|gravity|support/i);
});

test('grading execution accepts its own confirmed adjacent schematic placement as support', async () => {
    const f = fixture([63, 63], { sizeX: 2 });
    const { result, placements } = await executeGrading(f);

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, ['0,64,0', '1,64,0']);
});

test('grading execution accepts its own confirmed stacked schematic placement as support', async () => {
    const f = fixture([63], { sizeX: 1, sizeY: 2 });
    const { result, placements } = await executeGrading(f);

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, ['0,64,0', '0,65,0']);
});

test('grading execution rejects a genuinely changed external support after a confirmed placement', async () => {
    const f = fixture([63, 63], { sizeX: 2 });
    await assert.rejects(executeGrading(f, ({ placements }) => {
        if (placements.length === 1) f.world.set('2,64,0', f.block('stone'));
    }), { code: 'SCHEMATIC_SITE_CHANGED' });

    assert.equal(f.world.get('0,64,0').name, 'stone');
    assert.equal(f.world.get('2,64,0').name, 'stone');
});
}

{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;
const definitions = Object.fromEntries(['air', 'stone', 'dirt', 'chest', 'poppy', 'diamond_ore',
    'ancient_debris', 'diamond_block', 'gold_block', 'obsidian'].map((name, stateId) => [name,
    { name, stateId, defaultState: stateId, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true, hardness: 1 }]));

function fixture(name = 'stone') {
    const reads = [];
    const edits = [];
    const world = new Map([
        ['0,64,0', makeBlock(name, { x: 0, y: 64, z: 0 })],
        ['10,64,10', makeBlock('stone', { x: 10, y: 64, z: 10 })],
    ]);
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = { position: new Vec3(10.5, 65, 10.5) };
    bot.version = '1.21.6';
    bot.registry = {
        blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
    };
    bot.blockAt = (position) => {
        reads.push(pointKey(position));
        return world.get(pointKey(position)) ?? makeBlock('air', position);
    };
    const schematic = { origin: { x: 0, y: 64, z: 0 }, size: { x: 1, y: 1, z: 1 },
        cells: [{ index: 0, position: { x: 0, y: 64, z: 0 }, name, stateId: definitions[name].stateId, properties: {} }] };
    return { bot, schematic, reads, edits, world };
}

function makeBlock(name, position, extra = {}) {
    return { ...definitions[name], position: new Vec3(position.x, position.y, position.z),
        getProperties: () => ({}), properties: {}, ...extra };
}

function context(f, maxWorldReads = 20) {
    return createSchematicScanContext(f.bot, { maxWorldReads, now: () => 0, yieldControl: async () => {} });
}

;;

test('policy evaluation reuses shared snapshots and does not mutate the world', async () => {
    const f = fixture();
    const scanContext = context(f, 1);
    const delicate = await evaluateSchematicSite(f.bot, f.schematic, { policy: 'delicate', Vec3Class: Vec3, scanContext });
    const clearing = await evaluateSchematicSite(f.bot, f.schematic,
        { policy: 'clearing', Vec3Class: Vec3, scanContext, radius: 0, threshold: 1 });

    assert.equal(delicate.complete, true);
    assert.equal(clearing.complete, true);
    assert.equal(scanContext.stats.reads, 1);
    assert.deepEqual(f.reads, ['0,64,0']);
    assert.deepEqual(f.edits, []);
});

test('shared preparation classification fails closed for unknown, protected, and unsafe support snapshots', async () => {
    const f = fixture();
    const safe = makeBlock('dirt', { x: 0, y: 64, z: 0 });
    const snapshot = {
        name: safe.name, stateId: safe.stateId, properties: {}, attached: '[null,null,null,null]',
        diggable: true, boundingBox: 'block', hardness: 1, tags: [], position: { x: 0, y: 64, z: 0 },
    };
    const footing = { x: 10, y: 64, z: 10 };
    assert.equal(isUnsafeSchematicPreparationHazard(snapshot), false);
    assert.equal(isSafeDestructiveSiteCell(snapshot, { bot: f.bot, position: snapshot.position }), true);
    assert.equal(isSafeDestructiveSiteCell(snapshot, { bot: f.bot, position: footing }), false);

    assert.equal(isUnsafeSchematicPreparationHazard({ ...snapshot, tags: ['minecraft:hazardous'] }), true);
    assert.equal(isUnsafeSchematicPreparationHazard({ ...snapshot, boundingBox: undefined }), true);
    assert.equal(isSafeDestructiveSiteCell({ ...snapshot, attached: '[{"id":"chest"},null,null,null]' },
        { bot: f.bot, position: snapshot.position }), false);

    const natural = { ...snapshot, tags: ['minecraft:natural_terrain'] };
    assert.equal(isSafeGradingSiteCell(natural, { bot: f.bot, position: snapshot.position,
        naturalContext: true, continuousSupport: true }), true);
    assert.equal(isSafeGradingSiteCell(natural, { bot: f.bot, position: footing,
        naturalContext: true, continuousSupport: true }), false);
    assert.equal(isSafeGradingSiteCell(natural, { bot: f.bot, position: snapshot.position,
        naturalContext: false, continuousSupport: true }), false);

    const unknown = makeBlock('air', { x: 0, y: 64, z: 0 });
    unknown.name = 'unregistered_block';
    f.world.set('0,64,0', unknown);
    await assert.rejects(evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'destructive', Vec3Class: Vec3, scanContext: context(f, 8),
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
});

test('vegetation clearing stays an allowlisted policy, not natural-terrain authorization', () => {
    const plant = { name: 'poppy', properties: {}, attached: '[null,null,null,null]', diggable: true,
        boundingBox: 'block', tags: [] };
    assert.equal(isClearableSiteObstruction(plant), true);
    assert.equal(isClearableSiteObstruction({ ...plant, name: 'dirt' }), false);
    assert.equal(isClearableSiteObstruction({ ...plant, name: 'diamond_ore' }), false);
    assert.equal(isSafeGradingSiteCell({ ...plant, stateId: definitions.poppy.stateId, hardness: 1 }, {
        bot: { entity: { position: new Vec3(10.5, 65, 10.5) } },
        position: { x: 0, y: 64, z: 0 }, naturalContext: true, continuousSupport: true,
    }), false);
});

test('destructive preflight reads full footprint, boundary, and footing without mutation or consent', async () => {
    const f = fixture('dirt');
    const scanContext = context(f, 3);
    const result = await planDestructiveSchematicSite(f.bot, f.schematic, { Vec3Class: Vec3, scanContext });

    assert.equal(result.complete, true);
    assert.deepEqual(f.reads, ['0,64,0', '0,65,0', '10,64,10']);
    assert.equal(result.site.snapshots.length, 1);
    assert.deepEqual(f.edits, []);
});

test('destructive evaluation rejects protected valuables independently of preparation hazards', async () => {
    for (const name of ['diamond_ore', 'ancient_debris', 'diamond_block', 'gold_block', 'obsidian', 'stone']) {
        const f = fixture('dirt');
        const position = { x: 0, y: 64, z: 0 };
        f.world.set('0,64,0', makeBlock(name, position));
        const snapshot = await context(f).readSnapshot(Vec3, position);
        assert.equal(isProtectedSiteObstruction(snapshot), true, name);
        assert.equal(isUnsafeSchematicPreparationHazard(snapshot), false, name);
        assert.equal(isSafeDestructiveSiteCell(snapshot, { bot: f.bot, position }), false, name);
        await assert.rejects(planDestructiveSchematicSite(f.bot, f.schematic,
            { Vec3Class: Vec3, scanContext: context(f, 3) }), { code: 'SCHEMATIC_SITE_UNSAFE' }, name);
        await assert.rejects(evaluateSchematicSite(f.bot, f.schematic,
            { policy: 'destructive', Vec3Class: Vec3, scanContext: context(f, 3) }),
        { code: 'SCHEMATIC_SITE_UNSAFE' }, name);
        assert.deepEqual(f.edits, [], name);
    }
});

test('destructive preflight rejects protected hazards and occupied top boundaries', async () => {
    const protectedSite = fixture('chest');
    await assert.rejects(planDestructiveSchematicSite(protectedSite.bot, protectedSite.schematic,
        { Vec3Class: Vec3, scanContext: context(protectedSite, 3) }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(protectedSite.edits, []);

    const blockedBoundary = fixture();
    blockedBoundary.world.set('0,65,0', makeBlock('stone', { x: 0, y: 65, z: 0 }));
    await assert.rejects(planDestructiveSchematicSite(blockedBoundary.bot, blockedBoundary.schematic,
        { Vec3Class: Vec3, scanContext: context(blockedBoundary, 3) }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(blockedBoundary.edits, []);
});

test('destructive preflight fails closed when live footing is unknown or unsafe', async () => {
    const f = fixture();
    f.world.set('10,64,10', makeBlock('chest', { x: 10, y: 64, z: 10 }));
    await assert.rejects(planDestructiveSchematicSite(f.bot, f.schematic,
        { Vec3Class: Vec3, scanContext: context(f, 3) }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.edits, []);

    const unknownFooting = fixture();
    const unknown = makeBlock('air', { x: 10, y: 64, z: 10 });
    unknown.name = 'unregistered_support';
    unknownFooting.world.set('10,64,10', unknown);
    await assert.rejects(planDestructiveSchematicSite(unknownFooting.bot, unknownFooting.schematic,
        { Vec3Class: Vec3, scanContext: context(unknownFooting, 3) }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(unknownFooting.edits, []);
});
}
})();
