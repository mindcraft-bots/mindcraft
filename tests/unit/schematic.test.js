import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import nbt from 'prismarine-nbt';
import { io as connectClient } from 'socket.io-client';
import {
    compileBlueprintToSchematic,
    compressPhaseToCommands,
    normalizeBlockName,
} from '../../src/agent/building/schematic_compiler.js';
import { parseAnySchematic } from '../../src/agent/building/schematic_parser.js';
import { parseCommandBlock, buildCommand } from '../../src/agent/commands/index.js';
import * as mindserver from '../../src/mindcraft/mindserver.js';
import { useVersion } from '../../src/utils/mcdata.js';

useVersion('1.21.11');

test('normalizes common LLM block aliases and preserves valid states', () => {
    assert.equal(normalizeBlockName('cobble'), 'cobblestone');
    assert.equal(normalizeBlockName('oak_plank'), 'oak_planks');
    assert.equal(normalizeBlockName('copper_stairs[facing=north]'), 'waxed_cut_copper_stairs[facing=north]');
    assert.equal(normalizeBlockName('totally_fake_block', 'stone_bricks'), 'stone_bricks');
});

test('compiles L-shape medieval gable house with door, bed, windows, roof, chimney, and furnishings', () => {
    const schematic = compileBlueprintToSchematic({
        title: 'Medieval Timber Manor',
        style: 'medieval',
        footprint: 'L_shape',
        roof_type: 'gable',
        width: 13,
        depth: 11,
        stories: 2,
        has_porch: true,
        has_chimney: true,
        has_balcony: true,
        has_garden: true,
    });

    assert.ok(schematic.totalPlacedBlocks > 250, 'should produce a substantial multi-part structure');
    const blocks = schematic.blocks.map(b => b.block);
    assert.ok(blocks.some(b => b.includes('_door') && b.includes('half=lower')));
    assert.ok(blocks.some(b => b.includes('_door') && b.includes('half=upper')));
    assert.ok(blocks.some(b => b.includes('_bed') && b.includes('part=foot')));
    assert.ok(blocks.some(b => b.includes('_bed') && b.includes('part=head')));
    assert.ok(blocks.some(b => b.includes('_stairs')));
    assert.ok(blocks.some(b => b.includes('_slab')));
    assert.ok(blocks.some(b => b.includes('glass_pane')));
    assert.ok(blocks.some(b => b.startsWith('lantern')));
    assert.ok(blocks.some(b => b.startsWith('campfire')));
    assert.ok(blocks.some(b => b === 'crafting_table'));
    assert.ok(blocks.some(b => b.startsWith('furnace')));
    assert.ok(blocks.some(b => b.startsWith('chest')));
    assert.ok(blocks.some(b => b === 'bookshelf'));
});

test('compiles stepped_modern villa and japanese pagoda styles cleanly', () => {
    const modern = compileBlueprintToSchematic({
        title: 'Modern Glass Villa',
        style: 'modern',
        footprint: 'stepped_modern',
        roof_type: 'modern_flat',
        width: 13,
        depth: 11,
        stories: 2,
    });
    assert.ok(modern.blocks.some(b => b.block === 'tinted_glass'));
    assert.ok(modern.blocks.some(b => b.block === 'sea_lantern'));

    const pagoda = compileBlueprintToSchematic({
        title: 'Zen Pagoda',
        style: 'japanese',
        footprint: 'T_shape',
        roof_type: 'pagoda',
        width: 13,
        depth: 11,
        stories: 1,
    });
    assert.ok(pagoda.blocks.some(b => b.block.includes('deepslate_brick_stairs')));
    assert.ok(pagoda.blocks.some(b => b.block.includes('deepslate_brick_slab')));
});

