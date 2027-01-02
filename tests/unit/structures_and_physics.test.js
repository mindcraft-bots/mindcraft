import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import { compileBlueprintToSchematic } from '../../src/agent/building/schematic_compiler.js';
import { detectStructurePresetKey } from '../../src/agent/building/structure_presets.js';
import {
    isInteractiveBlock,
    overlapsBotHitbox,
    selectPlacementFace,
    orderBlocksForPhysicalBuild,
} from '../../src/agent/building/schematic_builder.js';
import { useVersion } from '../../src/utils/mcdata.js';

useVersion('1.21.11');

test('detects distinct structure types and only picks watchtower when requested', () => {
    assert.equal(detectStructurePresetKey('Obsidian Titan statue'), 'statue');
    assert.equal(detectStructurePresetKey('giant fire dragon'), 'dragon');
    assert.equal(detectStructurePresetKey('Active volcanic caldera'), 'volcano');
    assert.equal(detectStructurePresetKey('Medieval castle fortress'), 'castle');
    assert.equal(detectStructurePresetKey('Greek marble temple'), 'temple');
    assert.equal(detectStructurePresetKey('Egyptian pyramid'), 'pyramid');
    assert.equal(detectStructurePresetKey('coastal lighthouse'), 'lighthouse');
    assert.equal(detectStructurePresetKey('grand nether portal'), 'portal');
    assert.equal(detectStructurePresetKey('automatic cobblestone generator farm'), 'cobblestone_generator');
    assert.equal(detectStructurePresetKey('stone watchtower'), 'watchtower');
    assert.equal(detectStructurePresetKey('abstract monument'), 'monument');
});

test('compiles real statue, dragon, volcano, castle, temple, pyramid, lighthouse, portal, and cobble gen (never watchtower)', () => {
    const cases = [
        { bp: { category: 'structure', title: 'Obsidian Titan Statue', structure_type: 'statue', style: 'obsidian' }, type: 'statue', mustHave: ['obsidian', 'crying_obsidian', 'sea_lantern'], minY: 26 },
        { bp: { category: 'structure', title: 'Shadow Dragon', structure_type: 'dragon', style: 'obsidian' }, type: 'dragon', mustHave: ['obsidian', 'magma_block', 'purple_stained_glass'], minX: 25 },
        { bp: { category: 'structure', title: 'Active Volcano', structure_type: 'volcano' }, type: 'volcano', mustHave: ['basalt', 'obsidian', 'lava', 'magma_block', 'campfire'], minX: 25 },
        { bp: { category: 'structure', title: 'Royal Castle', structure_type: 'castle' }, type: 'castle', mustHave: ['iron_bars', 'deepslate_tile_stairs', 'lantern'], minX: 21 },
        { bp: { category: 'structure', title: 'Marble Temple', structure_type: 'temple', style: 'quartz' }, type: 'temple', mustHave: ['quartz_pillar', 'smooth_quartz', 'sea_lantern'] },
        { bp: { category: 'structure', title: 'Desert Pyramid', structure_type: 'pyramid' }, type: 'pyramid', mustHave: ['sandstone', 'gold_block', 'beacon', 'chest'] },
        { bp: { category: 'structure', title: 'Coastal Lighthouse', structure_type: 'lighthouse' }, type: 'lighthouse', mustHave: ['white_concrete', 'red_concrete', 'sea_lantern', 'lightning_rod'] },
        { bp: { category: 'structure', title: 'Nether Portal Shrine', structure_type: 'portal' }, type: 'portal', mustHave: ['obsidian', 'crying_obsidian', 'nether_portal', 'soul_lantern'] },
        { bp: { category: 'structure', title: 'Cobblestone Generator', structure_type: 'cobblestone_generator' }, type: 'cobblestone_generator', mustHave: ['water', 'lava', 'cobblestone', 'obsidian', 'hopper', 'chest'] },
    ];

    for (const c of cases) {
        const sch = compileBlueprintToSchematic(c.bp);
        assert.equal(sch.meta.structure_type, c.type, `${c.bp.title} should keep type ${c.type}`);
        const bases = new Set(sch.blocks.map(b => b.block.split('[')[0]));
        for (const blk of c.mustHave) {
            assert.ok(bases.has(blk), `${c.bp.title} missing expected block ${blk}`);
        }
        if (c.minX) assert.ok(sch.size.x >= c.minX, `${c.bp.title} width ${sch.size.x} < ${c.minX}`);
        if (c.minY) assert.ok(sch.size.y >= c.minY, `${c.bp.title} height ${sch.size.y} < ${c.minY}`);
        assert.ok(sch.totalPlacedBlocks > 120, `${c.bp.title} too small (${sch.totalPlacedBlocks})`);
    }
});

