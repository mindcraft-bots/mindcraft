import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import process from 'node:process';
import minecraftData from 'minecraft-data';
import pathfinderPlugin from 'mineflayer-pathfinder';
import { Vec3 as MinecraftVec3 } from 'vec3';
import { buildCommand, executeCommand } from '../../src/agent/commands/index.js';
import { createSchematicCreativeItemAllocator, createSchematicReachAccessAdapter,
    placeSchematicCell, removeTemporarySchematicBlock, verifyTemporaryOwnership } from '../../src/agent/commands/actions.js';
import { createSchematicOperationMemory } from '../../src/agent/library/schematic/operation-memory.js';
import { resolveSchematicPlacementItemName } from '../../src/agent/library/schematic/placement-item.js';
import { cancelSchematicExecution, describeSchematicRecovery, executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { createSchematicScanContext } from '../../src/agent/library/schematic/planner.js';
import { evaluateSchematicSite, planDestructiveSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';
import { useVersion } from '../../src/utils/mcdata.js';

test('schematic block placement items resolve through active registry-backed mappings', () => {
    const mappings = [
        ['cocoa', 'cocoa_beans'],
        ['wall_torch', 'torch'],
        ['oak_wall_sign', 'oak_sign'],
        ['redstone_wire', 'redstone'],
        ['potted_poppy', 'flower_pot'],
    ];
    const registry = { itemsByName: Object.fromEntries(mappings.map(([, itemName]) => [itemName, {}])) };
    for (const [blockName, itemName] of mappings) {
        assert.equal(resolveSchematicPlacementItemName(blockName, registry), itemName);
    }
    assert.equal(resolveSchematicPlacementItemName('stone', undefined), 'stone',
        'minimal legacy harnesses without an item registry retain raw-name resolution');
    assert.equal(resolveSchematicPlacementItemName('stone', { itemsByName: {} }), 'stone',
        'an empty item registry retains raw-name resolution');
    assert.equal(resolveSchematicPlacementItemName('unknown_wall_torch', registry), null,
        'a syntactic mapping without a registry item fails closed');
    assert.equal(resolveSchematicPlacementItemName('oak_wall_sign', { itemsByName: {
        oak_wall_sign: {}, oak_sign: {},
    } }), 'oak_wall_sign', 'a registered raw block item takes precedence over normalization');
});

test('temporary scaffold ownership accepts optional minecraft namespace without changing position or recovery checks', () => {
    const ownership = new Map([['2,64,3', 'minecraft:dirt']]);
    const entry = { position: { x: 2, y: 64, z: 3 }, expectedState: 'dirt' };

    assert.equal(verifyTemporaryOwnership(ownership, { entry }), true);
    assert.equal(verifyTemporaryOwnership(ownership, { entry: { ...entry,
        position: { ...entry.position, x: 3 } } }), false, 'ownership remains bound to the exact position');
    assert.equal(verifyTemporaryOwnership(ownership, { entry, recovery: true }), false,
        'process-local ownership does not authorize recovery');
});



{

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;

function executionFixture({ names = ['stone'], mode = 'delicate' } = {}) {
    const allNames = [...new Set(['air', 'stone', 'dirt', 'poppy', 'chest', ...names])];
    const definitions = Object.fromEntries(allNames.map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
        ...(name === 'poppy' ? { replaceable: true } : {}),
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

test('completed cleanup errors propagate directly without retry or aggregate self-wrap', async () => {
    const f = executionFixture();
    const cleanupError = Object.assign(new Error('post-build cleanup sentinel'), { code: 'CLEANUP_SENTINEL' });
    let cleanupCalls = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => f.world.set(pointKey(position), f.block(cell.name)),
        cleanup: () => { cleanupCalls++; throw cleanupError; },
    }), (error) => {
        assert.equal(error, cleanupError, 'the original completed-cleanup error is rethrown');
        assert.equal(error instanceof AggregateError, false);
        return true;
    });
    assert.equal(cleanupCalls, 1, 'a completed cleanup attempt is not invoked again by the outer catch');
});

test('operation and cleanup failures retain both messages and prefer the operation code', async () => {
    const f = executionFixture();
    const operationError = Object.assign(new Error('operation sentinel exactly'), { code: 'OPERATION_SENTINEL' });
    const cleanupError = Object.assign(new Error('cleanup sentinel exactly'), { code: 'CLEANUP_SENTINEL' });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, placementOptions: { mode: 'delicate' },
        placeCell: () => { throw operationError; }, cleanup: () => { throw cleanupError; },
    }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [operationError, cleanupError]);
        assert.equal(error.code, 'OPERATION_SENTINEL');
        assert.equal(error.message, 'operation sentinel exactly; cleanup failed: cleanup sentinel exactly');
        return true;
    });

    const fallback = executionFixture();
    const untypedOperationError = new Error('untyped operation sentinel');
    const fallbackCleanupError = Object.assign(new Error('fallback cleanup sentinel'), { code: 'CLEANUP_FALLBACK' });
    await assert.rejects(executeSchematic(fallback.bot, fallback.schematic, { Vec3Class: fallback.Vec3Class,
        config: {}, now: () => 0, yieldControl: async () => {}, placementOptions: { mode: 'delicate' },
        placeCell: () => { throw untypedOperationError; }, cleanup: () => { throw fallbackCleanupError; },
    }), { code: 'CLEANUP_FALLBACK' });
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

test('delicate execution reconciles only the placed same-name cell with server-defaulted properties', async () => {
    const f = executionFixture({ names: ['jungle_stairs', 'stone'] });
    f.schematic.cells[0].properties = { facing: 'east', half: 'top' };
    f.schematic.cells[1].position = { x: 1, y: 64, z: 0 };
    f.schematic.size.x = 2;
    const defaultedStairs = { ...f.block('jungle_stairs'), properties: { facing: 'north', half: 'bottom' },
        getProperties: () => ({ facing: 'north', half: 'bottom' }) };
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            f.world.set(pointKey(position), cell.index === 0 ? defaultedStairs : f.block(cell.name));
            return cell.index === 0 ? { serverDeterminesState: true } : undefined;
        } });

    assert.equal(result.status, 'completed');
    assert.equal(f.world.get('0,64,0').name, 'jungle_stairs');
    assert.equal(f.world.get('1,64,0').name, 'stone', 'the defaulted stair remains valid support for its adjacent cell');

    const mismatch = executionFixture({ names: ['jungle_stairs'] });
    mismatch.schematic.cells[0].properties = { facing: 'east' };
    await assert.rejects(executeSchematic(mismatch.bot, mismatch.schematic, { Vec3Class: mismatch.Vec3Class,
        config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate' },
        placeCell: ({ position }) => {
            mismatch.world.set(pointKey(position), mismatch.block('dirt'));
            return { serverDeterminesState: true, placement: {
                support: { position: { x: 0, y: 63, z: 0 }, name: 'stone' },
                face: { x: 0, y: 1, z: 0 }, yaw: 1.25,
                hitCursor: { cursorPos: { x: 0.5, y: 0.85, z: 0.5 }, delta: null },
                bot: { position: { x: 1, y: 64, z: 1 }, width: 0.6, height: 1.8,
                    aabb: { min: { x: 0.7, y: 64, z: 0.7 }, max: { x: 1.3, y: 65.8, z: 1.3 } },
                    overlapsTarget: false, creativeMode: false, flying: true },
                credential: 'must-not-appear',
            } };
        } }), (error) => {
        assert.equal(error.code, 'SCHEMATIC_EDIT_UNCERTAIN');
        assert.deepEqual(error.evidence.position, { x: 0, y: 64, z: 0 });
        assert.deepEqual(error.evidence.expected, { name: 'jungle_stairs', stateId: 5, properties: { facing: 'east' } });
        assert.deepEqual(error.evidence.observed, { name: 'dirt', stateId: 2, properties: {} });
        assert.deepEqual(error.evidence.placement.support, {
            position: { x: 0, y: 63, z: 0 }, name: 'stone',
        });
        assert.deepEqual(error.evidence.placement.face, { x: 0, y: 1, z: 0 });
        assert.equal(error.evidence.placement.yaw, 1.25);
        assert.deepEqual(error.evidence.placement.hitCursor.cursorPos, { x: 0.5, y: 0.85, z: 0.5 });
        assert.deepEqual(error.evidence.placement.bot, {
            position: { x: 1, y: 64, z: 1 }, width: 0.6, height: 1.8,
            aabb: { min: { x: 0.7, y: 64, z: 0.7 }, max: { x: 1.3, y: 65.8, z: 1.3 } },
            overlapsTarget: false, creativeMode: false, flying: true,
        });
        assert.doesNotMatch(error.message, /must-not-appear/);
        return true;
    });
});

test('adjacent server-defaulted stairs retain shape recomputed by the neighbor placement', async () => {
    const f = executionFixture({ names: ['jungle_stairs', 'jungle_stairs'] });
    const properties = { facing: 'north', half: 'bottom', shape: 'outer_left', waterlogged: 'false' };
    f.schematic.cells.forEach((cell) => { cell.properties = { ...properties }; });
    const stairs = (shape) => {
        const observed = { ...properties, shape };
        return { ...f.block('jungle_stairs'), properties: observed, getProperties: () => observed };
    };
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            if (cell.index === 0) {
                f.world.set(pointKey(position), stairs('straight'));
                return { serverDeterminesState: true };
            }
            f.world.set('0,64,0', stairs('inner_right'));
            f.world.set(pointKey(position), stairs('straight'));
            return { serverDeterminesState: true };
        } });

    assert.equal(result.status, 'completed');
    assert.equal(f.world.get('0,64,0').properties.shape, 'inner_right',
        'a same-name neighbor update may recompute a recorded server-defaulted stair shape');
});

test('recorded stair defaults allow shape updates but reject unrelated property drift', async (t) => {
    for (const drift of [null, 'new shape', 'waterlogged', 'facing', 'half', 'extra']) {
        await t.test(drift ?? 'recorded shape', async () => {
            const f = executionFixture({ names: ['jungle_stairs', 'jungle_stairs'] });
            const expected = { facing: 'north', half: 'bottom', shape: 'outer_left', waterlogged: 'false' };
            f.schematic.cells.forEach((cell) => { cell.properties = { ...expected }; });
            const stairs = (properties) => ({ ...f.block('jungle_stairs'), properties,
                getProperties: () => properties });
            const initial = drift === 'new shape' ? { ...expected, facing: 'south' } : { ...expected, shape: 'straight' };
            const updated = { ...initial, shape: 'inner_right' };
            if (drift && drift !== 'new shape') {
                updated[drift] = { waterlogged: 'true', facing: 'east', half: 'top', extra: 'true' }[drift];
            }
            const execution = executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
                yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
                placeCell: ({ cell, position }) => {
                    if (cell.index === 0) {
                        f.world.set(pointKey(position), stairs(initial));
                    } else {
                        f.world.set('0,64,0', stairs(updated));
                        f.world.set(pointKey(position), stairs(initial));
                    }
                    return { serverDeterminesState: true };
                } });
            if (drift && drift !== 'new shape') {
                await assert.rejects(execution, { code: 'SCHEMATIC_SITE_CHANGED' });
            } else {
                assert.equal((await execution).status, 'completed');
                assert.equal(f.world.get('0,64,0').properties.shape, 'inner_right');
            }
        });
    }
});

test('completed neighbor-updated stair properties refresh before final validation', async () => {
    const f = executionFixture({ names: ['jungle_stairs', 'jungle_stairs'] });
    const properties = { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'false' };
    f.schematic.cells.forEach((cell) => { cell.properties = { ...properties }; });
    const stairs = (shape) => {
        const observed = { ...properties, shape };
        return { ...f.block('jungle_stairs'), properties: observed, getProperties: () => observed };
    };

    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            if (cell.index === 0) f.world.set(pointKey(position), stairs('straight'));
            else {
                f.world.set('0,64,0', stairs('inner_left'));
                f.world.set(pointKey(position), stairs('straight'));
            }
        } });

    assert.equal(result.status, 'completed');
    assert.equal(f.world.get('0,64,0').properties.shape, 'inner_left');
});

test('a completed jungle fence gate accepts its server-updated in_wall after the adjacent wall is placed', async () => {
    const f = executionFixture({ names: ['jungle_fence_gate', 'cobblestone_wall'] });
    const gateDefinition = f.bot.registry.blocksByName.jungle_fence_gate;
    const gateStates = { facing: 'north', in_wall: 'false', open: 'false', powered: 'false' };
    const gateStateId = gateDefinition.stateId + 100;
    f.bot.registry.blocksByStateId[gateStateId] = gateDefinition;
    f.schematic.cells[0].properties = { ...gateStates };
    f.schematic.cells[1].position = { x: 1, y: 64, z: 0 };
    f.world.set('1,63,0', f.block('stone'));
    const ordinaryBlockAt = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const block = ordinaryBlockAt(position);
        if (block.name !== 'jungle_fence_gate') return block;
        const connectedToWall = f.world.get('1,64,0')?.name === 'cobblestone_wall';
        const properties = { ...gateStates, in_wall: String(connectedToWall) };
        return { ...block, stateId: connectedToWall ? gateStateId : gateDefinition.stateId,
            properties, getProperties: () => properties };
    };

    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => { f.world.set(pointKey(position), f.block(cell.name)); } });

    assert.equal(result.status, 'completed');
    assert.equal(f.bot.blockAt(new f.Vec3Class(0, 64, 0)).getProperties().in_wall, 'true',
        'placing the adjacent wall updates the completed gate state');
});

test('neighbor gate reconciliation rejects unrelated or mistimed changes', async (t) => {
    for (const change of ['attached', 'facing', 'later', 'before-wall', 'wrong-side']) {
        await t.test(change, async () => {
            const f = executionFixture({ names: ['jungle_fence_gate', 'cobblestone_wall', 'torch'] });
            const definition = f.bot.registry.blocksByName.jungle_fence_gate;
            const gateStateId = definition.stateId + 100;
            f.bot.registry.blocksByStateId[gateStateId] = definition;
            const initial = { facing: change === 'wrong-side' ? 'east' : 'north',
                in_wall: 'false', open: 'false', powered: 'false' };
            f.schematic.cells[0].properties = { ...initial };
            f.world.set('2,63,0', f.block('stone'));
            f.world.set('1,63,0', f.block('stone'));
            let properties = { ...initial };
            let entity = null;
            const ordinaryBlockAt = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                const block = ordinaryBlockAt(position);
                if (block.name !== 'jungle_fence_gate') return block;
                return { ...block, stateId: properties.in_wall === 'true' ? gateStateId : definition.stateId,
                    properties, entity, getProperties: () => properties };
            };
            const placements = [];
            await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class,
                config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
                ensureAccess: ({ cell }) => {
                    if (cell.name === 'cobblestone_wall' && change === 'before-wall') {
                        properties = { ...initial, in_wall: 'true' };
                    }
                    return true;
                },
                placementOptions: { mode: 'delicate' }, placeCell: ({ cell, position }) => {
                    placements.push(cell.name);
                    f.world.set(pointKey(position), f.block(cell.name));
                    if (cell.name === 'cobblestone_wall') {
                        properties = { ...initial, in_wall: 'true', facing: change === 'facing' ? 'east' : initial.facing };
                        if (change === 'attached') entity = { data: 1 };
                    }
                    if (cell.name === 'torch' && change === 'later') properties = { ...properties, open: 'true' };
                } }), { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(placements, change === 'before-wall' ? ['jungle_fence_gate'] : change === 'later'
                ? ['jungle_fence_gate', 'cobblestone_wall', 'torch'] : change === 'wrong-side'
                    ? ['jungle_fence_gate', 'cobblestone_wall', 'torch'] : ['jungle_fence_gate', 'cobblestone_wall']);
        });
    }
});

test('cocoa age advances after placement without relaxing unrelated schematic properties', async () => {
    const f = executionFixture({ names: ['cocoa', 'torch'] });
    f.schematic.cells[0].properties = { age: '0', facing: 'north' };
    f.world.set('1,63,0', f.block('stone'));
    const placements = [];
    const cocoaDefinition = f.bot.registry.blocksByName.cocoa;
    f.bot.registry.blocksByStateId[100] = cocoaDefinition;
    f.bot.registry.blocksByStateId[101] = cocoaDefinition;
    const cocoa = (age, facing = 'north') => {
        const properties = { age, facing };
        const stateId = age === '0' ? cocoaDefinition.stateId : 99 + Number(age);
        return { ...f.block('cocoa'), stateId, properties, getProperties: () => properties };
    };
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            placements.push(cell.name);
            if (cell.name === 'cocoa') {
                f.world.set(pointKey(position), cocoa('0'));
                return { serverDeterminesState: true };
            }
            f.world.set('0,64,0', cocoa('2'));
            f.world.set(pointKey(position), f.block(cell.name));
        } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, ['cocoa', 'torch']);
    assert.equal(f.world.get('0,64,0').properties.age, '2', 'the live cocoa age is retained after later cells build');

    const unrelated = executionFixture({ names: ['cocoa'] });
    unrelated.schematic.cells[0].properties = { age: '0', facing: 'north' };
    await assert.rejects(executeSchematic(unrelated.bot, unrelated.schematic, { Vec3Class: unrelated.Vec3Class,
        config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate' },
        placeCell: ({ position }) => {
            const properties = { age: '0', facing: 'east' };
            unrelated.world.set(pointKey(position), { ...unrelated.block('cocoa'), properties,
                getProperties: () => properties });
            return { serverDeterminesState: true };
        } }), { code: 'SCHEMATIC_SITE_CHANGED' });
});

test('recorded server-defaulted cells accept same-name computed property changes', async (t) => {
    for (const name of ['candle', 'soul_campfire']) {
        for (const unrelated of [false, true]) {
            await t.test(`${name}: ${unrelated ? 'accept computed property change' : 'accept recorded change'}`, async () => {
                const f = executionFixture({ names: [name, 'torch'] });
                f.schematic.cells[0].properties = { lit: 'true', waterlogged: 'false' };
                f.world.set('1,63,0', f.block('stone'));
                const state = (lit, waterlogged = 'false') => {
                    const properties = { lit, waterlogged };
                    return { ...f.block(name), properties, getProperties: () => properties };
                };
                const execution = executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
                    yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
                    placeCell: ({ cell, position }) => {
                        if (cell.name === name) {
                            f.world.set(pointKey(position), state('false'));
                            return { serverDeterminesState: true };
                        }
                        f.world.set('0,64,0', state('true', unrelated ? 'true' : 'false'));
                        f.world.set(pointKey(position), f.block(cell.name));
                    } });
                assert.equal((await execution).status, 'completed');
            });
        }
    }

    for (const change of ['facing', 'attached']) {
        await t.test(`cocoa: ${change === 'facing' ? 'accept computed property' : 'reject non-property'} change after placement`, async () => {
            const f = executionFixture({ names: ['cocoa', 'torch'] });
            f.schematic.cells[0].properties = { age: '0', facing: 'north' };
            f.world.set('1,63,0', f.block('stone'));
            const cocoa = (age, facing, entity = null) => {
                const properties = { age, facing };
                return { ...f.block('cocoa'), properties, entity, getProperties: () => properties };
            };
            const execution = executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class,
                config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
                placementOptions: { mode: 'delicate' }, placeCell: ({ cell, position }) => {
                    if (cell.name === 'cocoa') {
                        f.world.set(pointKey(position), cocoa('1', 'north'));
                        return { serverDeterminesState: true };
                    }
                    f.world.set('0,64,0', cocoa('2', change === 'facing' ? 'east' : 'north',
                        change === 'attached' ? { data: 1 } : null));
                    f.world.set(pointKey(position), f.block(cell.name));
                } });
            if (change === 'attached') await assert.rejects(execution, { code: 'SCHEMATIC_SITE_CHANGED' });
            else assert.equal((await execution).status, 'completed');
        });
    }

    const unplaced = executionFixture({ names: ['cocoa', 'stone'] });
    unplaced.schematic.cells[0].properties = { age: '0', facing: 'north' };
    unplaced.world.set('1,63,0', unplaced.block('stone'));
    const placements = [];
    await assert.rejects(executeSchematic(unplaced.bot, unplaced.schematic, { Vec3Class: unplaced.Vec3Class,
        config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate' }, placeCell: ({ cell, position }) => {
            placements.push(cell.name);
            unplaced.world.set(pointKey(position), unplaced.block(cell.name));
            const properties = { age: '2', facing: 'north' };
            unplaced.world.set('0,64,0', { ...unplaced.block('cocoa'), properties, getProperties: () => properties });
        } }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(placements, ['stone']);
});

test('same-layer jungle log precedes cocoa so cocoa attaches to the supported side', async () => {
    const f = executionFixture({ names: ['cocoa', 'jungle_log'] });
    f.schematic.origin = { x: 32, y: 160, z: 13 };
    f.schematic.size = { x: 1, y: 1, z: 2 };
    f.schematic.cells[0].position = { x: 32, y: 160, z: 13 };
    f.schematic.cells[1].position = { x: 32, y: 160, z: 14 };
    f.world.set('32,159,13', f.block('stone'));
    f.world.set('32,159,14', f.block('stone'));
    f.bot.registry.itemsByName = { cocoa_beans: {} };
    const placements = [];
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            if (cell.name === 'cocoa') {
                assert.equal(resolveSchematicPlacementItemName(cell.name, f.bot.registry), 'cocoa_beans');
                assert.equal(f.world.get('32,160,14').name, 'jungle_log', 'the cocoa item has its side support before placement');
                assert.equal(Math.abs(position.x - 32) + Math.abs(position.y - 160) + Math.abs(position.z - 14), 1,
                    'the cocoa target shares a face with its jungle-log support');
            }
            placements.push(`${position.x},${position.y},${position.z}:${cell.name}`);
            f.world.set(pointKey(position), f.block(cell.name));
        } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, ['32,160,14:jungle_log', '32,160,13:cocoa']);
});

test('same-layer non-attached solids precede nearby top-half perimeter stairs', async () => {
    const f = executionFixture({ names: ['jungle_stairs', 'stone'] });
    f.schematic.cells[0].properties = { facing: 'east', half: 'top' };
    f.schematic.cells[1].position = { x: 1, y: 64, z: 0 };
    f.schematic.size = { x: 2, y: 1, z: 1 };
    f.world.set('1,63,0', f.block('stone'));
    f.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
    const placements = [];
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class,
        config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate' }, placeCell: ({ cell, position }) => {
            if (cell.name === 'jungle_stairs') {
                assert.equal(f.world.get('1,64,0')?.name, 'stone', 'the nearby solid side reference is already placed');
            }
            placements.push(cell.name);
            f.world.set(pointKey(position), f.block(cell.name));
            if (cell.name === 'jungle_stairs') return { serverDeterminesState: true };
        } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, ['stone', 'jungle_stairs']);
});

test('cell scheduling is bottom-up, structural-first, and favors nearby current materials', async () => {
    const names = ['stone', 'dirt', 'stone', 'dirt', 'dirt', 'stone', 'air', 'torch'];
    const f = executionFixture({ names });
    f.schematic.size = { x: 4, y: 2, z: 1 };
    f.schematic.cells.forEach((cell, index) => {
        cell.position = { x: index % 4, y: 64 + Math.floor(index / 4), z: 0 };
    });
    for (let x = 1; x < 4; x++) f.world.set(`${x},63,0`, f.block('stone'));
    f.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
    const placements = [];
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            placements.push({ index: cell.index, name: cell.name, y: position.y });
            f.world.set(pointKey(position), f.block(cell.name));
            f.bot.entity.position = { x: position.x + 0.5, y: position.y, z: position.z + 0.5 };
        } });

    assert.equal(result.status, 'completed');
    assert.deepEqual(placements, [
        { index: 0, name: 'stone', y: 64 },
        { index: 2, name: 'stone', y: 64 },
        { index: 3, name: 'dirt', y: 64 },
        { index: 1, name: 'dirt', y: 64 },
        { index: 4, name: 'dirt', y: 65 },
        { index: 5, name: 'stone', y: 65 },
        { index: 7, name: 'torch', y: 65 },
    ]);
});

test('axis=y placement prefers top or bottom support before horizontal side faces', async (t) => {
    const world = new Map([
        ['-1,64,0', 'stone'], ['1,64,0', 'stone'], ['0,63,0', 'stone'],
        ['0,65,0', 'stone'], ['0,64,-1', 'stone'], ['0,64,1', 'stone'],
    ]);
    const f = await productionBuildFixture(t, world, { schematicState: 'oak_log[axis=y]' });
    useVersion(f.bot.version);
    let reference;
    const placeBlock = f.bot.placeBlock;
    f.bot.placeBlock = (support, face) => {
        reference = { position: { ...support.position }, face: { x: face.x, y: face.y, z: face.z } };
        return placeBlock(support, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed .* at 0,64,0/);
    assert.ok([63, 65].includes(reference.position.y), 'the selected reference is on the log axis');
    assert.deepEqual(reference.face, { x: 0, y: reference.position.y === 63 ? 1 : -1, z: 0 },
        'placement uses the corresponding vertical face vector');
});

test('axis=y vertical chains stack directly on an existing axis=y chain block', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'oak_log']]), {
        schematicState: 'oak_log[axis=y]', allowTemporaryRemoval: true,
    });
    useVersion(f.bot.version);
    const readBlock = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const block = readBlock(position);
        if (block.name !== 'oak_log') return block;
        const properties = { axis: 'y' };
        return { ...block, properties, getProperties: () => properties };
    };
    const references = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot.placeBlock = (support, face) => {
        references.push({ position: { ...support.position }, face: { x: face.x, y: face.y, z: face.z } });
        return placeBlock(support, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(references, [{ position: { x: 0, y: 63, z: 0 }, face: { x: 0, y: 1, z: 0 } }]);
    assert.equal(f.counts().placements, 1, 'direct vertical stacking needs only the authored placement');
    assert.equal(f.world.get('0,64,0'), 'oak_log');
});