test('compiles irrigated crop farms, greenhouses, animal barns, and mob farms', () => {
    const cropFarm = compileBlueprintToSchematic({
        category: 'farm',
        farm_type: 'crop_farm',
        crop: 'mixed',
    });
    assert.equal(cropFarm.meta.category, 'farm');
    const cfBlocks = cropFarm.blocks.map(b => b.block);
    assert.ok(cfBlocks.some(b => b.startsWith('farmland')));
    assert.ok(cfBlocks.some(b => b === 'water'));
    assert.ok(cfBlocks.some(b => b === 'wheat'));
    assert.ok(cfBlocks.some(b => b === 'carrots'));
    assert.ok(cfBlocks.some(b => b === 'composter'));

    const greenhouse = compileBlueprintToSchematic({
        category: 'farm',
        farm_type: 'greenhouse',
        crop: 'potatoes',
    });
    assert.ok(greenhouse.blocks.some(b => b.block === 'glass'));
    assert.ok(greenhouse.blocks.some(b => b.block === 'potatoes'));
    assert.ok(greenhouse.blocks.some(b => b.block.includes('oak_door')));

    const barn = compileBlueprintToSchematic({
        category: 'farm',
        farm_type: 'animal_barn',
    });
    assert.ok(barn.blocks.some(b => b.block === 'hay_block'));
    assert.ok(barn.blocks.some(b => b.block === 'water_cauldron'));
    assert.ok(barn.blocks.some(b => b.block.includes('oak_fence_gate')));
});

test('compiles arbitrary 3D structures via geometric ops DSL and presets', () => {
    const tower = compileBlueprintToSchematic({
        category: 'structure',
        title: 'Wizard Observatory',
        ops: [
            { op: 'cylinder', cx: 6, y1: 0, y2: 10, cz: 6, radius: 4, block: 'stone_bricks', hollow: true },
            { op: 'dome', cx: 6, y1: 11, cz: 6, radius: 4, height: 4, block: 'purple_stained_glass', hollow: true },
            { op: 'spiral_stairs', cx: 6, y1: 1, y2: 9, cz: 6, radius: 2, block: 'oak_slab' },
            { op: 'set', x1: 6, y1: 15, z1: 6, block: 'sea_lantern' },
        ],
    });
    assert.equal(tower.meta.category, 'structure');
    assert.ok(tower.blocks.some(b => b.block === 'purple_stained_glass'));
    assert.ok(tower.blocks.some(b => b.block === 'sea_lantern'));
    assert.ok(tower.blocks.some(b => b.block === 'oak_slab'));

    const bridge = compileBlueprintToSchematic({
        category: 'structure',
        structure_type: 'bridge',
        title: 'River Bridge',
    });
    assert.ok(bridge.blocks.some(b => b.block === 'stone_brick_wall'));
    assert.ok(bridge.blocks.some(b => b.block === 'oak_planks'));
});

