// Held-out courses. Solutions are NOT developed against these: nobody working on a solution should read this
// file, run these courses, or look at their results. They exist to check that gains made on the main courses
// carry over to situations the changes were not tuned on. Run them with:  run.js --set heldout
//
// They use the same fields and helpers as the main courses, see index.js.

import { seeded } from '../lib/world.js';
import { PICK, AXE, SHOVEL, BLOCKS, FLOOR_JUNK, GROUND_PLANTS, clutter, carveCave, cavePath, messUpCave, CAVE_SIZE, CAVE_START } from './index.js';

export const heldout = [
    {
        name: 'h_gate_yard', tags: ['door'], about: 'Through a fenced yard by two gates that are not in line, then a shed door, leaving it all standing',
        size: [22, 7, 13], start: [1, 1, 6], goal: { reach: [18, 1, 7], radius: 1.5 }, kit: [PICK, AXE], timeout: 120,
        protect: [{ box: [3, 1, 2, 13, 1, 10], block: 'oak_fence' }, { box: [16, 0, 5, 20, 4, 9], block: 'oak_planks' }],
        build(b) {
            b.fill(0, 0, 0, 21, 0, 12, 'grass_block');
            b.fill(3, 1, 2, 13, 1, 10, 'oak_fence');
            b.carve(4, 1, 3, 12, 1, 9);
            b.set(3, 1, 4, 'oak_fence_gate[facing=east]'); b.set(13, 1, 8, 'oak_fence_gate[facing=east]');
            b.fill(16, 0, 5, 20, 4, 9, 'oak_planks', 'hollow');
            b.set(16, 1, 7, 'oak_door[half=lower,facing=east]'); b.set(16, 2, 7, 'oak_door[half=upper,facing=east]');
            clutter(b, seeded(201), [4, 3, 12, 9], 1, 12, [...FLOOR_JUNK, ...GROUND_PLANTS], [[4, 4], [12, 8]]);
        },
    },
    {
        name: 'h_wall_walk', tags: ['thin'], about: 'Along the top of a cobblestone wall that turns a corner',
        size: [16, 8, 12], start: [1, 4, 2], goal: { reach: [12, 4, 10] }, kit: [], timeout: 120,
        build(b) {
            b.fill(0, 0, 0, 15, 0, 11, 'stone');
            b.fill(0, 1, 1, 2, 3, 3, 'stone');
            b.fill(0, 1, 4, 0, 3, 4, 'ladder[facing=south]');
            b.fill(3, 3, 2, 12, 3, 2, 'cobblestone_wall');
            b.fill(12, 3, 3, 12, 3, 8, 'cobblestone_wall');
            b.fill(11, 3, 9, 13, 3, 10, 'stone');
        },
    },
    {
        name: 'h_flooded_tunnel', tags: ['water'], about: 'A straight flooded tunnel 23 long with two air pockets and a dead end',
        size: [30, 9, 7], start: [1, 5, 3], goal: { reach: [28, 5, 3] }, kit: [], timeout: 150, settle: 2,
        build(b) {
            b.fill(0, 0, 0, 29, 8, 6, 'stone');
            b.carve(3, 3, 3, 26, 4, 3);
            b.carve(15, 3, 4, 15, 4, 5);
            b.fill(1, 3, 1, 28, 4, 5, 'water', 'replace air');
            b.carve(10, 5, 2, 12, 6, 4); b.carve(18, 5, 2, 20, 6, 4);
            b.carve(1, 5, 2, 3, 7, 4); b.carve(26, 5, 2, 28, 7, 4);
        },
    },
    {
        name: 'h_web_corridor', tags: ['cave'], about: 'A corridor where cobwebs leave only a weaving way through, then a puddle',
        size: [20, 6, 7], start: [2, 1, 3], goal: { reach: [17, 1, 3] }, kit: [], timeout: 120,
        build(b) {
            b.fill(0, 0, 0, 19, 5, 6, 'stone', 'hollow');
            b.fill(6, 1, 1, 6, 2, 3, 'cobweb');
            b.fill(9, 1, 3, 9, 2, 5, 'cobweb');
            b.fill(12, 1, 1, 12, 2, 2, 'cobweb'); b.fill(12, 1, 4, 12, 2, 5, 'cobweb');
            b.fill(14, 0, 1, 15, 0, 5, 'water');
        },
    },
    {
        name: 'h_mixed_bridge', tags: ['tools'], about: 'Bridge a chasm 8 wide with two each of four blocks, and sand that only holds where supported',
        size: [18, 10, 5], start: [2, 7, 2], goal: { reach: [15, 7, 2] }, timeout: 150,
        kit: [['glass', 2], ['netherrack', 2], ['oak_log', 2], ['oak_planks', 2], ['sand', 4]],
        build(b) {
            b.fill(0, 0, 0, 17, 0, 4, 'stone');
            b.fill(0, 1, 0, 4, 6, 4, 'stone');
            b.fill(13, 1, 0, 17, 6, 4, 'stone');
            b.fill(5, 1, 2, 5, 6, 2, 'ladder[facing=east]');
        },
    },
    {
        name: 'h_collect_canal', tags: ['collect', 'water'], about: 'Collect 8 sand where the nearest is the walls of a raised canal. With no blocks to plug holes, the pile further off is the sand to take',
        size: [16, 9, 10], start: [1, 1, 1], kit: [SHOVEL], timeout: 150, settle: 2,
        goal: { item: 'sand', count: 8, command: { name: 'collectBlocks', params: { type: 'sand', num: 8 } } },
        dry: [[0, 1, 0, 15, 3, 2], [0, 1, 6, 15, 3, 9]],
        build(b) {
            b.fill(0, 0, 0, 15, 0, 9, 'stone');
            b.fill(4, 1, 3, 11, 3, 5, 'stone');
            b.fill(4, 4, 4, 11, 4, 4, 'stone');
            b.fill(5, 4, 4, 10, 4, 4, 'water');
            b.fill(4, 4, 3, 11, 4, 3, 'sand'); b.fill(4, 4, 5, 11, 4, 5, 'sand');
            b.fill(13, 1, 7, 14, 2, 8, 'sand');
        },
    },
    {
        name: 'h_cave', tags: ['cave'], about: 'A generated cave the main courses do not have, with the same rubble, cobwebs and dripstone',
        size: CAVE_SIZE, start: CAVE_START, goal: { reach: cavePath(97, CAVE_SIZE, CAVE_START).at(-1) }, kit: [PICK, SHOVEL, BLOCKS], timeout: 180,
        build(b) {
            b.fill(0, 0, 0, 33, 19, 23, 'stone');
            const path = carveCave(b, 97, CAVE_SIZE, CAVE_START);
            messUpCave(b, seeded(98), [CAVE_START, path.at(-1)]);
        },
    },
    {
        name: 'h_dig_layers', tags: ['tunnel', 'water', 'falling'], about: 'Dig 14 down through stone, a layer of gravel, and past a pocket of water right beside the straight way',
        size: [9, 18, 9], start: [4, 15, 4], goal: { reach: [4, 1, 4] }, kit: [PICK, SHOVEL, BLOCKS], timeout: 150, settle: 2,
        build(b) {
            b.fill(0, 0, 0, 8, 14, 8, 'stone');
            b.fill(0, 8, 0, 8, 9, 8, 'gravel');
            b.fill(5, 4, 4, 6, 5, 5, 'water');
            b.carve(3, 1, 3, 5, 2, 5);
        },
    },
];