test('axis=y mid-air placement journals a temporary bottom support, attaches upward, and removes it immediately', async (t) => {
    const world = new Map([['0,63,0', 'stone']]);
    const f = await productionBuildFixture(t, world, { botPosition: { x: 2.5, y: 64, z: 0.5 },
        schematicState: 'oak_log[axis=y]', schematicProperties: { axis: 'y' }, schematicWidth: 2,
        allowTemporaryRemoval: true });
    useVersion(f.bot.version);
    f.bot.entity.isFlying = true;
    f.bot.inventory.items = () => [
        { type: f.bot.registry.itemsByName.stone.id, count: 1 },
        { type: f.bot.registry.itemsByName.oak_log.id, count: 2 },
    ];
    const references = [];
    const placeBlock = f.bot.placeBlock;
    f.bot.placeBlock = (support, face) => {
        references.push({ name: support.name, position: { ...support.position }, face: { x: face.x, y: face.y, z: face.z } });
        return placeBlock(support, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(references.map(({ name, position, face }) => ({ name, position, face })), [
        { name: 'stone', position: { x: 0, y: 63, z: 0 }, face: { x: 1, y: 0, z: 0 } },
        { name: 'stone', position: { x: 1, y: 63, z: 0 }, face: { x: 0, y: 1, z: 0 } },
        { name: 'stone', position: { x: 0, y: 63, z: 0 }, face: { x: 0, y: 1, z: 0 } },
    ]);
    assert.deepEqual(f.events, ['place', 'place', 'dig', 'place'], 'the temporary block is removed immediately after attachment');
    assert.equal(f.world.get('0,64,0'), 'oak_log');
    assert.equal(f.world.get('1,64,0'), 'oak_log');
    assert.equal(f.world.get('1,63,0'), 'air');
    assert.deepEqual((await f.memory.read()).record.temporaryBlocks.map(({ position, status }) => ({ position, status })), [
        { position: { x: 1, y: 63, z: 0 }, status: 'removed' },
    ]);
});

test('axis=y placement journals a two-block support stack and retreats off the bottom block before cleanup', async (t) => {
    const world = groundedColumn(-1, 0);
    world.set('-1,64,0', 'stone');
    world.set('-1,66,0', 'stone');
    world.set('1,64,0', 'stone');
    const f = await productionBuildFixture(t, world, { botPosition: { x: 2.5, y: 64, z: 0.5 },
        schematicState: 'oak_log[axis=y]', allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; } });
    useVersion(f.bot.version);
    const registry = minecraftData(f.bot.version);
    f.bot.registry = { ...registry, version: { ...registry.version, dataVersion: 1234 },
        dimensionsByName: f.bot.registry.dimensionsByName };
    const originalBlockAt = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const observed = originalBlockAt(position);
        const definition = registry.blocksByName[observed.name];
        return definition ? { ...observed, ...definition, stateId: definition.defaultState,
            position: observed.position, properties: observed.properties, getProperties: observed.getProperties } : observed;
    };
    f.bot.pathfinder = { setMovements() {}, setGoal() {}, goto(goal) {
        f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
        f.events.push('retreat');
        return Promise.resolve();
    } };
    f.bot.game.gameMode = 'creative';
    f.bot.creative = {};
    const dirtItem = { id: minecraftData(f.bot.version).itemsByName.dirt.id, name: 'dirt' };
    f.bot.registry.itemsByName.dirt = dirtItem;
    f.bot.registry.items[dirtItem.id] = dirtItem;
    f.bot.inventory.items = () => [
        { type: dirtItem.id, count: 2 },
        { type: f.bot.registry.itemsByName.oak_log.id, count: 1 },
    ];
    const removedSupports = [];
    const digBlock = f.bot.dig;
    f.bot.dig = (block, ...args) => {
        removedSupports.push({ ...block.position });
        const result = digBlock(block, ...args);
        if (block.position?.y === 65) {
            f.bot.game.gameMode = 'creative';
            f.bot.entity.isFlying = true;
            f.bot.entity.position = { x: 0.5, y: 64, z: 0.5 };
        }
        return result;
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0, elevation: 2,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(f.events.filter((event) => ['place', 'dig', 'fly'].includes(event)),
        ['place', 'place', 'place', 'dig', 'dig'], 'both temporary supports and the final cell are placed; both supports are removed');
    assert.deepEqual(removedSupports, [{ x: 0, y: 65, z: 0 }, { x: 0, y: 64, z: 0 }],
        'the temporary support stack is removed from y-1 down to y-2');
    assert.ok(f.events.indexOf('retreat') > f.events.indexOf('dig') && f.events.at(-1) === 'dig',
        'the bot retreats before removing the bottom support after the upper support is removed');
    assert.equal(f.world.get('0,66,0'), 'oak_log');
    assert.equal(f.world.get('0,65,0'), 'air');
    assert.equal(f.world.get('0,64,0'), 'air');
    assert.equal(f.world.get('-1,63,0'), 'stone', 'the original placement reference remains intact');
    const journal = (await f.memory.read()).record.temporaryBlocks;
    assert.deepEqual(journal.map(({ position, status }) => ({ position, status })), [
        { position: { x: 0, y: 64, z: 0 }, status: 'removed' },
        { position: { x: 0, y: 65, z: 0 }, status: 'removed' },
    ], 'both temporary supports retain write-ahead ownership through confirmed cleanup');
});

test('schematic build and continuation preserve the unstuck state on success or failure', async (t) => {
    for (const continuation of [false, true]) for (const initiallyOn of [false, true]) for (const fails of [false, true]) {
        await t.test(`${continuation ? 'continuation' : 'build'}, initially ${initiallyOn ? 'on' : 'off'}, ${fails ? 'failure' : 'success'}`, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map([['0,63,0', 'stone']]));
            const build = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', x: 0, y: 64, z: 0 });
            if (continuation) {
                assert.match(await executeCommand(f.agent, build), /completed/);
                assert.ok((await f.memory.read()).record, 'the build remembers a source-bound operation');
                f.world.set('0,64,0', 'air');
            }
            let unstuck = initiallyOn;
            const modeChanges = [];
            f.bot.modes = {
                isOn: (mode) => mode === 'unstuck' && unstuck,
                setOn(mode, on) { assert.equal(mode, 'unstuck'); modeChanges.push(on); unstuck = on; },
            };
            const placeBlock = f.bot.placeBlock;
            let placementAttempts = 0;
            f.bot.placeBlock = (...args) => {
                placementAttempts++;
                assert.equal(unstuck, false, 'the background watchdog stays paused through active placement');
                if (fails) throw new Error('simulated placement failure');
                return placeBlock(...args);
            };

            const result = await executeCommand(f.agent, continuation ? buildCommand('!continueSchematic', {}) : build);

            assert.equal(placementAttempts, 1, 'the lifecycle is exercised during an actual placement attempt');
            assert.equal(unstuck, initiallyOn, 'the prior mode state is preserved in the finally path');
            assert.deepEqual(modeChanges, initiallyOn ? [false, true] : []);
            assert.match(result, fails ? /failed:.*simulated placement failure/ : /completed/);
        });
    }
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
    for (const names of [['air'], ['air', 'stone']]) {
        const f = executionFixture({ names, mode: 'clearing' });
        f.world.set('0,64,0', f.block('poppy'));
        if (names.length > 1) {
            f.world.set('1,63,0', f.block('stone'));
            f.world.set('1,64,0', f.block('stone'));
        }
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
    }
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

test('executor reports its operation owner before work so cancellation can invalidate only that journal generation', async () => {
    const f = executionFixture();
    let ownedIdentity;
    const deleted = [];
    const memory = {
        beginOperation({ invalidate } = {}) {
            assert.equal(invalidate, undefined);
            return ownedIdentity = Object.freeze({ generation: 1 });
        },
        isCurrent(identity) { return identity === ownedIdentity; },
        delete(identity) { deleted.push(identity); return identity === ownedIdentity; },
        update(identity) { return identity === ownedIdentity; },
    };

    await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        operationMemory: memory, onOperationStarted: ({ identity }) => { assert.strictEqual(identity, ownedIdentity); },
        placeCell: ({ cell, position }) => f.world.set(pointKey(position), f.block(cell.name)),
    });
    assert.strictEqual(deleted[0], ownedIdentity, 'execution invalidates its own prior continuation record');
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

function executionFixture({ names = ['stone'] } = {}) {
    const allNames = [...new Set(['air', 'stone', 'dirt', 'poppy', 'chest', 'fire', 'lava', ...names])];
    const definitions = Object.fromEntries(allNames.map((name, stateId) => [name, {
        name, id: stateId, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
        blocksArray: Object.values(definitions) };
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

function elevatedExecutionFixture({ inventory = 2, flying = false, names = ['stone'] } = {}) {
    const fixture = executionFixture({ names });
    const cobblestone = { name: 'cobblestone', stateId: 20, defaultState: 20, states: [],
        material: 'mineable/pickaxe', boundingBox: 'block', diggable: true };
    const items = [];
    items[40] = { id: 40, name: 'cobblestone' };
    Object.assign(fixture.bot.registry.blocksByName, { cobblestone });
    fixture.bot.registry.blocksByStateId[20] = cobblestone;
    fixture.bot.registry.items = items;
    items[fixture.bot.registry.blocksByName.stone.stateId] = {
        id: fixture.bot.registry.blocksByName.stone.stateId, name: 'stone',
    };
    fixture.bot.registry.itemsByName = { cobblestone: items[40], stone: items[fixture.bot.registry.blocksByName.stone.stateId] };
    fixture.bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
    fixture.bot.game.minY = -64;
    fixture.bot.game.height = 384;
    fixture.bot.inventory = { items: () => inventory > 0 ? [{ type: 40, count: inventory }] : [] };
    fixture.block = (name) => {
        const definition = fixture.bot.registry.blocksByName[name] ?? { name, stateId: 0, diggable: true, boundingBox: 'block' };
        return { ...definition, properties: {}, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null };
    };
    fixture.world.set('0,63,0', fixture.block('stone'));
    if (flying) fixture.bot.entity.isFlying = true;
    return fixture;
}

const testOperationRecord = (name = 'elevated-house') => ({ schemaVersion: 1, pack: 'local', name,
    release: '1.21.6', format: 'sponge-v2', origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate',
    owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64) });

test('elevated execution journals, confirms bottom-to-top pillar placement, builds connected work, and cleans top-to-bottom', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const edits = [];
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord(),
        placeCell: ({ cell, position, temporary }) => {
            edits.push(`place:${position.y}:${temporary ? 'temporary' : 'schematic'}`);
            f.world.set(pointKey(position), f.block(cell.name));
        },
        removeTemporaryBlock: ({ position }) => {
            edits.push(`remove:${position.y}`);
            f.world.set(pointKey(position), f.block('air'));
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(edits, ['place:64:temporary', 'place:65:temporary', 'place:66:schematic', 'remove:65', 'remove:64']);
    const saved = (await memory.read()).record;
    assert.equal(saved.schemaVersion, 2);
    assert.equal(saved.phase, 'cleanup');
    assert.deepEqual(saved.temporaryBlocks.map(({ status }) => status), ['removed', 'removed']);
    assert.equal(f.world.get('0,63,0').name, 'stone', 'the ground anchor is never removed');
    assert.equal(f.world.get('0,66,0').name, 'stone', 'final schematic blocks survive temporary cleanup');
});

test('temporary access removal failures and timeouts preserve active journal ownership', async (t) => {
    for (const outcome of ['dig failure', 'dig timeout', 'unconfirmed removal']) await t.test(outcome, async (t2) => {
        const f = elevatedExecutionFixture({ names: ['oak_log'] });
        const item = { id: 50, name: 'oak_log' };
        f.bot.registry.items[50] = item;
        f.bot.registry.itemsByName.oak_log = item;
        f.bot.inventory.items = () => [{ type: 40, count: 2 }, { type: item.id, count: 1 }];
        f.schematic.cells[0].properties = { axis: 'y' };
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        let removalAttempts = 0;

        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord(`temporary-removal-${outcome.replaceAll(' ', '-')}`),
            placeCell: async ({ cell, position, temporary, removeAccessTemporaryBlock, confirmAuthoredTarget }) => {
                if (temporary) {
                    f.world.set(pointKey(position), f.block(cell.name));
                    return;
                }
                const properties = { axis: 'y' };
                f.world.set(pointKey(position), { ...f.block(cell.name), properties, getProperties: () => properties });
                await confirmAuthoredTarget({ supports: [{ x: 0, y: 65, z: 0 }] });
                await removeAccessTemporaryBlock({ position: { x: 0, y: 65, z: 0 },
                    expectedState: 'cobblestone', supportedPosition: position });
            },
            removeTemporaryBlock: async ({ position, validateBeforeDig }) => {
                removalAttempts++;
                await validateBeforeDig();
                if (outcome === 'dig failure') throw new Error('dig rejected');
                if (outcome === 'dig timeout') throw new Error('dig timed out');
                if (position.y !== 65 || outcome !== 'unconfirmed removal') f.world.set(pointKey(position), f.block('air'));
            },
            verifyTemporaryOwnership: () => true,
        }));

        const saved = (await memory.read()).record;
        const support = saved.temporaryBlocks.find((entry) => entry.position.y === 65);
        assert.equal(support.status, 'removal_pending', `${outcome} remains active in the write-ahead journal`);
        assert.equal(f.world.get('0,65,0').name, 'cobblestone', `${outcome} preserves the still-present support`);
        assert.equal(removalAttempts, 1, 'failed removal is not silently retried during the same cleanup pass');
    });
});

test('confirmed temporary removal clears stale coordinate invalidation before reuse and final site validation', async (t) => {
    const f = elevatedExecutionFixture({ inventory: 4 });
    f.schematic = { ...f.schematic, size: { x: 2, y: 1, z: 1 }, cells: [
        { index: 0, name: 'stone', stateId: f.bot.registry.blocksByName.stone.stateId,
            properties: { axis: 'y' }, position: { x: 0, y: 64, z: 0 } },
        { index: 1, name: 'air', stateId: f.bot.registry.blocksByName.air.stateId, properties: {}, position: { x: 1, y: 64, z: 0 } },
    ] };
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const removedUpdates = [];
    let reused = false;
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord('temporary-coordinate-reuse'),
        ensureAccess: () => true,
        settle: async ({ position, temporary, phase }) => {
            if (temporary && phase === 'remove') {
                assert.equal(f.world.get(pointKey(position)).name, 'air',
                    'the prior air state is freshly observable before the removed status is persisted');
                const current = (await memory.read()).record.temporaryBlocks.find((entry) =>
                    pointKey(entry.position) === pointKey(position) && entry.status !== 'removed');
                assert.ok(current, 'the journal remains active until the fresh prior-state confirmation');
                removedUpdates.push(pointKey(position));
            }
        },
        placeCell: async ({ cell, position, temporary, placeTemporaryBlock, removeAccessTemporaryBlock, confirmAuthoredTarget }) => {
            if (temporary) {
                f.world.set(pointKey(position), f.block(cell.name));
                return;
            }
            const properties = { axis: 'y' };
            f.world.set(pointKey(position), { ...f.block(cell.name), properties, getProperties: () => properties });
            await confirmAuthoredTarget({ supports: [{ x: 0, y: 65, z: 0 }] });
            if (!reused) {
                await removeAccessTemporaryBlock({ position: { x: 0, y: 65, z: 0 },
                    expectedState: 'cobblestone', supportedPosition: position });
                await placeTemporaryBlock({ position: { x: 0, y: 65, z: 0 },
                    expectedState: 'cobblestone', priorState: 'air' });
                const entries = (await memory.read()).record.temporaryBlocks.filter(({ position: blockPosition }) =>
                    pointKey(blockPosition) === '0,65,0');
                assert.deepEqual(entries.map(({ status }) => status), ['removed', 'confirmed_placed'],
                    'reuse retains a distinct active ownership entry');
                assert.equal(f.world.get('0,65,0').name, 'cobblestone');
                reused = true;
            }
        },
        removeTemporaryBlock: async ({ bot, position, validateBeforeDig }) => {
            await validateBeforeDig();
            const oldBlock = f.world.get(pointKey(position)) ?? f.block('air');
            f.world.set(pointKey(position), f.block('air'));
            bot.emit('blockUpdate', { ...oldBlock, position: { ...position } },
                { ...f.block('air'), position: { ...position } });
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed', 'active support outside the authored volume passes final site revalidation');
    assert.equal(reused, true, 'a confirmed-removed coordinate is safely appended as a new active ownership entry');
    assert.ok(removedUpdates.includes('0,65,0'), 'both removal and cleanup journal only after prior-air confirmation');
    const sameCoordinate = (await memory.read()).record.temporaryBlocks.filter(({ position }) => pointKey(position) === '0,65,0');
    assert.deepEqual(sameCoordinate.map(({ status }) => status), ['removed', 'removed'],
        'old removed history remains distinct from the new support lifecycle');
});

test('immediate support removal reports its exact guards and permits safe authored adjacency after confirmation', async (t) => {
    const scenarios = [
        { name: 'safe authored target adjacency with retreat', footing: true, retreat: 'move', expected: null },
        { name: 'stalled bot-footing retreat', footing: true, retreat: 'stay', expected: 'bot_still_overlaps_support_after_retreat' },
        { name: 'missing supported target', targetPosition: { x: 9, y: 66, z: 0 }, expected: 'supported_target_missing' },
        { name: 'authored target is not present', omitTarget: true, expected: 'authored_target_is_not_present' },
        { name: 'unverified temporary ownership', ownership: false, expected: 'temporary_ownership_is_unverified' },
        { name: 'sensitive authored dependent', sensitive: true, expected: 'support_has_sensitive_final_dependent' },
    ];
    for (const scenario of scenarios) await t.test(scenario.name, async (t2) => {
        const blockName = scenario.sensitive ? 'torch' : 'oak_log';
        const f = elevatedExecutionFixture({ names: [blockName] });
        const item = { id: 50, name: blockName };
        f.bot.registry.items[50] = item;
        f.bot.registry.itemsByName[blockName] = item;
        f.bot.inventory.items = () => [{ type: 40, count: 2 }, { type: item.id, count: 1 }];
        f.schematic.cells[0].properties = { axis: 'y' };
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const retreats = [];
        const forcedRetreats = [];
        const removals = [];
        let failure = null;
        try {
            await executeSchematic(f.bot, f.schematic, {
                Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
                operationRecord: testOperationRecord(`immediate-remove-${scenario.name.replaceAll(' ', '-')}`),
                ensureAccess: ({ position, purpose, forceMovement }) => {
                    if (purpose === 'scaffold-retreat') {
                        retreats.push(pointKey(position));
                        if (forceMovement) forcedRetreats.push(pointKey(position));
                        if (scenario.retreat === 'move') f.bot.entity.position = { x: 2.5, y: 64, z: 0.5 };
                    }
                    return true;
                },
                placeCell: async ({ cell, position, temporary, removeAccessTemporaryBlock, confirmAuthoredTarget }) => {
                    if (temporary) {
                        f.world.set(pointKey(position), f.block(cell.name));
                        return;
                    }
                    if (!scenario.omitTarget) {
                        const properties = { axis: 'y' };
                        f.world.set(pointKey(position), { ...f.block(cell.name), properties, getProperties: () => properties });
                    }
                    if (scenario.footing) f.bot.entity.position = { x: 0.5, y: 66, z: 0.5 };
                    await confirmAuthoredTarget({ supports: [{ x: 0, y: 65, z: 0 }] });
                    await removeAccessTemporaryBlock({ position: { x: 0, y: 65, z: 0 },
                        expectedState: 'cobblestone', supportedPosition: scenario.targetPosition ?? position });
                    return { targetSettled: true };
                },
                removeTemporaryBlock: async ({ position, validateBeforeDig }) => {
                    removals.push(pointKey(position));
                    await validateBeforeDig();
                    f.world.set(pointKey(position), f.block('air'));
                },
                verifyTemporaryOwnership: () => scenario.ownership !== false,
            });
        } catch (error) {
            failure = error;
        }

        if (scenario.expected === null) {
            assert.equal(failure, null);
            assert.deepEqual(retreats, ['0,65,0']);
            assert.deepEqual(forcedRetreats, ['0,65,0']);
            assert.equal(f.world.get('0,66,0').name, blockName);
            assert.equal(f.world.get('0,65,0').name, 'air', 'the authored target remains safely adjacent after support removal');
            return;
        }

        assert.ok(failure, 'the unsafe or unconfirmed support removal rejects');
        const operationError = failure.errors?.[0] ?? failure;
        if (scenario.omitTarget) {
            assert.equal(operationError.code, 'SCHEMATIC_EDIT_UNCERTAIN', 'the authored target must settle before support cleanup');
            assert.equal(f.world.get('0,65,0').name, 'cobblestone', 'the unresolved support remains journaled');
            assert.deepEqual(removals, []);
            return;
        }
        assert.equal(operationError.code, 'SCHEMATIC_CLEANUP_UNRESOLVED');
        assert.equal(operationError.details.temporaryRemoval.reason, scenario.expected);
        assert.deepEqual(operationError.details.temporaryRemoval.support.position, { x: 0, y: 65, z: 0 });
        assert.deepEqual(operationError.details.temporaryRemoval.bot.position,
            scenario.footing ? { x: 0.5, y: 66, z: 0.5 } : null);
        assert.equal(operationError.details.temporaryRemoval.support.entryStatus, 'confirmed_placed');
        assert.equal(f.world.get('0,65,0').name, 'cobblestone', 'the support remains at the immediate rejection');
        assert.deepEqual(removals, [], 'the guard never attempts removal');
        if (scenario.expected === 'bot_still_overlaps_support_after_retreat') {
            assert.deepEqual(forcedRetreats, ['0,65,0'], 'the immediate-removal guard forces one retreat');
            assert.deepEqual(retreats, ['0,65,0', '0,63,0', '0,65,0'], 'failure cleanup also attempts safe retreats');
            assert.equal(operationError.details.temporaryRemoval.bot.onSupport, true);
            assert.equal(operationError.details.temporaryRemoval.bot.bodyOverlapsSupport, false);
        }
        if (scenario.expected === 'supported_target_missing') {
            assert.deepEqual(operationError.details.temporaryRemoval.target.position, { x: 9, y: 66, z: 0 });
        }
        if (scenario.expected === 'authored_target_is_not_present') {
            assert.equal(operationError.details.temporaryRemoval.target.status, 'state_mismatch');
            assert.equal(operationError.details.temporaryRemoval.target.observedState, 'air');
        }
        if (scenario.expected === 'support_has_sensitive_final_dependent') {
            assert.deepEqual(operationError.details.temporaryRemoval.relatedCell.position, { x: 0, y: 66, z: 0 });
        }
    });
});

test('temporary support directly beneath an east-facing stair is removed during cleanup', async (t) => {
    const f = elevatedExecutionFixture({ names: ['jungle_stairs'] });
    const stairId = f.bot.registry.blocksByName.jungle_stairs.id;
    f.bot.registry.items[stairId] = { id: stairId, name: 'jungle_stairs' };
    f.bot.registry.itemsByName.jungle_stairs = f.bot.registry.items[stairId];
    f.schematic.cells[0].properties = { facing: 'east' };
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const removed = [];
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, yieldControl: async () => {}, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord('east-facing-stair-support-cleanup'),
        placeCell: ({ cell, position }) => {
            const properties = cell.properties ?? {};
            f.world.set(pointKey(position), { ...f.block(cell.name), properties, getProperties: () => properties });
        },
        removeTemporaryBlock: ({ position }) => {
            removed.push({ ...position });
            f.world.set(pointKey(position), f.block('air'));
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(removed, [{ x: 0, y: 65, z: 0 }, { x: 0, y: 64, z: 0 }]);
    assert.equal(f.world.get('0,66,0').properties.facing, 'east');
});

test('temporary cleanup retreats from the bot footing at 32,159,13 and removes the full anchor column', async (t) => {
    const f = elevatedExecutionFixture({ inventory: 3 });
    f.schematic.origin = { x: 32, y: 159, z: 13 };
    f.schematic.cells[0].position = { x: 32, y: 159, z: 13 };
    f.world.set('32,158,13', f.block('stone'));
    f.bot.entity.position = { x: 34.5, y: 159, z: 14.5 };
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const removals = [];
    const retreats = [];
    const flightDestinations = [];
    f.bot.creative = {
        flyTo: (destination) => {
            flightDestinations.push({ x: destination.x, y: destination.y, z: destination.z });
            f.bot.entity.position = { x: destination.x, y: destination.y, z: destination.z };
            return Promise.resolve();
        },
        stopFlying() {},
    };
    const reachAccess = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: f.Vec3Class });
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 3 }, operationMemory: memory,
        operationRecord: { ...testOperationRecord('footing-retreat'), origin: { x: 32, y: 159, z: 13 } },
        placeCell: ({ cell, position }) => { f.world.set(pointKey(position), f.block(cell.name)); },
        removeTemporaryBlock: async ({ position, validateBeforeDig }) => {
            await validateBeforeDig();
            if (position.y === 160) {
                f.bot.game.gameMode = 'creative';
                f.bot.entity.isFlying = true;
                f.bot.entity.position = { x: 32.5, y: 160, z: 13.5 };
            }
            removals.push(pointKey(position));
            f.world.set(pointKey(position), f.block('air'));
        },
        ensureAccess: (access) => {
            const { position, purpose } = access;
            if (purpose === 'scaffold-retreat') {
                retreats.push({ ...position, purpose });
                assert.equal(f.world.get('32,159,13').name, 'cobblestone');
                assert.equal(f.world.get('32,160,13').name, 'air');
                assert.equal(f.world.get('32,161,13').name, 'air');
            }
            return reachAccess(access);
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed');
    assert.deepEqual(retreats, [{ x: 32, y: 159, z: 13, purpose: 'scaffold-retreat' }]);
    assert.ok(flightDestinations.length > 0, 'creative scaffold retreat uses flyTo without requiring solid footing');
    assert.ok(flightDestinations.every(({ x, y, z }) =>
        !(Math.floor(x) === 32 && Math.floor(z) === 13 && Math.floor(y) <= 160 && Math.floor(y + 1.8) >= 159)),
    'every flight destination keeps the bot body clear of the temporary block');
    assert.deepEqual(removals, ['32,161,13', '32,160,13', '32,159,13']);
    assert.equal(f.world.get('32,159,13').name, 'air');
    assert.equal(f.world.get('32,160,13').name, 'air');
    assert.equal(f.world.get('32,161,13').name, 'air');
    assert.equal(f.world.get('32,162,13').name, 'stone');
    assert.deepEqual((await memory.read()).record.temporaryBlocks.map(({ status }) => status), ['removed', 'removed', 'removed']);
});

test('y=159 creative placement and mid-air cleanup accept the exterior x=-4 flight standoff', async (t) => {
    const f = elevatedExecutionFixture({ inventory: 3 });
    f.schematic.origin = { x: 0, y: 156, z: 0 };
    f.schematic.cells[0].position = { x: 0, y: 156, z: 0 };
    f.world.set('0,155,0', f.block('stone'));
    f.bot.game.gameMode = 'survival';
    f.bot.entity.position = { x: 2.5, y: 147, z: 0.5 };
    const flights = [];
    f.bot.creative = {
        flyTo: (destination) => {
            flights.push({ x: destination.x, y: destination.y, z: destination.z });
            f.bot.entity.position = { x: destination.x, y: destination.y, z: destination.z };
            return Promise.resolve();
        },
        stopFlying() {},
    };
    const reachAccess = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: f.Vec3Class });
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const placementRoutes = [];
    const cleanupRoutes = [];
    const result = await executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 3 }, operationMemory: memory,
        operationRecord: { ...testOperationRecord('exterior-flight-standoff'), origin: { x: 0, y: 156, z: 0 } },
        placeCell: ({ cell, position }) => { f.world.set(pointKey(position), f.block(cell.name)); },
        removeTemporaryBlock: async ({ position, validateBeforeDig, reviewedSpatialPolicy }) => {
            await validateBeforeDig();
            const priorGameMode = f.bot.game.gameMode;
            const priorFlying = f.bot.entity.isFlying;
            f.bot.game.gameMode = 'creative';
            f.bot.entity.isFlying = true;
            f.bot.entity.position = { x: -4.5, y: position.y - 2, z: 0.5 };
            const before = flights.length;
            try {
                await reachAccess({ bot: f.bot, position, purpose: 'temporary-removal', reviewedSpatialPolicy });
                cleanupRoutes.push(flights.slice(before));
            } finally {
                f.bot.game.gameMode = priorGameMode;
                f.bot.entity.isFlying = priorFlying;
            }
            f.world.set(pointKey(position), f.block('air'));
        },
        ensureAccess: async (access) => {
            const priorGameMode = f.bot.game.gameMode;
            const priorFlying = f.bot.entity.isFlying;
            f.bot.game.gameMode = 'creative';
            f.bot.entity.isFlying = true;
            if (access.purpose === 'temporary-placement' || access.purpose === 'schematic-placement') {
                f.bot.entity.position = { x: -4.5, y: access.position.y - 2, z: 0.5 };
            }
            const before = flights.length;
            try {
                const accepted = await reachAccess(access);
                const route = flights.slice(before);
                if (access.purpose === 'schematic-placement') placementRoutes.push(route);
                return accepted;
            } finally {
                f.bot.game.gameMode = priorGameMode;
                f.bot.entity.isFlying = priorFlying;
            }
        },
        verifyTemporaryOwnership: () => true,
    });

    assert.equal(result.status, 'completed');
    assert.equal(f.world.get('0,159,0').name, 'stone', 'the elevated schematic block is placed at y=159');
    const reachesExteriorX = (route) => route.length > 0 && Math.floor(route.at(-1).x) === -4;
    assert.ok(placementRoutes.some(reachesExteriorX), 'placement reaches a standoff at origin.x - 4 inside the reviewed envelope');
    assert.ok(cleanupRoutes.some(reachesExteriorX), 'mid-air cleanup reaches the same exterior standoff');
    assert.ok((await memory.read()).record.temporaryBlocks.every(({ status }) => status === 'removed'),
        'the operation completes top-to-bottom temporary cleanup');
});

