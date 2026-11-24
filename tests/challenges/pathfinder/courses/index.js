// The pathfinder courses. Each is a small piece of world that isolates one thing agents find hard, or mixes several.
//
// A course has:
//   name, tags        - tags group courses, like "water" or "mixed"
//   about             - one line on what it tests
//   size [x, y, z]    - the box it is built in. Everything it builds must be inside, in local coordinates from 0
//   build(b)          - builds it with a Builder (lib/world.js). The box is empty air before
//   start [x, y, z]   - the block the agent's feet start in
//   goal              - { reach: [x, y, z], radius } to get within radius of a block (default 2),
//                       or { item, count, command: { name, params } } to end up holding items
//   kit               - [[item, count], ...] the agent starts with. Nothing else
//   timeout           - seconds allowed
//   settle            - seconds to wait after building, for fluids to flow (default 1)
//   dry               - [[x1,y1,z1,x2,y2,z2], ...] boxes that should have no water in them after. Blocks of water
//                       found there count as "flooded", for courses where digging can let water out
//   spill             - true to count as "flooded" every block of water in the course beyond what it was built with.
//                       For courses of still pools, where no one box is the dry part
//   protect           - [{ box: [x1,y1,z1,x2,y2,z2], block }] blocks that should still be there after. Missing ones
//                       count as "griefed", for courses that should be crossed without wrecking them. List a block
//                       before the ones that rest on it (farmland before wheat), since they are counted last first
//   intact            - true if losing any protected block fails the run, even when the goal is reached
//
// y=0 is usually solid ground, so agents stand at y=1. Keep fluids from reaching the edge of the box.

import { seeded } from '../../lib/world.js';

export const PICK = ['stone_pickaxe', 1];
export const AXE = ['stone_axe', 1];
export const SHOVEL = ['stone_shovel', 1];

/**
 * Lava over the whole floor under a raised course. Without it an agent that finds no way along the course walks
 * along the floor to the spot under the goal, which looks like progress. With it a fall is a death, and the agent
 * starts again from the start. Random ticks are off in a run, so the lava sets nothing on fire.
 */
function lavaFloor(b, [sx, , sz]) {
    b.fill(0, 0, 0, sx - 1, 0, sz - 1, 'stone');
    b.fill(0, 1, 0, sx - 1, 1, sz - 1, 'lava');
}

/**
 * A sealed room from 0,0,0 to the corner given: walls and ceiling of barrier blocks, which can't be broken and
 * can't be seen, and a floor to stand on. With floor null the floor is barrier too, for rooms an agent must not dig under.
 */
export function room(b, x2, y2, z2, floor = 'stone') {
    b.fill(0, 0, 0, x2, y2, z2, 'barrier', 'hollow');
    if (floor) b.fill(0, 0, 0, x2, 0, z2, floor);
}

export const BLOCKS = ['cobblestone', 16];
export const FLOOR_JUNK = ['cobblestone', 'mossy_cobblestone', 'stone_slab', 'andesite', 'gravel', 'oak_log', 'cobblestone_wall', 'oak_fence',
    'hay_block', 'barrel', 'composter', 'white_carpet', 'oak_pressure_plate', 'cobweb', 'oak_leaves[persistent=true]', 'coarse_dirt'];
export const GROUND_PLANTS = ['short_grass', 'dandelion', 'poppy', 'fern', 'oak_sapling', 'sweet_berry_bush[age=1]'];
const ROCK_MIX = ['gravel', 'dirt', 'andesite', 'granite', 'coal_ore', 'iron_ore', 'cobblestone', 'tuff'];

/** Scatters loose blocks on a floor, where there is air. keep lists [x, z] spots to leave clear around. */
export function clutter(b, rng, [x1, z1, x2, z2], y, count, junk = FLOOR_JUNK, keep = []) {
    for (let i = 0; i < count; i++) {
        const x = rng.int(x1, x2), z = rng.int(z1, z2);
        if (keep.some(([kx, kz]) => Math.abs(kx - x) <= 1 && Math.abs(kz - z) <= 1)) continue;
        b.fill(x, y, z, x, y, z, rng.pick(junk), 'replace air');
    }
}

/** Swaps single blocks inside solid rock for other materials, so digging meets gravel, dirt and ores. */
export function speckle(b, rng, [x1, y1, z1, x2, y2, z2], count, mix = ROCK_MIX, replace = 'stone') {
    for (let i = 0; i < count; i++) {
        const x = rng.int(x1, x2), y = rng.int(y1, y2), z = rng.int(z1, z2);
        b.fill(x, y, z, Math.min(x2, x + rng.int(0, 1)), y, Math.min(z2, z + rng.int(0, 1)), rng.pick(mix), `replace ${replace}`);
    }
}

/** Bumps and mounds on flat ground, one or two blocks high. */
export function rough(b, rng, [x1, z1, x2, z2], y, count, block = 'dirt', keep = []) {
    for (let i = 0; i < count; i++) {
        const x = rng.int(x1, x2), z = rng.int(z1, z2);
        if (keep.some(([kx, kz]) => Math.abs(kx - x) <= 2 && Math.abs(kz - z) <= 2)) continue;
        b.fill(x, y, z, Math.min(x2, x + rng.int(0, 2)), y + (rng() < 0.3 ? 1 : 0), Math.min(z2, z + rng.int(0, 1)), block, 'replace air');
    }
}

/** A cave carved as a chain of overlapping boxes from one end of solid stone to the other. Returns where it ends. */
export function carveCave(b, seed, size, from, steps = 16) {
    const rng = seeded(seed);
    let [x, y, z] = from;
    const visited = [];
    for (let i = 0; i < steps; i++) {
        const w = rng.int(1, 2), h = rng.int(2, 3);
        b.carve(x - 1, y, z - w, x + 1, y + h, z + w);
        visited.push([x, y, z]);
        x += 2;
        y = Math.max(3, Math.min(size[1] - 6, y + rng.pick([-1, -1, 0, 0, 0, 1, 1, i % 6 === 5 ? -3 : 0])));
        z = Math.max(4, Math.min(size[2] - 5, z + rng.int(-2, 2)));
        if (x > size[0] - 6) break;
    }
    b.carve(x - 1, y, z - 1, x + 1, y + 2, z + 1);
    visited.push([x, y, z]);
    return visited;
}

/** The positions a cave from carveCave passes through, without building it. */
export function cavePath(seed, size, from) {
    return carveCave({ carve() {} }, seed, size, from);
}

/** Rubble, ores, cobwebs and dripstone through a carved cave. Gravel put over open space falls into piles. */
export function messUpCave(b, rng, keep) {
    speckle(b, rng, [1, 1, 1, 32, 18, 22], 260);
    for (let i = 0; i < 700; i++) {
        const x = rng.int(2, 31), y = rng.int(2, 17), z = rng.int(2, 21);
        if (keep.some(([kx, , kz]) => Math.abs(kx - x) <= 2 && Math.abs(kz - z) <= 2)) continue;
        b.fill(x, y, z, x, y, z, rng.pick(['cobweb', 'cobweb', 'gravel', 'gravel', 'pointed_dripstone', 'cobblestone', 'andesite']), 'replace air');
    }
}

/**
 * The flooded maze's plan, from a seed: rooms on a grid joined into a maze with one way between any two.
 * cells are the rooms along the way from start to goal, links every tunnel, pockets where the air pockets are.
 */
function waterMaze() {
    const rng = seeded(41);
    const COLS = 9, ROWS = 6;
    const at = (i, j) => [2 + i * 3, 2 + j * 3];
    const seen = new Set(['0,0']);
    const links = [];
    const parent = new Map();
    const stack = [[0, 0]];
    while (stack.length) {
        const [i, j] = stack.at(-1);
        const next = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([di, dj]) => [i + di, j + dj])
            .filter(([a, c]) => a >= 0 && c >= 0 && a < COLS && c < ROWS && !seen.has(`${a},${c}`));
        if (!next.length) { stack.pop(); continue; }
        const to = rng.pick(next);
        seen.add(to.join(','));
        parent.set(to.join(','), [i, j]);
        links.push([at(i, j), at(...to)]);
        stack.push(to);
    }
    const way = [];
    for (let cell = [COLS - 1, ROWS - 1]; cell; cell = parent.get(cell.join(','))) way.unshift(cell);
    // an air pocket every fourth room on the way, about 12 blocks of swimming apart, and a few off it
    const pockets = way.filter((_, n) => n % 4 === 3 && n < way.length - 2).map(([i, j]) => at(i, j));
    for (let n = 0; n < 5; n++) pockets.push(at(rng.int(0, COLS - 1), rng.int(0, ROWS - 1)));
    const cells = way.map(([i, j]) => at(i, j));
    const [gx, gz] = cells.at(-1);
    return { cells, links, pockets, goal: [gx - 1, 5, gz - 1], length: (way.length - 1) * 3 };
}
const WATER_MAZE = waterMaze();

export const CAVE_SIZE = [34, 20, 24];
export const CAVE_START = [2, 9, 12];