test('broken LLM ops missing y1 on cylinders fall back to the MATCHING statue preset instead of watchtower', () => {
    const brokenStatue = {
        category: 'structure',
        title: 'Obsidian Titan of the Stony Shore',
        style: 'Dark Brutalist Monolith',
        structure_type: 'statue',
        ops: [
            { op: 'fill', x1: 2, y1: 0, z1: 2, x2: 22, y2: 1, z2: 22, block: 'obsidian' },
            { op: 'cylinder', cx: 8, cz: 12, radius: 2, hollow: true, block: 'obsidian' },
            { op: 'fill', x1: 5, y1: 12, z1: 9, x2: 19, y2: 14, z2: 15, block: 'obsidian' },
        ],
    };
    const sch = compileBlueprintToSchematic(brokenStatue);
    assert.equal(sch.meta.structure_type, 'statue');
    assert.ok(sch.size.y >= 26, 'should build the full titan statue, not the 11x24x11 watchtower');
    assert.ok(sch.blocks.some(b => b.block === 'sea_lantern'));
    assert.ok(sch.blocks.some(b => b.block === 'crying_obsidian'));
});

test('supports tapered_cylinder, ellipsoid, tube, and mirror_x 3D sculpting primitives', () => {
    const sch = compileBlueprintToSchematic({
        category: 'structure',
        title: 'Custom Sculpted Arch',
        ops: [
            { op: 'fill', x1: 0, y1: 0, z1: 0, x2: 24, y2: 0, z2: 12, block: 'polished_andesite' },
            { op: 'tapered_cylinder', cx: 12, cz: 6, y1: 1, y2: 8, r_bottom: 3, r_top: 1.5, block: 'stone_bricks' },
            { op: 'ellipsoid', cx: 12, cy: 10, cz: 6, y1: 8, rx: 2, ry: 2, rz: 2, block: 'gold_block' },
            { op: 'tube', x1: 9, y1: 4, z1: 6, x2: 5, y2: 10, z2: 6, radius: 1, block: 'obsidian', mirror_x: true, mirror_axis_x: 12 },
        ],
    });
    assert.equal(sch.meta.roof_type, 'custom');
    assert.ok(sch.blocks.some(b => b.block === 'gold_block'));
    assert.ok(sch.blocks.some(b => b.block === 'obsidian' && b.x <= 6));
    assert.ok(sch.blocks.some(b => b.block === 'obsidian' && b.x >= 18), 'mirror_x should create right-hand wing');
});

test('physical placement helpers enforce hitbox safety, sneaking, reach, back-face culling, and support-first order', () => {
    assert.equal(isInteractiveBlock('chest[facing=north]'), true);
    assert.equal(isInteractiveBlock('oak_door[half=lower]'), true);
    assert.equal(isInteractiveBlock('crafting_table'), true);
    assert.equal(isInteractiveBlock('stone_bricks'), false);

    assert.equal(overlapsBotHitbox(new Vec3(10.5, 64, 10.5), 10, 64, 10), true);
    assert.equal(overlapsBotHitbox(new Vec3(10.5, 64, 10.5), 12, 64, 10), false);

    const blocks = new Map([['0,63,0', { name: 'stone', position: new Vec3(0, 63, 0) }]]);
    const getBlock = (p) => blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? { name: 'air', position: p };

    // Valid visible top face within reach
    const ok = selectPlacementFace(new Vec3(0.5, 66.6, 2.0), new Vec3(0, 64, 0), getBlock);
    assert.ok(ok);
    assert.deepEqual([ok.face.x, ok.face.y, ok.face.z], [0, 1, 0]);

    // Too far away (> 4.2)
    assert.equal(selectPlacementFace(new Vec3(0.5, 66.6, 8.0), new Vec3(0, 64, 0), getBlock), null);

    // Below ground -> back-face culled against top face of y=63
    assert.equal(selectPlacementFace(new Vec3(0.5, 62.0, 2.0), new Vec3(0, 64, 0), getBlock), null);

    // Occluded by raycast hitting another block
    const blocked = selectPlacementFace(
        new Vec3(0.5, 66.6, 2.0),
        new Vec3(0, 64, 0),
        getBlock,
        () => ({ position: new Vec3(0, 65, 1) })
    );
    assert.equal(blocked, null);

    // Bottom-up BFS order
    const ordered = orderBlocksForPhysicalBuild([
        { x: 0, y: 2, z: 0, phase: 1, block: 'stone' },
        { x: 0, y: 0, z: 0, phase: 1, block: 'stone' },
        { x: 0, y: 1, z: 0, phase: 1, block: 'stone' },
        { x: 0, y: 0, z: 0, phase: 1, block: 'stone', stilt: true },
        { x: 0, y: 3, z: 0, phase: 3, block: 'lantern' },
    ]);
    assert.deepEqual(ordered.map(b => b.y), [0, 1, 2, 3]);
});