test('temporary cleanup rechecks footing, dependencies, lifecycle, and ownership after approach', async (t) => {
    const scenarios = [
        ['footing', (f) => { f.bot.entity.position = { x: 0.5, y: 66, z: 0.5 }; }, 'SCHEMATIC_CLEANUP_UNRESOLVED',
            /bot footing after cleanup approach/],
        ['dependent final block', (f) => { f.bot.registry.blocksByStateId[1].gravity = true; },
            'SCHEMATIC_CLEANUP_UNRESOLVED', /dependent final block after cleanup approach/],
        ['lifecycle', (f) => { f.bot.game.dimension = 'the_nether'; }, 'SCHEMATIC_CLEAR_CANCELLED', /world identity changed/],
        ['ownership', (_f, state) => { state.moved = true; }, 'SCHEMATIC_CLEANUP_UNRESOLVED', /ownership or prior state is unsafe/],
    ];
    for (const [label, mutateAfterApproach, code, message] of scenarios) {
        await t.test(label, async (t2) => {
            const f = elevatedExecutionFixture();
            const root = await temporaryRoot(t2);
            const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            const state = { moved: false, removals: 0 };
            await assert.rejects(executeSchematic(f.bot, f.schematic, {
                Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
                operationRecord: testOperationRecord(`post-approach-${label}`),
                placeCell: ({ cell, position }) => { f.world.set(pointKey(position), f.block(cell.name)); },
                removeTemporaryBlock: async ({ position, validateBeforeDig }) => {
                    mutateAfterApproach(f, state);
                    await validateBeforeDig();
                    state.removals++;
                    f.world.set(pointKey(position), f.block('air'));
                },
                verifyTemporaryOwnership: () => label !== 'ownership' || !state.moved,
            }), (error) => error.code === code && message.test(error.message));
            assert.equal(state.removals, 0, 'unsafe post-approach state must stop before the dig');
            const saved = (await memory.read()).record;
            const pending = saved.temporaryBlocks.find((entry) => entry.position.y === 65);
            assert.equal(pending.status, 'removal_pending', 'unsafe cleanup retains its write-ahead journal record');
            assert.equal(saved.temporaryBlocks.find((entry) => entry.position.y === 64).status, 'confirmed_placed');
        });
    }
});

test('preflight rejects lost capability, inventory contention, and a changed shaft before any edit', async (t) => {
    const scenarios = [
        ['capability loss', (f) => {
            f.bot.entity.isFlying = true;
            let reads = 0;
            const original = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                const result = original(position);
                if (++reads > 1) f.bot.entity.isFlying = false;
                return result;
            };
        }, 'SCHEMATIC_SITE_UNSAFE'],
        ['inventory contention', (f) => {
            let snapshots = 0;
            f.bot.inventory.items = () => [{ type: 40, count: ++snapshots === 1 ? 2 : 0 }];
        }, 'SCHEMATIC_INVENTORY_CHANGED'],
        ['shaft change', (f) => {
            let reads = 0;
            const original = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                if (pointKey(position) === '0,64,0' && ++reads > 1) return f.block('chest');
                return original(position);
            };
        }, 'SCHEMATIC_SITE_CHANGED'],
    ];
    for (const [label, mutate, code] of scenarios) {
        await t.test(label, async (t2) => {
            const f = elevatedExecutionFixture();
            await mutate(f);
            const root = await temporaryRoot(t2);
            const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
            let edits = 0;
            await assert.rejects(executeSchematic(f.bot, f.schematic, {
                Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
                operationRecord: testOperationRecord(), placeCell: () => { edits++; },
                removeTemporaryBlock: () => { edits++; },
            }), { code });
            assert.equal(edits, 0, 'failed preflight must not mutate the world');
        });
    }
});

test('mid-air support-only bypass creates no pillar; capability loss pauses before unsupported edits', async (t) => {
    const airborne = elevatedExecutionFixture({ inventory: 0, flying: true });
    const airborneEdits = [];
    const success = await executeSchematic(airborne.bot, airborne.schematic, {
        Vec3Class: airborne.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 },
        placeCell: ({ position }) => { airborneEdits.push(position.y); airborne.world.set(pointKey(position), airborne.block('stone')); },
    });
    assert.equal(success.status, 'completed');
    assert.deepEqual(airborneEdits, [66]);

    const lost = elevatedExecutionFixture({ inventory: 0, flying: true });
    let observed = 0;
    const original = lost.bot.blockAt.bind(lost.bot);
    lost.bot.blockAt = (position) => {
        const block = original(position);
        if (++observed > 1) lost.bot.entity.isFlying = false;
        return block;
    };
    let edits = 0;
    await assert.rejects(executeSchematic(lost.bot, lost.schematic, {
        Vec3Class: lost.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, placeCell: () => { edits++; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(edits, 0);
});

test('a capability lost after an anchorless preview is not reused by later execution', async () => {
    const f = elevatedExecutionFixture({ inventory: 0, flying: true });
    const preview = await evaluateSchematicSite(f.bot, f.schematic, {
        policy: 'delicate', elevation: 2, Vec3Class: f.Vec3Class,
    });
    assert.equal(preview.site.capabilities.canPlaceMidAir, true);
    assert.equal(preview.site.pillar, undefined, 'the authoritative flight observation avoids temporary support during preview');

    f.bot.entity.isFlying = false;
    let edits = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 },
        placeCell: () => { edits++; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(edits, 0, 'later execution applies grounded-survival requirements instead of trusting the preview');
});

test('partial pillar placement cleans confirmed entries and retains an unconfirmed write-ahead entry', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    let removals = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord(),
        placeCell: ({ cell, position, temporary }) => {
            if (temporary && position.y === 65) throw new Error('simulated movement/placement failure');
            f.world.set(pointKey(position), f.block(cell.name));
        },
        removeTemporaryBlock: ({ position }) => { removals++; f.world.set(pointKey(position), f.block('air')); },
        verifyTemporaryOwnership: () => true,
    }));
    const saved = (await memory.read()).record;
    assert.deepEqual(saved.temporaryBlocks.map(({ status }) => status), ['removed', 'placement_pending']);
    assert.equal(removals, 1);
    assert.equal(f.world.get('0,64,0').name, 'air');
    assert.equal(f.world.get('0,65,0')?.name ?? 'air', 'air');
});

test('cancel and interrupt still run bounded cleanup without deleting an ambiguous pending placement', async (t) => {
    await t.test('cancellation retains the unconfirmed intent and removes previously confirmed support', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const removals = [];
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord('cancel-recovery'),
            placeCell: ({ cell, position, temporary }) => {
                if (temporary && position.y === 65) {
                    cancelSchematicExecution(f.bot, 'test-cancel');
                    return;
                }
                f.world.set(pointKey(position), f.block(cell.name));
            },
            removeTemporaryBlock: ({ position }) => {
                removals.push(position.y);
                f.world.set(pointKey(position), f.block('air'));
            },
            verifyTemporaryOwnership: () => true,
        }), (error) => error.code === 'SCHEMATIC_CLEANUP_UNRESOLVED' ||
            error.errors?.some((nested) => nested.code === 'SCHEMATIC_CLEANUP_UNRESOLVED'));
        assert.deepEqual(removals, [64]);
        assert.deepEqual((await memory.read()).record.temporaryBlocks.map(({ status }) => status),
            ['removed', 'placement_pending']);
    });

    await t.test('interrupt after pillar confirmation does not block cleanup', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const removals = [];
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord('interrupt-recovery'),
            placeCell: ({ bot, cell, position, temporary }) => {
                if (!temporary) {
                    bot.interrupt_code = true;
                    return;
                }
                f.world.set(pointKey(position), f.block(cell.name));
            },
            removeTemporaryBlock: ({ position }) => {
                removals.push(position.y);
                f.world.set(pointKey(position), f.block('air'));
            },
            verifyTemporaryOwnership: () => true,
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.deepEqual(removals, [65, 64]);
        assert.deepEqual((await memory.read()).record.temporaryBlocks.map(({ status }) => status), ['removed', 'removed']);
    });
});

test('reach pathfinding is no-dig/no-auto-place, uses confirmed footing, and restores the previous goal and movements', async () => {
    const originalGetNeighbors = pathfinderPlugin.Movements.prototype.getNeighbors;
    pathfinderPlugin.Movements.prototype.getNeighbors = () => [
        { x: 0, y: 68, z: 0 }, { x: 1, y: 68, z: 0 }, { x: 3, y: 68, z: 0 },
    ];
    test.after(() => { pathfinderPlugin.Movements.prototype.getNeighbors = originalGetNeighbors; });
    const reviewedSpatialPolicy = { bounds: { min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 3, y: 90, z: 3 } },
        footprint: [
            { name: 'stone', position: { x: 1, y: 68, z: 0 } },
            { name: 'stone', position: { x: 0, y: 70, z: 0 } },
            { name: 'stone', position: { x: 0, y: 80, z: 0 } },
        ] };
    const f = executionFixture();
    f.bot.registry = minecraftData('1.21.6');
    f.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    f.world.set('0,67,0', f.block('stone'));
    f.world.set('0,77,0', f.block('stone'));
    const priorMovements = { marker: 'existing-movements' };
    const priorGoal = { marker: 'existing-goal' };
    const goals = [];
    let moves = 0;
    let activeMovements = priorMovements;
    f.bot.pathfinder = {
        movements: priorMovements, goal: priorGoal,
        setMovements(value) { activeMovements = value; this.movements = value; },
        setGoal(value) { goals.push(value); this.goal = value; },
        goto(goal) {
            assert.ok(goal);
            assert.equal(activeMovements.canDig, false);
            assert.equal(activeMovements.allow1by1towers, false);
            assert.deepEqual(activeMovements.scafoldingBlocks, [], 'navigation cannot auto-place support blocks');
            assert.deepEqual(activeMovements.getNeighbors({ x: 0, y: 68, z: 1 }), [{ x: 0, y: 68, z: 0 }],
                'navigation excludes occupied schematic cells and cells outside the reviewed access envelope');
            f.bot.entity.position = { x: 0.5, y: ++moves === 1 ? 68 : 78, z: 0.5 };
        },
    };
    const access = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: Vec3 });
    assert.equal(await access({ position: { x: 0, y: 70, z: 0 }, reviewedSpatialPolicy }), true);
    assert.strictEqual(activeMovements, priorMovements);
    assert.strictEqual(f.bot.pathfinder.goal, priorGoal);
    assert.equal(goals[0], null);
    assert.strictEqual(goals[1], priorGoal);
    assert.equal(await access({ position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy }), true);
    assert.equal(moves, 2, 'a later distant action gets a separate pathfinding attempt');
    assert.strictEqual(activeMovements, priorMovements);
    assert.deepEqual(goals, [null, priorGoal, null, priorGoal]);

    const unsafe = executionFixture();
    unsafe.bot.registry = minecraftData('1.21.6');
    unsafe.bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
    unsafe.world.set('0,67,0', unsafe.block('lava'));
    unsafe.bot.pathfinder = {
        movements: priorMovements, setMovements(value) { activeMovements = value; }, setGoal() {},
        goto() { unsafe.bot.entity.position = { x: 0.5, y: 68, z: 0.5 }; },
    };
    await assert.rejects(createSchematicReachAccessAdapter({ bot: unsafe.bot, Vec3Class: Vec3 })({
        position: { x: 0, y: 70, z: 0 }, reviewedSpatialPolicy,
    }), /without confirmed solid footing/);
});

test('executor checks cancellation immediately after access and never edits the target', async () => {
    const f = executionFixture();
    let placements = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate' },
        ensureAccess: () => { cancelSchematicExecution(f.bot, 'reach-test-cancel'); return true; },
        placeCell: () => { placements++; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(placements, 0);
});

test('executor access timeout drains creative flight before cleanup or ownership release', async () => {
    const f = executionFixture();
    f.bot.entity = { position: { x: 0.5, y: 64, z: 10.5 }, eyeHeight: 1.62, isFlying: true };
    f.bot.game.gameMode = 'creative';
    let settleFlight;
    let signalFlightStarted;
    const flightStarted = new Promise((resolve) => { signalFlightStarted = resolve; });
    let stopped = false;
    let cleanupCalls = 0;
    f.bot.creative = {
        flyTo() {
            signalFlightStarted();
            return new Promise((resolve) => { settleFlight = resolve; });
        },
        stopFlying() { stopped = true; },
    };
    const reachAccess = createSchematicReachAccessAdapter({ bot: f.bot, Vec3Class: f.Vec3Class });
    const reviewedSpatialPolicy = { bounds: { min: { x: -3, y: 60, z: -2 }, maxExclusive: { x: 4, y: 80, z: 13 } },
        footprint: f.schematic.cells.map(({ name, position }) => ({ name, position })) };
    const execution = executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, accessTimeoutMs: 20,
        placementOptions: { mode: 'delicate' },
        ensureAccess: (access) => reachAccess({ ...access, timeoutMs: 1_000, reviewedSpatialPolicy }),
        placeCell: () => assert.fail('placement must not begin after access timeout'),
        cleanup: () => { cleanupCalls++; },
    });
    await flightStarted;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(stopped, true, 'executor timeout must signal the movement adapter to stop flight');
    assert.equal(cleanupCalls, 0, 'cleanup must wait while the flight promise is unsettled');
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, placementOptions: { mode: 'delicate' },
        placeCell: () => {}, cleanup: () => {},
    }), { code: 'SCHEMATIC_OPERATION_BUSY' }, 'the timed-out operation retains ownership while flight drains');

    f.bot.entity.position = { x: 0.5, y: 64, z: 10.5 };
    settleFlight();
    await assert.rejects(execution, { code: 'SCHEMATIC_ACCESS_FAILED' });
    assert.equal(cleanupCalls, 1, 'cleanup starts only after the creative flight promise settles');
});

test('access hooks are bounded and route temporary scaffolding through the shared journal and cleanup', async (t) => {
    const f = elevatedExecutionFixture();
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const timeline = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory, operationRecord: testOperationRecord('access'),
        placeCell: ({ cell, position, temporary }) => {
            timeline.push(`place:${temporary ? 'temporary' : 'schematic'}`);
            f.world.set(pointKey(position), f.block(cell.name));
        },
        ensureAccess: async ({ placeTemporaryBlock, temporaryBlockLimit }) => {
            assert.equal(temporaryBlockLimit, 126, 'pillar reservations share the global temporary-block bound');
            await placeTemporaryBlock({ position: { x: 1, y: 64, z: 0 }, expectedState: 'cobblestone' });
            return false;
        },
        removeTemporaryBlock: ({ position }) => {
            timeline.push(`remove:${position.y}:${position.x}`);
            f.world.set(pointKey(position), f.block('air'));
        },
        verifyTemporaryOwnership: () => true,
    }), { code: 'SCHEMATIC_ACCESS_FAILED' });
    assert.deepEqual(timeline, ['place:temporary', 'place:temporary', 'place:temporary', 'remove:65:0', 'remove:64:1', 'remove:64:0']);
    const saved = (await memory.read()).record;
    assert.equal(saved.schemaVersion, 2);
    assert.equal(saved.temporaryBlocks[0].status, 'removed');
});

test('removed access scaffolds can be reused while active and protected overlaps remain rejected', async (t) => {
    await t.test('a removed coordinate is reusable by a later access scaffold', async (t2) => {
        const f = elevatedExecutionFixture({ inventory: 20, names: ['stone_slab', 'stone_slab'] });
        const slabItem = { id: 51, name: 'stone_slab' };
        f.bot.registry.items[51] = slabItem;
        f.bot.registry.itemsByName.stone_slab = slabItem;
        f.schematic.size = { x: 3, y: 1, z: 1 };
        f.schematic.cells = [
            { index: 0, position: { x: 0, y: 64, z: 0 }, name: 'stone_slab',
                stateId: f.bot.registry.blocksByName.stone_slab.stateId, properties: { type: 'top' } },
            { index: 1, position: { x: 1, y: 64, z: 0 }, name: 'air',
                stateId: f.bot.registry.blocksByName.air.stateId, properties: {} },
            { index: 2, position: { x: 2, y: 64, z: 0 }, name: 'stone_slab',
                stateId: f.bot.registry.blocksByName.stone_slab.stateId, properties: { type: 'top' } },
        ];
        f.world.set('2,63,0', f.block('stone'));
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const reusedPosition = { x: 1, y: 64, z: 0 };
        let accessPlacements = 0;
        await executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate' }, operationMemory: memory,
            operationRecord: testOperationRecord('reuse-removed-access-scaffold'),
            ensureAccess: async ({ placeTemporaryBlock }) => {
                await placeTemporaryBlock({ position: reusedPosition, expectedState: 'cobblestone' });
                accessPlacements++;
                return true;
            },
            placeCell: async ({ bot, cell, position, temporary, access, confirmAuthoredTarget,
                removeAccessTemporaryBlock }) => {
                f.world.set(pointKey(position), { ...f.block(cell.name), properties: cell.properties,
                    getProperties: () => cell.properties });
                if (temporary && access) return;
                if (temporary) return;
                if (position.y === 64 && [0, 2].includes(position.x)) {
                    await confirmAuthoredTarget({ supports: [reusedPosition] });
                    await removeAccessTemporaryBlock({ position: reusedPosition, expectedState: 'cobblestone',
                        supportedPosition: position });
                    if (position.x === 0) {
                        const saved = (await memory.read()).record;
                        assert.equal(saved.temporaryBlocks.find(({ position: recorded }) =>
                            pointKey(recorded) === pointKey(reusedPosition)).status, 'removed');
                    }
                }
            },
            removeTemporaryBlock: ({ position }) => f.world.set(pointKey(position), f.block('air')),
            verifyTemporaryOwnership: () => true,
        });
        assert.equal(accessPlacements, 2, 'the second access request places a scaffold at the removed coordinate');
        const saved = (await memory.read()).record;
        const reusedEntries = saved.temporaryBlocks.filter(({ position }) => pointKey(position) === pointKey(reusedPosition));
        assert.deepEqual(reusedEntries.map(({ status }) => status), ['removed', 'removed']);
    });

    const rejectionCases = [
        { name: 'active temporary block', expected: 'active_temporary_block', position: { x: 1, y: 64, z: 0 },
            placeFirst: true },
        { name: 'final schematic cell', expected: 'final_cell', position: { x: 0, y: 66, z: 0 } },
        { name: 'ground anchor', expected: 'anchor', position: { x: 0, y: 63, z: 0 } },
        { name: 'bot body', expected: 'bot_body', position: { x: 3, y: 64, z: 3 },
            botPosition: { x: 3.5, y: 64, z: 3.5 } },
    ];
    for (const scenario of rejectionCases) await t.test(`${scenario.name} overlap is reported`, async (t2) => {
        const f = elevatedExecutionFixture({ inventory: 20 });
        if (scenario.botPosition) f.bot.entity = { position: scenario.botPosition, width: 0.6, height: 1.8 };
        const root = await temporaryRoot(t2);
        const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord(`reject-${scenario.expected}`),
            ensureAccess: async ({ placeTemporaryBlock }) => {
                if (scenario.placeFirst) {
                    await placeTemporaryBlock({ position: scenario.position, expectedState: 'cobblestone' });
                }
                await placeTemporaryBlock({ position: scenario.position, expectedState: 'cobblestone' });
                return true;
            },
            placeCell: ({ cell, position }) => f.world.set(pointKey(position), f.block(cell.name)),
            removeTemporaryBlock: ({ position }) => f.world.set(pointKey(position), f.block('air')),
            verifyTemporaryOwnership: () => true,
        }), (error) => error.code === 'SCHEMATIC_ACCESS_FAILED' &&
            error.message.includes(scenario.expected));
    });
});

test('elevated pillars and later access scaffolding consume one shared disposable inventory budget', async (t) => {
    const f = elevatedExecutionFixture({ inventory: 2 });
    let available = 2;
    f.bot.inventory.items = () => available > 0 ? [{ type: 40, count: available }] : [];
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const placements = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
        placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
        operationRecord: testOperationRecord('shared-access-inventory'),
        placeCell: ({ cell, position, temporary }) => {
            placements.push({ position, temporary });
            if (temporary) available--;
            f.world.set(pointKey(position), f.block(cell.name));
        },
        ensureAccess: async ({ placeTemporaryBlock }) => {
            await placeTemporaryBlock({ position: { x: 1, y: 64, z: 0 }, expectedState: 'cobblestone' });
            return true;
        },
        removeTemporaryBlock: ({ position }) => f.world.set(pointKey(position), f.block('air')),
        verifyTemporaryOwnership: () => true,
    }), { code: 'SCHEMATIC_INVENTORY_CHANGED' });
    assert.equal(placements.filter(({ temporary }) => temporary).length, 2, 'only the already reserved pillar was placed');
    assert.equal((await memory.read()).record.temporaryBlocks.length, 2,
        'rejected scaffolding does not expand the durable journal after its shared inventory is exhausted');
});

test('persistence failure and post-edit state changes stop later writes', async (t) => {
    await t.test('write-ahead persistence failure', async (t2) => {
        const f = elevatedExecutionFixture();
        const root = await temporaryRoot(t2);
        const backing = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
        const originalUpdate = backing.update.bind(backing);
        let updates = 0;
        const memory = { ...backing, beginOperation: backing.beginOperation.bind(backing),
            isCurrent: backing.isCurrent.bind(backing), delete: backing.delete.bind(backing),
            update: (...args) => (++updates === 3 ? Promise.resolve(false) : originalUpdate(...args)) };
        let edits = 0;
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate', elevation: 2 }, operationMemory: memory,
            operationRecord: testOperationRecord(), placeCell: () => { edits++; },
            removeTemporaryBlock: () => { edits++; },
        }), (error) => error.code === 'SCHEMATIC_PERSISTENCE_FAILED' ||
            error.errors?.some((nested) => nested.code === 'SCHEMATIC_PERSISTENCE_FAILED'));
        assert.equal(edits, 0, 'the world must remain untouched when write-ahead persistence fails');
    });

    await t.test('schematic post-edit confirmation and subsequent state change', async (t2) => {
        const f = executionFixture({ names: ['stone', 'stone'] });
        let placements = 0;
        await assert.rejects(executeSchematic(f.bot, f.schematic, {
            Vec3Class: f.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
            placementOptions: { mode: 'delicate' },
            placeCell: ({ cell, position }) => {
                placements++;
                if (cell.index === 0) f.world.set(pointKey(position), f.block('stone'));
            },
        }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
        assert.equal(placements, 2);
        assert.equal(f.world.get('1,64,0'), undefined);
        await t2.test('a changed next state is caught after one confirmed edit', async () => {
            const changed = executionFixture({ names: ['stone', 'stone'] });
            const writes = [];
            await assert.rejects(executeSchematic(changed.bot, changed.schematic, {
                Vec3Class: changed.Vec3Class, config: {}, now: () => 0, cleanup: () => {},
                placementOptions: { mode: 'delicate' },
                placeCell: ({ cell, position }) => {
                    writes.push(cell.index);
                    changed.world.set(pointKey(position), changed.block(cell.name));
                    if (cell.index === 0) changed.world.set('1,64,0', changed.block('chest'));
                },
            }), { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(writes, [0]);
        });
    });
});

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

}


const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const output = Buffer.alloc(2); output.writeInt16BE(value); return output; };
const int = (value) => { const output = Buffer.alloc(4); output.writeInt32BE(value); return output; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));

function minimalSponge(state = 'stone', width = 1) {
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(width)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, `minecraft:${state}`, int(0))]),
        byteArray('BlockData', Array(width).fill(0))]);
}

function minimalSpongeCells(states) {
    const palette = [...new Set(states)];
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(states.length)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(palette.length)),
        compound('Palette', palette.map((state, index) => tag(3, `minecraft:${state}`, int(index)))),
        byteArray('BlockData', states.map((state) => palette.indexOf(state)))]);
}

function groundedColumn(x, z, top = 63) {
    return new Map(Array.from({ length: top + 1 }, (_, y) => [`${x},${y},${z}`, 'stone']));
}

function reviewedFlightPolicy(footprint = [], bounds = { min: { x: -8, y: 0, z: -8 },
    maxExclusive: { x: 9, y: 128, z: 9 } }) {
    return { bounds, footprint };
}

async function productionBuildFixture(t, world = new Map(), { dimensionHeight = 128,
    botPosition = { x: 1.5, y: 64, z: 0.5 }, entityHeight = 1.8,
    defaultBlock = 'air', schematicState = 'stone', schematicWidth = 1, onEquip = () => {}, inventoryItems = [],
    schematicCells = null, allowTemporaryRemoval = false, onFly = null } = {}) {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-production-search-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), schematicCells
        ? minimalSpongeCells(schematicCells) : minimalSponge(schematicState, schematicWidth));

    const names = ['air', 'stone', 'water', 'poppy', 'chest', 'dirt', 'lava', 'oak_log', 'oxidized_copper_grate',
        'jungle_stairs', 'jungle_slab', 'jungle_fence_gate', 'jungle_trapdoor', 'short_grass', 'cocoa', 'jungle_log'];
    const paletteBlockName = schematicState.split('[', 1)[0].replace(/^minecraft:/, '');
    const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
        name, stateId, defaultState: stateId,
        states: name === 'oak_log' ? [{ name: 'axis', type: 'enum', values: ['x', 'y', 'z'] }] : [],
        schematicStates: [{ stateId,
            properties: name === 'oak_log' ? { axis: 'y' } : {} }],
        diggable: name !== 'air' && name !== 'water',
        boundingBox: name === 'air' || name === 'water' || name === 'short_grass' ? 'empty' : 'block', tags: [],
        ...(['poppy', 'short_grass'].includes(name) ? { replaceable: true } : {}),
        ...(name === 'stone' ? { material: 'mineable/pickaxe' } : {}),
    }]));
    const runtimeBlock = (name, position) => ({ ...definitions[name], stateId: definitions[name].stateId,
        properties: {}, position: { ...position }, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null });
    const bot = new EventEmitter();
    let placements = 0;
    let digs = 0;
    let blockReads = 0;
    let inventoryReads = 0;
    const stoneItem = { id: definitions.stone.stateId, name: 'stone' };
    const oakLogItem = { id: definitions.oak_log.stateId, name: 'oak_log' };
    Object.assign(bot, {
        version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
            blocksByStateId: Object.fromEntries(Object.values(definitions).map((block) => [block.stateId, block])),
            items: { [stoneItem.id]: stoneItem, [oakLogItem.id]: oakLogItem },
            itemsByName: { stone: stoneItem, oak_log: oakLogItem },
            dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: dimensionHeight } } },
        world: {}, game: { dimension: 'overworld', gameMode: 'survival', minY: 0, height: dimensionHeight },
        _client: Object.assign(new EventEmitter(), { host: 'search.test', port: 25565 }),
        entity: { position: { ...botPosition }, eyeHeight: 1.62, width: 0.6, height: entityHeight },
        entities: {}, interrupt_code: false, health: 20,
        blockAt(position) {
            blockReads++;
            const key = `${position.x},${position.y},${position.z}`;
            return runtimeBlock(world.get(key) ?? defaultBlock, position);
        },
        inventory: Object.assign(new EventEmitter(), {
            items: () => { inventoryReads++; return inventoryItems.map((stack) => ({ ...stack })); },
            findInventoryItem: (name) => ({ name }),
        }),
        equip: (item) => { bot.equippedName = item?.name ?? 'stone'; onEquip({ bot, world }); return Promise.resolve(); },
        lookAt: () => Promise.resolve(), look: () => Promise.resolve(), stopDigging() {}, chat() {},
        placeBlock(support, face) {
            assert.equal(support?.boundingBox, 'block', 'every vanilla placement reference must be a solid block');
            assert.ok(!['air', 'cave_air', 'void_air', 'water', 'lava'].includes(support?.name),
                'air and liquid references are never sent to placeBlock');
            placements++;
            events.push('place');
            world.set(`${support.position.x + face.x},${support.position.y + face.y},${support.position.z + face.z}`,
                bot.equippedName ?? 'stone');
        },
        dig(block) {
            digs++;
            events.push('dig');
            if (!allowTemporaryRemoval || !block?.position) throw new Error('delicate and planning must never dig');
            world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
        },
    });
    const events = [];
    bot.pathfinder = { setGoal() {} };
    if (onFly) bot.creative = { flyTo: async (position) => { events.push('fly'); await onFly({ bot, position, world }); },
        stopFlying: () => { events.push('stopFlying'); } };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = { name: 'Andy', bot, _schematicCommandSource: 'Builder', schematicOperationMemory: memory,
        requestSchematicContinuationConsent: () => true,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };
    return { agent, bot, world, root, memory, counts: () => ({ placements, digs }),
        observations: () => ({ blockReads, inventoryReads }),
        events,
        setClearConsent(callback) { agent.requestSchematicClearConsent = callback; } };
}