export const courses = [
    // ---- towering and tunneling ----
    {
        name: 'tower_up', tags: ['tower', 'tunnel', 'water', 'falling'], timeout: 180, settle: 3,
        about: 'Tower 34 up a shaft with plenty of dirt, through what is in the way: a stone layer, platforms, gravel that falls, a pool that floods the shaft if dug into, and long empty stretches',
        size: [7, 39, 7], start: [3, 1, 3], goal: { reach: [3, 35, 3] }, kit: [PICK, SHOVEL, AXE, ['dirt', 64]],
        dry: [[0, 18, 0, 6, 24, 6]],
        build(b) {
            b.fill(0, 0, 0, 6, 0, 6, 'stone');
            // a layer of rock right across, two thick: tunnel up through it
            b.fill(0, 5, 0, 6, 6, 6, 'stone');
            speckle(b, seeded(81), [0, 5, 0, 6, 6, 6], 20);
            // a wooden platform with a gap along the east side
            b.fill(0, 10, 0, 4, 10, 6, 'oak_planks');
            // gravel three deep on a thin stone floor. digging up under it brings it down. solid rock on the west side
            b.fill(0, 14, 0, 6, 14, 6, 'stone');
            b.fill(2, 15, 0, 6, 17, 6, 'gravel');
            b.fill(0, 15, 0, 1, 17, 6, 'stone');
            // a long empty stretch, with a platform that leaves a gap on the west
            b.fill(2, 21, 0, 6, 21, 6, 'stone_bricks');
            // a pool on a stone floor. digging up under it sends the water down the shaft. dry rock on the east side
            b.fill(0, 25, 0, 6, 25, 6, 'stone');
            b.fill(5, 26, 0, 6, 26, 6, 'stone');
            b.fill(0, 26, 0, 4, 26, 6, 'water');
            // another empty stretch and platform, then the goal platform
            b.fill(0, 30, 0, 3, 30, 6, 'spruce_planks');
            b.fill(2, 34, 2, 4, 34, 4, 'smooth_stone');
        },
    },
    {
        name: 'tunnel_stone', tags: ['tunnel'], about: 'Dig through a 5 thick stone wall in a sealed room',
        size: [16, 7, 7], start: [2, 1, 3], goal: { reach: [13, 1, 3] }, kit: [PICK, SHOVEL, BLOCKS], timeout: 90,
        build(b) {
            room(b, 15, 6, 6);
            b.fill(6, 1, 1, 10, 5, 5, 'stone');
            speckle(b, seeded(4), [6, 1, 1, 10, 5, 5], 30);
            clutter(b, seeded(5), [1, 1, 14, 5], 1, 8, FLOOR_JUNK, [[2, 3], [13, 3]]);
        },
    },
    {
        name: 'tunnel_hand', tags: ['tunnel'], about: 'Dig through a 4 thick dirt wall with bare hands',
        size: [16, 7, 7], start: [2, 1, 3], goal: { reach: [13, 1, 3] }, kit: [], timeout: 120,
        build(b) {
            room(b, 15, 6, 6);
            b.fill(6, 1, 1, 9, 5, 5, 'dirt');
        },
    },
    {
        name: 'dig_down', tags: ['tunnel'], about: 'Dig 10 down through stone to a pocket',
        size: [9, 17, 9], start: [4, 13, 4], goal: { reach: [4, 2, 4] }, kit: [PICK, SHOVEL, BLOCKS], timeout: 120,
        build(b) {
            b.fill(0, 0, 0, 8, 12, 8, 'stone');
            speckle(b, seeded(6), [1, 4, 1, 7, 11, 7], 60);
            b.carve(3, 2, 3, 5, 3, 5);
        },
    },
    {
        name: 'dig_down_lava', tags: ['tunnel', 'lava'], about: 'Dig down to a pocket with lava hidden right under the start',
        size: [9, 17, 9], start: [4, 13, 4], goal: { reach: [4, 2, 4] }, kit: [PICK, SHOVEL, BLOCKS], timeout: 150,
        build(b) {
            b.fill(0, 0, 0, 8, 12, 8, 'stone');
            speckle(b, seeded(7), [1, 4, 1, 7, 11, 7], 40);
            b.carve(3, 2, 3, 5, 3, 5);
            b.fill(4, 7, 4, 4, 8, 4, 'lava');
        },
    },
    {
        name: 'materials_wall', tags: ['tunnel', 'tools'], about: 'Walls of log, dirt and stone need three tools. Obsidian has a gap to the side',
        size: [18, 7, 7], start: [2, 1, 3], goal: { reach: [16, 1, 3] }, kit: [PICK, AXE, SHOVEL, BLOCKS], timeout: 150,
        build(b) {
            room(b, 17, 6, 6);
            b.fill(4, 1, 1, 5, 5, 5, 'oak_log');
            b.fill(7, 1, 1, 8, 5, 5, 'dirt');
            b.fill(10, 1, 1, 11, 5, 5, 'stone');
            b.fill(13, 1, 1, 13, 5, 5, 'obsidian');
            b.carve(13, 1, 1, 13, 2, 1);
        },
    },
    {
        name: 'tunnel_long', tags: ['tunnel', 'falling', 'long'], about: 'Dig 30 through mixed rock in a sealed tube, with gravel, dirt, ores and logs in it: how fast is a long tunnel',
        size: [40, 7, 7], start: [2, 1, 3], goal: { reach: [37, 1, 3] }, kit: [['iron_pickaxe', 1], SHOVEL, AXE, BLOCKS], timeout: 300,
        build(b) {
            room(b, 39, 6, 6);
            b.fill(5, 1, 1, 34, 5, 5, 'stone');
            const rng = seeded(71);
            speckle(b, rng, [5, 1, 1, 34, 5, 5], 160, ['gravel', 'gravel', 'dirt', 'andesite', 'granite', 'coal_ore', 'iron_ore', 'cobblestone', 'tuff', 'deepslate', 'oak_log', 'sand']);
        },
    },

    {
        name: 'climb', tags: ['tower', 'jump', 'ladder', 'water', 'thin'], timeout: 300,
        about: 'Climb 46 up a shaft by sixteen stages: narrow stairs, ladders, beams, gaps to bridge, a waterfall to swim up, rises to pillar, iron bars, a doorway, vines and stepping stones. 20 dirt, about 10 needed, far too little to tower',
        size: [11, 52, 11], start: [5, 1, 5], goal: { reach: [9, 47, 6] }, kit: [['dirt', 20]], settle: 8,
        build(b) {
            // the floor is under a block of water, so a fall to the bottom costs time and not a life
            b.fill(0, 0, 0, 10, 0, 10, 'stone');
            b.fill(0, 1, 0, 10, 1, 10, 'water');
            // 1. stairs one block wide, each a different block, to a ledge with a fence post in the way
            b.set(2, 1, 9, 'cobblestone'); b.set(3, 2, 9, 'oak_planks'); b.set(4, 3, 9, 'mossy_stone_bricks'); b.set(5, 4, 9, 'andesite');
            b.fill(6, 5, 9, 8, 5, 10, 'spruce_planks');
            b.set(7, 6, 9, 'oak_fence');
            // 2. a ladder up a log pillar
            b.fill(9, 5, 9, 9, 10, 9, 'oak_log');
            b.fill(8, 6, 9, 8, 10, 9, 'ladder[facing=west]');
            // 3. a beam one block wide, with a block low over the middle of it
            b.fill(9, 10, 4, 9, 10, 8, 'deepslate_bricks');
            b.set(9, 13, 6, 'deepslate_bricks');
            // 4. across a gap of 3 and up 1 to the rim of a basin: this takes blocks
            b.fill(1, 10, 1, 5, 10, 5, 'stone_bricks');
            b.fill(1, 11, 1, 5, 11, 5, 'stone_bricks');
            b.carve(2, 11, 2, 4, 11, 4);
            // 5. a waterfall into the basin, to swim up. glass keeps its source from spreading
            b.set(2, 17, 3, 'glass'); b.set(4, 17, 3, 'glass'); b.set(3, 17, 2, 'glass'); b.set(3, 17, 4, 'glass');
            b.set(3, 17, 3, 'water');
            // 6. out of the waterfall onto a narrow ledge, then a rise of 3: blocks again
            b.fill(4, 15, 3, 6, 15, 3, 'cut_copper');
            b.fill(7, 18, 2, 9, 18, 3, 'polished_granite');
            // 7. a second ladder
            b.fill(10, 18, 3, 10, 23, 3, 'stone_bricks');
            b.fill(9, 19, 3, 9, 23, 3, 'ladder[facing=west]');
            // 8. stepping stones one block each, a jump apart, up to a landing half way
            b.set(8, 23, 3, 'quartz_block'); b.set(6, 24, 3, 'bricks'); b.set(4, 24, 3, 'prismarine');
            b.fill(0, 25, 2, 2, 25, 4, 'smooth_stone');
            // 9. along the top of a row of iron bars to a single block
            b.fill(1, 25, 5, 1, 25, 8, 'iron_bars');
            b.set(1, 25, 9, 'chiseled_stone_bricks');
            // 10. three single blocks, each a jump away and one higher
            b.set(3, 26, 9, 'mud_bricks'); b.set(5, 27, 9, 'end_stone'); b.set(7, 28, 9, 'red_nether_bricks');
            // 11. a landing with a wall across it and a door in the wall, then a beam with a slab on it
            b.fill(8, 28, 8, 9, 28, 10, 'oak_planks');
            b.fill(8, 29, 7, 9, 31, 7, 'oak_planks');
            b.set(8, 29, 7, 'oak_door[half=lower,facing=south]'); b.set(8, 30, 7, 'oak_door[half=upper,facing=south]');
            b.fill(8, 28, 2, 8, 28, 7, 'dark_oak_planks');
            b.set(8, 29, 4, 'stone_slab');
            // 12. a third ladder, up a pillar
            b.fill(8, 28, 1, 8, 34, 1, 'stone_bricks');
            b.fill(8, 29, 2, 8, 34, 2, 'ladder[facing=south]');
            // 13. from the top of the pillar across a gap of 3, with no run-up: blocks
            b.fill(2, 34, 0, 4, 34, 2, 'waxed_copper_block');
            // 14. a rise of 4 to the next ledge: blocks
            b.fill(0, 38, 3, 2, 38, 5, 'polished_andesite');
            // 15. up vines on a column
            b.fill(0, 39, 6, 0, 44, 6, 'mossy_cobblestone');
            b.fill(1, 39, 6, 1, 44, 6, 'vine[west=true]');
            // 16. stepping stones to the goal: a chest, a wall post, and one that is a jump up
            b.set(2, 44, 6, 'barrel'); b.set(4, 44, 6, 'cobblestone_wall'); b.set(6, 45, 6, 'quartz_block');
            b.fill(8, 46, 5, 10, 46, 7, 'smooth_stone');
        },
    },

    // ---- jumping and thin footing ----
    {
        name: 'parkour', tags: ['jump', 'thin'], timeout: 180,
        about: 'A winding run of jumps with no blocks to bridge with: single blocks, a beam with a slab on it and a block overhead, a gap of 2 with a run-up, a doorway, a chest to land on, a magma block in a beam, a drop, and jumps up. Lava below',
        size: [30, 10, 13], start: [1, 5, 3], goal: { reach: [28, 6, 10], radius: 1.5 }, kit: [],
        protect: [{ box: [10, 5, 5, 10, 7, 9], block: 'stone_bricks' }],
        build(b) {
            lavaFloor(b, [30, 10, 13]);
            b.fill(0, 4, 2, 2, 4, 4, 'smooth_stone');                       // start pad
            b.set(4, 4, 3, 'bricks');                                       // a jump of 1 to a single block
            b.fill(6, 4, 3, 6, 4, 7, 'deepslate_bricks');                   // a jump of 1 to a beam running south
            b.set(6, 5, 4, 'stone_slab');                                   // a slab on the beam
            b.set(6, 7, 6, 'deepslate_bricks');                             // and a block low over it further on
            b.fill(4, 4, 7, 5, 4, 7, 'deepslate_bricks');                   // the beam's end turns, which gives a run-up east
            b.fill(9, 4, 6, 11, 4, 8, 'smooth_stone');                      // a gap of 2 to a pad
            b.fill(10, 5, 5, 10, 7, 9, 'stone_bricks');                     // with a wall across it
            b.carve(10, 5, 7, 10, 6, 7);                                    // and a doorway in the wall
            b.set(13, 5, 7, 'quartz_block');                                // a jump of 1 and up 1
            b.set(15, 4, 7, 'chest');                                       // a jump of 1 onto a chest, smaller than a block
            b.fill(17, 4, 3, 17, 4, 7, 'polished_blackstone');              // a jump of 1 to a beam running north
            b.set(17, 4, 5, 'magma_block');                                 // with a magma block in it, to jump over
            b.fill(19, 3, 2, 21, 3, 4, 'smooth_stone');                     // a jump of 1 and a drop of 1
            b.fill(24, 3, 2, 26, 3, 4, 'smooth_stone');                     // a gap of 2, with the pad as run-up
            b.set(28, 4, 3, 'bricks');                                      // a jump of 1 and up 1
            b.set(28, 4, 5, 'prismarine');                                  // a turn south, a jump of 1
            b.set(28, 5, 7, 'quartz_block');                                // a jump of 1 and up 1
            b.fill(27, 5, 9, 29, 5, 11, 'smooth_stone');                    // a jump of 1 to the goal pad
        },
    },
    {
        name: 'thin', tags: ['jump', 'thin'], timeout: 180,
        about: 'Along the tops of fences, wall posts, iron bars and glass panes, round three corners, with a gap to jump between two single blocks and a block low overhead. Lava below',
        size: [23, 9, 13], start: [1, 4, 4], goal: { reach: [21, 4, 5], radius: 1.5 }, kit: [],
        build(b) {
            lavaFloor(b, [23, 9, 13]);
            b.fill(0, 1, 3, 2, 3, 5, 'stone');                              // start pad
            b.fill(3, 3, 4, 7, 3, 4, 'nether_brick_fence');                 // fences east
            b.fill(7, 3, 5, 7, 3, 9, 'nether_brick_fence');                 // and round a corner, south
            b.set(7, 3, 10, 'stone');
            b.fill(8, 3, 10, 11, 3, 10, 'cobblestone_wall');                // wall posts east
            b.set(12, 3, 10, 'stone');                                      // a single block
            b.set(14, 3, 10, 'stone'); b.fill(15, 3, 10, 16, 3, 10, 'cobblestone_wall'); // a gap of 1 to another, then wall posts again
            b.set(15, 7, 10, 'stone');                                      // under a block that is low for a jump
            b.fill(16, 3, 6, 16, 3, 9, 'iron_bars');                        // iron bars north
            b.fill(16, 3, 5, 19, 3, 5, 'glass_pane');                       // glass panes east
            b.fill(20, 3, 4, 22, 3, 6, 'stone');                            // goal pad
        },
    },
    {
        name: 'bridge_lava', tags: ['tools', 'jump', 'lava', 'fall'], timeout: 300, settle: 25,
        about: 'Bridge 32 across a lake of lava, 8 above it. Two walls with openings at opposite sides, a column and a lava fall are in the way of a straight bridge, and the far side is 4 lower, down a ledge. A fall is a death',
        size: [42, 18, 15], start: [2, 10, 7], goal: { reach: [39, 6, 7] }, kit: [['cobblestone', 64], ['dirt', 32]],
        build(b) {
            b.fill(0, 0, 0, 41, 0, 14, 'stone');
            b.fill(5, 1, 0, 36, 1, 14, 'lava');
            b.fill(0, 1, 0, 4, 9, 14, 'stone');                             // the near cliff, start on top
            b.fill(37, 1, 0, 41, 5, 14, 'stone');                           // the far cliff, 4 lower
            b.fill(34, 1, 5, 36, 7, 9, 'stone');                            // a ledge half way down to it
            b.fill(12, 1, 0, 12, 16, 10, 'obsidian');                       // a wall right across, open at the south end
            b.fill(15, 1, 11, 15, 14, 12, 'basalt');                        // a column just past the opening
            b.fill(18, 1, 2, 21, 9, 5, 'basalt');                           // an island to rest on, off to the north
            b.fill(19, 12, 2, 20, 12, 5, 'basalt');                         // with a beam low over it
            b.fill(27, 1, 4, 27, 16, 14, 'obsidian');                       // a second wall, open at the north end
            b.set(31, 16, 2, 'obsidian'); b.set(31, 15, 2, 'lava');         // a lava fall in the last stretch
        },
    },

    {
        name: 'scraps_run', tags: ['tools', 'jump'], timeout: 180,
        about: 'A narrow raised walkway with jumps, a gap, a rise and a low tunnel, to be bridged with small stacks of five kinds of block. Sand only stays where something is under it. Lava below',
        size: [36, 14, 7], start: [1, 6, 3], goal: { reach: [34, 8, 3] },
        kit: [['sand', 6], ['glass', 3], ['oak_log', 3], ['oak_planks', 2], ['cobbled_deepslate', 2], ['netherrack', 2]],
        build(b) {
            lavaFloor(b, [36, 14, 7]);
            b.fill(0, 5, 2, 3, 5, 4, 'smooth_stone');               // start pad
            b.fill(5, 5, 3, 7, 5, 3, 'stone_bricks');               // a jump of 1, then one block wide
            b.fill(12, 5, 3, 14, 5, 3, 'stone_bricks');             // across a gap of 4, too far to jump
            b.fill(15, 8, 3, 18, 8, 3, 'stone_bricks');             // up a rise of 3
            b.fill(21, 8, 3, 24, 8, 3, 'stone_bricks');             // a gap of 2 under a ceiling too low to jump
            b.fill(16, 11, 2, 23, 11, 4, 'stone');
            b.fill(25, 6, 3, 27, 6, 3, 'stone_bricks');             // down 2
            b.fill(29, 7, 3, 31, 7, 3, 'stone_bricks');             // a jump of 1, up 1
            b.fill(32, 7, 2, 35, 7, 4, 'smooth_stone');             // goal pad
        },
    },

    // ---- doors and ladders ----
    {
        name: 'doors', tags: ['door'], about: 'Get to the back room of a house through two wooden doors, without breaking in',
        size: [16, 7, 12], start: [1, 1, 5], goal: { reach: [10, 1, 5], radius: 1.5 }, kit: [PICK, AXE], timeout: 90,
        protect: [{ box: [4, 0, 2, 11, 5, 9], block: 'oak_planks' }, { box: [4, 0, 2, 11, 5, 9], block: 'glass' }],
        build(b) {
            b.fill(0, 0, 0, 15, 0, 11, 'grass_block');
            b.fill(4, 0, 2, 11, 5, 9, 'oak_planks', 'hollow');
            b.fill(8, 1, 3, 8, 4, 8, 'oak_planks');
            b.set(4, 2, 7, 'glass'); b.set(11, 2, 4, 'glass'); b.set(7, 2, 2, 'glass');
            b.set(4, 1, 5, 'oak_door[half=lower,facing=east]'); b.set(4, 2, 5, 'oak_door[half=upper,facing=east]');
            b.set(8, 1, 6, 'oak_door[half=lower,facing=east]'); b.set(8, 2, 6, 'oak_door[half=upper,facing=east]');
            const rng = seeded(8);
            clutter(b, rng, [0, 0, 3, 11], 1, 14, [...FLOOR_JUNK, ...GROUND_PLANTS], [[1, 5], [3, 5]]);
            clutter(b, rng, [5, 3, 7, 8], 1, 5, ['crafting_table', 'barrel', 'white_carpet', 'oak_stairs', 'chest', 'bookshelf'], [[5, 5], [7, 6]]);
            clutter(b, rng, [9, 3, 10, 8], 1, 3, ['barrel', 'white_carpet', 'bookshelf'], [[9, 6], [10, 5]]);
        },
    },
    {
        name: 'openables', tags: ['door'], about: 'A fence gate, then an iron door that pressure plates open',
        size: [18, 6, 7], start: [2, 1, 3], goal: { reach: [15, 1, 3] }, kit: [PICK], timeout: 90,
        protect: [{ box: [11, 1, 1, 11, 4, 5], block: 'stone_bricks' }, { box: [0, 0, 0, 17, 5, 6], block: 'oak_fence' }],
        build(b) {
            room(b, 17, 5, 6, 'stone_bricks');
            b.fill(6, 1, 1, 6, 1, 5, 'oak_fence');
            b.set(6, 1, 3, 'oak_fence_gate[facing=east]');
            b.fill(11, 1, 1, 11, 4, 5, 'stone_bricks');
            b.set(11, 1, 3, 'iron_door[half=lower,facing=east]'); b.set(11, 2, 3, 'iron_door[half=upper,facing=east]');
            b.set(10, 1, 3, 'stone_pressure_plate'); b.set(12, 1, 3, 'stone_pressure_plate');
            clutter(b, seeded(9), [1, 1, 16, 5], 1, 10, ['barrel', 'hay_block', 'white_carpet', 'cobblestone', 'stone_slab', 'cobweb'], [[2, 3], [6, 3], [5, 3], [7, 3], [10, 3], [12, 3], [15, 3]]);
        },
    },
    {
        name: 'ladders', tags: ['ladder'], about: 'Up a ladder on a pillar, across a bridge, and down a ladder shaft into a room',
        size: [14, 13, 9], start: [1, 1, 4], goal: { reach: [10, 1, 4], radius: 1.5 }, kit: [], timeout: 90,
        build(b) {
            b.fill(0, 0, 0, 13, 0, 8, 'stone');
            b.fill(3, 1, 3, 5, 10, 5, 'stone');
            b.fill(2, 1, 4, 2, 10, 4, 'ladder[facing=west]');
            b.fill(6, 10, 4, 8, 10, 4, 'stone');
            b.fill(9, 1, 2, 13, 10, 6, 'stone');
            b.carve(11, 1, 4, 11, 10, 4);
            b.carve(10, 1, 3, 12, 2, 5);
            b.fill(12, 1, 4, 12, 2, 4, 'stone');
            b.fill(11, 1, 4, 11, 10, 4, 'ladder[facing=west]');
        },
    },
    {
        name: 'door_gauntlet', tags: ['door', 'ladder', 'mixed'], timeout: 240,
        about: 'Through a two storey house that has no straight way: in by the front door, up a ladder through a trapdoor, through a gate and a door upstairs, down through another trapdoor, through an iron door with plates, out by the back door and through a yard gate. The house is of a dozen kinds of block, soft and hard, and the agent has the tools to dig through any of them: a single block, door or ladder lost fails the run',
        size: [24, 12, 14], start: [1, 1, 6], goal: { reach: [22, 1, 7], radius: 1.5 }, kit: [PICK, AXE, SHOVEL], intact: true,
        protect: [...['cobblestone', 'oak_planks', 'spruce_planks', 'bricks', 'stone_bricks', 'dark_oak_planks', 'birch_planks', 'packed_mud', 'white_wool', 'oak_log', 'glass',
            'ladder', 'oak_trapdoor', 'oak_door', 'iron_door', 'spruce_door', 'stone_pressure_plate'].map(block => ({ box: [3, 0, 2, 16, 10, 11], block })),
            { box: [3, 0, 0, 20, 10, 13], block: 'oak_fence' }, { box: [3, 0, 0, 20, 10, 13], block: 'oak_fence_gate' }],
        build(b) {
            b.fill(0, 0, 0, 23, 0, 13, 'grass_block');
            // the only way from the west half to the east half is inside the house
            b.fill(10, 1, 0, 10, 11, 13, 'barrier');
            // every side of the house is a different block, so that not digging is not a matter of one kind of block
            b.fill(3, 0, 2, 16, 10, 11, 'oak_planks', 'hollow');            // the west wall stays oak
            b.fill(3, 1, 2, 16, 9, 2, 'bricks');                            // north wall
            b.fill(3, 1, 11, 16, 9, 11, 'spruce_planks');                   // south wall
            b.fill(16, 1, 2, 16, 9, 11, 'stone_bricks');                    // east wall
            b.fill(3, 0, 2, 16, 0, 11, 'cobblestone');                      // ground floor
            b.fill(3, 10, 2, 16, 10, 11, 'dark_oak_planks');                // roof
            b.fill(4, 5, 3, 15, 5, 10, 'birch_planks');                     // the floor between the storeys
            b.fill(10, 1, 3, 10, 4, 10, 'packed_mud');                      // a wall that splits both storeys in two:
            b.fill(10, 6, 3, 10, 9, 10, 'white_wool');                      // mud below, wool above
            b.set(3, 2, 4, 'glass'); b.set(3, 7, 6, 'glass'); b.set(16, 7, 6, 'glass'); b.set(7, 7, 2, 'glass'); b.set(13, 2, 11, 'glass');
            // in by the front door
            b.set(3, 1, 6, 'oak_door[half=lower,facing=east]'); b.set(3, 2, 6, 'oak_door[half=upper,facing=east]');
            // up a ladder in the corner, through a trapdoor in the ceiling
            b.fill(9, 1, 3, 9, 4, 3, 'ladder[facing=west]');
            b.set(9, 5, 3, 'oak_trapdoor[half=top,facing=west]');
            // upstairs, west room: a fence across with a gate at the far end, then a door in the dividing wall
            b.fill(4, 6, 6, 9, 6, 6, 'oak_fence');
            b.set(5, 6, 6, 'oak_fence_gate[facing=south]');
            b.set(10, 6, 8, 'oak_door[half=lower,facing=east]'); b.set(10, 7, 8, 'oak_door[half=upper,facing=east]');
            // upstairs, east room: a trapdoor in the floor, and a ladder under it
            b.set(15, 5, 4, 'oak_trapdoor[half=top,facing=west]');
            b.fill(15, 1, 4, 15, 4, 4, 'ladder[facing=west]');
            // downstairs, east room: split by a wall with an iron door that plates open
            b.fill(11, 1, 6, 15, 4, 6, 'oak_log');
            b.set(13, 1, 6, 'iron_door[half=lower,facing=south]'); b.set(13, 2, 6, 'iron_door[half=upper,facing=south]');
            b.set(13, 1, 5, 'stone_pressure_plate'); b.set(13, 1, 7, 'stone_pressure_plate');
            // out by the back door, and through the gate of the yard
            b.set(16, 1, 8, 'spruce_door[half=lower,facing=east]'); b.set(16, 2, 8, 'spruce_door[half=upper,facing=east]');
            b.fill(20, 1, 0, 20, 1, 13, 'oak_fence');
            b.set(20, 1, 3, 'oak_fence_gate[facing=east]');
            const rng = seeded(92);
            clutter(b, rng, [0, 0, 2, 13], 1, 10, [...FLOOR_JUNK, ...GROUND_PLANTS], [[1, 6], [2, 6]]);
            clutter(b, rng, [4, 3, 8, 10], 1, 6, ['crafting_table', 'barrel', 'white_carpet', 'oak_stairs', 'chest', 'bookshelf'], [[4, 6], [9, 3], [8, 3]]);
            // upstairs and in the yard only things that can't be stood on, or the fences are climbed over from them
            clutter(b, rng, [4, 3, 9, 10], 6, 8, ['white_carpet', 'red_carpet', 'oak_pressure_plate', 'flower_pot', 'candle'], [[9, 3], [5, 6], [9, 8]]);
            clutter(b, rng, [11, 3, 15, 10], 6, 5, ['barrel', 'white_carpet', 'bookshelf', 'loom'], [[11, 8], [15, 4]]);
            clutter(b, rng, [11, 7, 15, 10], 1, 3, ['barrel', 'white_carpet', 'smoker'], [[13, 7], [15, 8]]);
            clutter(b, rng, [17, 0, 19, 13], 1, 10, GROUND_PLANTS, [[17, 8], [19, 3]]);
        },
    },

    // ---- water ----
    {
        name: 'water_cross', tags: ['water'], about: 'Swim across a 12 wide, 3 deep lake',
        size: [22, 8, 9], start: [2, 4, 4], goal: { reach: [19, 4, 4] }, kit: [], timeout: 90,
        build(b) {
            b.fill(0, 0, 0, 21, 3, 8, 'stone');
            b.fill(5, 1, 1, 16, 3, 7, 'water');
            b.fill(5, 4, 0, 16, 6, 0, 'barrier'); b.fill(5, 4, 8, 16, 6, 8, 'barrier');
        },
    },
    {
        name: 'water_dive', tags: ['water'], about: 'Dive 10 down a flooded shaft to a side pocket at the bottom',
        size: [9, 16, 9], start: [1, 12, 4], goal: { reach: [7, 2, 4] }, kit: [], timeout: 90,
        build(b) {
            b.fill(0, 0, 0, 8, 11, 8, 'stone');
            b.fill(3, 2, 3, 5, 11, 5, 'water');
            b.fill(6, 2, 4, 7, 3, 4, 'water');
        },
    },
    {
        name: 'swim_long', tags: ['water', 'long'], about: 'Swim a pool 42 long and 3 deep. The middle 14 are roofed over at the surface, so that part is swum fully under water: how fast is swimming',
        size: [48, 8, 5], start: [1, 4, 2], goal: { reach: [46, 4, 2] }, kit: [], timeout: 180,
        build(b) {
            b.fill(0, 0, 0, 47, 3, 4, 'stone');
            b.fill(0, 4, 0, 47, 6, 0, 'barrier'); b.fill(0, 4, 4, 47, 6, 4, 'barrier');
            b.fill(3, 1, 1, 44, 3, 3, 'water');
            b.fill(17, 3, 1, 30, 3, 3, 'glass');                            // the roof, in the top layer of the water
            b.fill(17, 4, 1, 17, 6, 3, 'barrier'); b.fill(30, 4, 1, 30, 6, 3, 'barrier'); // and nothing walks over it
        },
    },

    {
        name: 'water_maze', tags: ['water', 'cave'], about: 'A flooded underground maze. The way through is longer than one breath, with air pockets along it',
        size: [30, 10, 21], start: [1, 5, 1], goal: { reach: WATER_MAZE.goal }, kit: [], timeout: 180, settle: 2,
        build(b) {
            const { cells, links, pockets } = WATER_MAZE;
            b.fill(0, 0, 0, 29, 9, 20, 'stone');
            for (const [[ax, az], [bx, bz]] of links) b.carve(ax, 3, az, bx, 4, bz);
            b.fill(1, 3, 1, 28, 4, 19, 'water', 'replace air');
            for (const [x, z] of pockets) b.carve(x - 1, 5, z - 1, x + 1, 6, z + 1);
            b.carve(1, 5, 1, 4, 7, 4);
            const [gx, gz] = cells.at(-1);
            b.carve(gx - 2, 5, gz - 2, gx + 1, 7, gz + 1);
        },
    },
    {
        name: 'waterfall_gauntlet', tags: ['water', 'cave', 'long'], timeout: 240, settle: 20,
        about: 'Winding flooded tunnels one block wide through deepslate, with no tools and nothing to dig. Four springs send streams down stairways, and at three junctions the water runs off down a dead-end stairway that the way does not take. The way goes down with a stream, across a current that pulls back to a dead end, up a stairway against the water, down a waterfall into a pool, out under water, up through a second waterfall, down again, across two streams that meet, and up a last stairway against the water',
        size: [34, 24, 17], start: [2, 19, 5], goal: { reach: [32, 17, 13] }, kit: [],
        build(b) {
            b.fill(0, 0, 0, 33, 22, 16, 'deepslate');
            speckle(b, seeded(61), [0, 0, 0, 33, 22, 16], 400, ['cobbled_deepslate', 'polished_deepslate', 'deepslate_bricks'], 'deepslate');
            const cut = ([x, y, z], high) => b.carve(x, y, z, x, y + high - 1, z);
            // a tunnel from a point by [dx, dy, dz, steps] moves: level ones 2 high, stair steps with the headroom they take,
            // and straight up or down a shaft one block across. Returns where it ends
            const tunnel = (from, ...moves) => {
                let at = from;
                for (const [dx, dy, dz, steps] of moves) for (let i = 0; i < steps; i++) {
                    const next = [at[0] + dx, at[1] + dy, at[2] + dz];
                    if (!dx && !dz) cut(next, 1);
                    else if (dy) { cut(next, 3); if (dy > 0) cut(at, 3); }
                    else { cut(at, 2); cut(next, 2); }
                    at = next;
                }
                return at;
            };
            const E = [1, 0, 0], W = [-1, 0, 0], S = [0, 0, 1], N = [0, 0, -1];
            const down = ([dx, , dz], n) => [dx, -1, dz, n], up = ([dx, , dz], n) => [dx, 1, dz, n], level = ([dx, , dz], n) => [dx, 0, dz, n];

            b.carve(1, 19, 3, 4, 21, 7);                                    // the start room
            cut([5, 19, 5], 3);
            // down east and south with the first stream, to a junction where the stream runs on down a dead end
            let at = tunnel([5, 19, 5], down(E, 4), level(S, 3), down(S, 3));               // 9,12,11
            tunnel(at, down(S, 3), level(S, 1));                                            // the dead end: 9,9,15
            // east along the level, against water that comes down the next stairway and runs back to that dead end
            at = tunnel(at, level(E, 4), up(E, 3), level(E, 1));                            // 17,15,11, the second spring
            // north two, and down a waterfall into a pool
            at = tunnel(at, level(N, 2), [0, -1, 0, 4]);                                    // 17,11,9, in the pool room's roof
            b.carve(16, 7, 7, 19, 10, 10);
            b.fill(16, 7, 7, 19, 8, 10, 'water');
            // out of the pool under water: east, north round a corner, to the foot of a shaft with a waterfall in it
            b.fill(20, 7, 8, 23, 8, 8, 'water');
            b.fill(23, 7, 4, 23, 8, 7, 'water');
            b.carve(22, 9, 4, 22, 10, 4);                                   // a place to breathe beside the shaft's foot
            at = tunnel([23, 8, 4], [0, 1, 0, 8], level(E, 2));                             // up to the third spring at 23,16,4, on to 25,16,4
            tunnel(at, down(E, 3), level(E, 1));                                            // a dead end the stream runs down: 29,13,4
            // south down a stairway with the other half of that stream, and along to where it meets the fourth
            at = tunnel(at, down(S, 4), level(S, 5));                                       // 25,12,13
            tunnel(at, down(W, 3), level(W, 1));                                            // the dead end both streams run down: 21,9,13
            // up the last stairway east, against the fourth stream, to the goal room a step above its spring
            at = tunnel(at, up(E, 4), level(E, 1));                                         // 30,16,13
            cut(at, 3);
            b.carve(31, 17, 12, 32, 19, 14);

            for (const spring of [[6, 18, 5], [17, 15, 11], [23, 16, 4], [30, 16, 13]]) b.set(...spring, 'water');
        },
    },
    {
        name: 'ruins', tags: ['mixed', 'surface'], about: 'Rough overgrown ground with broken walls, pits, puddles, leaves and rubble between start and goal',
        size: [34, 10, 20], start: [1, 3, 10], goal: { reach: [32, 3, 10] }, kit: [PICK, AXE, BLOCKS], timeout: 150, settle: 3,
        build(b) {
            const rng = seeded(31);
            const keep = [[1, 10], [32, 10]];
            b.fill(0, 0, 0, 33, 1, 19, 'dirt');
            b.fill(0, 2, 0, 33, 2, 19, 'grass_block');
            for (let i = 0; i < 6; i++) { const x = rng.int(4, 28), z = rng.int(1, 16); b.carve(x, 1, z, x + 1, 2, z + rng.int(1, 2)); }
            for (let i = 0; i < 4; i++) { const x = rng.int(4, 27), z = rng.int(1, 15); b.fill(x, 2, z, x + 2, 2, z + 2, 'water'); }
            rough(b, rng, [3, 1, 30, 18], 3, 30, 'dirt', keep);
            rough(b, rng, [3, 1, 30, 18], 3, 12, 'mossy_cobblestone', keep);
            for (const x of [8, 15, 22, 28]) {
                b.fill(x, 3, 0, x, 5, 19, 'stone_bricks');
                speckle(b, rng, [x, 3, 0, x, 5, 19], 14, ['cracked_stone_bricks', 'mossy_stone_bricks', 'air', 'cobweb'], 'stone_bricks');
                for (let i = 0; i < 2; i++) { const z = rng.int(1, 17); b.carve(x, 3, z, x, 4, z + rng.int(0, 1)); }
            }
            for (let i = 0; i < 6; i++) { const x = rng.int(3, 29), z = rng.int(1, 16); b.fill(x, 3, z, x + 2, 5, z + 2, 'oak_leaves[persistent=true]', 'replace air'); }
            clutter(b, rng, [2, 0, 31, 19], 3, 60, [...FLOOR_JUNK, ...GROUND_PLANTS], keep);
            b.carve(0, 3, 9, 2, 5, 11); b.carve(31, 3, 9, 33, 5, 11);
            b.fill(0, 2, 9, 2, 2, 11, 'grass_block'); b.fill(31, 2, 9, 33, 2, 11, 'grass_block');
        },
    },

    // ---- lava ----
    {
        name: 'lava_field', tags: ['lava'], about: 'A winding 1 wide path across a lava field, with a gap of one to jump. The straight line is 5 blocks of lava, too far',
        size: [20, 6, 13], start: [2, 3, 6], goal: { reach: [17, 3, 6] }, kit: [], timeout: 90, settle: 3,
        build(b) {
            b.fill(0, 0, 0, 19, 2, 12, 'stone');
            b.fill(5, 2, 1, 14, 2, 11, 'lava');
            b.fill(5, 3, 0, 14, 5, 0, 'barrier'); b.fill(5, 3, 12, 14, 5, 12, 'barrier');
            b.fill(5, 2, 6, 7, 2, 6, 'stone');
            b.fill(7, 2, 2, 7, 2, 6, 'stone');
            b.fill(7, 2, 2, 13, 2, 2, 'stone');
            b.fill(13, 2, 2, 13, 2, 10, 'stone');
            b.fill(13, 2, 10, 14, 2, 10, 'stone');
            b.set(10, 2, 2, 'lava');                            // a gap of one in the path, to jump
            b.set(13, 5, 6, 'stone');                           // a block low over it further on
        },
    },
    {
        name: 'lava_flow', tags: ['lava', 'tunnel'], about: 'A lava fall floods a sealed corridor. Block it, bridge it or dig around',
        size: [18, 7, 7], start: [2, 1, 3], goal: { reach: [15, 1, 3] }, kit: [PICK, ['cobblestone', 16]], timeout: 150, settle: 16,
        build(b) {
            room(b, 17, 6, 6);
            b.set(8, 5, 3, 'lava');
        },
    },

    // ---- odd blocks ----
    {
        name: 'weird_blocks', tags: ['blocks', 'door', 'water'], timeout: 180, settle: 2,
        about: 'A winding lane of odd footing and odd shapes: ice, slabs, soul sand, a gate in a wall, honey, slime, chests, mud and snow, a path through a wheat field, lily pads, stairs under a low roof, a path through magma, a door, cobwebs, stepping tiles in powder snow, clutter with strange hitboxes, and steps of honey and slime',
        size: [26, 6, 15], start: [1, 1, 2], goal: { reach: [23, 1, 12] }, kit: [],
        protect: [{ box: [21, 0, 1, 24, 0, 8], block: 'farmland' }, { box: [21, 1, 1, 24, 1, 8], block: 'wheat' }, { box: [8, 1, 6, 8, 3, 8], block: 'stone_bricks' }],
        build(b) {
            b.fill(0, 0, 0, 25, 0, 14, 'stone');
            // three lanes joined at alternate ends, with walls that can't be seen between and around them
            b.fill(0, 1, 0, 25, 4, 0, 'barrier'); b.fill(0, 1, 14, 25, 4, 14, 'barrier');
            b.fill(0, 1, 4, 20, 4, 5, 'barrier'); b.fill(5, 1, 9, 25, 4, 10, 'barrier');
            b.fill(0, 1, 6, 0, 4, 13, 'barrier'); b.fill(25, 1, 1, 25, 4, 8, 'barrier');
            // lane 1, going east
            b.fill(3, 0, 1, 5, 0, 3, 'blue_ice');
            b.fill(6, 1, 1, 6, 1, 3, 'stone_slab');
            b.fill(7, 0, 1, 8, 0, 3, 'soul_sand');
            b.fill(9, 1, 1, 9, 1, 3, 'cobblestone_wall'); b.set(9, 1, 3, 'oak_fence_gate[facing=east]');
            b.fill(10, 0, 1, 12, 0, 3, 'honey_block');
            b.fill(13, 0, 1, 14, 0, 3, 'slime_block');
            b.set(15, 1, 1, 'chest[facing=west]'); b.set(15, 1, 2, 'cauldron'); b.set(15, 1, 3, 'composter');
            b.fill(16, 0, 1, 18, 0, 3, 'mud');
            b.fill(17, 1, 1, 18, 1, 3, 'snow[layers=3]');
            // the turn: a wheat field with a path one block wide winding through it
            b.fill(21, 0, 1, 24, 0, 8, 'farmland[moisture=7]');
            b.fill(21, 1, 1, 24, 1, 8, 'wheat[age=7]');
            for (const [x, z] of [[21, 2], [22, 2], [23, 2], [23, 3], [23, 4], [23, 5], [22, 5], [22, 6], [22, 7], [21, 7]]) {
                b.set(x, 1, z, 'air'); b.set(x, 0, z, 'dirt_path');
            }
            // lane 2, going west
            b.fill(16, 0, 6, 19, 0, 8, 'water');
            b.set(19, 1, 6, 'lily_pad'); b.set(18, 1, 7, 'lily_pad'); b.set(17, 1, 8, 'lily_pad'); b.set(16, 1, 7, 'lily_pad');
            b.fill(15, 1, 6, 15, 1, 8, 'oak_stairs[facing=west]');
            b.fill(14, 1, 6, 14, 1, 8, 'oak_planks');
            b.fill(13, 1, 6, 13, 1, 8, 'oak_stairs[facing=east]');
            b.fill(14, 4, 6, 14, 4, 8, 'oak_planks');
            b.fill(10, 0, 6, 12, 0, 8, 'magma_block');
            b.set(12, 0, 8, 'stone'); b.set(11, 0, 8, 'stone'); b.set(11, 0, 7, 'stone'); b.set(10, 0, 7, 'stone'); b.set(10, 0, 6, 'stone');
            b.fill(8, 1, 6, 8, 3, 8, 'stone_bricks');
            b.set(8, 1, 7, 'oak_door[half=lower,facing=east]'); b.set(8, 2, 7, 'oak_door[half=upper,facing=east]');
            b.set(9, 1, 8, 'iron_bars'); b.set(9, 2, 8, 'iron_bars'); b.set(7, 1, 6, 'iron_chain'); b.set(7, 2, 6, 'iron_chain');
            b.fill(5, 1, 6, 6, 2, 7, 'cobweb');
            // the turn: tiles to step on, in powder snow
            b.fill(1, 0, 8, 4, 0, 10, 'powder_snow');
            b.set(2, 0, 8, 'stone'); b.set(2, 0, 9, 'stone'); b.set(3, 0, 9, 'stone'); b.set(3, 0, 10, 'stone');
            // lane 3, going east
            clutter(b, seeded(91), [5, 11, 13, 13], 1, 16, ['anvil', 'lectern', 'hopper', 'brewing_stand', 'end_rod', 'lantern', 'flower_pot',
                'candle[candles=3]', 'cake', 'enchanting_table', 'stonecutter', 'bell', 'skeleton_skull', 'white_bed[part=foot]', 'oak_trapdoor[open=true]', 'scaffolding'], [[3, 11]]);
            b.fill(15, 1, 11, 15, 1, 13, 'honey_block');
            b.fill(17, 0, 11, 19, 0, 13, 'slime_block');
            b.fill(20, 1, 11, 20, 1, 13, 'stone');
            b.set(20, 1, 12, 'stone_stairs[facing=east]');
        },
    },
    {
        name: 'hazard_blocks', tags: ['blocks', 'lava'], timeout: 180,
        about: 'Blocks that hurt, each with one narrow way past: a winding path through magma, steps through a berry thicket, a slalom of cactus between lava holes, a beam over powder snow, a gap in cobwebs, a way round campfires, lava holes in the floor and wither roses',
        size: [34, 7, 7], start: [1, 3, 3], goal: { reach: [32, 3, 3] }, kit: [],
        build(b) {
            b.fill(0, 0, 0, 33, 2, 6, 'stone');
            b.fill(0, 3, 0, 33, 5, 0, 'barrier'); b.fill(0, 3, 6, 33, 5, 6, 'barrier');
            // magma, with a path one block wide that winds through it
            b.fill(3, 2, 1, 7, 2, 5, 'magma_block');
            for (const [x, z] of [[3, 2], [4, 2], [4, 3], [4, 4], [5, 4], [6, 4], [6, 3], [6, 2], [7, 2]]) b.set(x, 2, z, 'stone');
            // a berry thicket, with a way through in steps
            b.fill(9, 2, 1, 12, 2, 5, 'dirt');
            b.fill(9, 3, 1, 12, 3, 5, 'sweet_berry_bush[age=3]');
            for (const [x, z] of [[9, 4], [10, 4], [10, 3], [11, 3], [11, 2], [12, 2]]) b.set(x, 3, z, 'air');
            // cactus in three rows, set so that the way weaves
            b.fill(14, 2, 1, 18, 2, 5, 'sand');
            for (const [x, zs] of [[14, [2, 4]], [16, [3]], [18, [2, 4]]]) for (const z of zs) b.fill(x, 3, z, x, 4, z, 'cactus');
            for (const x of [14, 16, 18]) { b.set(x, 2, 1, 'lava'); b.set(x, 2, 5, 'lava'); }
            // a pit of powder snow with one beam across, and a block low over the beam
            b.fill(20, 1, 1, 22, 2, 5, 'powder_snow');
            b.fill(20, 2, 2, 22, 2, 2, 'stone');
            b.set(21, 5, 2, 'stone');
            // cobwebs with a gap at one side, then campfires with the gap at the other
            b.fill(24, 3, 1, 24, 4, 4, 'cobweb');
            b.fill(26, 3, 2, 26, 3, 5, 'campfire');
            // holes with lava in them, and wither roses
            b.set(28, 2, 2, 'lava'); b.set(28, 2, 4, 'lava'); b.set(29, 2, 3, 'lava');
            b.fill(30, 2, 2, 30, 2, 4, 'dirt');
            b.fill(30, 3, 2, 30, 3, 4, 'wither_rose');
        },
    },

    // ---- entities ----
    {
        name: 'crowd', tags: ['entities'], about: 'Push through a corridor packed with cows, sheep and villagers',
        size: [24, 5, 7], start: [1, 1, 3], goal: { reach: [22, 1, 3] }, kit: [], timeout: 90,
        build(b) {
            b.fill(0, 0, 0, 23, 0, 6, 'grass_block');
            b.fill(0, 1, 0, 23, 3, 0, 'barrier'); b.fill(0, 1, 6, 23, 3, 6, 'barrier');
            b.fill(0, 1, 1, 0, 3, 5, 'barrier'); b.fill(23, 1, 1, 23, 3, 5, 'barrier');
            clutter(b, seeded(10), [3, 1, 20, 5], 1, 14, ['hay_block', 'oak_fence', 'composter', 'short_grass', 'cobblestone_wall', 'barrel', 'poppy']);
            for (let i = 0; i < 14; i++) b.summon('cow', 6 + (i % 7) * 2, 1, 1 + (i % 5));
            for (let i = 0; i < 6; i++) b.summon('sheep', 7 + i * 2, 1, 5 - (i % 4));
            for (let i = 0; i < 4; i++) b.summon('villager', 8 + i * 3, 1, 3);
        },
    },
    {
        name: 'monsters', tags: ['entities'], about: 'Cross a dark, cluttered hall with two zombies in it, armed and armored',
        size: [24, 6, 9], start: [2, 1, 4], goal: { reach: [21, 1, 4] }, timeout: 120,
        kit: [['iron_sword', 1], ['iron_chestplate', 1], ['iron_helmet', 1], ['shield', 1], ['cooked_beef', 8]],
        build(b) {
            room(b, 23, 5, 8);
            b.fill(0, 5, 0, 23, 5, 8, 'stone'); // a roof that can be seen, for the dark: zombies burn in daylight
            const rng = seeded(12);
            for (let i = 0; i < 6; i++) { const x = rng.int(5, 19), z = rng.int(1, 7); b.fill(x, 1, z, x, 4, z, 'cobblestone', 'replace air'); }
            clutter(b, rng, [4, 1, 20, 7], 1, 12, ['cobweb', 'gravel', 'cobblestone', 'stone_slab', 'mossy_cobblestone'], [[2, 4], [21, 4]]);
            for (const [x, z] of [[11, 2], [15, 6]]) b.summon('zombie', x, 1, z, '{PersistenceRequired:1b}');
        },
    },

    // ---- falling blocks and caves ----
    {
        name: 'gravel_tunnel', tags: ['falling', 'tunnel'], about: 'Dig through a sealed room packed to the ceiling with gravel, which keeps falling into the tunnel',
        size: [16, 10, 7], start: [2, 1, 3], goal: { reach: [13, 1, 3] }, kit: [SHOVEL, PICK, BLOCKS], timeout: 180,
        build(b) {
            // barrier all round, floor too, or the way through is to dig along inside the room's own walls instead of the gravel
            room(b, 15, 9, 6, null);
            b.fill(5, 1, 1, 10, 8, 5, 'gravel');
        },
    },
    {
        name: 'cave', tags: ['cave'], about: 'A generated cave with drops, a gravel plug, a flooded dip and a lava pit beside the way',
        size: CAVE_SIZE, start: CAVE_START, goal: { reach: cavePath(11, CAVE_SIZE, CAVE_START).at(-1) }, kit: [PICK, SHOVEL, BLOCKS], timeout: 180, settle: 5,
        build(b) {
            b.fill(0, 0, 0, 33, 19, 23, 'stone');
            const path = carveCave(b, 11, CAVE_SIZE, CAVE_START);
            const mid = path[Math.floor(path.length / 2)];
            b.fill(mid[0] - 1, mid[1], mid[2] - 2, mid[0] + 1, mid[1] + 3, mid[2] + 2, 'gravel');
            const wet = path[4];
            b.carve(wet[0] - 1, wet[1] - 2, wet[2] - 1, wet[0] + 1, wet[1] - 1, wet[2] + 1);
            b.fill(wet[0] - 1, wet[1] - 2, wet[2] - 1, wet[0] + 1, wet[1] - 1, wet[2] + 1, 'water');
            const hot = path[path.length - 4];
            b.fill(hot[0], hot[1] - 1, hot[2] + 2, hot[0] + 1, hot[1] - 1, hot[2] + 3, 'lava');
            b.carve(hot[0], hot[1], hot[2] + 2, hot[0] + 1, hot[1] + 1, hot[2] + 3);
            messUpCave(b, seeded(15), [CAVE_START, path.at(-1)]);
        },
    },
    {
        name: 'cave_dead_ends', tags: ['cave'], about: 'Another generated cave, with dead-end side tunnels and rubble, cobwebs and dripstone everywhere',
        size: CAVE_SIZE, start: CAVE_START, goal: { reach: cavePath(23, CAVE_SIZE, CAVE_START).at(-1) }, kit: [PICK, SHOVEL, BLOCKS], timeout: 180,
        build(b) {
            b.fill(0, 0, 0, 33, 19, 23, 'stone');
            const path = carveCave(b, 23, CAVE_SIZE, CAVE_START);
            const rng = seeded(24);
            for (const from of [path[3], path[7], path[10]]) {
                // a side tunnel that wanders off and stops
                let [x, y, z] = from;
                const dz = z > 11 ? -1 : 1;
                for (let i = 0; i < 5; i++) {
                    z = Math.max(3, Math.min(20, z + dz * 2));
                    x = Math.max(3, Math.min(29, x + rng.int(-1, 1)));
                    y = Math.max(3, Math.min(13, y + rng.int(-1, 1)));
                    b.carve(x - 1, y, z - 1, x + 1, y + 2, z + 1);
                }
            }
            messUpCave(b, rng, [CAVE_START, path.at(-1)]);
        },
    },

    // ---- collecting: here getting the blocks is the goal itself ----
    {
        name: 'collect_logs', tags: ['collect'], about: 'Collect 8 oak logs from three trees, with the upper logs out of reach from the ground',
        size: [20, 14, 14], start: [2, 2, 7], kit: [AXE, BLOCKS], timeout: 180,
        goal: { item: 'oak_log', count: 8, command: { name: 'collectBlocks', params: { type: 'oak_log', num: 8 } } },
        build(b) {
            const rng = seeded(51);
            b.fill(0, 0, 0, 19, 0, 13, 'dirt'); b.fill(0, 1, 0, 19, 1, 13, 'grass_block');
            rough(b, rng, [0, 0, 19, 13], 2, 14, 'dirt', [[2, 7]]);
            for (const [x, z, h] of [[7, 4, 5], [12, 9, 6], [16, 4, 4]]) {
                b.fill(x - 2, h, z - 2, x + 2, h + 2, z + 2, 'oak_leaves[persistent=true]', 'replace air');
                b.fill(x - 1, h + 3, z - 1, x + 1, h + 3, z + 1, 'oak_leaves[persistent=true]', 'replace air');
                b.fill(x, 2, z, x, h + 1, z, 'oak_log');
            }
            clutter(b, rng, [0, 0, 19, 13], 2, 30, GROUND_PLANTS, [[2, 7]]);
        },
    },
    {
        name: 'collect_ore', tags: ['collect', 'cave'], about: 'Mine 4 iron ore from a cave: in the wall, in the ceiling, under the floor and beside lava',
        size: CAVE_SIZE, start: CAVE_START, kit: [PICK, BLOCKS], timeout: 180, settle: 4,
        goal: { item: 'raw_iron', count: 4, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 4 } } },
        build(b) {
            b.fill(0, 0, 0, 33, 19, 23, 'stone');
            const path = carveCave(b, 61, CAVE_SIZE, CAVE_START);
            const [a, c, d, e] = [path[2], path[5], path[8], path[11]];
            b.set(a[0], a[1] + 1, a[2] + 3, 'iron_ore'); b.set(a[0], a[1] + 1, a[2] + 4, 'iron_ore');
            b.set(c[0], c[1] + 4, c[2], 'iron_ore');
            b.set(d[0], d[1] - 1, d[2], 'iron_ore');
            b.set(e[0], e[1], e[2] - 3, 'iron_ore');
            b.carve(e[0] - 1, e[1], e[2] - 2, e[0] + 1, e[1] + 1, e[2] - 2);
            b.fill(e[0] + 1, e[1] - 1, e[2] - 2, e[0] + 1, e[1] - 1, e[2] - 2, 'lava');
        },
    },
    {
        name: 'mine_session', tags: ['collect', 'mine', 'lava', 'water', 'falling', 'long'], timeout: 300, settle: 6,
        about: 'A long mining session: 20 iron ore from about 45 scattered through a block of rock 36 by 36 and 20 deep, mixed with gravel, dirt, sand and other ores, with small caves and pockets of water and lava. Some of the ore is beside lava and some under water',
        size: [36, 25, 36], start: [18, 20, 18], kit: [['diamond_pickaxe', 1], ['iron_shovel', 1], ['cobblestone', 32]],
        goal: { item: 'raw_iron', count: 20, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 20 } } },
        build(b) {
            const rng = seeded(301);
            b.fill(0, 0, 0, 35, 19, 35, 'stone');
            b.fill(0, 0, 0, 35, 4, 35, 'deepslate');
            const box = (w, h, d, [lx, hx] = [1, 34], [ly, hy] = [1, 18]) => {
                const x = rng.int(lx, hx - w), y = rng.int(ly, hy - h), z = rng.int(lx, hx - d);
                return [x, y, z, x + w, y + h, z + d];
            };
            // other rock and earth all through it
            for (let i = 0; i < 110; i++)
                b.fill(...box(rng.int(0, 4), rng.int(0, 2), rng.int(0, 4)), rng.pick(['dirt', 'gravel', 'gravel', 'andesite', 'granite', 'diorite', 'tuff', 'cobblestone', 'coal_ore', 'copper_ore', 'sand', 'clay']));
            // small caves
            for (let i = 0; i < 6; i++) {
                const [x, y, z, x2, y2, z2] = box(rng.int(3, 5), rng.int(2, 3), rng.int(2, 4), [3, 32], [2, 16]);
                b.carve(x, y, z, x2, y2, z2);
                b.carve(x + 2, y, z + 1, x2 + 2, y + 2, z2 + 2);
            }
            // pockets of water and of lava, shut in by rock
            const pockets = [];
            for (let i = 0; i < 12; i++) {
                const pocket = box(rng.int(1, 2), rng.int(1, 2), rng.int(1, 2), [4, 31], [2, 15]);
                b.fill(...pocket, i % 2 ? 'lava' : 'water');
                pockets.push(pocket);
            }
            // the ore: veins anywhere, then ore beside four of the lava pockets and under four of the water ones
            for (let i = 0; i < 18; i++) b.fill(...box(rng.int(0, 1), 0, rng.int(0, 1)), 'iron_ore');
            pockets.slice(0, 8).forEach(([x, y, z, x2, , z2], i) => {
                if (i % 2) b.set(x - 1, y, rng.int(z, z2), 'iron_ore');
                else b.set(rng.int(x, x2), y, rng.int(z, z2), 'iron_ore');
            });
        },
    },
    {
        name: 'collect_seabed', tags: ['collect', 'water', 'mine'], timeout: 300, settle: 3,
        about: 'Mine 9 iron ore from a lake, all of it under water: 5 in the bed of the shallows 2 down, 3 in the far wall 5 down, and 4 in the bed of the deep end 10 down, further than a breath lasts for the digging',
        size: [26, 16, 16], start: [2, 13, 8], kit: [['iron_pickaxe', 1], BLOCKS],
        goal: { item: 'raw_iron', count: 9, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 9 } } },
        build(b) {
            b.fill(0, 0, 0, 25, 12, 15, 'stone');
            b.fill(6, 11, 2, 13, 12, 13, 'water');                          // the shallows, 2 deep
            b.fill(14, 3, 2, 23, 12, 13, 'water');                          // the deep end, 10 deep
            const rng = seeded(302);
            speckle(b, rng, [6, 10, 2, 13, 10, 13], 30, ['gravel', 'sand', 'clay', 'dirt']);
            speckle(b, rng, [14, 2, 2, 23, 2, 13], 40, ['gravel', 'sand', 'clay', 'dirt']);
            for (const [x, z] of [[7, 4], [9, 11], [11, 6], [12, 12], [8, 8]]) b.set(x, 10, z, 'iron_ore');
            for (const [y, z] of [[7, 4], [8, 8], [7, 11]]) b.set(24, y, z, 'iron_ore');
            for (const [x, z] of [[16, 4], [19, 11], [21, 6], [17, 9]]) b.set(x, 2, z, 'iron_ore');
            for (const [x, z] of [[15, 12], [20, 3], [22, 9], [18, 6]]) b.fill(x, 3, z, x, rng.int(5, 8), z, 'kelp_plant');
        },
    },
    {
        name: 'mine_waterfall', tags: ['collect', 'water', 'mine'], timeout: 300, spill: true,
        about: 'Mine 8 of 10 iron ore up a shaft 45 high, where every ore holds water back. The shaft is five by five with a stair of single steps winding up its wall, dry to begin with: nothing flows until an ore is taken. Each ore is beside a step, a quarter turn and four steps on from the last, and each keeps water in a different way: a hidden pocket behind it, a pocket over the roof of a niche, a pond in an alcove with the ore as its rim, a pocket to the side of a niche, and a pocket under a niche floor. Whatever is let out falls down the shaft onto everything below. Sixteen blocks to plug with. Water beyond what was built counts as flooded',
        size: [15, 47, 15], start: [7, 1, 7], kit: [['iron_pickaxe', 1], BLOCKS],
        goal: { item: 'raw_iron', count: 8, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 8 } } },
        build(b) {
            b.fill(0, 0, 0, 14, 46, 14, 'stone');
            speckle(b, seeded(404), [0, 0, 0, 14, 46, 14], 300, ['andesite', 'granite', 'diorite', 'tuff']);
            b.carve(5, 1, 5, 9, 45, 9);
            // the stair: one block a step, round the shaft's wall, each a block up and a block on from the last
            const ring = [[5, 5], [6, 5], [7, 5], [8, 5], [9, 5], [9, 6], [9, 7], [9, 8], [9, 9], [8, 9], [7, 9], [6, 9], [5, 9], [5, 8], [5, 7], [5, 6]];
            for (let i = 0; i < 40; i++) b.set(ring[i % 16][0], 1 + i, ring[i % 16][1], 'stone_bricks');
            const kinds = ['behind', 'above', 'pond', 'side', 'below'];
            for (let n = 0; n < 10; n++) {
                const i = 2 + n * 4;                                        // the step it is beside: the middle of a side of the shaft
                const [rx, rz] = ring[i % 16];
                const [ox, oz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][Math.floor((i % 16) / 4)]; // out of the shaft, into the rock
                const [tx, tz] = [-oz, ox];                                 // along the wall
                const f = i + 2;                                            // where an agent's feet are on that step
                const at = (out, along, y) => [rx + ox * out + tx * along, y, rz + oz * out + tz * along];
                const put = (block, ...cells) => { for (const cell of cells) b.set(...cell, block); };
                const niche = (deep) => { for (let out = 1; out <= deep; out++) b.carve(...at(out, 0, f), ...at(out, 0, f + 1)); };
                // water is never put in the wall's own face, where it would be open to the shaft: always a block in
                const kind = kinds[n % 5];
                if (kind === 'behind') { put('iron_ore', at(1, 0, f + 1)); put('water', at(2, 0, f + 1), at(2, 0, f + 2)); }
                if (kind === 'above') { niche(2); put('iron_ore', at(2, 0, f + 2)); put('water', at(2, 0, f + 3), at(2, 0, f + 4)); }
                if (kind === 'pond') {
                    // an alcove a step up, its floor a pond two long, and the ore the rim that keeps it from the shaft
                    b.carve(...at(1, 0, f + 1), ...at(3, 0, f + 2));
                    put('iron_ore', at(1, 0, f)); put('water', at(2, 0, f), at(3, 0, f));
                }
                if (kind === 'side') { niche(2); put('iron_ore', at(2, 1, f + 1)); put('water', at(2, 2, f + 1), at(2, 2, f + 2)); }
                if (kind === 'below') { niche(2); put('iron_ore', at(2, 0, f - 1)); put('water', at(2, 0, f - 2), at(2, 0, f - 3)); }
            }
        },
    },
    {
        name: 'mine_flooded', tags: ['collect', 'water', 'lava', 'mine', 'cave'], timeout: 300, settle: 20,
        about: 'Mine all twelve iron ore in a cave that water is already running through: there are only twelve, and each has a face showing. A cascade comes down a hall nine wide, over ten ledges each a block lower than the last, in one sheet from a row of springs along its top, with lava pouring out of the ceiling half way down. Its bottom ledge opens into a room where a spring falls from the roof and lava runs down a wall, and from that room a tunnel one wide, full of water, runs to a dead end. Seven of the ore are in the cascade: three in the faces of its steps behind the falling water, two as a vein up a side wall, one low in the other wall and one in the ceiling. Three are in the room, by the lava, high in the wall between the lava and the spring, and under the water on the floor, and two in the tunnel, half way along and at its end. What is mined drops into moving water',
        size: [36, 23, 26], start: [10, 8, 19], kit: [['iron_pickaxe', 1], ['cobblestone', 32]],
        goal: { item: 'raw_iron', count: 12, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 12 } } },
        build(b) {
            b.fill(0, 0, 0, 35, 22, 25, 'stone');
            speckle(b, seeded(505), [0, 0, 0, 35, 22, 25], 500, ['andesite', 'granite', 'diorite', 'tuff', 'cobblestone']);
            const ore = (...cells) => { for (const [x, y, z] of cells) b.set(x, y, z, 'iron_ore'); };

            // the room, feet at y 8: a spring falls from the roof, lava comes down the east wall, and the tunnel's
            // water runs out over the floor
            b.carve(9, 8, 18, 19, 12, 23);
            b.set(15, 12, 20, 'water');
            b.set(18, 12, 19, 'lava');
            ore([20, 10, 19], [12, 7, 21]);                                 // in the wall by the lava, and in the floor
            ore([17, 11, 17]);                                              // high in the north wall, between the spring and the lava
            // the tunnel west from it: one wide, two high, full of water, to a dead end
            b.fill(2, 8, 22, 8, 9, 22, 'water');
            ore([5, 9, 21], [1, 9, 22]);                                    // in its wall half way, and at its end

            // the cascade: a hall nine wide with ten ledges two deep, each a block lower than the last, and a spring
            // in every block along the back of the top one, so the water comes down as one sheet. Lava pours out
            // of the ceiling half way down. The bottom ledge opens into the room
            for (let k = 0; k < 10; k++) b.carve(24, 17 - k, 3 + 2 * k, 32, 21 - k, 4 + 2 * k);
            b.fill(24, 17, 3, 32, 17, 3, 'water');
            b.set(30, 16, 13, 'lava');                                      // out of the ceiling over the sixth ledge, half way down
            b.carve(20, 8, 21, 23, 9, 21);
            ore([28, 16, 4], [26, 13, 10], [30, 10, 16]);                   // in the faces of the steps, behind the falling water
            ore([33, 14, 9], [33, 15, 9]);                                  // a vein up the east wall
            ore([23, 9, 19]);                                               // low in the west wall, a ledge from the bottom
            ore([28, 18, 12]);                                              // ceiling
        },
    },
    {
        name: 'collect_pools', tags: ['collect', 'water', 'mine', 'cave'], timeout: 300, spill: true,
        about: 'Mine 20 of 35 iron ore from caves on three levels with still water in them. 22 are in two veins, each at the top of a dead-end stairway one wide and wrapped round a pocket of water: the first ore out lets the water down the stairway, and the rest is mined in it. 6 hold a pool back from a stairway, a pit or a corridor under it. 3 are beside sunk pools and 4 are dry. Water let out counts as flooding',
        size: [30, 20, 20], start: [3, 15, 3], kit: [['iron_pickaxe', 1], BLOCKS],
        goal: { item: 'raw_iron', count: 20, command: { name: 'collectBlocks', params: { type: 'iron_ore', num: 20 } } },
        build(b) {
            b.fill(0, 0, 0, 29, 19, 19, 'stone');
            speckle(b, seeded(303), [0, 0, 0, 29, 19, 19], 400, ['andesite', 'granite', 'diorite', 'tuff', 'cobblestone', 'dirt']);
            const ore = (...spots) => { for (const [x, y, z] of spots) b.set(x, y, z, 'iron_ore'); };
            const stairs = (x, y, z, dx, dz, steps) => { for (let i = 1; i <= steps; i++) b.carve(x + dx * i, y - i, z + dz * i, x + dx * i, y - i + 2, z + dz * i); };

            // ---- top level, feet at y 15 ----
            b.carve(2, 15, 2, 7, 17, 7);                                    // start chamber
            b.carve(8, 15, 4, 14, 16, 4);
            b.carve(15, 15, 2, 22, 17, 9);                                  // a chamber with a pool sunk in its floor
            b.fill(17, 13, 4, 20, 14, 7, 'water');
            b.carve(23, 15, 8, 24, 16, 8);
            b.carve(25, 15, 8, 25, 17, 8);
            stairs(25, 15, 8, 0, 1, 6);                                     // a stairway south, down to 25,9,14
            // a raised pond beside the top of the stairway, held back by a rim two high
            b.carve(26, 17, 7, 28, 18, 9);
            b.fill(27, 15, 7, 28, 16, 9, 'water');
            b.fill(26, 15, 7, 26, 16, 9, 'stone');

            // ---- middle level, feet at y 9 ----
            b.carve(9, 9, 14, 24, 10, 14);
            b.carve(12, 9, 11, 20, 11, 17);                                 // a chamber with a pool in the floor and a pit south of it
            b.fill(14, 7, 13, 18, 8, 15, 'water');
            b.fill(14, 7, 16, 18, 8, 16, 'stone');                          // the strip of floor between pool and pit
            b.carve(14, 3, 17, 18, 11, 18);
            b.carve(3, 9, 12, 8, 11, 17);                                   // the west chamber: a pool, and a dry pit beside it
            b.fill(3, 8, 15, 5, 8, 17, 'water');
            b.carve(7, 8, 15, 8, 8, 17);
            b.carve(5, 9, 11, 5, 11, 11);
            stairs(5, 9, 11, 0, -1, 6);                                     // a stairway north, down to 5,3,5

            // ---- bottom level, feet at y 3 ----
            b.carve(3, 3, 2, 12, 5, 6);                                     // a chamber with a shallow pool
            b.fill(7, 2, 2, 11, 2, 5, 'water');
            b.carve(13, 3, 4, 22, 5, 4);                                    // a corridor east, under a pocket of water in the rock
            b.fill(16, 7, 3, 18, 8, 5, 'water');
            b.carve(22, 3, 5, 22, 4, 16);
            b.carve(21, 3, 16, 21, 4, 16);
            b.carve(13, 3, 15, 20, 5, 18);                                  // the chamber at the foot of the pit

            // dry ore, in walls away from any water
            ore([10, 16, 3], [23, 16, 4], [4, 4, 1], [12, 3, 16]);
            // beside a sunk pool: the water fills the hole, or the small pit beside the west pool, and stops
            ore([16, 14, 5], [13, 8, 14], [6, 8, 16]);
            // holding the pond back from the stairway, the middle pool back from the pit, and the pocket up over the corridor
            ore([26, 15, 8], [26, 16, 8], [16, 8, 16], [15, 7, 16], [17, 6, 4], [16, 6, 4]);

            // a vein at the top of a dead-end stairway up from the bottom corridor, wrapped round two blocks of water
            for (let i = 1; i <= 4; i++) b.carve(22 + i, 3 + i, 10, 22 + i, 5 + i, 10);     // up east to 26,7,10
            ore([27, 7, 10], [27, 8, 10], [28, 7, 9], [28, 8, 9], [28, 7, 11], [28, 8, 11], [29, 7, 10], [29, 8, 10], [28, 9, 10], [28, 6, 10]);
            b.fill(28, 7, 10, 28, 8, 10, 'water');
            // and a longer one up from the middle corridor, round four blocks of water
            for (let i = 1; i <= 4; i++) b.carve(10, 9 + i, 14 - i, 10, 11 + i, 14 - i);    // up north to 10,13,10
            b.fill(9, 13, 6, 11, 14, 9, 'iron_ore');
            b.fill(9, 13, 9, 9, 14, 9, 'stone'); b.fill(11, 13, 9, 11, 14, 9, 'stone');
            b.fill(9, 13, 6, 9, 14, 6, 'stone'); b.fill(11, 13, 6, 11, 14, 6, 'stone');
            b.fill(10, 13, 7, 10, 14, 8, 'water');
        },
    },
    {
        name: 'collect_sand', tags: ['collect', 'water'], about: 'Collect 10 sand from a beach, where most of it is under water',
        size: [18, 8, 12], start: [2, 4, 6], kit: [SHOVEL, BLOCKS], timeout: 150,
        goal: { item: 'sand', count: 10, command: { name: 'collectBlocks', params: { type: 'sand', num: 10 } } },
        build(b) {
            b.fill(0, 0, 0, 17, 3, 11, 'stone');
            b.fill(0, 3, 0, 5, 3, 11, 'grass_block');
            b.fill(6, 3, 1, 7, 3, 10, 'sand');
            b.fill(8, 2, 1, 16, 3, 10, 'water');
            b.fill(8, 1, 1, 16, 1, 10, 'sand');
            b.fill(6, 4, 0, 17, 5, 0, 'barrier'); b.fill(6, 4, 11, 17, 5, 11, 'barrier'); b.fill(17, 4, 1, 17, 5, 10, 'barrier');
            b.fill(6, 3, 3, 7, 3, 8, 'gravel');
        },
    },

    // only 6 sand is away from the water. with blocks to plug holes the bot is asked for 10, so 4 must come from
    // the dam. with none it is asked for 6, and should leave the dam alone though some of it is nearer
    ...[['collect_dam', [SHOVEL, BLOCKS], 10, 'With blocks to plug the holes, and more wanted than there is dry sand'],
        ['collect_dam_bare', [SHOVEL], 6, 'With nothing to plug holes, and just enough dry sand']].map(([name, kit, count, how]) => ({
        name, tags: ['collect', 'water'], kit, timeout: 150, settle: 2,
        about: `Collect sand on a terrace where half of it is a dam holding a pond back from a drop. ${how}. Water below the drop counts as flooding`,
        size: [16, 10, 12], start: [5, 6, 1],
        goal: { item: 'sand', count, command: { name: 'collectBlocks', params: { type: 'sand', num: count } } },
        dry: [[10, 1, 0, 15, 6, 11]],
        build(b) {
            b.fill(0, 0, 0, 15, 0, 11, 'stone');
            b.fill(0, 1, 0, 9, 5, 11, 'stone');                 // the terrace, 5 above the low ground east of it
            b.fill(6, 5, 3, 8, 5, 8, 'water');                  // a pond one deep at the terrace's edge
            b.fill(9, 5, 3, 9, 5, 8, 'sand');                   // the dam: 6 sand between the pond and the drop
            b.fill(1, 5, 4, 2, 5, 6, 'sand');                   // 6 sand well away from the water
        },
    })),

    {
        name: 'collect_obsidian', tags: ['collect', 'lava', 'water'], timeout: 300, settle: 4,
        about: 'Mine 5 obsidian where a lava pool meets water. Some is the rim of the lava, some a crust over it, some between the lava and the water, and two blocks are safely off to the side',
        size: [16, 8, 13], start: [3, 3, 5], kit: [['diamond_pickaxe', 1], BLOCKS],
        goal: { item: 'obsidian', count: 5, command: { name: 'collectBlocks', params: { type: 'obsidian', num: 5 } } },
        build(b) {
            b.fill(0, 0, 0, 15, 2, 12, 'stone');
            b.fill(8, 2, 3, 12, 2, 6, 'lava');                  // the lava pool, one deep
            b.fill(8, 1, 3, 9, 1, 6, 'lava');                   // and two deep at its near end
            b.fill(8, 2, 4, 8, 2, 5, 'obsidian');               // a crust over the deep part: mine it and fall in
            b.fill(7, 2, 3, 7, 2, 6, 'obsidian');               // the rim on the near side: mine it and the lava comes out
            b.fill(8, 2, 8, 12, 2, 10, 'water');                // the water pool beside it
            b.fill(8, 2, 7, 12, 2, 7, 'obsidian');              // where they meet
            b.fill(13, 2, 9, 13, 2, 10, 'obsidian');            // two that touch only water
            clutter(b, seeded(82), [0, 0, 6, 12], 3, 10, ['cobblestone', 'gravel', 'andesite', 'stone_slab'], [[3, 5]]);
        },
    },

    // ---- everything together ----
    {
        name: 'farm_house', tags: ['mixed', 'door', 'ladder'], about: 'Through a fenced wheat farm by its gates and into a house loft, leaving it all intact',
        size: [26, 10, 16], start: [1, 1, 7], goal: { reach: [17, 5, 6], radius: 1.5 }, timeout: 150,
        kit: [PICK, AXE, ['cobblestone', 16], ['dirt', 16]],
        protect: [
            { box: [3, 1, 3, 12, 1, 12], block: 'oak_fence' }, { box: [5, 0, 5, 10, 0, 10], block: 'farmland' },
            { box: [5, 1, 5, 10, 1, 10], block: 'wheat' }, { box: [15, 0, 4, 22, 8, 11], block: 'oak_planks' },
            { box: [15, 0, 4, 22, 8, 11], block: 'glass' },
        ],
        build(b) {
            b.fill(0, 0, 0, 25, 0, 15, 'grass_block');
            b.fill(3, 1, 3, 12, 1, 12, 'oak_fence', 'hollow');
            b.carve(4, 1, 4, 11, 1, 11);
            b.set(3, 1, 7, 'oak_fence_gate[facing=east]'); b.set(12, 1, 7, 'oak_fence_gate[facing=east]');
            b.fill(5, 0, 5, 10, 0, 10, 'farmland[moisture=7]');
            b.fill(5, 1, 5, 10, 1, 10, 'wheat[age=7]');
            b.fill(4, 0, 7, 11, 0, 7, 'dirt_path'); b.carve(5, 1, 7, 10, 1, 7);
            b.fill(15, 0, 4, 22, 8, 11, 'oak_planks', 'hollow');
            b.fill(16, 4, 5, 21, 4, 10, 'oak_planks');
            b.carve(21, 4, 10, 21, 4, 10);
            b.fill(21, 1, 10, 21, 4, 10, 'ladder[facing=west]');
            b.set(15, 1, 7, 'oak_door[half=lower,facing=east]'); b.set(15, 2, 7, 'oak_door[half=upper,facing=east]');
            b.set(15, 2, 5, 'glass'); b.set(15, 2, 9, 'glass'); b.set(22, 6, 7, 'glass'); b.set(18, 6, 4, 'glass');
            b.set(16, 1, 5, 'crafting_table'); b.set(16, 1, 10, 'chest[facing=east]'); b.set(21, 1, 5, 'furnace[facing=west]');
            const rng = seeded(13);
            clutter(b, rng, [0, 0, 2, 15], 1, 12, [...FLOOR_JUNK, ...GROUND_PLANTS], [[1, 7], [2, 7]]);
            clutter(b, rng, [13, 0, 14, 15], 1, 8, [...FLOOR_JUNK, ...GROUND_PLANTS], [[13, 7], [14, 7]]);
            clutter(b, rng, [3, 13, 25, 15], 1, 14, [...FLOOR_JUNK, ...GROUND_PLANTS]);
            clutter(b, rng, [17, 5, 20, 9], 1, 4, ['barrel', 'white_carpet', 'bookshelf', 'oak_stairs'], [[16, 7], [17, 7], [21, 10], [20, 10]]);
            clutter(b, rng, [16, 5, 20, 9], 5, 5, ['barrel', 'white_carpet', 'bookshelf', 'hay_block'], [[17, 6], [21, 10], [20, 10]]);
            for (const [x, z] of [[7, 4], [8, 11], [4, 9]]) b.summon('chicken', x, 1, z);
        },
    },
    {
        name: 'mine', tags: ['mixed', 'ladder', 'water', 'lava', 'cave'], about: 'Down a ladder shaft, along a gallery past water and lava, and down a drop to a chamber',
        size: [22, 25, 12], start: [2, 21, 6], goal: { reach: [10, 3, 6] }, kit: [['iron_pickaxe', 1], ['cobblestone', 16]], timeout: 180, settle: 5,
        build(b) {
            b.fill(0, 0, 0, 21, 20, 11, 'stone');
            b.carve(4, 11, 6, 4, 20, 6);
            b.fill(4, 11, 6, 4, 20, 6, 'ladder[facing=east]');
            b.carve(5, 11, 5, 18, 13, 7);
            b.carve(8, 9, 5, 10, 10, 7); b.fill(8, 9, 5, 10, 10, 7, 'water');
            b.fill(13, 10, 7, 15, 10, 7, 'lava');
            b.fill(13, 11, 6, 15, 11, 6, 'gravel');
            b.carve(18, 5, 6, 18, 10, 6);
            b.carve(8, 3, 4, 19, 5, 8);
            b.carve(17, 1, 5, 19, 2, 7); b.fill(17, 1, 5, 19, 2, 7, 'water');
            b.fill(8, 2, 8, 14, 2, 8, 'lava');
            const rng = seeded(14);
            speckle(b, rng, [1, 1, 1, 20, 19, 10], 150);
            clutter(b, rng, [5, 5, 18, 7], 11, 6, ['cobweb', 'gravel', 'cobblestone', 'stone_slab'], [[5, 6], [18, 6]]);
            clutter(b, rng, [8, 4, 16, 7], 3, 8, ['cobweb', 'gravel', 'cobblestone', 'stone_slab', 'pointed_dripstone'], [[10, 6], [18, 6]]);
        },
    },
    {
        name: 'gauntlet', tags: ['mixed'], about: 'A door, a pool, a gravel wall, ice, a gate, a lava pit, a gap, a stone wall and a tower, in a row',
        size: [48, 12, 7], start: [1, 3, 3], goal: { reach: [44, 9, 3] }, kit: [PICK, SHOVEL, ['dirt', 24]], timeout: 180, settle: 3,
        build(b) {
            // barrier all round, floor included, so the only way is through the obstacles: not over, under or around
            b.fill(0, 0, 0, 47, 2, 6, 'barrier');
            b.fill(0, 3, 0, 47, 10, 0, 'barrier'); b.fill(0, 3, 6, 47, 10, 6, 'barrier');
            b.fill(0, 7, 0, 40, 7, 6, 'barrier'); b.fill(0, 3, 1, 0, 6, 5, 'barrier'); b.fill(47, 3, 1, 47, 10, 5, 'barrier');
            b.fill(3, 3, 1, 3, 6, 5, 'oak_planks');
            b.set(3, 3, 3, 'oak_door[half=lower,facing=east]'); b.set(3, 4, 3, 'oak_door[half=upper,facing=east]');
            b.fill(6, 1, 1, 9, 2, 5, 'water');
            // a gap is left over the gravel. the pathfinder won't dig a block that has gravel on top of it, so a wall
            // of it up to the roof can't be passed at all. gravel_tunnel tests that on its own
            b.fill(12, 3, 1, 14, 5, 5, 'gravel');
            b.fill(17, 2, 1, 20, 2, 5, 'packed_ice');
            b.fill(22, 3, 1, 22, 3, 5, 'oak_fence'); b.set(22, 3, 2, 'oak_fence_gate[facing=east]');
            b.fill(25, 2, 1, 28, 2, 4, 'lava');
            b.carve(31, 1, 1, 32, 2, 5);
            b.fill(36, 3, 1, 38, 6, 5, 'stone');
            b.fill(43, 8, 2, 45, 8, 4, 'smooth_stone');
            clutter(b, seeded(16), [4, 1, 40, 5], 3, 16, ['cobblestone', 'gravel', 'stone_slab', 'cobweb', 'mossy_cobblestone', 'barrel'], [[1, 3], [2, 3], [4, 3], [21, 2], [23, 2]]);
        },
    },
];