test('parses pasted JSON schematics, mcfunction commands, Sponge .schem, and Litematica .litematic', async () => {
    // 1. Pasted /setblock and /fill commands normalized down to y=0 (both absolute and relative ~ forms)
    const cmds = `
# sample pillar & arch
/fill 100 64 200 102 64 202 stone_bricks
/setblock 101 65 201 lantern
/setblock 101 66 201 oak_planks
`;
    const fromCmds = await parseAnySchematic(cmds, 'arch.mcfunction');
    assert.equal(fromCmds.size.x, 3);
    assert.ok(fromCmds.blocks.every(b => b.y >= 0 && b.y <= 2));
    assert.ok(fromCmds.blocks.some(b => b.block === 'lantern'));

    const relCmds = `
/fill ~0 ~0 ~0 ~2 ~0 ~2 stone_bricks
/setblock ~1 ~1 ~1 sea_lantern
`;
    const fromRelCmds = await parseAnySchematic(relCmds, 'rel.mcfunction');
    assert.equal(fromRelCmds.size.x, 3);
    assert.ok(fromRelCmds.blocks.some(b => b.block === 'sea_lantern'));

    // 2. Pasted Mindcraft schematic JSON
    const house = compileBlueprintToSchematic({ style: 'cottage', width: 9, depth: 9 });
    const fromJson = await parseAnySchematic(JSON.stringify({ schematic: house }), 'cottage.json');
    assert.equal(fromJson.meta.title, house.meta.title);
    assert.ok(fromJson.totalPlacedBlocks > 100);

    // 3. Binary gzipped Sponge .schem v2
    const schemTag = {
        type: 'compound',
        name: 'Schematic',
        value: {
            Version: { type: 'int', value: 2 },
            Width: { type: 'short', value: 2 },
            Height: { type: 'short', value: 2 },
            Length: { type: 'short', value: 1 },
            Palette: {
                type: 'compound',
                value: {
                    'minecraft:air': { type: 'int', value: 0 },
                    'minecraft:stone_bricks': { type: 'int', value: 1 },
                    'minecraft:lantern[hanging=false]': { type: 'int', value: 2 },
                },
            },
            BlockData: { type: 'byteArray', value: [1, 1, 0, 2] },
        },
    };
    const gzSchem = zlib.gzipSync(nbt.writeUncompressed(schemTag));
    const fromSchem = await parseAnySchematic(gzSchem, 'tower.schem');
    assert.equal(fromSchem.totalPlacedBlocks, 3);
    assert.ok(fromSchem.blocks.some(b => b.block === 'lantern[hanging=false]'));

    // 4. Binary gzipped Litematica .litematic
    const litematicTag = {
        type: 'compound',
        name: '',
        value: {
            Metadata: { type: 'compound', value: { Name: { type: 'string', value: 'Mini Shrine' } } },
            Regions: {
                type: 'compound',
                value: {
                    Main: {
                        type: 'compound',
                        value: {
                            Position: { type: 'compound', value: { x: { type: 'int', value: 0 }, y: { type: 'int', value: 0 }, z: { type: 'int', value: 0 } } },
                            Size: { type: 'compound', value: { x: { type: 'int', value: 2 }, y: { type: 'int', value: 1 }, z: { type: 'int', value: 2 } } },
                            BlockStatePalette: {
                                type: 'list',
                                value: {
                                    type: 'compound',
                                    value: [
                                        { Name: { type: 'string', value: 'minecraft:air' } },
                                        { Name: { type: 'string', value: 'minecraft:quartz_block' } },
                                    ],
                                },
                            },
                            // 4 entries x 2 bits = 8 bits: indices [1, 1, 0, 1] => 0b01_00_01_01 = 0x45
                            BlockStates: { type: 'longArray', value: [[0, 0x45]] },
                        },
                    },
                },
            },
        },
    };
    const gzLitematic = zlib.gzipSync(nbt.writeUncompressed(litematicTag));
    const fromLitematic = await parseAnySchematic(`data:application/octet-stream;base64,${gzLitematic.toString('base64')}`, 'shrine.litematic');
    assert.equal(fromLitematic.meta.title, 'Mini Shrine');
    assert.equal(fromLitematic.totalPlacedBlocks, 3);
    assert.ok(fromLitematic.blocks.every(b => b.block === 'quartz_block'));
});

test('compresses structural blocks via greedy 3D fill boxes for fast building', () => {
    const schematic = compileBlueprintToSchematic({
        style: 'cottage',
        footprint: 'L_shape',
        roof_type: 'gable',
        width: 13,
        depth: 11,
    });

    let totalCommands = 0;
    let totalFills = 0;
    for (const phase of [0, 1, 2, 3]) {
        const { fills, singles } = compressPhaseToCommands(schematic.blocks, phase);
        totalFills += fills.length;
        totalCommands += fills.length + singles.length;
    }

    assert.ok(totalFills >= 10, 'should merge repeated walls/floors/air into /fill boxes');
    assert.ok(totalCommands < schematic.blocks.length / 3, `expected significant compression (${totalCommands} vs ${schematic.blocks.length})`);
});

test('buildSchematic command parses and MindServer preview-schematic validates pasted files', async () => {
    const parsed = parseCommandBlock('On it!\n```command\n{"name": "buildSchematic", "params": {"prompt": "irrigated wheat farm"}}\n```');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.equal(parsed.args[0], 'irrigated wheat farm');

    const built = buildCommand('buildSchematic', { prompt: 'modern villa' });
    assert.equal(built.commandName, '!buildSchematic');
    assert.deepEqual(built.args, ['modern villa', '']);

    const TEST_PORT = 8149;
    mindserver.createMindServer(false, TEST_PORT);
    const socket = connectClient(`http://127.0.0.1:${TEST_PORT}`);
    await new Promise(resolve => socket.on('connect', resolve));
    try {
        const preview = await new Promise(resolve =>
            socket.emit('preview-schematic', {
                content: '/fill 0 0 0 4 0 4 stone_bricks\n/setblock 2 1 2 lantern',
                filename: 'plaza.mcfunction',
            }, resolve)
        );
        assert.equal(preview.success, true);
        assert.equal(preview.totalPlacedBlocks, 26);
        assert.deepEqual(preview.size, { x: 5, y: 2, z: 5 });
    } finally {
        socket.close();
        await mindserver.closeMindServer();
    }
});