test('remembered build option 1 initializes recovery completion state before reconciliation', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    const discovery = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0,
    }));
    assert.match(discovery, /Option 1: 0, 64, 0/);

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { option: 1 }));
    assert.match(result, /completed .* at 0,64,0/);
    assert.equal(f.world.get('0,64,0'), 'stone');
    assert.deepEqual(f.counts(), { placements: 1, digs: 0 });
});

test('reach adapter admits 4.5 eye-to-center reach, moves beyond it, and fails closed on missing APIs or cancellation', async (t) => {
    const f = await productionBuildFixture(t, new Map(), { botPosition: { x: 0.5, y: 64, z: 0.5 }, onFly: ({ bot, position }) => {
        bot.entity.position = { x: position.x, y: position.y, z: position.z };
    } });
    f.bot.entity.eyeHeight = 2;
    f.bot.entity.isFlying = true;
    const access = createSchematicReachAccessAdapter({ bot: f.bot });
    const policy = reviewedFlightPolicy();
    assert.equal(await access({ position: { x: 0, y: 61, z: 0 } }), true,
        'exactly 4.5 blocks from the live eye to target center does not move');
    assert.equal(f.events.includes('fly'), false);
    assert.equal(await access({ position: { x: 0, y: 60, z: 0 }, reviewedSpatialPolicy: policy }), true,
        'a farther target requires movement and a fresh reach measurement');
    assert.equal(f.events.filter((event) => event === 'fly').length, 1);
    assert.equal(await access({ position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy: policy }), true,
        'a later distant action gets its own movement budget');
    assert.equal(await access({ position: { x: 0, y: 60, z: 0 }, reviewedSpatialPolicy: policy }), true,
        'a previously reached target can require access again');
    assert.equal(f.events.filter((event) => event === 'fly').length, 3);

    const unavailable = await productionBuildFixture(t);
    await assert.rejects(createSchematicReachAccessAdapter({ bot: unavailable.bot })({
        position: { x: 0, y: 100, z: 0 },
    }), /safe schematic movement APIs are unavailable/);

    const cancelled = await productionBuildFixture(t, new Map(), { onFly: ({ bot, position }) => {
        bot.entity.position = { x: position.x, y: position.y, z: position.z };
        bot.interrupt_code = true;
    } });
    cancelled.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: cancelled.bot })({
        position: { x: 0, y: 100, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy(),
    }), /lifecycle or world changed/);
});

test('creative access bounds standoff attempts per action and stops retrying after cancellation', async (t) => {
    const stuck = await productionBuildFixture(t, new Map(), { onFly: () => {} });
    stuck.bot.entity.isFlying = true;
    const access = createSchematicReachAccessAdapter({ bot: stuck.bot, maxAttempts: 2 });
    const target = { position: { x: 0, y: 100, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy() };
    await assert.rejects(access(target), /creative flight did not establish safe reach/);
    assert.equal(stuck.events.filter((event) => event === 'fly').length, 2);
    await assert.rejects(access(target), /creative flight did not establish safe reach/);
    assert.equal(stuck.events.filter((event) => event === 'fly').length, 4);

    const cancelled = await productionBuildFixture(t, new Map(), { onFly: ({ bot }) => { bot.interrupt_code = true; } });
    cancelled.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: cancelled.bot, maxAttempts: 3 })(target),
        /lifecycle or world changed/);
    assert.equal(cancelled.events.filter((event) => event === 'fly').length, 1);
});

test('creative flight ranks side standoffs at or above the target before nearer lower standoffs', async (t) => {
    let flown = null;
    const f = await productionBuildFixture(t, new Map(), { botPosition: { x: 0.5, y: 63, z: 0.5 },
        onFly: ({ bot, position }) => {
            flown = { x: position.x, y: position.y, z: position.z };
            bot.entity.position = { ...flown };
        } });
    f.bot.entity.isFlying = true;

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 8, y: 64, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy([], {
            min: { x: 0, y: 60, z: 0 }, maxExclusive: { x: 13, y: 72, z: 9 },
        }),
    }), true);
    assert.ok(Math.floor(flown.x) !== 8 || Math.floor(flown.z) !== 0, 'the selected standoff remains beside the target');
    assert.ok(flown.y >= 64, 'a nearer below-target standoff does not outrank the at-or-above group');
});

test('creative flight prefers exterior standoffs over clear interior cavity positions', async (t) => {
    let flown = null;
    const f = await productionBuildFixture(t, new Map(), { botPosition: { x: 7.5, y: 64, z: 1.5 },
        onFly: ({ bot, position }) => {
            flown = { x: position.x, y: position.y, z: position.z };
            bot.entity.position = { ...flown };
        } });
    f.bot.entity.isFlying = true;
    const footprint = Array.from({ length: 3 }, (_, x) => Array.from({ length: 3 }, (_, z) => ({
        position: { x, y: 64, z }, name: 'air',
    }))).flat();

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 1, y: 64, z: 1 }, reviewedSpatialPolicy: reviewedFlightPolicy(footprint, {
            min: { x: -4, y: 60, z: -4 }, maxExclusive: { x: 8, y: 72, z: 8 },
        }),
    }), true);
    assert.ok(flown.x < 0 || flown.x >= 3 || flown.z < 0 || flown.z >= 3,
        'an exterior column is selected before a closer interior cavity');
});

test('creative flight watchdog stops a stalled segment that settles within 1.35 blocks', async (t) => {
    const f = await productionBuildFixture(t, new Map());
    f.bot.entity.isFlying = true;
    let settleFlight;
    let stopCalls = 0;
    f.bot.creative = {
        flyTo(destination) {
            f.events.push('fly');
            f.bot.entity.position = { x: destination.x - 1, y: destination.y, z: destination.z };
            return new Promise((resolve) => { settleFlight = resolve; });
        },
        stopFlying() {
            stopCalls++;
            f.events.push('stopFlying');
            settleFlight?.();
        },
    };

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy(),
    }), true);
    assert.equal(stopCalls, 1, 'a stalled segment is physically stopped after its watchdog');
    assert.deepEqual(f.events.filter((event) => ['fly', 'stopFlying'].includes(event)), ['fly', 'stopFlying']);
});

test('creative flight watchdog accepts final target reach beyond waypoint tolerance', async (t) => {
    const f = await productionBuildFixture(t, new Map());
    f.bot.entity.isFlying = true;
    const target = { x: 0, y: 80, z: 0 };
    const settled = { x: 0.5, y: 78, z: 0.5 };
    let waypoint;
    let settleFlight;
    f.bot.creative = {
        flyTo(destination) {
            f.events.push('fly');
            waypoint = { x: destination.x, y: destination.y, z: destination.z };
            return new Promise((resolve) => { settleFlight = resolve; });
        },
        stopFlying() {
            f.events.push('stopFlying');
            f.bot.entity.position = { ...settled };
            settleFlight();
        },
    };

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: target, reviewedSpatialPolicy: reviewedFlightPolicy(), timeoutMs: 10_000,
    }), true, 'the final segment and access complete without a physical timeout');
    assert.deepEqual(f.events.filter((event) => ['fly', 'stopFlying'].includes(event)), ['fly', 'stopFlying']);
    assert.ok(Math.hypot(settled.x - waypoint.x, settled.y - waypoint.y, settled.z - waypoint.z) > 1.35,
        'the settled pose is outside the waypoint tolerance');
    assert.ok(Math.hypot(settled.x - (target.x + 0.5), settled.y + f.bot.entity.eyeHeight - (target.y + 0.5),
        settled.z - (target.z + 0.5)) <= 4.5, 'the settled eye is within edit reach of the target');
});

test('creative scaffold retreat rejects a stalled flight and an obstructed starting body', async (t) => {
    const target = { x: 32, y: 159, z: 13 };
    const bounds = { min: { x: 30, y: 158, z: 11 }, maxExclusive: { x: 35, y: 164, z: 16 } };
    const start = { x: 32.5, y: 160, z: 13.5 };
    const stuck = await productionBuildFixture(t, new Map([['32,159,13', 'stone']]), {
        dimensionHeight: 320, botPosition: start, onFly: () => {},
    });
    stuck.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: stuck.bot })({
        position: target, purpose: 'scaffold-retreat', reviewedSpatialPolicy: reviewedFlightPolicy([], bounds),
    }), /creative flight did not establish safe reach/);
    assert.equal(stuck.events.filter((event) => event === 'fly').length, 1);
    assert.deepEqual(stuck.bot.entity.position, start, 'a stalled flight cannot claim a retreat off the footing');

    const obstructed = await productionBuildFixture(t, new Map([
        ['32,159,13', 'stone'], ['32,161,13', 'stone'],
    ]), { dimensionHeight: 320, botPosition: start, onFly: () => {} });
    obstructed.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: obstructed.bot })({
        position: target, purpose: 'scaffold-retreat',
        reviewedSpatialPolicy: reviewedFlightPolicy([{ position: { x: 32, y: 161, z: 13 }, name: 'stone' }], bounds),
    }), /no collision-safe creative flight route/);
    assert.equal(obstructed.events.includes('fly'), false, 'a flight cannot start inside an occupied head cell');
});

test('grounded scaffold retreat still uses an adjacent confirmed support', async (t) => {
    const world = new Map([['32,159,13', 'stone'], ['31,159,13', 'stone']]);
    const f = await productionBuildFixture(t, world, {
        dimensionHeight: 320, botPosition: { x: 32.5, y: 160, z: 13.5 },
    });
    f.bot.registry = minecraftData('1.21.6');
    f.bot.pathfinder = {
        setMovements() {}, setGoal() {},
        goto(goal) { f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 }; },
    };
    const bounds = { min: { x: 30, y: 158, z: 11 }, maxExclusive: { x: 35, y: 164, z: 16 } };
    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 32, y: 159, z: 13 }, purpose: 'scaffold-retreat',
        reviewedSpatialPolicy: reviewedFlightPolicy([], bounds),
    }), true);
    assert.deepEqual(f.bot.entity.position, { x: 31.5, y: 160, z: 13.5 });
});

test('creative flight accepts a high-altitude standoff with empty air beneath the bot', async (t) => {
    const f = await productionBuildFixture(t, new Map(), {
        dimensionHeight: 320,
        botPosition: { x: 0.5, y: 64, z: 0.5 },
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    const policy = reviewedFlightPolicy([], {
        min: { x: -8, y: 0, z: -8 }, maxExclusive: { x: 9, y: 320, z: 9 },
    });

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 0, y: 159, z: 0 }, reviewedSpatialPolicy: policy,
    }), true);
    assert.equal(f.events.filter((event) => event === 'fly').length, 1);
    const feet = f.bot.entity.position;
    const floor = f.bot.blockAt({ x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) });
    assert.equal(floor.name, 'air', 'mid-air standoff must not require solid ground beneath the bot');
    assert.ok(Math.hypot(feet.x - 0.5, feet.y + f.bot.entity.eyeHeight - 159.5, feet.z - 0.5) <= 4.5,
        'the final mid-air pose remains within server edit reach of the high-altitude target');
});

test('creative build flies from a nearby ground platform to an elevated y=159 target', async (t) => {
    const platform = new Map();
    for (let x = -1; x <= 5; x++) {
        for (let z = -2; z <= 2; z++) platform.set(`${x},146,${z}`, 'stone');
    }
    for (let x = 3; x <= 4; x++) {
        for (let y = 149; y <= 153; y++) {
            for (let z = -1; z <= 1; z++) platform.set(`${x},${y},${z}`, 'stone');
        }
    }
    platform.set('1,159,0', 'stone');
    const flights = [];
    const f = await productionBuildFixture(t, platform, {
        dimensionHeight: 320,
        botPosition: { x: 5.5, y: 147, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => {
            flights.push({ x: position.x, y: position.y, z: position.z });
            bot.entity.position = { x: position.x, y: position.y, z: position.z };
        },
    });
    f.bot.game.gameMode = 'creative';
    f.bot.inventory.items = () => [{ type: f.bot.registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 159, z: 0,
    }));

    assert.match(result, /completed/);
    assert.ok(flights.length >= 3, 'the bot takes the stepped vertical-first route around the platform blocks');
    assert.ok(flights[0].y > 147 && flights[1].y === flights[0].y && flights[2].y < flights[1].y,
        'creative flight ascends before translating and descending toward the y=159 target');
    assert.equal(f.world.get('0,159,0'), 'stone', 'the elevated schematic target is placed');
});

test('creative elevated builds anchor from the ground and clean the temporary shaft without cheat', async (t) => {
    const terrain = new Map([['0,146,0', 'stone'], ['0,145,0', 'stone']]);
    const f = await productionBuildFixture(t, terrain, {
        dimensionHeight: 320,
        botPosition: { x: 2.5, y: 147, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    f.bot.inventory.items = () => [{ type: f.bot.registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 147, z: 0, elevation: 12,
    }));

    assert.match(result, /completed/);
    assert.equal(f.bot.modes?.isOn?.('cheat') ?? false, false, 'the build does not require cheat permissions');
    const record = (await f.memory.read()).record;
    assert.ok(record.temporaryBlocks.length >= 12 && record.temporaryBlocks.length <= 128,
        'the operation journals the full ground-to-build access chain within the shared budget');
    const first = record.temporaryBlocks[0].position;
    assert.equal(Math.abs(first.x) + Math.abs(first.y - 146) + Math.abs(first.z), 1,
        'the first journaled anchor attaches directly to the y=146 terrain surface');
    assert.ok(record.temporaryBlocks.at(-1).position.y >= 158 && record.temporaryBlocks.at(-1).position.y <= 159,
        'the final support anchor reaches an adjacent cell at the elevated schematic height');
    assert.ok(record.temporaryBlocks.every(({ status }, index, entries) => status === 'removed' &&
        (index === 0 || Math.abs(entries[index - 1].position.x - entries[index].position.x) +
            Math.abs(entries[index - 1].position.y - entries[index].position.y) +
            Math.abs(entries[index - 1].position.z - entries[index].position.z) === 1)),
    'the connected ground anchor shaft is cleaned from top to bottom after placement');
    assert.equal(f.world.get('0,159,0'), 'stone', 'the elevated schematic cell is placed');
    assert.equal(f.world.get('0,146,0'), 'stone', 'the ground surface that seeds the anchor remains intact');
    assert.equal(f.world.get('0,145,0'), 'stone', 'the ground support remains intact');
});

test('buildChain scaffold confirmations preserve ownership while the expected temporary material remains', async (t) => {
    for (const [label, replacement, preserved, confirmBeforeResolve = false, incompletePackets = false,
        subsequentConfirmedEcho = false] of [
        ['redundant dirt echo', (block) => ({ ...block }), true],
        ['same-name changed stateId', (block) => ({ ...block, stateId: block.stateId + 1 }), true],
        ['same-name changed properties', (block) => ({ ...block, properties: { snowy: true },
            getProperties: () => ({ snowy: true }) }), true],
        ['same-name missing state identity', (block) => ({ ...block, stateId: undefined }), true],
        ['different material', (block) => ({ ...block, name: 'stone' }), false],
        ['early dirt confirmation and echo before placement resolves', (block) => ({ ...block, stateId: undefined }), true, true],
        ['missing and unknown packets preserve repeated dirt ownership', (block) => ({ ...block }), true, true, true],
        ['confirmed dirt echo during build execution', (block) => ({ ...block }), true, false, false, true],
    ]) await t.test(label, async (t) => {
        const ground = new Map(Array.from({ length: 15 }, (_, index) => [`${index - 2},63,0`, 'stone']));
        const f = await productionBuildFixture(t, ground, {
            botPosition: { x: 12.5, y: 64, z: 0.5 }, allowTemporaryRemoval: true,
            schematicState: 'jungle_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]',
        });
        useVersion(f.bot.version);
        const registry = minecraftData(f.bot.version);
        f.bot.registry = { ...registry, version: { ...registry.version, dataVersion: 1234 },
            dimensionsByName: f.bot.registry.dimensionsByName };
        const blockAt = f.bot.blockAt.bind(f.bot);
        f.bot.blockAt = (position) => {
            const block = blockAt(position);
            const properties = block.name === 'jungle_stairs'
                ? { facing: 'north', half: 'bottom', shape: 'straight', waterlogged: 'false' } : {};
            return { ...block, stateId: registry.blocksByName[block.name].defaultState,
                properties, getProperties: () => properties };
        };
        const dirtItem = registry.itemsByName.dirt;
        const stairsItem = registry.itemsByName.jungle_stairs;
        f.bot.registry.itemsByName.dirt = dirtItem;
        f.bot.registry.items[dirtItem.id] = dirtItem;
        f.bot.registry.itemsByName.jungle_stairs = stairsItem;
        f.bot.registry.items[stairsItem.id] = stairsItem;
        f.bot.inventory.items = () => [
            { type: dirtItem.id, count: 64 }, { type: stairsItem.id, count: 1 },
        ];
        f.bot.inventory.findInventoryItem = (name) => name === 'dirt' ? { name: 'dirt' } :
            name === 'jungle_stairs' ? { name: 'jungle_stairs' } : null;
        let scaffoldPlacements = 0;
        let dirtConfirmations = 0;
        let subsequentEchoEmitted = false;
        const placeBlock = f.bot.placeBlock.bind(f.bot);
        f.bot.placeBlock = async (support, face) => {
            const position = { x: support.position.x + face.x, y: support.position.y + face.y,
                z: support.position.z + face.z };
            const oldBlock = f.bot.blockAt(position);
            const result = placeBlock(support, face);
            const newBlock = f.bot.blockAt(position);
            if (f.bot.equippedName === 'dirt') {
                assert.equal(oldBlock.name, 'air', 'the scaffold confirmation starts with air');
                assert.equal(newBlock.name, 'dirt', 'the scaffold confirmation ends with dirt');
                scaffoldPlacements++;
                if (confirmBeforeResolve) {
                    dirtConfirmations++;
                    if (incompletePackets) {
                        f.bot.emit('blockUpdate', oldBlock, { position: { ...position } });
                        f.bot.emit('blockUpdate', oldBlock, { ...newBlock, name: 'unknown' });
                    }
                    f.bot.emit('blockUpdate', oldBlock, newBlock);
                    f.bot.emit('blockUpdate', newBlock, replacement(newBlock));
                    if (incompletePackets) {
                        f.bot.emit('blockUpdate', newBlock, { position: { ...position } });
                        f.bot.emit('blockUpdate', newBlock, { ...newBlock, name: 'unknown' });
                        f.bot.emit('blockUpdate', newBlock, newBlock);
                    }
                    await Promise.resolve();
                } else {
                    setTimeout(() => {
                        dirtConfirmations++;
                        f.bot.emit('blockUpdate', oldBlock, newBlock);
                        f.bot.emit('blockUpdate', newBlock, replacement(newBlock));
                        if (incompletePackets) {
                            f.bot.emit('blockUpdate', newBlock, { position: { ...position } });
                            f.bot.emit('blockUpdate', newBlock, { ...newBlock, name: 'unknown' });
                            f.bot.emit('blockUpdate', newBlock, newBlock);
                        }
                    }, 0);
                }
            }
            return result;
        };
        f.bot.pathfinder = {
            setMovements() {}, setGoal() {},
            async goto(goal) {
                if (scaffoldPlacements === 0) return Promise.reject(new Error('direct path is unavailable'));
                if (subsequentConfirmedEcho && !subsequentEchoEmitted) {
                    const record = (await f.memory.read()).record;
                    const confirmed = record.temporaryBlocks.find(({ status }) => status === 'confirmed_placed');
                    assert.ok(confirmed, 'the dirt echo follows a persisted temporary placement confirmation');
                    const block = f.bot.blockAt(confirmed.position);
                    assert.equal(block.name, 'dirt');
                    f.bot.emit('blockUpdate', block, { ...block });
                    subsequentEchoEmitted = true;
                }
                const goalBlock = f.bot.blockAt({ x: goal.x, y: goal.y, z: goal.z });
                const x = goalBlock.name === 'air' ? goal.x : goal.x - 1;
                assert.ok((x - goal.x) ** 2 <= goal.rangeSq, 'mock pathfinder must arrive within the requested goal radius');
                f.bot.entity.position = { x: x + 0.5, y: goal.y, z: goal.z + 0.5 };
            },
        };

        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
        }));

        const record = (await f.memory.read()).record;
        assert.ok(record.temporaryBlocks.length > 0, 'physical reach invokes the journaled buildChain scaffold');
        assert.equal(scaffoldPlacements, record.temporaryBlocks.length);
        assert.equal(dirtConfirmations, record.temporaryBlocks.length,
            'each server air-to-dirt confirmation is consumed as its own pending placement');
        if (subsequentConfirmedEcho) {
            assert.equal(subsequentEchoEmitted, true, 'a same-material update arrives after confirmed_placed during build execution');
        }
        if (preserved) {
            assert.match(result, /completed/);
            assert.ok(record.temporaryBlocks.every(({ status }) => status === 'removed'),
                'cleanupOnce removes every confirmed buildChain scaffold block');
        } else {
            assert.match(result, /ownership is unverified|ownership or prior state is unsafe/);
            assert.ok(record.temporaryBlocks.some(({ status }) => status === 'confirmed_placed'),
                'invalidated scaffold ownership remains journaled');
            assert.equal(f.counts().digs, 0, 'unverified temporary blocks are not removed');
        }
    });
});

test('creative elevated anchor chain reaches the cell directly below an occupied schematic block', async (t) => {
    const terrain = new Map([['0,145,0', 'stone'], ['0,144,0', 'stone']]);
    const f = await productionBuildFixture(t, terrain, {
        dimensionHeight: 320,
        botPosition: { x: 2.5, y: 147, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    f.bot.inventory.items = () => [{ type: f.bot.registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 146, z: 0, elevation: 12,
    }));

    assert.match(result, /completed/);
    const record = (await f.memory.read()).record;
    assert.equal(record.temporaryBlocks.length, 12, 'the chain fills y=146 through y=157 below the schematic block');
    assert.deepEqual(record.temporaryBlocks.map(({ position }) => position).sort((left, right) => left.y - right.y),
        Array.from({ length: 12 }, (_, index) => ({ x: 0, y: 146 + index, z: 0 })));
    assert.ok(record.temporaryBlocks.every(({ status }) => status === 'removed'), 'every temporary anchor is cleaned');
    assert.equal(f.world.get('0,158,0'), 'stone', 'the elevated schematic block is placed at y=158');
    assert.equal(f.world.get('0,145,0'), 'stone', 'the ground that supports the anchor chain remains intact');
    assert.equal(f.world.get('0,144,0'), 'stone', 'the anchor ground support remains intact');
});

test('creative elevated builds synthesize a capability-qualified fallback scaffold item with empty inventory', async (t) => {
    const terrain = new Map([['0,146,0', 'stone'], ['0,145,0', 'stone']]);
    const f = await productionBuildFixture(t, terrain, {
        dimensionHeight: 320,
        botPosition: { x: 2.5, y: 147, z: 0.5 },
        inventoryItems: [],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    useVersion(f.bot.version);
    const dirtStateId = f.bot.registry.blocksByName.dirt.stateId;
    delete f.bot.registry.blocksByName.dirt;
    delete f.bot.registry.blocksByStateId[dirtStateId];
    f.bot.inventory.slots = Array(45).fill(null);
    f.bot.inventory.items = () => f.bot.inventory.slots.slice(36, 45).filter(Boolean)
        .map((item) => ({ ...item, type: item.type ?? item.id, count: item.count ?? 1 }));
    f.bot.inventory.findInventoryItem = (name) => f.bot.inventory.slots.find((item) => item?.name === name) ?? null;
    const creativeSlotUpdates = [];
    f.bot.creative.setInventorySlot = (slot, item) => {
        creativeSlotUpdates.push({ slot, name: item?.name ?? null });
        f.events.push(`slot-write:${slot}:${item?.name ?? 'empty'}`);
        f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
        setTimeout(() => {
            f.events.push(`slot-update:${slot}`);
            f.bot.inventory.emit(`updateSlot:${slot}`, slot);
        }, 5);
        return Promise.resolve();
    };
    f.bot.creative.clearSlot = (slot) => {
        creativeSlotUpdates.push({ slot, name: null });
        f.bot.inventory.slots[slot] = null;
        return Promise.resolve();
    };
    const equip = f.bot.equip;
    f.bot.equip = (item) => {
        f.events.push(`equip:${item?.name}:${item?.slot}`);
        return equip(item);
    };

    assert.deepEqual(f.bot.inventory.items(), [], 'the creative bot starts with no disposable inventory items');
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 147, z: 0, elevation: 12,
    }));

    assert.match(result, /completed/);
    assert.ok(creativeSlotUpdates.some(({ slot, name }) => slot === 44 && name === 'stone'),
        'the fallback scaffold item is synthesized in the temporary hotbar slot');
    assert.ok(creativeSlotUpdates.some(({ slot, name }) => slot >= 36 && slot <= 43 && name === 'stone'),
        'authored placement material remains in slots 36 through 43');
    const scaffoldUpdate = f.events.indexOf('slot-update:44');
    const scaffoldEquip = f.events.indexOf('equip:stone:44');
    const stoneUpdate = f.events.indexOf('slot-update:36');
    const stoneEquip = f.events.indexOf('equip:stone:36');
    assert.ok(scaffoldUpdate >= 0 && scaffoldUpdate < scaffoldEquip, 'the fallback is equipped only after the server slot update');
    assert.ok(stoneUpdate >= 0 && stoneUpdate < stoneEquip, 'authored material is equipped only after its server slot update');
    assert.ok(creativeSlotUpdates.some(({ name }) => name === null), 'the temporary creative slot is cleared after anchor cleanup');
    assert.ok(f.bot.inventory.slots.slice(36, 45).every((item) => item === null), 'no temporary scaffold item remains in the hotbar');
    const record = (await f.memory.read()).record;
    assert.ok(record.temporaryBlocks.length >= 12 && record.temporaryBlocks.length <= 128,
        'the operation journals the ground-connected temporary anchor chain');
    assert.ok(record.temporaryBlocks.every(({ status }) => status === 'removed'), 'all temporary anchors are cleaned');
    assert.equal(f.world.get('0,159,0'), 'stone', 'the elevated schematic block is placed');
    assert.equal(f.world.get('0,146,0'), 'stone', 'the ground anchor remains intact');
});

test('creative item allocator keeps authored items separate from dirt scaffolds and restores slots', async (t) => {
    const f = await productionBuildFixture(t, new Map());
    f.bot.game.gameMode = 'creative';
    useVersion(f.bot.version);
    f.bot.inventory.slots = Array(45).fill(null);
    const authoredStack = { name: 'oak_planks', slot: 36 };
    const previousScaffoldStack = { name: 'torch', slot: 44 };
    f.bot.inventory.slots[36] = authoredStack;
    f.bot.inventory.slots[44] = previousScaffoldStack;
    const acknowledgedSlots = [];
    f.bot.creative = {
        setInventorySlot(slot, item) {
            if (slot !== 37) f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
            setTimeout(() => {
                acknowledgedSlots.push(slot);
                f.bot.inventory.emit(`updateSlot:${slot}`, slot);
            }, 5);
            return Promise.resolve();
        },
        clearSlot(slot) { f.bot.inventory.slots[slot] = null; },
    };
    const allocator = createSchematicCreativeItemAllocator(f.bot);

    const authoredItem = await allocator.ensureCreativeItem('stone');
    const scaffoldItem = await allocator.ensureCreativeItem('dirt', true);

    assert.equal(authoredItem.name, 'stone', 'missing authored inventory items return the synthesized item');
    assert.equal(authoredItem.slot, 37, 'authored placement reserves the first empty slot in 36..43');
    assert.equal(f.bot.inventory.slots[37], null, 'the synthesized authored item is usable even before the slot echo');
    assert.equal(scaffoldItem.name, 'dirt');
    assert.equal(scaffoldItem.slot, 44, 'temporary dirt remains isolated in slot 44');
    assert.equal(f.bot.inventory.slots[36], authoredStack, 'pre-existing authored hotbar items are untouched');
    assert.deepEqual(acknowledgedSlots, [37, 44], 'each allocation waits for its server slot acknowledgment');

    await allocator.cleanup();

    assert.equal(f.bot.inventory.slots[36], authoredStack, 'the original authored slot remains intact');
    assert.equal(f.bot.inventory.slots[37], null, 'the synthesized authored slot is cleared');
    assert.equal(f.bot.inventory.slots[44], previousScaffoldStack, 'the original scaffold-slot item is restored');
    assert.deepEqual(acknowledgedSlots, [37, 44, 44], 'restoring the scaffold slot waits for acknowledgment');
});

test('creative allocator overwrites occupied authored slots safely and restores originals after success or failure', async (t) => {
    for (const outcome of ['success', 'failure']) {
        await t.test(outcome, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map());
            f.bot.game.gameMode = 'creative';
            useVersion(f.bot.version);
            f.bot.inventory.slots = Array.from({ length: 45 }, (_, slot) => ({ name: `original_${slot}`, slot }));
            const originals = f.bot.inventory.slots.slice();
            const events = [];
            f.bot.creative = {
                setInventorySlot(slot, item) {
                    events.push(`write:${slot}:${item?.name ?? 'empty'}`);
                    f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
                    setTimeout(() => {
                        events.push(`ack:${slot}`);
                        f.bot.inventory.emit(`updateSlot:${slot}`, slot);
                    }, 5);
                    return Promise.resolve();
                },
                clearSlot(slot) {
                    f.bot.inventory.slots[slot] = null;
                    return Promise.resolve();
                },
            };
            const allocator = createSchematicCreativeItemAllocator(f.bot);

            try {
                const authored = await allocator.ensureCreativeItem('stone');
                assert.equal(authored.name, 'stone');
                assert.equal(authored.slot, 36, 'the full authored range falls back to its first safely preserved slot');
                assert.ok(events.indexOf('ack:36') >= 0, 'synthesized authored items return only after slot acknowledgment');
                const authoredWrite = events.indexOf('write:36:stone');
                assert.ok(authoredWrite >= 0 && authoredWrite < events.indexOf('ack:36'));

                const dirt = await allocator.ensureCreativeItem('dirt', true);
                assert.equal(dirt.name, 'dirt');
                assert.equal(dirt.slot, 44, 'temporary dirt never shares an authored slot');
                assert.ok(events.indexOf('ack:44') > events.indexOf('write:44:dirt'));

                const laterMaterial = await allocator.ensureCreativeItem('oak_log');
                const repeatedMaterial = await allocator.ensureCreativeItem('stone');
                assert.equal(laterMaterial.slot, 36);
                assert.equal(repeatedMaterial.slot, 36);
                assert.equal(events.filter((event) => event === 'write:36:stone').length, 2,
                    'reusing a slot invalidates its former material mapping instead of returning a stale item');

                if (outcome === 'failure') throw new Error('simulated placement failure');
            } catch (error) {
                if (outcome === 'failure') assert.match(error.message, /simulated placement failure/);
                else throw error;
            } finally {
                await allocator.cleanup();
            }

            assert.equal(f.bot.inventory.slots[36], originals[36], 'the overwritten authored stack is restored by identity');
            assert.equal(f.bot.inventory.slots[44], originals[44], 'the original temporary-slot stack is restored by identity');
            assert.ok(originals.every((stack, slot) => f.bot.inventory.slots[slot] === stack),
                'cleanup preserves every pre-existing inventory stack');
            assert.deepEqual(events.filter((event) => event.startsWith('ack:')).slice(-2), ['ack:44', 'ack:36'],
                'cleanup waits for server acknowledgments while restoring both occupied slots');
        });
    }
});

async function creativeAllocatorCleanupFixture(t, { failRestore = () => false } = {}) {
    const f = await productionBuildFixture(t, new Map());
    f.bot.game.gameMode = 'creative';
    useVersion(f.bot.version);
    f.bot.inventory.slots = Array.from({ length: 45 }, (_, slot) => ({ name: `original_${slot}`, slot }));
    const writes = [];
    f.bot.creative = {
        setInventorySlot(slot, item) {
            writes.push({ slot, name: item?.name ?? null });
            if (failRestore(slot, item)) throw new Error('restore failed\nwith control text');
            f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
            setTimeout(() => f.bot.inventory.emit(`updateSlot:${slot}`, slot), 0);
            return Promise.resolve();
        },
        clearSlot(slot) {
            writes.push({ slot, name: null });
            f.bot.inventory.slots[slot] = null;
            return Promise.resolve();
        },
    };
    return { f, writes };
}

test('creative allocator cleanup is idempotent across repeated calls', async (t) => {
    const { f, writes } = await creativeAllocatorCleanupFixture(t);
    const allocator = createSchematicCreativeItemAllocator(f.bot);
    await allocator.ensureCreativeItem('stone');
    await allocator.ensureCreativeItem('dirt', true);

    assert.deepEqual(await allocator.cleanup(), []);
    const writesAfterCleanup = writes.length;
    assert.deepEqual(await allocator.cleanup(), []);
    assert.equal(writes.length, writesAfterCleanup, 'a repeated cleanup performs no additional slot writes');
    assert.equal(f.bot.inventory.slots[36].name, 'original_36');
    assert.equal(f.bot.inventory.slots[44].name, 'original_44');
});

test('creative allocator cleanup skips a slot already restored to its original stack', async (t) => {
    const { f, writes } = await creativeAllocatorCleanupFixture(t);
    const original = f.bot.inventory.slots[36];
    const allocator = createSchematicCreativeItemAllocator(f.bot);
    await allocator.ensureCreativeItem('stone');
    f.bot.inventory.slots[36] = original;

    assert.deepEqual(await allocator.cleanup(), []);
    assert.deepEqual(writes.map(({ slot }) => slot), [36], 'cleanup does not write an already-restored slot');
    assert.equal(f.bot.inventory.slots[36], original);
});

test('creative allocator cleanup skips all writes when the bot client is closing', async (t) => {
    const { f, writes } = await creativeAllocatorCleanupFixture(t);
    const allocator = createSchematicCreativeItemAllocator(f.bot);
    await allocator.ensureCreativeItem('stone');
    await allocator.ensureCreativeItem('dirt', true);
    f.bot._client = { closing: true };

    assert.deepEqual(await allocator.cleanup(), []);
    assert.equal(writes.length, 2, 'cleanup adds no creative writes after the client starts closing');
    assert.deepEqual(await allocator.cleanup(), []);
    assert.equal(writes.length, 2, 'repeated cleanup remains write-free');
});

test('creative allocator cleanup safely handles an already closed bot client', async (t) => {
    const { f, writes } = await creativeAllocatorCleanupFixture(t);
    const allocator = createSchematicCreativeItemAllocator(f.bot);
    await allocator.ensureCreativeItem('stone');
    await allocator.ensureCreativeItem('dirt', true);
    const authored = f.bot.inventory.slots[36];
    const temporary = f.bot.inventory.slots[44];
    const writesBeforeCleanup = writes.slice();
    f.bot._client = { closed: true, closing: false };

    assert.deepEqual(await allocator.cleanup(), [], 'closed-client cleanup resolves without restoration failures');
    assert.deepEqual(writes, writesBeforeCleanup, 'closed-client cleanup sends no slot writes');
    assert.equal(f.bot.inventory.slots[36], authored, 'the authored slot remains untouched');
    assert.equal(f.bot.inventory.slots[44], temporary, 'the temporary slot remains untouched');
    assert.deepEqual(await allocator.cleanup(), [], 'repeated cleanup remains safe');
    assert.deepEqual(writes, writesBeforeCleanup, 'repeated cleanup sends no slot writes');
});

test('creative allocator cleanup continues restoring other slots after one restoration fails', async (t) => {
    let failSlot44 = false;
    const { f, writes } = await creativeAllocatorCleanupFixture(t, {
        failRestore: (slot, item) => failSlot44 && slot === 44 && item?.name === 'original_44',
    });
    const allocator = createSchematicCreativeItemAllocator(f.bot);
    await allocator.ensureCreativeItem('stone');
    await allocator.ensureCreativeItem('dirt', true);
    failSlot44 = true;

    assert.deepEqual(await allocator.cleanup(), [{ slot: 44, message: 'restore failed with control text' }]);
    assert.equal(f.bot.inventory.slots[36].name, 'original_36', 'the independent authored slot is restored');
    assert.equal(f.bot.inventory.slots[44].name, 'dirt', 'the failed restoration remains available for a retry');
    failSlot44 = false;
    assert.deepEqual(await allocator.cleanup(), []);
    assert.equal(f.bot.inventory.slots[44].name, 'original_44', 'a later cleanup retries the failed slot');
    assert.equal(writes.filter(({ slot }) => slot === 36).length, 2, 'the successful slot is not written twice');
    assert.equal(writes.filter(({ slot }) => slot === 44).length, 3, 'the failed slot is retried independently');
});

test('creative slot update timeout removes its listener and prevents placement', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    f.bot.game.gameMode = 'creative';
    f.bot.inventory.slots = Array(45).fill(null);
    f.bot.inventory.items = () => [];
    f.bot.inventory.findInventoryItem = (name) => f.bot.inventory.slots.find((item) => item?.name === name) ?? null;
    useVersion(f.bot.version);
    const dirtItem = minecraftData(f.bot.version).itemsByName.dirt;
    f.bot.registry.itemsByName.dirt = dirtItem;
    f.bot.registry.items[dirtItem.id] = dirtItem;
    f.bot.creative = {
        setInventorySlot(slot, item) { f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null; },
        clearSlot(slot) { f.bot.inventory.slots[slot] = null; },
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /creative inventory slot 44 update timed out/);
    assert.equal(f.bot.inventory.listenerCount('updateSlot:44'), 0, 'the timed-out once-listener is removed');
    assert.equal(f.counts().placements, 0, 'placement does not start without the server acknowledgment');
});

test('creative authored placements overwrite occupied slots only after ack and restore stacks on completion', async (t) => {
    const terrain = new Map(Array.from({ length: 5 }, (_, x) => [`${x},63,0`, 'stone']));
    const f = await productionBuildFixture(t, terrain, { schematicWidth: 5, inventoryItems: [],
        botPosition: { x: 2.5, y: 64, z: 1.5 } });
    f.bot.game.gameMode = 'creative';
    useVersion(f.bot.version);
    f.bot.inventory.slots = Array.from({ length: 45 }, (_, slot) => ({ name: `original_${slot}`, slot }));
    const originals = f.bot.inventory.slots.slice();
    f.bot.inventory.items = () => [];
    f.bot.inventory.findInventoryItem = (name) => f.bot.inventory.slots.find((item) => item?.name === name) ?? null;
    const dirtItem = minecraftData(f.bot.version).itemsByName.dirt;
    f.bot.registry.itemsByName.dirt = dirtItem;
    f.bot.registry.items[dirtItem.id] = dirtItem;
    const slotWrites = [];
    const placementEvents = [];
    f.bot.creative = {
        setInventorySlot(slot, item) {
            slotWrites.push({ slot, name: item?.name ?? null });
            f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
            setTimeout(() => {
                placementEvents.push(`ack:${slot}:${item?.name ?? 'empty'}`);
                f.bot.inventory.emit(`updateSlot:${slot}`, slot);
            }, 5);
            return Promise.resolve();
        },
    };
    const equip = f.bot.equip;
    f.bot.equip = (item) => {
        placementEvents.push(`equip:${item?.slot}:${item?.name}`);
        return equip(item);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(f.counts().placements, 5, 'all five consecutive cells are placed');
    assert.deepEqual(slotWrites.filter(({ name }) => name === 'stone'), [{ slot: 36, name: 'stone' }],
        'the occupied authored range is safely reused in its first slot');
    assert.ok(slotWrites.some(({ slot, name }) => slot === 44 && name === 'dirt'),
        'temporary scaffold dirt is isolated in slot 44');
    assert.ok(placementEvents.indexOf('ack:36:stone') >= 0 &&
        placementEvents.indexOf('ack:36:stone') < placementEvents.indexOf('equip:36:stone'),
    'the synthesized authored item is equipped only after its slot acknowledgment');
    assert.ok(placementEvents.includes('ack:44:dirt'), 'the isolated temporary dirt slot is acknowledged before use');
    assert.ok(originals.every((stack, slot) => f.bot.inventory.slots[slot] === stack),
        'all pre-existing stacks are restored by identity after successful placement');
});

test('creative multi-block stair builds reserve registry materials without carried inventory', async (t) => {
    for (const initialStairs of [0, 1]) {
        await t.test(`${initialStairs} carried stair items`, async (subtest) => {
            const terrain = new Map([['0,63,0', 'stone'], ['0,62,0', 'stone']]);
            const equippedItems = [];
            const creativeEvents = [];
            const f = await productionBuildFixture(subtest, terrain, {
                dimensionHeight: 320,
                botPosition: { x: 2.5, y: 64, z: 0.5 },
                schematicState: 'jungle_stairs',
                schematicWidth: 25,
                allowTemporaryRemoval: true,
                onEquip: ({ bot }) => { equippedItems.push(bot.equippedName); creativeEvents.push(`equip:${bot.equippedName}`); },
                onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
            });
            f.bot.game.gameMode = 'creative';
            useVersion(f.bot.version);
            const stairsItem = minecraftData(f.bot.version).itemsByName.jungle_stairs;
            const dirtItem = minecraftData(f.bot.version).itemsByName.dirt;
            f.bot.registry.itemsByName.jungle_stairs = stairsItem;
            f.bot.registry.items[stairsItem.id] = stairsItem;
            f.bot.registry.itemsByName.dirt = dirtItem;
            f.bot.registry.items[dirtItem.id] = dirtItem;
            f.bot.inventory.slots = Array(45).fill(null);
            if (initialStairs) f.bot.inventory.slots[36] = { type: stairsItem.id, id: stairsItem.id,
                name: 'jungle_stairs', count: initialStairs, slot: 36 };
            f.bot.inventory.items = () => f.bot.inventory.slots.slice(36, 45).filter(Boolean)
                .map((item) => ({ ...item, type: item.type ?? item.id, count: item.count ?? 1 }));
            f.bot.inventory.findInventoryItem = (name) => f.bot.inventory.slots.find((item) => item?.name === name) ?? null;
            const creativeSlotWrites = [];
            f.bot.creative.setInventorySlot = (slot, item) => {
                creativeSlotWrites.push({ slot, name: item?.name ?? null });
                f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
                setTimeout(() => {
                    creativeEvents.push(`slot-update:${slot}`);
                    f.bot.inventory.emit(`updateSlot:${slot}`, slot);
                }, 5);
                return Promise.resolve();
            };
            f.bot.creative.clearSlot = (slot) => { f.bot.inventory.slots[slot] = null; return Promise.resolve(); };

            const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                pack: 'pack', name: 'house', x: 0, y: 64, z: 0, elevation: 95,
            }));

            assert.match(result, /completed/);
            assert.ok(typeof f.bot.creative.setInventorySlot === 'function', 'creative item synthesis is available');
            assert.equal(f.counts().placements >= 25, true, 'all 25 schematic cells are placed');
            for (let x = 0; x < 25; x++) {
                assert.equal(f.world.get(`${x},159,0`), 'jungle_stairs', `jungle stair ${x + 1} is placed`);
            }
            const record = (await f.memory.read()).record;
            assert.ok(record.temporaryBlocks.length > 64,
                'the ground-to-build chain exceeds one ordinary synthesized stack');
            assert.ok(record.temporaryBlocks.every(({ status }) => status === 'removed'),
                'all access blocks are cleaned after the multi-block build');
            assert.ok(creativeSlotWrites.some(({ slot, name }) => slot === 44 && name === 'dirt'),
                'creative access synthesizes dirt in the temporary slot even when a non-full schematic block is carried');
            const dirtUpdate = creativeEvents.indexOf('slot-update:44');
            assert.ok(dirtUpdate >= 0 && dirtUpdate < creativeEvents.indexOf('equip:dirt'),
                'dirt is equipped only after the server slot update');
            assert.ok(equippedItems.includes('dirt'), 'temporary scaffold placement equips the full dirt block');
            assert.equal(equippedItems.filter((name) => name === 'dirt').length, record.temporaryBlocks.length,
                'every journaled scaffold placement uses dirt rather than the carried stair item');
            assert.ok(equippedItems.includes('jungle_stairs'), 'schematic placement still equips the authored stair item');
        });
    }
});

test('creative builds at a direct elevated origin with elevation zero find and clean a ground anchor shaft', async (t) => {
    const terrain = new Map([['39,146,18', 'stone'], ['39,145,18', 'stone'], ['41,146,18', 'stone']]);
    const f = await productionBuildFixture(t, terrain, {
        dimensionHeight: 320,
        botPosition: { x: 41.5, y: 147, z: 18.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    f.bot.inventory.items = () => [{ type: f.bot.registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 39, y: 159, z: 18, elevation: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(f.bot.modes?.isOn?.('cheat') ?? false, false, 'the direct elevated build does not require cheat permissions');
    const record = (await f.memory.read()).record;
    assert.ok(record.temporaryBlocks.length >= 13 && record.temporaryBlocks.length <= 128,
        'the operation journals a bounded access chain from the ground to the direct elevated origin');
    const first = record.temporaryBlocks[0].position;
    assert.equal(Math.abs(first.x - 39) + Math.abs(first.y - 146) + Math.abs(first.z - 18), 1,
        'the first temporary anchor attaches directly to the y=146 ground');
    assert.ok(record.temporaryBlocks.at(-1).position.y >= 158 && record.temporaryBlocks.at(-1).position.y <= 159,
        'the final support anchor reaches an adjacent cell at the direct elevated schematic height');
    assert.ok(record.temporaryBlocks.every(({ status }, index, entries) => status === 'removed' &&
        (index === 0 || Math.abs(entries[index - 1].position.x - entries[index].position.x) +
            Math.abs(entries[index - 1].position.y - entries[index].position.y) +
            Math.abs(entries[index - 1].position.z - entries[index].position.z) === 1)),
    'the connected anchor chain is cleaned from top to bottom after placement');
    assert.equal(f.world.get('39,159,18'), 'stone', 'the direct elevated schematic cell is placed');
    assert.equal(f.world.get('39,146,18'), 'stone', 'the anchor ground remains intact');
    assert.equal(f.world.get('39,145,18'), 'stone', 'the anchor support remains intact');
});

test('creative elevated builds anchor onto an oxidized copper grate platform within the search budget', async (t) => {
    const platform = new Map();
    for (let x = -2; x <= 2; x++) {
        for (let z = -2; z <= 2; z++) {
            platform.set(`${x},146,${z}`, 'oxidized_copper_grate');
            platform.set(`${x},145,${z}`, 'stone');
        }
    }
    platform.set('0,124,0', 'stone');
    platform.set('0,123,0', 'stone');
    const f = await productionBuildFixture(t, platform, {
        dimensionHeight: 320,
        botPosition: { x: 2.5, y: 147, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    const dirtItem = minecraftData(f.bot.version).itemsByName.dirt;
    f.bot.registry.itemsByName.dirt = dirtItem;
    f.bot.registry.items[dirtItem.id] = dirtItem;
    f.bot.inventory.items = () => [{ type: f.bot.registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 159, z: 0, elevation: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(f.bot.modes?.isOn?.('cheat') ?? false, false, 'the anchor chain does not require cheat permissions');
    const record = (await f.memory.read()).record;
    assert.ok(record.temporaryBlocks.length >= 13 && record.temporaryBlocks.length <= 128,
        'the bounded journal contains a ground-to-target anchor chain');
    assert.equal(record.temporaryBlocks[0].position.y, 147, 'the chain descends to the platform at y=146');
    assert.equal(record.temporaryBlocks.at(-1).position.y, 159, 'the chain reaches the elevated target');
    assert.ok(record.temporaryBlocks.every(({ status }, index, entries) => status === 'removed' &&
        (index === 0 || Math.abs(entries[index - 1].position.x - entries[index].position.x) +
            Math.abs(entries[index - 1].position.y - entries[index].position.y) +
            Math.abs(entries[index - 1].position.z - entries[index].position.z) === 1)),
    'every connected temporary anchor is removed after placement');
    assert.ok(record.temporaryBlocks.length <= 16,
        'descending search finds the nearby platform without building a broad horizontal anchor route');
    assert.equal(f.world.get('0,159,0'), 'stone', 'the elevated schematic block is placed');
    for (let x = -2; x <= 2; x++) {
        for (let z = -2; z <= 2; z++) {
            assert.equal(f.world.get(`${x},146,${z}`), 'oxidized_copper_grate', 'the platform remains intact');
            assert.equal(f.world.get(`${x},145,${z}`), 'stone', 'the platform foundation remains intact');
        }
    }
    assert.equal(f.world.get('0,124,0'), 'stone', 'the deeper terrain remains untouched by the shorter anchor route');
    assert.equal(f.world.get('0,123,0'), 'stone', 'the deeper terrain support remains intact');
});

test('non-cheat jungle-stair placement accepts the server-defaulted facing and half state', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        schematicState: 'jungle_stairs',
    });
    useVersion(f.bot.version);
    const stairsItem = minecraftData(f.bot.version).itemsByName.jungle_stairs;
    f.bot.registry.itemsByName.jungle_stairs = stairsItem;
    f.bot.registry.items[stairsItem.id] = stairsItem;
    f.bot.inventory.findInventoryItem = (name) => name === 'jungle_stairs' ? { name } : null;
    const readBlock = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const block = readBlock(position);
        if (block.name !== 'jungle_stairs') return block;
        return { ...block, properties: { facing: 'north', half: 'bottom' },
            getProperties: () => ({ facing: 'north', half: 'bottom' }) };
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(f.world.get('0,64,0'), 'jungle_stairs', 'the correctly named block is confirmed with server-defaulted state');
    assert.equal(f.bot.modes?.isOn?.('cheat') ?? false, false, 'the placement remains on the non-cheat API path');
});

test('production placement mismatch reports sanitized selected-support and bot metadata', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    f.bot.placeBlock = (support, face) => {
        f.world.set(`${support.position.x + face.x},${support.position.y + face.y},${support.position.z + face.z}`, 'dirt');
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /Schematic build failed: Placement was not confirmed/);
    assert.match(result, /"expected":\{"name":"stone","stateId":1,"properties":\{\}\}/);
    assert.match(result, /"observed":\{"name":"dirt","stateId":5,"properties":\{\}\}/);
    assert.match(result, /"support":\{"position":\{"x":0,"y":63,"z":0\},"name":"stone"\}/);
    assert.match(result, /"face":\{"x":0,"y":1,"z":0\}/);
    assert.match(result, /"bot":\{"position":\{"x":1\.5,"y":64,"z":0\.5\},"width":0\.6,"height":1\.8/);
    assert.match(result, /"creativeMode":false,"flying":false/);
});

test('placement overlapping or within 0.2 blocks of the target AABB retreats before placing', async (t) => {
    const scenarios = [
        { name: 'near target', botPosition: { x: 1.31, y: 64, z: 0.5 } },
        { name: 'overlapping target', botPosition: { x: 0.5, y: 64, z: 0.5 } },
        { name: 'near temporary support', botPosition: { x: 1.31, y: 64, z: 0.5 }, temporary: true },
    ];
    for (const scenario of scenarios) await t.test(scenario.name, async (subtest) => {
        const target = { x: 0, y: 64, z: 0 };
        const standoff = { x: -0.51, y: 64, z: 0.5 };
        const f = await productionBuildFixture(subtest, new Map([['0,63,0', 'stone']]), {
            botPosition: scenario.botPosition,
        });
        const requests = [];
        const placeBlock = f.bot.placeBlock.bind(f.bot);
        f.bot.placeBlock = (...args) => {
            assert.deepEqual(f.bot.entity.position, standoff, 'placement occurs from a standoff beyond the 0.2-block margin');
            return placeBlock(...args);
        };

        await placeSchematicCell({ bot: f.bot, cell: { name: 'stone', properties: {} }, position: target,
            Vec3Class: MinecraftVec3, temporary: scenario.temporary, pendingTemporaryConfirmations: new Map(),
            ensureAccess: (request) => {
                requests.push({ purpose: request.purpose, forceMovement: request.forceMovement });
                if (request.purpose === 'scaffold-retreat') f.bot.entity.position = { ...standoff };
                return true;
            } });

        assert.deepEqual(requests, [
            { purpose: scenario.temporary ? 'temporary-placement' : 'schematic-placement', forceMovement: undefined },
            { purpose: 'scaffold-retreat', forceMovement: true },
        ]);
        assert.equal(f.counts().placements, 1);
        assert.equal(f.world.get('0,64,0'), 'stone');
    });
});

test('overlapping placement requests a forced retreat before placing', async (t) => {
    const target = { x: 0, y: 64, z: 0 };
    const standoff = { x: -0.5, y: 64, z: 0.5 };
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]), {
        botPosition: { x: 0.5, y: 64, z: 0.5 },
    });
    const requests = [];
    const events = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot.placeBlock = (...args) => {
        events.push('place');
        assert.deepEqual(f.bot.entity.position, standoff, 'placement occurs from the safe standoff');
        return placeBlock(...args);
    };

    await placeSchematicCell({ bot: f.bot, cell: { name: 'stone', properties: {} }, position: target,
        Vec3Class: MinecraftVec3, ensureAccess: (request) => {
            requests.push({ purpose: request.purpose, forceMovement: request.forceMovement });
            if (request.purpose === 'scaffold-retreat') {
                assert.equal(request.forceMovement, true);
                assert.deepEqual(request.position, target);
                assert.equal(f.counts().placements, 0, 'no placement occurs before retreat');
                assert.deepEqual(f.bot.entity.position, { x: 0.5, y: 64, z: 0.5 });
                events.push('retreat');
                f.bot.entity.position = { ...standoff };
            }
            return true;
        } });

    assert.deepEqual(requests, [
        { purpose: 'schematic-placement', forceMovement: undefined },
        { purpose: 'scaffold-retreat', forceMovement: true },
    ]);
    assert.deepEqual(events, ['retreat', 'place']);
    assert.equal(f.counts().placements, 1);
    assert.equal(f.world.get('0,64,0'), 'stone');
});

test('non-cheat placement retreats and retries once after a Mineflayer blockUpdate timeout', async (t) => {
    const flights = [];
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        botPosition: { x: 2.5, y: 64, z: 0.5 },
        onFly: ({ bot, position }) => {
            flights.push({ x: position.x, y: position.y, z: position.z });
            bot.entity.position = { x: position.x, y: position.y, z: position.z };
        },
    });
    f.bot.entity.isFlying = true;
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    let attempts = 0;
    f.bot.placeBlock = (...args) => {
        attempts++;
        if (attempts === 1) throw new Error('Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms');
        return placeBlock(...args);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(attempts, 2, 'only the timed-out placement is retried');
    assert.ok(flights.length > 0, 'the bot moves to a reviewed safe standoff before retrying');
    assert.notDeepEqual(f.bot.entity.position, { x: 2.5, y: 64, z: 0.5 });
    assert.equal(f.world.get('0,64,0'), 'stone');
});

test('non-cheat placement retreats and recovers from a transient still-air refusal', async (t) => {
    const flights = [];
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        botPosition: { x: 2.5, y: 64, z: 0.5 },
        onFly: ({ bot, position }) => {
            flights.push({ x: position.x, y: position.y, z: position.z });
            bot.entity.position = { x: position.x, y: position.y, z: position.z };
        },
    });
    f.bot.entity.isFlying = true;
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    let attempts = 0;
    f.bot.placeBlock = (...args) => {
        attempts++;
        if (attempts === 1) throw new Error('Server refused to place stone at (0, 64, 0): the block is still air');
        return placeBlock(...args);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(attempts, 2, 'the transient still-air refusal is retried only once');
    assert.ok(flights.length > 0, 'the bot steps aside through the bounded access adapter before retrying');
    assert.equal(f.world.get('0,64,0'), 'stone', 'the executor confirms the retried placement');
});

test('placement retry is limited to the target blockUpdate timeout and one attempt', async (t) => {
    const targetTimeout = 'Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms';
    const cases = [
        { name: 'unrelated event timeout', error: 'Event message did not fire within timeout of 5000ms', attempts: 1, flights: 0 },
        { name: 'other block timeout', error: 'Event blockUpdate:(1, 64, 0) did not fire within timeout of 5000ms', attempts: 1, flights: 0 },
        { name: 'placement refusal', error: 'Server refused to place stone', attempts: 1, flights: 0 },
        { name: 'unrelated still-air phrase', error: 'diagnostic: the block is still air after an unrelated error', attempts: 1, flights: 0 },
        { name: 'wrong refusal target', error: 'Server refused to place stone at (1, 64, 0): the block is still air', attempts: 1, flights: 0 },
        { name: 'wrong refusal case', error: 'Server refused to place stone at (0, 64, 0): The block is still air', attempts: 1, flights: 0 },
        { name: 'extra refusal suffix', error: 'Server refused to place stone at (0, 64, 0): the block is still air again', attempts: 1, flights: 0 },
        { name: 'repeated still-air refusal', error: 'Server refused to place stone at (0, 64, 0): the block is still air', attempts: 3, flights: 2 },
        { name: 'unrelated error after refusal', errors: ['Server refused to place stone at (0, 64, 0): the block is still air',
            'diagnostic: the block is still air after an unrelated error'], attempts: 2, flights: 1 },
        { name: 'repeated target timeout', error: targetTimeout, attempts: 2, flights: 1 },
    ];
    for (const scenario of cases) {
        await t.test(scenario.name, async (subtest) => {
            let flights = 0;
            const f = await productionBuildFixture(subtest, new Map([['0,63,0', 'stone']]), {
                botPosition: { x: 2.5, y: 64, z: 0.5 },
                onFly: ({ bot, position }) => { flights++; bot.entity.position = { ...position }; },
            });
            f.bot.entity.isFlying = true;
            let attempts = 0;
            f.bot.placeBlock = () => { attempts++; throw new Error(scenario.errors?.[attempts - 1] ?? scenario.error); };
            const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
            }));
            assert.match(result, /failed/i);
            assert.equal(attempts, scenario.attempts);
            assert.equal(flights, scenario.flights);
            assert.equal(f.world.has('0,64,0'), false);
        });
    }
});

test('late temporary placement timeout accepts already-present dirt and records ownership', async (t) => {
    for (const scenario of ['matching block', 'different block', 'different event']) await t.test(scenario, async (subtest) => {
        const terrain = new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone'], ['-2,63,0', 'stone']]);
        const f = await productionBuildFixture(subtest, terrain, {
            schematicState: 'jungle_stairs[facing=east,half=top]', allowTemporaryRemoval: true,
        });
        const stairs = f.bot.registry.blocksByName.jungle_stairs;
        stairs.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
            { name: 'half', type: 'enum', values: ['top', 'bottom'] }];
        stairs.schematicStates = [{ stateId: stairs.stateId, properties: { facing: 'east', half: 'top' } }];
        useVersion(f.bot.version);
        const registry = minecraftData(f.bot.version);
        for (const name of ['dirt', 'jungle_stairs']) {
            const item = registry.itemsByName[name];
            f.bot.registry.itemsByName[name] = item;
            f.bot.registry.items[item.id] = item;
        }
        f.bot.inventory.items = () => [
            { type: registry.itemsByName.dirt.id, count: 1 },
            { type: registry.itemsByName.jungle_stairs.id, count: 1 },
        ];
        f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_stairs'].includes(name) ? { name } : null;
        const placeBlock = f.bot.placeBlock.bind(f.bot);
        let temporaryAttempts = 0;
        f.bot.placeBlock = (support, face) => {
            const result = placeBlock(support, face);
            if (f.bot.equippedName === 'dirt' && `${support.position.x + face.x},${support.position.y + face.y},${support.position.z + face.z}` !== '0,64,0') {
                temporaryAttempts++;
                const target = `${support.position.x + face.x},${support.position.y + face.y},${support.position.z + face.z}`;
                if (scenario === 'different block') f.world.set(target, 'stone');
                const eventPosition = scenario === 'different event' ? '(99, 64, 0)' :
                    `(${support.position.x + face.x}, ${support.position.y + face.y}, ${support.position.z + face.z})`;
                throw new Error(`Event blockUpdate:${eventPosition} did not fire within timeout of 5000ms`);
            }
            return result;
        };

        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
        }));

        assert.equal(temporaryAttempts, 1, 'the late temporary edit does not receive a duplicate placement retry');
        if (scenario !== 'matching block') {
            assert.match(result, /failed/i);
            assert.equal(f.world.get('-1,64,0'), scenario === 'different block' ? 'stone' : 'dirt',
                'an unconfirmed or unrelated edit is not removed');
            assert.notEqual(f.world.get('0,64,0'), 'jungle_stairs');
            return;
        }
        assert.match(result, /completed/);
        assert.equal(f.world.get('0,64,0'), 'jungle_stairs');
        const record = (await f.memory.read()).record;
        assert.ok(record.temporaryBlocks.length > 0);
        assert.ok(record.temporaryBlocks.every(({ status }) => status === 'removed'),
            'the late confirmation invokes the ownership callback needed for safe journal cleanup');
    });
});

test('placement retry revalidates target and lifecycle after retreat', async (t) => {
    for (const change of ['target', 'interruption']) {
        await t.test(change, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map([['0,63,0', 'stone']]), {
                botPosition: { x: 2.5, y: 64, z: 0.5 },
                onFly: ({ bot, position, world }) => {
                    bot.entity.position = { ...position };
                    if (change === 'target') world.set('0,64,0', 'dirt');
                    else bot.interrupt_code = true;
                },
            });
            f.bot.entity.isFlying = true;
            let attempts = 0;
            f.bot.placeBlock = () => {
                attempts++;
                throw new Error('Server did not answer the placement at (0, 64, 0): Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms');
            };
            const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
            }));
            assert.match(result, /failed|interrupt/i);
            assert.equal(attempts, 1, 'a changed target or interrupted lifecycle prevents a second placement');
            assert.ok(f.events.includes('fly'), 'the wrapped target timeout entered the retreat path');
        });
    }
});

test('body overlap does not bypass the reviewed flight corridor before placement', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        botPosition: { x: 2.5, y: 64, z: 0.5 },
        onEquip: ({ bot }) => { bot.entity.position = { x: 0.5, y: 64, z: 0.5 }; },
        onFly: ({ bot, position }) => { bot.entity.position = { ...position }; },
    });
    f.bot.entity.isFlying = true;
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));
    assert.match(result, /no collision-safe creative flight route/i);
    assert.equal(f.counts().placements, 0);
    assert.equal(f.events.includes('fly'), false);
});

test('forced placement retreat fails closed when creative flight does not move', async (t) => {
    const start = { x: 2.5, y: 64, z: 0.5 };
    const f = await productionBuildFixture(t, new Map(), { botPosition: start, onFly: () => {} });
    f.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 0, y: 64, z: 0 }, purpose: 'scaffold-retreat', forceMovement: true,
        reviewedSpatialPolicy: reviewedFlightPolicy([{ position: { x: 0, y: 64, z: 0 }, name: 'stone' }]),
    }), /did not establish safe reach/);
    assert.ok(f.events.includes('fly'));
    assert.deepEqual(f.bot.entity.position, start);
});

test('non-cheat east-facing jungle fence gate holds east yaw through generic placement', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        schematicState: 'jungle_fence_gate[facing=east,open=false]',
    });
    const gate = f.bot.registry.blocksByName.jungle_fence_gate;
    gate.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
        { name: 'open', type: 'bool' }];
    gate.schematicStates = [{ stateId: gate.stateId, properties: { facing: 'east', open: 'false' } }];
    useVersion(f.bot.version);
    const gateItem = minecraftData(f.bot.version).itemsByName.jungle_fence_gate;
    f.bot.registry.itemsByName.jungle_fence_gate = gateItem;
    f.bot.registry.items[gateItem.id] = gateItem;
    f.bot.inventory.findInventoryItem = (name) => name === 'jungle_fence_gate' ? { name } : null;
    const events = [];
    f.bot.look = (yaw, pitch, force) => { events.push({ type: 'look', yaw, pitch, force }); return Promise.resolve(); };
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot._genericPlace = (reference, face, options) => {
        events.push({ type: 'genericPlace', reference: reference.name, face: { x: face.x, y: face.y, z: face.z }, options });
        return placeBlock(reference, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.equal(f.world.get('0,64,0'), 'jungle_fence_gate');
    assert.equal(events[0].type, 'look');
    assert.equal(events[0].yaw, -Math.PI / 2, 'east-facing gates use the requested east yaw');
    assert.deepEqual(events[1].options, { forceLook: 'ignore' },
        'generic placement ignores Mineflayer look changes after the explicit aim');
});

test('non-cheat top jungle stairs use horizontal upper-half placement and all cardinal server facings', async (t) => {
    const yawCases = [
        { facing: 'north', yaw: Math.PI }, { facing: 'east', yaw: Math.PI / 2 },
        { facing: 'south', yaw: 0 }, { facing: 'west', yaw: -Math.PI / 2 },
    ];
    const facingByYaw = new Map(yawCases.map(({ facing, yaw }) => [yaw, facing]));
    for (const { facing, yaw } of yawCases) {
        await t.test(facing, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map([
                ['-1,64,0', 'stone'], ['0,63,0', 'stone'], ['0,65,0', 'stone'],
            ]), { schematicState: `jungle_stairs[facing=${facing},half=top]` });
            const stairs = f.bot.registry.blocksByName.jungle_stairs;
            stairs.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
                { name: 'half', type: 'enum', values: ['top', 'bottom'] }];
            stairs.schematicStates = [{ stateId: stairs.stateId, properties: { facing, half: 'top' } }];
            useVersion(f.bot.version);
            const stairsItem = minecraftData(f.bot.version).itemsByName.jungle_stairs;
            f.bot.registry.itemsByName.jungle_stairs = stairsItem;
            f.bot.registry.items[stairsItem.id] = stairsItem;
            f.bot.inventory.findInventoryItem = (name) => name === 'jungle_stairs' ? { name } : null;
            let currentYaw;
            const events = [];
            f.bot.look = (value, pitch, force) => {
                currentYaw = value;
                events.push({ type: 'look', yaw: value, pitch, force });
                return Promise.resolve();
            };
            const readBlock = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                const block = readBlock(position);
                if (position.x !== 0 || position.y !== 64 || position.z !== 0 || block.name !== 'jungle_stairs') {
                    return block;
                }
                const properties = { facing: facingByYaw.get(currentYaw), half: 'top' };
                return { ...block, properties, getProperties: () => properties };
            };
            const placeBlock = f.bot.placeBlock.bind(f.bot);
            f.bot._genericPlace = (reference, face, options) => {
                events.push({ type: 'genericPlace', reference: { ...reference.position },
                    face: { x: face.x, y: face.y, z: face.z }, options });
                return placeBlock(reference, face);
            };

            const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
            }));

            assert.match(result, /completed/);
            assert.equal(events[0].yaw, yaw, `${facing}-facing stairs use their family-specific look yaw`);
            assert.equal(events[1].type, 'genericPlace');
            assert.deepEqual(events[1].reference, { x: -1, y: 64, z: 0 });
            assert.deepEqual(events[1].face, { x: 1, y: 0, z: 0 });
            assert.deepEqual({ ...events[1].options.cursorPos }, { x: 0.5, y: 0.85, z: 0.5 });
            assert.deepEqual({ ...events[1].options.delta }, { x: 0.5, y: 0.85, z: 0.5 });
            assert.equal(events[1].options.forceLook, 'ignore');
            const observed = f.bot.blockAt({ x: 0, y: 64, z: 0 }).getProperties();
            assert.deepEqual(observed, { facing, half: 'top' }, 'fresh server state matches the transformed cardinal target');
        });
    }
});

test('non-cheat east-facing top jungle stairs prefer a horizontal support with an upper cursor over floor support', async (t) => {
    const f = await productionBuildFixture(t, new Map([['-1,64,0', 'stone'], ['0,63,0', 'stone']]), {
        schematicState: 'jungle_stairs[facing=east,half=top]',
    });
    const stairs = f.bot.registry.blocksByName.jungle_stairs;
    stairs.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
        { name: 'half', type: 'enum', values: ['top', 'bottom'] }];
    stairs.schematicStates = [{ stateId: stairs.stateId, properties: { facing: 'east', half: 'top' } }];
    useVersion(f.bot.version);
    const stairsItem = minecraftData(f.bot.version).itemsByName.jungle_stairs;
    f.bot.registry.itemsByName.jungle_stairs = stairsItem;
    f.bot.registry.items[stairsItem.id] = stairsItem;
    f.bot.inventory.findInventoryItem = (name) => name === 'jungle_stairs' ? { name } : null;
    const events = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot._genericPlace = (reference, face, options) => {
        events.push({ reference: { ...reference.position }, face: { x: face.x, y: face.y, z: face.z }, options });
        return placeBlock(reference, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(events[0].reference, { x: -1, y: 64, z: 0 });
    assert.deepEqual(events[0].face, { x: 1, y: 0, z: 0 });
    assert.deepEqual({ ...events[0].options.cursorPos }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.deepEqual({ ...events[0].options.delta }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.ok(events[0].options.cursorPos.y > 0.5, 'horizontal top-half placement aims at the upper part of the support face');
    assert.equal(events[0].options.forceLook, 'ignore');
    assert.equal(f.world.get('0,64,0'), 'jungle_stairs');
});

test('first-layer top stairs journal a temporary horizontal dirt support when only floor support is available', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone'], ['-2,63,0', 'stone']]), {
        schematicState: 'jungle_stairs[facing=east,half=top]', allowTemporaryRemoval: true,
    });
    const stairs = f.bot.registry.blocksByName.jungle_stairs;
    stairs.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
        { name: 'half', type: 'enum', values: ['top', 'bottom'] }];
    stairs.schematicStates = [{ stateId: stairs.stateId, properties: { facing: 'east', half: 'top' } }];
    useVersion(f.bot.version);
    const registry = minecraftData(f.bot.version);
    for (const name of ['dirt', 'jungle_stairs']) {
        const item = registry.itemsByName[name];
        f.bot.registry.itemsByName[name] = item;
        f.bot.registry.items[item.id] = item;
    }
    f.bot.inventory.items = () => [
        { type: registry.itemsByName.dirt.id, count: 1 },
        { type: registry.itemsByName.jungle_stairs.id, count: 1 },
    ];
    f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_stairs'].includes(name) ? { name } : null;
    const placements = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot.placeBlock = (reference, face) => {
        placements.push({ name: f.bot.equippedName, position: { ...reference.position },
            face: { x: face.x, y: face.y, z: face.z } });
        return placeBlock(reference, face);
    };
    f.bot._genericPlace = (reference, face, options) => {
        placements.push({ name: f.bot.equippedName, position: { ...reference.position },
            face: { x: face.x, y: face.y, z: face.z }, options });
        return placeBlock(reference, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(placements.map(({ name, position, face }) => ({ name, position, face })), [
        { name: 'dirt', position: { x: -1, y: 63, z: 0 }, face: { x: 0, y: 1, z: 0 } },
        { name: 'jungle_stairs', position: { x: -1, y: 64, z: 0 }, face: { x: 1, y: 0, z: 0 } },
    ]);
    assert.deepEqual({ ...placements[1].options.cursorPos }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.deepEqual({ ...placements[1].options.delta }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.deepEqual(f.events.slice(-3), ['place', 'place', 'dig']);
    assert.equal(f.world.get('-1,64,0'), 'air', 'the temporary side support is removed after stair placement');
    assert.equal(f.world.get('0,64,0'), 'jungle_stairs');
});

test('translated search places adjacent authored cells once and cleans only its owned side support', async (t) => {
    const createFixture = async () => {
        const world = new Map([
            ['0,64,0', 'water'],
            ['1,64,0', 'chest'],
            ...[-2, -1, 0, 1].map((x) => [`${x},63,-1`, 'stone']),
        ]);
        const f = await productionBuildFixture(t, world, { allowTemporaryRemoval: true });
        const asset = path.join(f.root, 'pack', 'house', '1.21.6.schem');
        await fs.writeFile(asset, minimalSpongeCells(['jungle_stairs[facing=east,half=top]', 'short_grass']));

        const stairs = f.bot.registry.blocksByName.jungle_stairs;
        stairs.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
            { name: 'half', type: 'enum', values: ['top', 'bottom'] }];
        stairs.schematicStates = [{ stateId: stairs.stateId, properties: { facing: 'east', half: 'top' } }];
        useVersion(f.bot.version);
        const registry = minecraftData(f.bot.version);
        for (const name of ['dirt', 'jungle_stairs', 'short_grass']) {
            const item = registry.itemsByName[name];
            f.bot.registry.itemsByName[name] = item;
            f.bot.registry.items[item.id] = item;
        }
        f.bot.inventory.items = () => ['dirt', 'jungle_stairs', 'short_grass'].map((name) => ({
            type: registry.itemsByName[name].id, count: 1,
        }));
        f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_stairs', 'short_grass'].includes(name)
            ? { name } : null;

        const placements = [];
        const basePlaceBlock = f.bot.placeBlock.bind(f.bot);
        const recordPlacement = (reference, face) => {
            placements.push({ name: f.bot.equippedName,
                target: { x: reference.position.x + face.x, y: reference.position.y + face.y,
                    z: reference.position.z + face.z } });
            return basePlaceBlock(reference, face);
        };
        f.bot.placeBlock = recordPlacement;
        f.bot._genericPlace = (reference, face) => recordPlacement(reference, face);
        return { ...f, placements };
    };
    const request = () => buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        x: 0, y: 64, z: 0, search: true, radius: 1, strategy: 'all' });

    const f = await createFixture();
    const result = await executeCommand(f.agent, request());
    assert.match(result, /completed .* at 0,64,-1/);
    assert.deepEqual(f.placements, [
        { name: 'short_grass', target: { x: 1, y: 64, z: -1 } },
        { name: 'dirt', target: { x: -1, y: 64, z: -1 } },
        { name: 'jungle_stairs', target: { x: 0, y: 64, z: -1 } },
    ]);
    assert.equal(f.world.get('0,64,-1'), 'jungle_stairs');
    assert.equal(f.world.get('1,64,-1'), 'short_grass', 'the adjacent authored cell retains its own palette name');
    assert.equal(f.world.get('-1,64,-1'), 'air', 'only the owned temporary side support is removed');
    assert.deepEqual(f.events.filter((event) => ['place', 'dig'].includes(event)),
        ['place', 'place', 'place', 'dig'], 'the owned support is placed and removed after both authored cells');
    assert.equal(f.world.get('0,64,0'), 'water', 'the hazardous liquid that rejects the requested origin remains protected');
    assert.equal(f.world.get('1,64,0'), 'chest', 'the external block that rejects the requested origin remains protected');
    assert.equal(f.world.has('0,64,-2'), false, 'the executor does not apply the selected search translation twice');
});

test('isolated top-half slabs use and remove a journaled temporary horizontal support', async (t) => {
    const f = await productionBuildFixture(t, new Map([
        ['0,63,0', 'stone'], ['-1,63,0', 'stone'], ['-2,63,0', 'stone'],
    ]), { schematicState: 'jungle_slab[type=top]', allowTemporaryRemoval: true });
    const slab = f.bot.registry.blocksByName.jungle_slab;
    slab.states = [{ name: 'type', type: 'enum', values: ['bottom', 'top', 'double'] }];
    slab.schematicStates = [{ stateId: slab.stateId, properties: { type: 'top' } }];
    useVersion(f.bot.version);
    const registry = minecraftData(f.bot.version);
    for (const name of ['dirt', 'jungle_slab']) {
        const item = registry.itemsByName[name];
        f.bot.registry.itemsByName[name] = item;
        f.bot.registry.items[item.id] = item;
    }
    f.bot.inventory.items = () => [
        { type: registry.itemsByName.dirt.id, count: 1 },
        { type: registry.itemsByName.jungle_slab.id, count: 1 },
    ];
    f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_slab'].includes(name) ? { name } : null;
    const placements = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot.placeBlock = (reference, face) => {
        placements.push({ name: f.bot.equippedName, position: { ...reference.position },
            face: { x: face.x, y: face.y, z: face.z } });
        return placeBlock(reference, face);
    };
    f.bot._genericPlace = (reference, face, options) => {
        placements.push({ name: f.bot.equippedName, position: { ...reference.position },
            face: { x: face.x, y: face.y, z: face.z }, options });
        return placeBlock(reference, face);
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(placements.map(({ name, position, face }) => ({ name, position, face })), [
        { name: 'dirt', position: { x: -1, y: 63, z: 0 }, face: { x: 0, y: 1, z: 0 } },
        { name: 'jungle_slab', position: { x: -1, y: 64, z: 0 }, face: { x: 1, y: 0, z: 0 } },
    ]);
    assert.deepEqual({ ...placements[1].options.cursorPos }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.deepEqual({ ...placements[1].options.delta }, { x: 0.5, y: 0.85, z: 0.5 });
    assert.deepEqual(f.events.slice(-3), ['place', 'place', 'dig']);
    assert.equal(f.world.get('-1,64,0'), 'air', 'the owned temporary support is removed after slab placement');
    assert.equal(f.world.get('0,64,0'), 'jungle_slab');
});

test('temporary slab support waits for settled target confirmation and remains journaled when confirmation is absent', async (t) => {
    const makeFixture = async (subtest, confirmTarget, traverseAfterRemoval = false) => {
        const f = await productionBuildFixture(subtest, new Map([
            ['0,63,0', 'stone'], ['-1,63,0', 'stone'], ['-2,63,0', 'stone'],
            ...(traverseAfterRemoval ? [['1,63,0', 'stone']] : []),
        ]), { schematicState: 'jungle_slab[type=top]',
            ...(traverseAfterRemoval ? { botPosition: { x: -2.5, y: 64, z: 0.5 },
                schematicCells: ['jungle_slab[type=top]', 'jungle_slab[type=top]'],
                onFly: async ({ bot, position, world }) => {
                    assert.equal(world.get('-1,64,0') ?? 'air', 'air',
                        'the next-cell access starts only after the former support is clear');
                    assert.equal((await f.memory.read()).record.temporaryBlocks[0].status, 'removed',
                        'the removal is confirmed and journaled before the next access');
                    f.events.push('access-clear-support');
                    bot.entity.position = { ...position };
                } } : {}), allowTemporaryRemoval: true });
        if (traverseAfterRemoval) f.bot.entity.isFlying = true;
        const slab = f.bot.registry.blocksByName.jungle_slab;
        slab.states = [{ name: 'type', type: 'enum', values: ['bottom', 'top', 'double'] }];
        slab.schematicStates = [{ stateId: slab.stateId, properties: { type: 'top' } }];
        useVersion(f.bot.version);
        const registry = minecraftData(f.bot.version);
        for (const name of ['dirt', 'jungle_slab']) {
            const item = registry.itemsByName[name];
            f.bot.registry.itemsByName[name] = item;
            f.bot.registry.items[item.id] = item;
        }
        f.bot.inventory.items = () => [
            { type: registry.itemsByName.dirt.id, count: 1 },
            { type: registry.itemsByName.jungle_slab.id, count: traverseAfterRemoval ? 2 : 1 },
        ];
        f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_slab'].includes(name) ? { name } : null;
        const placeBlock = f.bot.placeBlock.bind(f.bot);
        f.bot.placeBlock = (reference, face) => {
            if (f.bot.equippedName !== 'jungle_slab') return placeBlock(reference, face);
            const position = { x: reference.position.x + face.x, y: reference.position.y + face.y,
                z: reference.position.z + face.z };
            f.events.push('place-target');
            if (confirmTarget) setTimeout(() => {
                f.world.set(`${position.x},${position.y},${position.z}`, 'jungle_slab');
                f.events.push('target-confirmed');
            }, 15);
            return Promise.resolve();
        };
        f.bot._genericPlace = (reference, face) => f.bot.placeBlock(reference, face);
        const dig = f.bot.dig.bind(f.bot);
        f.bot.dig = (block) => {
            assert.equal(f.world.get('0,64,0'), 'jungle_slab', 'support removal waits for the authored target state');
            const result = dig(block);
            if (traverseAfterRemoval) f.bot.entity.position = { x: -5.5, y: 64, z: 0.5 };
            return result;
        };
        return f;
    };

    await t.test('delayed block update', async (subtest) => {
        const f = await makeFixture(subtest, true, true);
        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
        }));

        assert.match(result, /completed/);
        assert.ok(f.events.indexOf('target-confirmed') < f.events.indexOf('dig'),
            'the target update arrives before the support is dug');
        assert.ok(f.events.indexOf('dig') < f.events.indexOf('access-clear-support'),
            'support cleanup finishes before the next schematic cell requests access');
        assert.ok(f.events.indexOf('access-clear-support') < f.events.lastIndexOf('place-target'),
            'the next target is placed after the new access');
        assert.equal(f.counts().digs, 1, 'the support is removed exactly once');
        assert.equal(f.world.get('1,64,0'), 'jungle_slab', 'the next authored cell completes after safe access');
        assert.equal(f.world.get('-1,64,0'), 'air', 'the owned support is eventually removed');
        assert.equal((await f.memory.read()).record.temporaryBlocks[0].status, 'removed');
    });

    await t.test('target remains air', async (subtest) => {
        const f = await makeFixture(subtest, false);
        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
        }));

        assert.doesNotMatch(result, /completed/);
        assert.equal(f.counts().digs, 0, 'an unconfirmed target never authorizes support removal');
        assert.equal(f.world.get('0,64,0') ?? 'air', 'air');
        assert.equal(f.world.get('-1,64,0'), 'dirt', 'the unresolved support remains available for recovery');
        const saved = (await f.memory.read()).record;
        assert.equal(saved.temporaryBlocks[0].status, 'confirmed_placed', 'the recovery journal retains the support obligation');
    });
});

test('single temporary slab support retreats before removal and stays intact when retreat is unsafe', async (t) => {
    for (const scenario of ['safe', 'stalled', 'attached', 'entity', 'blockEntity', '_blockEntity', 'nbt', 'registryBlockEntity',
        'registryBlockEntityType', 'waterlogged']) {
        await t.test(scenario, async (t2) => {
            let hazardActive = false;
            let attachedReads = 0;
            const f = await productionBuildFixture(t2, new Map([
                ['0,63,0', 'stone'], ['-1,63,0', 'stone'], ['-2,63,0', 'stone'],
            ]), { schematicState: 'jungle_slab[type=top]', allowTemporaryRemoval: true,
                botPosition: { x: -2.5, y: 65, z: 0.5 },
                onFly: ({ bot, position, world }) => {
                    if (scenario === 'stalled') return;
                    bot.entity.position = { ...position };
                    if (world.get('-1,64,0') === 'dirt') hazardActive = true;
                } });
            const blockAt = f.bot.blockAt.bind(f.bot);
            f.bot.blockAt = (position) => {
                const block = blockAt(position);
                if (!hazardActive || position.x !== -1 || position.y !== 64 || position.z !== 0) return block;
                if (scenario === 'attached') {
                    block.attached = true;
                    attachedReads++;
                }
                if (['entity', 'blockEntity', '_blockEntity', 'nbt'].includes(scenario)) block[scenario] = { unsafe: true };
                if (scenario === 'waterlogged') block.getProperties = () => ({ waterlogged: true });
                return block;
            };
            if (scenario.startsWith('registry')) {
                const field = scenario === 'registryBlockEntity' ? 'blockEntity' : 'blockEntityType';
                Object.defineProperty(f.bot.registry.blocksByName.dirt, field, { get: () => hazardActive ? 'container' : null });
            }
            const slab = f.bot.registry.blocksByName.jungle_slab;
            slab.states = [{ name: 'type', type: 'enum', values: ['bottom', 'top', 'double'] }];
            slab.schematicStates = [{ stateId: slab.stateId, properties: { type: 'top' } }];
            useVersion(f.bot.version);
            const registry = minecraftData(f.bot.version);
            for (const name of ['dirt', 'jungle_slab']) {
                const item = registry.itemsByName[name];
                f.bot.registry.itemsByName[name] = item;
                f.bot.registry.items[item.id] = item;
            }
            f.bot.inventory.items = () => [
                { type: registry.itemsByName.dirt.id, count: 1 },
                { type: registry.itemsByName.jungle_slab.id, count: 1 },
            ];
            f.bot.inventory.findInventoryItem = (name) => ['dirt', 'jungle_slab'].includes(name) ? { name } : null;
            f.bot.game.gameMode = 'creative';
            f.bot.entity.isFlying = true;
            const placeBlock = f.bot.placeBlock.bind(f.bot);
            f.bot.placeBlock = (reference, face) => {
                const wasSupport = f.bot.equippedName === 'dirt';
                placeBlock(reference, face);
                if (wasSupport) f.bot.entity.position = { x: -0.5, y: 65, z: 0.5 };
            };
            f.bot._genericPlace = (reference, face) => placeBlock(reference, face);

            const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
            }));

            if (scenario === 'safe') {
                assert.match(result, /completed/);
                assert.ok(f.events.indexOf('fly') > f.events.indexOf('place'), 'bounded scaffold retreat steps away before cleanup');
                assert.equal(f.events.at(-1), 'dig');
                assert.equal(f.world.get('-1,64,0'), 'air');
            } else {
                assert.doesNotMatch(result, /completed/);
                if (scenario !== 'stalled') assert.ok(hazardActive, 'the hazard appears after retreat');
                if (scenario === 'attached') {
                    assert.ok(f.events.indexOf('fly') > f.events.indexOf('place'), 'retreat precedes the attached snapshot');
                    assert.ok(attachedReads > 0, 'cleanup reads the attached support after retreat');
                }
                assert.equal(f.counts().digs, 0, 'cleanup fails closed before digging the hazardous or occupied support');
                assert.equal(f.world.get('-1,64,0'), 'dirt', 'the journaled support remains in place');
            }
            assert.equal(f.world.get('0,64,0'), 'jungle_slab');
        });
    }
});

test('temporary removal adapter rechecks protection after asynchronous validation', async (t) => {
    for (const cheat of [false, true]) {
        for (const hazard of ['attached', 'entity', 'blockEntity', '_blockEntity', 'nbt', 'registryBlockEntity',
            'registryBlockEntityType', 'waterlogged']) {
            await t.test(`${cheat ? 'cheat' : 'dig'} ${hazard}`, async (t2) => {
                const position = { x: 0, y: 64, z: 0 };
                const f = await productionBuildFixture(t2, new Map([['0,64,0', 'dirt']]), {
                    botPosition: { x: 1.5, y: 64, z: 0.5 }, allowTemporaryRemoval: true,
                });
                let hazardActive = false;
                let chatCalls = 0;
                f.bot.modes = { isOn: () => cheat };
                f.bot.chat = () => { chatCalls++; };
                const blockAt = f.bot.blockAt.bind(f.bot);
                f.bot.blockAt = (point) => {
                    const block = blockAt(point);
                    if (hazardActive && point.x === 0 && point.y === 64 && point.z === 0) {
                        if (hazard === 'attached') block.attached = true;
                        if (['entity', 'blockEntity', '_blockEntity', 'nbt'].includes(hazard)) block[hazard] = { unsafe: true };
                        if (hazard === 'waterlogged') block.getProperties = () => ({ waterlogged: true });
                    }
                    return block;
                };
                if (hazard.startsWith('registry')) {
                    const field = hazard === 'registryBlockEntity' ? 'blockEntity' : 'blockEntityType';
                    Object.defineProperty(f.bot.registry.blocksByName.dirt, field, { get: () => hazardActive ? 'container' : null });
                }
                await assert.rejects(removeTemporarySchematicBlock({ bot: f.bot, position, expectedState: 'dirt',
                    Vec3Class: class { constructor(x, y, z) { Object.assign(this, { x, y, z }); } },
                    validateLifecycle: () => {}, validateBeforeDig: () => { hazardActive = true; } }),
                hazard === 'waterlogged' ? /temporary block changed/ : /protected temporary block/);
                assert.equal(f.counts().digs, 0);
                assert.equal(chatCalls, 0);
                assert.equal(f.world.get('0,64,0'), 'dirt');
            });
        }
    }
});

test('non-cheat open jungle trapdoor activates once after placement', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        schematicState: 'jungle_trapdoor[facing=east,half=bottom,open=true]',
    });
    const trapdoor = f.bot.registry.blocksByName.jungle_trapdoor;
    trapdoor.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
        { name: 'half', type: 'enum', values: ['top', 'bottom'] }, { name: 'open', type: 'bool' }];
    trapdoor.schematicStates = [{ stateId: trapdoor.stateId,
        properties: { facing: 'east', half: 'bottom', open: 'true' } }];
    useVersion(f.bot.version);
    const trapdoorItem = minecraftData(f.bot.version).itemsByName.jungle_trapdoor;
    f.bot.registry.itemsByName.jungle_trapdoor = trapdoorItem;
    f.bot.registry.items[trapdoorItem.id] = trapdoorItem;
    f.bot.inventory.findInventoryItem = (name) => name === 'jungle_trapdoor' ? { name } : null;
    let opened = false;
    const readBlock = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const block = readBlock(position);
        if (block.name !== 'jungle_trapdoor') return block;
        return { ...block, _properties: { open: opened }, properties: { facing: 'east', half: 'bottom', open: opened },
            getProperties: () => ({ facing: 'east', half: 'bottom', open: opened }) };
    };
    const events = [];
    f.bot.look = (yaw) => { events.push({ type: 'look', yaw }); return Promise.resolve(); };
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot._genericPlace = (reference, face, options) => {
        events.push({ type: 'place', options });
        return placeBlock(reference, face);
    };
    f.bot.activateBlock = (actual) => {
        assert.equal(actual.name, 'jungle_trapdoor');
        events.push({ type: 'activate' });
        opened = true;
        return Promise.resolve();
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(events.filter(({ type }) => type === 'place' || type === 'activate').map(({ type }) => type),
        ['place', 'activate'], 'an authored-open trapdoor is activated once after its placement');
    assert.equal(opened, true);
    assert.equal(f.world.get('0,64,0'), 'jungle_trapdoor');
});

for (const [description, state] of [
    ['public properties without internal properties', { properties: { open: true } }],
    ['public properties conflicting with internal and getter state',
        { _properties: { open: false }, properties: { open: true }, getProperties: () => ({ open: false }) }],
    ['getter without internal properties', { properties: { open: false }, getProperties: () => ({ open: true }) }],
    ['getter conflicting with internal state', { _properties: { open: false }, getProperties: () => ({ open: 'true' }) }],
    ['internal properties', { _properties: { open: true }, properties: { open: false }, getProperties: () => ({ open: false }) }],
]) {
    test(`non-cheat authored-open trapdoor does not activate when already open via ${description}`, async (t) => {
        const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
            schematicState: 'jungle_trapdoor[facing=east,half=bottom,open=true]',
        });
        const trapdoor = f.bot.registry.blocksByName.jungle_trapdoor;
        trapdoor.states = [{ name: 'facing', type: 'enum', values: ['north', 'east', 'south', 'west'] },
            { name: 'half', type: 'enum', values: ['top', 'bottom'] }, { name: 'open', type: 'bool' }];
        trapdoor.schematicStates = [{ stateId: trapdoor.stateId,
            properties: { facing: 'east', half: 'bottom', open: 'true' } }];
        useVersion(f.bot.version);
        const trapdoorItem = minecraftData(f.bot.version).itemsByName.jungle_trapdoor;
        f.bot.registry.itemsByName.jungle_trapdoor = trapdoorItem;
        f.bot.registry.items[trapdoorItem.id] = trapdoorItem;
        f.bot.inventory.findInventoryItem = (name) => name === 'jungle_trapdoor' ? { name } : null;
        const readBlock = f.bot.blockAt.bind(f.bot);
        f.bot.blockAt = (position) => {
            const block = readBlock(position);
            if (block.name !== 'jungle_trapdoor') return block;
            return { ...block, ...state };
        };
        const events = [];
        f.bot.look = () => Promise.resolve();
        const placeBlock = f.bot.placeBlock.bind(f.bot);
        f.bot._genericPlace = (reference, face) => {
            events.push('place');
            return placeBlock(reference, face);
        };
        f.bot.activateBlock = () => { events.push('activate'); return Promise.resolve(); };

        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
        }));

        assert.match(result, /completed/);
        assert.deepEqual(events, ['place'], 'an already-open trapdoor must not be toggled closed');
        assert.equal(f.world.get('0,64,0'), 'jungle_trapdoor');
    });
}

test('creative anchor chain flies to a safe standoff before stepping into the hovering bot cell', async (t) => {
    const world = groundedColumn(37, 16, 149);
    const flights = [];
    const placed = [];
    const f = await productionBuildFixture(t, world, {
        dimensionHeight: 320,
        botPosition: { x: 40.5, y: 151, z: 16.5 },
        onFly: ({ bot, position }) => {
            flights.push({ x: position.x, y: position.y, z: position.z });
            bot.entity.position = { x: position.x, y: position.y, z: position.z };
        },
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, version: { ...registry.version, dataVersion: 1234 },
        dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: 320 } } };
    f.bot.game = { dimension: 'overworld', gameMode: 'creative', minY: 0, height: 320 };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 128 }];
    const target = { x: 37, y: 159, z: 16 };
    const policy = { bounds: { min: { x: 33, y: 145, z: 12 }, maxExclusive: { x: 43, y: 164, z: 21 } },
        footprint: [{ name: 'stone', stateId: registry.blocksByName.stone.defaultState, properties: {}, position: target }] };
    const access = createSchematicReachAccessAdapter({ bot: f.bot });

    assert.equal(await access({ position: target, purpose: 'placement-reference', reviewedSpatialPolicy: policy,
        temporaryBlockLimit: 128, placeTemporaryBlock: ({ position, validateGroundSupport }) => {
            validateGroundSupport();
            if (placed.length === 0) f.bot.entity.position = { x: 37.5, y: 151, z: 16.5 };
            if (position.x === 37 && position.y === 151 && position.z === 16) {
                assert.ok(flights.length > 0, 'creative flight moves the bot before placing the occupied cell');
                const feet = f.bot.entity.position;
                assert.equal(Math.floor(feet.x) === 37 && Math.floor(feet.z) === 16 &&
                    (Math.floor(feet.y) === 151 || Math.floor(feet.y + 1) === 151), false,
                'the bot body no longer overlaps the next anchor step');
            }
            placed.push({ ...position });
            f.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        } }), true);
    assert.ok(placed.some((position) => `${position.x},${position.y},${position.z}` === '37,151,16'));
    assert.ok(flights.length > 0);
});

test('cocoa facing north prefers the south jungle-log side support over vertical support', async (t) => {
    const f = await productionBuildFixture(t, new Map([
        ['0,63,0', 'stone'], ['0,64,1', 'jungle_log'],
    ]), { schematicState: 'cocoa[facing=north,age=0]' });
    useVersion(f.bot.version);
    const cocoa = f.bot.registry.blocksByName.cocoa;
    cocoa.states = minecraftData(f.bot.version).blocksByName.cocoa.states;
    cocoa.schematicStates = [{ stateId: cocoa.stateId, properties: { facing: 'north', age: '0' } }];
    const blockAt = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        const block = blockAt(position);
        if (block.name !== 'cocoa') return block;
        return { ...block, properties: { facing: 'north', age: '0' },
            getProperties: () => ({ facing: 'north', age: '0' }) };
    };
    const cocoaBeans = minecraftData(f.bot.version).itemsByName.cocoa_beans;
    f.bot.registry.itemsByName.cocoa_beans = cocoaBeans;
    f.bot.registry.items[cocoaBeans.id] = cocoaBeans;
    const references = [];
    const placeBlock = f.bot.placeBlock.bind(f.bot);
    f.bot.placeBlock = (support, face) => {
        references.push({ name: support.name, face: { x: face.x, y: face.y, z: face.z } });
        const itemName = f.bot.equippedName;
        if (itemName === 'cocoa_beans') f.bot.equippedName = 'cocoa';
        try { return placeBlock(support, face); } finally { f.bot.equippedName = itemName; }
    };

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));

    assert.match(result, /completed/);
    assert.deepEqual(references[0], { name: 'jungle_log', face: { x: 0, y: 0, z: -1 } });
    assert.equal(f.world.get('0,64,0'), 'cocoa');
});

test('creative high-elevation anchor chains branch from a confirmed schematic support within the 128-block journal budget', async (t) => {
    const world = new Map([['0,64,0', 'stone']]);
    for (let y = 65; y <= 156; y++) world.set(`0,${y},0`, 'water');
    const f = await productionBuildFixture(t, world, {
        dimensionHeight: 320,
        botPosition: { x: 0.5, y: 65, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, dimensionsByName: { overworld: { name: 'overworld', minY: -64, height: 384 } } };
    f.bot.game = { dimension: 'overworld', gameMode: 'creative', minY: -64, height: 384 };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 128 }];
    const target = { x: 0, y: 159, z: 0 };
    const policy = { bounds: { min: { x: -1, y: 63, z: 0 }, maxExclusive: { x: 1, y: 161, z: 1 } },
        footprint: [{ name: 'stone', stateId: registry.blocksByName.stone.defaultState, properties: {},
            position: { x: 0, y: 64, z: 0 } },
        { name: 'stone', stateId: registry.blocksByName.stone.defaultState, properties: {}, position: target }] };
    const chain = [];
    const access = createSchematicReachAccessAdapter({ bot: f.bot });
    assert.equal(await access({ position: target, purpose: 'placement-reference', reviewedSpatialPolicy: policy,
        temporaryBlockLimit: 128, placeTemporaryBlock: ({ position, validateGroundSupport }) => {
            validateGroundSupport();
            chain.push({ ...position });
            f.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        } }), true);
    assert.ok(chain.length > 16 && chain.length <= 128,
        'the anchor chain uses more than the previous cap without exceeding the operation budget');
    assert.equal(chain[0].x, target.x - 1, 'the lowest temporary anchor branches from the confirmed schematic support');
    assert.equal(chain[0].y, 64, 'the first anchor attaches at the confirmed y=64 schematic block');
    assert.ok(chain.slice(0, -2).every(({ x, y, z }, index) =>
        x === target.x - 1 && z === target.z && y === 64 + index),
    'the chain rises from the confirmed lower schematic support');
    assert.deepEqual(chain.at(-2), { x: target.x, y: target.y - 2, z: target.z },
        'the chain steps horizontally onto the column directly below the target');
    assert.deepEqual(chain.at(-1), { x: target.x, y: target.y - 1, z: target.z },
        'the top anchor occupies the cell directly below the y=159 target');
    assert.equal(chain.at(-1).y, target.y - 1, 'the final anchor is placed directly below, not overlapping, the schematic target');
});

test('creative build at y=159 journals and cleans a long anchor chain from verified terrain above minY', async (t) => {
    const terrain = new Map([['0,64,0', 'stone'], ['0,63,0', 'stone'], ['0,65,0', 'poppy']]);
    const f = await productionBuildFixture(t, terrain, {
        dimensionHeight: 320,
        botPosition: { x: 2.5, y: 65, z: 0.5 },
        inventoryItems: [{ name: 'stone', count: 128, type: 1 }],
        allowTemporaryRemoval: true,
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, version: { ...registry.version, dataVersion: 1234 },
        dimensionsByName: { overworld: { name: 'overworld', minY: -64, height: 384 } } };
    f.bot.game = { dimension: 'overworld', gameMode: 'creative', minY: -64, height: 384 };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 128 }];

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0, elevation: 95,
    }));
    assert.match(result, /completed/);
    const record = (await f.memory.read()).record;
    assert.equal(record.schemaVersion, 2);
    assert.ok(record.temporaryBlocks.length >= 95 && record.temporaryBlocks.length <= 128,
        'the v2 journal records a bounded anchor chain from verified terrain to the elevated target');
    assert.ok(record.temporaryBlocks.length <= 128);
    assert.ok(record.temporaryBlocks.every(({ position, status }, index, entries) => status === 'removed' &&
        (index === 0 || Math.abs(entries[index - 1].position.x - position.x) +
            Math.abs(entries[index - 1].position.y - position.y) +
            Math.abs(entries[index - 1].position.z - position.z) === 1)),
    'all journaled anchor cells form a connected chain and are removed after completion');
    assert.equal(Math.min(...record.temporaryBlocks.map(({ position }) => position.y)), 64,
        'the chain descends to the verified terrain surface');
    assert.ok(Math.max(...record.temporaryBlocks.map(({ position }) => position.y)) >= 158,
        'the chain reaches a cell adjacent to the elevated target');
    assert.equal(f.world.get('0,159,0'), 'stone', 'the final schematic cell remains placed');
    assert.equal(f.world.get('0,64,0'), 'stone', 'the terrain surface that seeds the anchor remains unchanged');
    assert.equal(f.world.get('0,63,0'), 'stone', 'the support surface does not need to extend to minY');
    assert.equal(f.counts().placements, record.temporaryBlocks.length + 1,
        'every temporary anchor and the final schematic cell are placed');
    assert.equal(f.counts().digs, record.temporaryBlocks.length, 'every temporary anchor is cleaned after the build');
});

test('creative flight timeout and cancellation stop and drain movement before access returns', async (t) => {
    for (const interruption of ['timeout', 'cancellation']) {
        await t.test(interruption, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map(), { onFly: () => {} });
            f.bot.entity.isFlying = true;
            let stopRequested = false;
            let flightSettled = false;
            let stopCalls = 0;
            f.bot.creative.flyTo = async (destination) => {
                // Model Mineflayer's incremental flight loop, which keeps reading its target
                // until drained rather than cancelling merely because the caller stops awaiting.
                while (Math.hypot(destination.x - f.bot.entity.position.x,
                    destination.y - f.bot.entity.position.y, destination.z - f.bot.entity.position.z) > 0.5) {
                    await new Promise((resolve) => setTimeout(resolve, 5));
                    const current = f.bot.entity.position;
                    const delta = { x: destination.x - current.x, y: destination.y - current.y, z: destination.z - current.z };
                    const distance = Math.hypot(delta.x, delta.y, delta.z);
                    if (distance > 0) f.bot.entity.position = { x: current.x + delta.x / distance * Math.min(0.5, distance),
                        y: current.y + delta.y / distance * Math.min(0.5, distance),
                        z: current.z + delta.z / distance * Math.min(0.5, distance) };
                }
                f.bot.entity.position = { x: destination.x, y: destination.y, z: destination.z };
                flightSettled = true;
            };
            f.bot.creative.stopFlying = () => { stopCalls++; stopRequested = true; };
            const target = { position: { x: 0, y: 100, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy(),
                timeoutMs: interruption === 'timeout' ? 20 : 2_000 };
            const pendingAccess = createSchematicReachAccessAdapter({ bot: f.bot })(target);
            if (interruption === 'cancellation') {
                setTimeout(() => { f.bot.interrupt_code = true; }, 20);
            }
            await assert.rejects(pendingAccess, interruption === 'timeout'
                ? /creative flight access timed out/ : /lifecycle or world changed/);
            assert.equal(stopCalls, 1, 'interrupted creative flight must request a physical stop');
            assert.equal(stopRequested, true);
            assert.equal(flightSettled, true, 'the adapter must drain flight before returning to operation cleanup');
            const stoppedPosition = { ...f.bot.entity.position };
            await new Promise((resolve) => setTimeout(resolve, 20));
            assert.deepEqual(f.bot.entity.position, stoppedPosition, 'no late movement may escape adapter cleanup');
        });
    }
});

test('creative flight rejects obstructed body/head corridors and permits clear bounded routes', async (t) => {
    const policy = reviewedFlightPolicy([{ position: { x: 0, y: 80, z: 0 }, name: 'stone' }], {
        min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 2, y: 83, z: 2 },
    });
    const wall = new Map();
    for (let x = -2; x <= 1; x++) {
        for (let z = -2; z <= 1; z++) wall.set(`${x},70,${z}`, 'stone');
    }
    const obstructed = await productionBuildFixture(t, wall, { onFly: ({ bot, position }) => {
        bot.entity.position = { x: position.x, y: position.y, z: position.z };
    } });
    obstructed.bot.entity.isFlying = true;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: obstructed.bot })({
        position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy: policy,
    }), /no collision-safe creative flight route/);
    assert.equal(obstructed.events.includes('fly'), false, 'the bot must not start a route crossing a wall');

    const clear = await productionBuildFixture(t, new Map(), { onFly: ({ bot, position }) => {
        bot.entity.position = { x: position.x, y: position.y, z: position.z };
    } });
    clear.bot.entity.isFlying = true;
    assert.equal(await createSchematicReachAccessAdapter({ bot: clear.bot })({
        position: { x: 0, y: 80, z: 0 }, reviewedSpatialPolicy: policy,
    }), true, 'a clear corridor inside the reviewed bounds establishes access');
    assert.equal(clear.events.filter((event) => event === 'fly').length, 1);
});

test('creative flight A* yields and caches reads while finding a multi-turn detour beyond 512 expansions', async (t) => {
    const overhang = new Map();
    for (let x = 2; x <= 110; x++) {
        for (let y = 64; y <= 67; y++) {
            for (let z = 0; z <= 110; z++) overhang.set(`${x},${y},${z}`, 'stone');
        }
    }
    const flights = [];
    let expansions = 0;
    let searching = false;
    let yieldedAtExpansion = null;
    let seedBlockReads = null;
    const searchBlockReads = new Map();
    const f = await productionBuildFixture(t, overhang, { botPosition: { x: 0.5, y: 64, z: 0.5 },
        onFly: ({ bot, position }) => {
            searching = false;
            flights.push({ x: position.x, y: position.y, z: position.z });
            bot.entity.position = { x: position.x, y: position.y, z: position.z };
        } });
    f.bot.entity.isFlying = true;
    const blockAt = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        // The first search read checks a seed's air cell, after the uncached route probes.
        if (!searching && expansions === 0 && new Error().stack?.includes('safeAccessAirCell')) searching = true;
        if (searching) {
            const key = `${position.x},${position.y},${position.z}`;
            searchBlockReads.set(key, (searchBlockReads.get(key) ?? 0) + 1);
        }
        return blockAt(position);
    };

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot, onFlightSearchExpansion: (count) => {
        expansions = count;
        if (count === 1) seedBlockReads = new Map(searchBlockReads);
        if (count === 512) setImmediate(() => { yieldedAtExpansion = expansions; });
    } })({
        position: { x: 120, y: 64, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy([], {
            min: { x: 0, y: 64, z: 0 }, maxExclusive: { x: 123, y: 68, z: 115 },
        }),
    }), true, 'the adapter establishes reach using a collision-safe route inside reviewed bounds');
    assert.ok(flights.length >= 4, JSON.stringify({ flights, expansions, yieldedAtExpansion }));
    assert.ok(flights.some(({ z }) => z > 110), 'the route passes around the far edge of the tall obstacle');
    assert.ok(flights.some(({ x }) => x > 1.5), 'the route translates across the obstructed tier');
    assert.ok(flights.every(({ x, y, z }) => x >= 0 && x < 123 && y >= 64 && y < 68 && z >= 0 && z < 115),
        'every flight waypoint remains inside the reviewed envelope');
    assert.ok(expansions >= 512, `the detour exercises ${expansions} A* node expansions`);
    assert.equal(yieldedAtExpansion, 512, 'the event loop runs while the A* search is suspended at expansion 512');
    assert.equal(seedBlockReads?.get('1,64,0'), 1, 'the first seed body cell is counted before expansion');
    assert.equal(seedBlockReads?.get('1,65,0'), 1, 'the first seed head cell is counted before expansion');
    assert.ok(searchBlockReads.size > seedBlockReads.size, 'reads after frontier seeding are also counted');
    assert.ok([...searchBlockReads.values()].every((count) => count === 1),
        'each searched block coordinate is read at most once during the A* search');
});

test('creative flight checks fractional standing height for ceiling collisions', async (t) => {
    const ceiling = new Map([['0,66,0', 'stone']]);
    const f = await productionBuildFixture(t, ceiling, { botPosition: { x: 0.5, y: 64.25, z: 0.5 },
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; } });
    f.bot.entity.isFlying = true;

    await assert.rejects(createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 8, y: 65, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy(),
    }), /no collision-safe creative flight route/);
    assert.equal(f.events.includes('fly'), false, 'fractional body overlap with the ceiling must refuse before flight');
});

test('production creative access skips a diagonal swept-volume graze for another clear standoff', async (t) => {
    const world = new Map([
        ['2,64,4', 'stone'],
        // Obstruct the original (7.5,64,8.5) route while leaving other bounded air standoffs available.
        ['5,64,8', 'stone'], ['6,64,7', 'stone'], ['6,64,9', 'stone'], ['6,65,8', 'stone'],
    ]);
    let flownPosition = null;
    const f = await productionBuildFixture(t, world, { botPosition: { x: 0.513, y: 64, z: 0.517 },
        onFly: ({ bot, position }) => {
            flownPosition = { x: position.x, y: position.y, z: position.z };
            bot.entity.position = { ...flownPosition };
        } });
    f.bot.entity.isFlying = true;

    assert.equal(await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 6, y: 64, z: 8 }, reviewedSpatialPolicy: reviewedFlightPolicy([], {
            min: { x: 0, y: 64, z: 0 }, maxExclusive: { x: 9, y: 67, z: 10 },
        }),
    }), true);
    assert.notDeepEqual(flownPosition, { x: 7.5, y: 64, z: 8.5 }, 'the unsafe original standoff is skipped');
    assert.equal(f.events.includes('fly'), true, 'an alternate collision-safe standoff remains usable');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 }, 'a refused route must not dig or place');
});

test('creative flight refuses route segments that cross into the reviewed envelope', async (t) => {
    const f = await productionBuildFixture(t, new Map(), { botPosition: { x: -0.5, y: 64, z: 0.5 },
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; } });
    f.bot.entity.isFlying = true;

    await assert.rejects(createSchematicReachAccessAdapter({ bot: f.bot })({
        position: { x: 5, y: 80, z: 0 }, reviewedSpatialPolicy: reviewedFlightPolicy([], {
            min: { x: 0, y: 0, z: -8 }, maxExclusive: { x: 9, y: 128, z: 9 },
        }),
    }), /no collision-safe creative flight route/);
    assert.equal(f.events.includes('fly'), false, 'a route beginning outside reviewed bounds must not be flown');
});

test('creative and active-flight command builds require solid placement support while preserving material checks', async (t) => {
    for (const capability of ['creative', 'flight']) {
        await t.test(capability, async (subtest) => {
            const f = await productionBuildFixture(subtest, new Map([['0,63,0', 'stone']]));
            if (capability === 'creative') {
                useVersion(f.bot.version);
                f.bot.game.gameMode = 'creative';
                const dirtItem = minecraftData(f.bot.version).itemsByName.dirt;
                f.bot.registry.itemsByName.dirt = dirtItem;
                f.bot.registry.items[dirtItem.id] = dirtItem;
                f.bot.inventory.findInventoryItem = () => null;
                let assignedSlot = null;
                f.bot.inventory.slots = Array(45).fill(null);
                f.bot.inventory.findInventoryItem = (name) => f.bot.inventory.slots.find((item) => item?.name === name) ?? null;
                const assignedSlots = [];
                f.bot.creative = { setInventorySlot(slot, item) {
                    assignedSlot = slot;
                    assignedSlots.push({ slot, name: item?.name ?? null });
                    f.bot.inventory.slots[slot] = item ? Object.assign(item, { slot }) : null;
                    setTimeout(() => f.bot.inventory.emit(`updateSlot:${slot}`, slot), 5);
                    return Promise.resolve();
                } };
                const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                    pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
                }));
                assert.match(result, /completed .* at 0,64,0/);
                assert.ok(assignedSlots.some(({ slot, name }) => slot === 36 && name === 'stone'),
                    'authored creative placement uses the required authored slot');
                assert.ok(assignedSlots.some(({ slot, name }) => slot === 44 && name === 'dirt'),
                    'temporary scaffold material uses its isolated slot');
            } else {
                f.bot.entity.isFlying = true;
                const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
                    pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
                }));
                assert.match(result, /completed .* at 0,64,0/);
            }
            assert.equal(f.world.get('0,64,0'), 'stone');
            assert.deepEqual(f.counts(), { placements: 1, digs: 0 });
        });
    }
});

test('creative builds journal a ground-connected anchor chain and refuse empty void without air references', async (t) => {
    const anchored = await productionBuildFixture(t, groundedColumn(-1, 0), {
        inventoryItems: [{ name: 'stone', count: 2, type: 1 }],
        allowTemporaryRemoval: true,
    });
    anchored.bot.game.gameMode = 'creative';
    const placed = await executeCommand(anchored.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));
    assert.match(placed, /completed/);
    assert.equal(anchored.world.get('-1,64,0'), 'air', 'the ground-connected temporary anchor is removed during cleanup');
    assert.equal(anchored.world.get('0,64,0'), 'stone');
    assert.deepEqual(anchored.counts(), { placements: 2, digs: 1 }, 'the journaled anchor is removed after final placement');

    const voided = await productionBuildFixture(t, new Map(), {
        inventoryItems: [{ name: 'stone', count: 2, type: 1 }],
    });
    voided.bot.game.gameMode = 'creative';
    const refused = await executeCommand(voided.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));
    assert.match(refused, /ground-connected anchor|authorized cheat behavior/i);
    assert.deepEqual(voided.counts(), { placements: 0, digs: 0 }, 'void refusal emits no invalid placement packet');

    const floating = await productionBuildFixture(t, new Map([['-1,63,0', 'stone']]), {
        inventoryItems: [{ name: 'stone', count: 2, type: 1 }],
    });
    floating.bot.game.gameMode = 'creative';
    const floatingResult = await executeCommand(floating.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));
    assert.match(floatingResult, /ground-connected anchor|authorized cheat behavior/i);
    assert.deepEqual(floating.counts(), { placements: 0, digs: 0 }, 'a floating solid cannot seed an anchor chain');
});

test('survival access builds bounded ground-connected scaffolding and steps only on confirmed supports', async (t) => {
    const connected = groundedColumn(-2, 0);
    connected.set('-1,63,0', 'stone');
    const f = await productionBuildFixture(t, connected, {
        botPosition: { x: 1.5, y: 64, z: 1.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 20 }];
    const policy = { bounds: { min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 2, y: 73, z: 2 } },
        footprint: [{ name: 'stone', position: { x: 0, y: 71, z: 0 } }] };
    const events = [];
    let targetAttempts = 0;
    f.bot.pathfinder = {
        movements: null, goal: null,
        setMovements(value) { this.movements = value; }, setGoal(value) { this.goal = value; },
        goto(goal) {
            if (goal.y === 71 && targetAttempts++ === 0) throw new Error('no grounded route');
            const floorKey = `${goal.x},${goal.y - 1},${goal.z}`;
            assert.equal(f.world.get(floorKey), 'stone', 'each scaffold step targets a confirmed support');
            events.push(`step:${floorKey}`);
            f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
            return Promise.resolve();
        },
    };
    const access = createSchematicReachAccessAdapter({ bot: f.bot });
    let placedScaffold = 0;
    await access({ position: { x: 0, y: 71, z: 0 }, reviewedSpatialPolicy: policy, temporaryBlockLimit: 8,
        placeTemporaryBlock: ({ position }) => {
            assert.notEqual(`${position.x},${position.y},${position.z}`, '0,71,0', 'scaffolding cannot occupy the final cell');
            events.push(`place:${position.y}`);
            placedScaffold++;
            f.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        } });
    const placements = events.filter((event) => event.startsWith('place:'));
    const steps = events.filter((event) => event.startsWith('step:'));
    assert.ok(placements.length >= 3 && placements.length <= 8, 'bounded scaffold reaches the high target through the ground anchor');
    assert.equal(placedScaffold, placements.length);
    assert.equal(steps.length, 1 + Math.floor((placements.length - 1) / 2),
        'the bot steps onto confirmed base/riser supports, not newly placed unconfirmed cells');
    assert.equal(f.bot.pathfinder.movements, null, 'temporary movement constraints do not persist');

    const exhausted = await productionBuildFixture(t, groundedColumn(-1, 0), {
        botPosition: { x: 1.5, y: 64, z: 1.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
    });
    exhausted.bot.registry = { ...registry, dimensionsByName: exhausted.bot.registry.dimensionsByName };
    exhausted.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 20 }];
    exhausted.bot.pathfinder = { setMovements() {}, setGoal() {}, goto(goal) {
        if (goal.y === 71) return Promise.reject(new Error('no grounded route'));
        exhausted.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
        return Promise.resolve();
    } };
    let exhaustionPlacements = 0;
    await assert.rejects(createSchematicReachAccessAdapter({ bot: exhausted.bot })({
        position: { x: 0, y: 71, z: 0 }, reviewedSpatialPolicy: policy, temporaryBlockLimit: 1,
        placeTemporaryBlock: ({ position }) => {
            exhaustionPlacements++;
            exhausted.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        },
    }), /exhausted its bounded temporary-block budget/);
    assert.equal(exhaustionPlacements, 1, 'budget exhaustion stops before creating an unreserved second step');
});

test('survival buildChain routes around an unplaced authored excluded cell', async (t) => {
    const f = await productionBuildFixture(t, groundedColumn(-1, 0), {
        botPosition: { x: 1.5, y: 64, z: 1.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 20 }];
    const target = { x: 0, y: 71, z: 0 };
    const authored = { x: 0, y: 67, z: 0 };
    const key = ({ x, y, z }) => `${x},${y},${z}`;
    const policy = {
        bounds: { min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 3, y: 74, z: 3 } },
        footprint: [{ name: 'stone', position: target }],
        excludedPositions: new Set([key(authored), key(target), key({ x: 0, y: 63, z: 0 })]),
    };
    let rejectedDirectPath = false;
    f.bot.pathfinder = {
        setMovements() {}, setGoal() {},
        goto(goal) {
            if (goal.y === target.y && !rejectedDirectPath) {
                rejectedDirectPath = true;
                throw new Error('direct route is unavailable');
            }
            const floorKey = `${goal.x},${goal.y - 1},${goal.z}`;
            assert.equal(f.world.get(floorKey), 'stone', 'buildChain pathfinding follows confirmed footing');
            f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
            return Promise.resolve();
        },
    };
    const placements = [];
    await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: target, reviewedSpatialPolicy: policy, temporaryBlockLimit: 20,
        placeTemporaryBlock: ({ position }) => {
            assert.notDeepEqual(position, authored,
                'the executor placement adapter never receives the unplaced authored final-position collision');
            placements.push({ ...position });
            f.world.set(key(position), 'stone');
            return Promise.resolve();
        },
    });
    assert.equal(rejectedDirectPath, true, 'the blocked direct path exercises buildChain');
    assert.ok(placements.length > 0, 'the access planner builds a bounded alternate scaffold route');
    assert.equal(placements.some((position) => key(position) === key(authored)), false,
        'the route goes around the authored final position');
});

test('scaffold traversal steps onto authored cells and reuses confirmed temporary supports', async (t) => {
    const world = groundedColumn(-1, 0);
    world.set('0,63,0', 'stone');
    world.set('1,64,0', 'stone');
    world.set('3,64,0', 'stone');
    const f = await productionBuildFixture(t, world, {
        botPosition: { x: 0.5, y: 64, z: 0.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName };
    const authored = { x: 1, y: 64, z: 0 };
    const trackedTemporary = { x: 3, y: 64, z: 0 };
    const target = { x: 10, y: 64, z: 0 };
    const policy = {
        bounds: { min: { x: -2, y: 63, z: 0 }, maxExclusive: { x: 11, y: 68, z: 1 } },
        groundBounds: { min: { x: -2, y: 63, z: 0 }, maxExclusive: { x: 11, y: 66, z: 1 } },
        footprint: [{ name: 'stone', stateId: f.bot.blockAt(authored).stateId, position: authored },
            { name: 'stone', stateId: f.bot.blockAt(authored).stateId, position: target }],
        journaledTemporaryBlocks: [{ position: trackedTemporary, expectedState: 'minecraft:stone' }],
    };
    const goals = [];
    let rejectInitialTarget = true;
    f.bot.pathfinder = {
        setMovements() {}, setGoal() {},
        goto(goal) {
            if (rejectInitialTarget && goal.x === target.x && goal.y === target.y) {
                rejectInitialTarget = false;
                throw new Error('the authored route has no direct path');
            }
            assert.equal(f.world.get(`${goal.x},${goal.y - 1},${goal.z}`), 'stone',
                'each route traversal ends on an existing solid support');
            goals.push({ x: goal.x, y: goal.y, z: goal.z });
            f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
            return Promise.resolve();
        },
    };
    const placements = [];
    await createSchematicReachAccessAdapter({ bot: f.bot })({
        position: target, reviewedSpatialPolicy: policy, temporaryBlockLimit: 8,
        placeTemporaryBlock: ({ position, validateGroundSupport }) => {
            validateGroundSupport();
            assert.notDeepEqual(position, authored, 'temporary dirt never replaces an authored schematic cell');
            assert.notDeepEqual(position, trackedTemporary, 'confirmed temporary dirt is reused without a duplicate placement');
            placements.push({ ...position });
            f.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        },
    });

    assert.ok(goals.some(({ x, y, z }) => x === authored.x && y === authored.y + 1 && z === authored.z),
        'the route safely steps onto the authored walkable cell');
    assert.ok(goals.some(({ x, y, z }) => x === trackedTemporary.x && y === trackedTemporary.y + 1 && z === trackedTemporary.z),
        'the route reuses the tracked temporary support as a walkable step');
    assert.ok(placements.length <= 8, 'authored and already tracked supports do not consume new scaffold placements');
    assert.equal(f.world.get('1,64,0'), 'stone');
    assert.equal(f.world.get('3,64,0'), 'stone');
});

test('scaffold traversal rejects unconfirmed authored and journaled supports', async (t) => {
    for (const mismatch of ['authored state', 'journaled material']) await t.test(mismatch, async (t) => {
        const world = groundedColumn(-1, 0);
        world.set('0,63,0', 'stone');
        world.set('1,64,0', 'stone');
        world.set('3,64,0', 'stone');
        const f = await productionBuildFixture(t, world, {
            botPosition: { x: 0.5, y: 64, z: 0.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
        });
        const registry = minecraftData('1.21.6');
        f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName };
        const authored = { x: 1, y: 64, z: 0 };
        const trackedTemporary = { x: 3, y: 64, z: 0 };
        const target = { x: 10, y: 64, z: 0 };
        const stateId = f.bot.blockAt(authored).stateId;
        const policy = {
            bounds: { min: { x: -2, y: 63, z: 0 }, maxExclusive: { x: 11, y: 68, z: 1 } },
            groundBounds: { min: { x: -2, y: 63, z: 0 }, maxExclusive: { x: 11, y: 66, z: 1 } },
            footprint: [{ name: 'stone', stateId: stateId + (mismatch === 'authored state' ? 1 : 0), position: authored },
                { name: 'stone', stateId, position: target }],
            journaledTemporaryBlocks: [{ position: trackedTemporary,
                expectedState: mismatch === 'journaled material' ? 'minecraft:dirt' : 'minecraft:stone' }],
        };
        f.bot.pathfinder = { setMovements() {}, setGoal() {}, goto(goal) {
            if (goal.x === target.x && goal.y === target.y) throw new Error('direct path is unavailable');
            f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
            return Promise.resolve();
        } };
        await assert.rejects(createSchematicReachAccessAdapter({ bot: f.bot })({
            position: target, reviewedSpatialPolicy: policy, temporaryBlockLimit: 8,
            placeTemporaryBlock: ({ position, validateGroundSupport }) => {
                validateGroundSupport();
                assert.notDeepEqual(position, authored);
                assert.notDeepEqual(position, trackedTemporary);
                world.set(`${position.x},${position.y},${position.z}`, 'stone');
                return Promise.resolve();
            },
        }), /no safe reviewed horizontal or vertical scaffold path/);
        assert.equal(world.get('1,64,0'), 'stone');
        assert.equal(world.get('3,64,0'), 'stone');
    });
});

test('survival access bridges horizontally to an overhanging cell and removes the bridge in LIFO order', async (t) => {
    const f = await productionBuildFixture(t, groundedColumn(0, 0), {
        botPosition: { x: 0.5, y: 64, z: 1.5 }, inventoryItems: [{ name: 'stone', count: 20, type: 1 }],
    });
    const registry = minecraftData('1.21.6');
    f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName };
    f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 20 }];
    const target = { x: 7, y: 64, z: 0 };
    const policy = { bounds: { min: { x: 0, y: 63, z: -1 }, maxExclusive: { x: 9, y: 67, z: 2 } },
        footprint: [{ name: 'stone', position: target }] };
    const placements = [];
    const removals = [];
    f.bot.pathfinder = {
        setMovements() {}, setGoal() {},
        goto(goal) {
            if (goal.x === target.x && goal.y === target.y) throw new Error('the overhang has no grounded route');
            assert.equal(f.world.get(`${goal.x},${goal.y - 1},${goal.z}`), 'stone',
                'the bot steps only onto a confirmed bridge block');
            f.bot.entity.position = { x: goal.x + 0.5, y: goal.y, z: goal.z + 0.5 };
            return Promise.resolve();
        },
    };
    const access = createSchematicReachAccessAdapter({ bot: f.bot });
    assert.equal(await access({ position: target, reviewedSpatialPolicy: policy, temporaryBlockLimit: 8,
        placeTemporaryBlock: ({ position, validateGroundSupport }) => {
            validateGroundSupport();
            assert.notDeepEqual(position, target, 'bridge blocks never occupy the schematic target');
            placements.push({ ...position });
            f.world.set(`${position.x},${position.y},${position.z}`, 'stone');
            return Promise.resolve();
        } }), true);
    assert.ok(placements.length >= 3, 'the access route includes a horizontal bridge from grounded terrain');
    assert.ok(placements.every(({ y }) => y === 64), 'the overhang is reached with horizontal treads rather than only a vertical pillar');
    for (let index = 1; index < placements.length; index++) {
        const prior = placements[index - 1];
        const current = placements[index];
        assert.equal(Math.abs(prior.x - current.x) + Math.abs(prior.y - current.y) + Math.abs(prior.z - current.z), 1,
            'each temporary bridge block touches its previously confirmed support');
    }
    assert.ok(Math.hypot(f.bot.entity.position.x - (target.x + 0.5),
        f.bot.entity.position.y + f.bot.entity.eyeHeight - (target.y + 0.5), f.bot.entity.position.z - (target.z + 0.5)) <= 4.5,
    'the bridge leaves the target within eye-to-center reach');

    for (const position of [...placements].reverse()) {
        const key = `${position.x},${position.y},${position.z}`;
        assert.equal(f.world.get(key), 'stone', 'each journaled bridge cell is still owned before removal');
        removals.push(key);
        f.world.set(key, 'air');
    }
    assert.deepEqual(removals, placements.map(({ x, y, z }) => `${x},${y},${z}`).reverse(),
        'temporary bridge cleanup removes placements in strict LIFO order');
    assert.ok(placements.every(({ x, y, z }) => f.world.get(`${x},${y},${z}`) === 'air'),
        'all temporary bridge blocks are removed after access');
});

test('scaffold bases reject floating solids and unavailable dimension ground evidence', async (t) => {
    for (const missingDimension of [false, true]) {
        const world = missingDimension ? groundedColumn(-1, 0) : new Map([['-1,63,0', 'stone']]);
        const f = await productionBuildFixture(t, world, { botPosition: { x: 1.5, y: 64, z: 1.5 } });
        const registry = minecraftData('1.21.6');
        f.bot.registry = { ...registry, dimensionsByName: missingDimension ? {} : f.bot.registry.dimensionsByName };
        f.bot.inventory.items = () => [{ type: registry.itemsByName.stone.id, count: 20 }];
        f.bot.pathfinder = { setMovements() {}, setGoal() {}, goto() { throw new Error('no grounded route'); } };
        const policy = { bounds: { min: { x: -2, y: 63, z: -2 }, maxExclusive: { x: 2, y: 73, z: 2 } },
            footprint: [{ name: 'stone', position: { x: 0, y: 71, z: 0 } }] };
        let placements = 0;
        await assert.rejects(createSchematicReachAccessAdapter({ bot: f.bot })({
            position: { x: 0, y: 71, z: 0 }, reviewedSpatialPolicy: policy, temporaryBlockLimit: 8,
            placeTemporaryBlock: () => { placements++; },
        }), /no safe ground-connected scaffold base/);
        assert.equal(placements, 0);
    }
});

test('ground connection is rechecked immediately before a journaled anchor edit', async (t) => {
    const world = groundedColumn(-1, 0);
    const f = await productionBuildFixture(t, world, {
        inventoryItems: [{ name: 'stone', count: 2, type: 1 }],
        onEquip: () => world.set('-1,63,0', 'air'),
    });
    f.bot.game.gameMode = 'creative';
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 64, z: 0,
    }));
    assert.match(result, /changed support|ground-connected scaffold support changed or is unavailable/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
});

// Destructive execution uses an isolated world and edit log.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const key = ({ x, y, z }) => `${x},${y},${z}`;
const names = ['air', 'cave_air', 'stone', 'dirt', 'chest', 'bedrock'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
    name, stateId, boundingBox: ['air', 'cave_air'].includes(name) ? 'empty' : 'block',
}]));
const registry = { blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };

function block(name) {
    const definition = definitions[name];
    if (!definition) return null;
    return { name, stateId: definition.stateId, diggable: true, hardness: name === 'bedrock' ? -1 : 1,
        boundingBox: definition.boundingBox, getProperties: () => ({}) };
}

function fixture(cells, { initial = [], mode = 'destructive' } = {}) {
    const world = new Map(initial.map(([position, name]) => [key(position), block(name)]));
    const bot = new EventEmitter();
    bot.world = {};
    bot.game = { dimension: 'overworld' };
    bot._client = new EventEmitter();
    bot.entity = { position: { x: 10.5, y: 64, z: 10.5 } };
    bot.version = '1.21.6';
    bot.registry = registry;
    bot.health = 20;
    bot.interrupt_code = false;
    bot.pathfinder = { setGoal() {} };
    bot.stopDigging = () => {};
    const reads = [];
    bot.blockAt = (position) => {
        reads.push(key(position));
        return world.get(key(position)) ?? block('air');
    };
    world.set('10,63,10', block('stone'));
    const schematic = { version: bot.version, origin: { x: 0, y: 64, z: 0 }, size: { x: cells.length, y: 1, z: 1 },
        cells: cells.map((name, index) => ({ index, position: { x: index, y: 64, z: 0 }, name,
            stateId: definitions[name].stateId, properties: {} })) };
    const edits = [];
    const toolChecks = [];
    const common = {
        Vec3Class: Vec3, config: {}, placementOptions: { mode }, now: () => 0, yieldControl: async () => {},
        destructiveIntent: true,
        validateDigTool: ({ block: target, position }) => { toolChecks.push(key(position)); return target?.diggable === true; },
        digObstruction: ({ position }) => { edits.push(['dig', key(position)]); world.set(key(position), block('air')); },
        placeCell: ({ cell, position }) => { edits.push(['place', key(position)]); world.set(key(position), block(cell.name)); },
        cleanup: () => {},
    };
    return { bot, schematic, world, reads, edits, toolChecks, common };
}

test('extracted destructive preflight uses the scan context and stays read-only', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    const scanContext = createSchematicScanContext(f.bot, { now: () => 0, yieldControl: async () => {} });
    const candidate = await planDestructiveSchematicSite(f.bot, f.schematic,
        { Vec3Class: Vec3, scanContext });

    assert.equal(candidate.complete, true);
    assert.equal(scanContext.stats.reads, f.reads.length);
    assert.ok(f.reads.includes('0,65,0'), 'the non-blueprint top boundary must be checked');
    assert.ok(f.reads.includes('10,63,10'), 'live footing must be checked');
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.toolChecks, []);
});

test('destructive rebuild preflights and clears the complete box, including matching solids and authored air', async () => {
    const f = fixture(['dirt', 'air', 'dirt'], { initial: [
        [{ x: 0, y: 64, z: 0 }, 'dirt'],
        [{ x: 1, y: 64, z: 0 }, 'dirt'],
        [{ x: 2, y: 64, z: 0 }, 'dirt'],
        [{ x: -1, y: 64, z: 0 }, 'chest'],
    ] });
    const result = await executeSchematic(f.bot, f.schematic, f.common);
    assert.equal(result.status, 'completed');
    assert.equal(result.mode, 'destructive');
    assert.deepEqual(f.edits, [
        ['dig', '2,64,0'], ['dig', '1,64,0'], ['dig', '0,64,0'],
        ['place', '0,64,0'], ['place', '2,64,0'],
    ]);
    assert.deepEqual(f.toolChecks, ['0,64,0', '1,64,0', '2,64,0', '2,64,0', '1,64,0', '0,64,0']);
    assert.deepEqual(f.schematic.cells.map(({ name }, index) => f.world.get(`${index},64,0`).name), ['dirt', 'air', 'dirt']);
    assert.equal(f.world.get('-1,64,0').name, 'chest');
    assert.ok(f.edits.every(([, position]) => ['0,64,0', '1,64,0', '2,64,0'].includes(position)));
    assert.deepEqual(result.editSummary, { completed: 5, uncertain: 0 });
});

test('a destructive mode from settings requires consent unless destructive intent is explicitly true', async (t) => {
    for (const intent of ['omitted', false]) {
        await t.test(`destructiveIntent ${intent}`, async () => {
            const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
            let prompts = 0;
            const options = { ...f.common, config: { schematic_placement_mode: 'destructive' }, placementOptions: {},
                requestDestructiveConsent: () => { prompts++; return false; } };
            if (intent === 'omitted') delete options.destructiveIntent;
            else options.destructiveIntent = false;

            await assert.rejects(executeSchematic(f.bot, f.schematic, options), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
            assert.equal(prompts, 1);
            assert.deepEqual(f.edits, []);
        });
    }
});

test('a hazard at the last cell rejects the whole volume before consent, tools, or mutation', async () => {
    const f = fixture(['stone', 'stone'], { initial: [[{ x: 1, y: 64, z: 0 }, 'chest']] });
    let prompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, destructiveIntent: false,
        requestDestructiveConsent: () => { prompts++; return true; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(prompts, 0);
    assert.deepEqual(f.edits, []);
    assert.deepEqual(f.toolChecks, []);
});

test('missing harvest tools fail before mutation and vegetation clearing intent is not destructive consent', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true,
        validateDigTool: () => false,
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.edits, []);

    let prompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true, destructiveIntent: false,
        requestDestructiveConsent: () => { prompts++; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(prompts, 1);
    assert.deepEqual(f.edits, []);
});

test('stale target, unsafe live footing, and outside top-boundary state stop edits', async (t) => {
    await t.test('target changed after preflight', async () => {
        const f = fixture(['stone', 'stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
        let changed = false;
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('0,64,0', block('stone')); changed = true; },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.equal(changed, true);
        assert.deepEqual(f.edits, []);
    });
    await t.test('footing changed before first edit', async () => {
        const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('10,63,10', block('air')); },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.deepEqual(f.edits, []);
    });
    await t.test('occupied outside top boundary', async () => {
        const f = fixture(['stone'], { initial: [
            [{ x: 0, y: 64, z: 0 }, 'dirt'], [{ x: 0, y: 65, z: 0 }, 'stone'],
        ] });
        await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
        assert.deepEqual(f.edits, []);
    });
});

test('cancellation or world replacement during consent grants no edit authority', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, destructiveIntent: false,
        requestDestructiveConsent: () => true,
        isDestructiveConsentCurrent: () => { f.bot.world = {}; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(f.edits, []);
});

test('a dispatched edit with an unverified postcondition remains uncertain and halts reconstruction', async () => {
    const f = fixture(['stone'], { initial: [[{ x: 0, y: 64, z: 0 }, 'dirt']] });
    let handle;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        cleanup: ({ recovery }) => { handle = recovery; },
        digObstruction: () => { f.edits.push(['dig', '0,64,0']); },
    }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
    assert.deepEqual(f.edits, [['dig', '0,64,0']]);
    assert.equal(describeSchematicRecovery(handle).journal[0].outcome, 'uncertain');
    assert.equal(describeSchematicRecovery(handle).journal[0].kind, 'dig');
});
}
