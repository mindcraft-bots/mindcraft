// The utility courses: the small things an agent does with its hands, in places that make them hard. Each is
// built by hand.
//
//   give_*     One agent hands items to another that stands somewhere awkward or dangerous. The one given to is
//              idle with item_collecting on. The giver is told to give again whenever it still holds some. Passed
//              when the other holds them all, failed the moment any are destroyed. Two agents, run by lib/team.js.
//   bucket_*   One agent empties a bucket on a block marked with emerald, or fills one from a spring, pool or
//              hole. It gets one try: the command is given once, and what the world looks like when it ends is
//              the result.
//
//   node tests/challenges/courses/run.js --suite utility --solutions base
//   node tests/challenges/courses/run.js --suite utility --tags give
//   node tests/challenges/courses/run.js --suite utility --courses give_closet --repeats 10

import { seeded } from '../../lib/cell.js';
import { clutter, rough, speckle, FLOOR_JUNK } from '../../lib/parts.js';

export const settings = {
    title: 'utility challenge',
    difficulty: 'easy',
    time: 'noon',
    evaluated: false, // beside the evaluation, like the arenas, until it has been looked at
};

const FLOOR = 4; // the top layer of the ground in most courses: deep enough for a pit under it
const Y = FLOOR + 1; // where things stand
const MARKER = 'emerald_block';
const ROCK = ['stone', 'cobblestone', 'andesite', 'tuff', 'blackstone', 'basalt'];

/** Solid ground up to FLOOR, with patches of other rock in its top layer. */
function ground(b, [sx, , sz], rng, top = 'stone') {
    b.fill(0, 0, 0, sx - 1, FLOOR, sz - 1, top);
    for (let i = 0; i < 6; i++) {
        const x = rng.int(0, sx - 3), z = rng.int(0, sz - 3);
        b.fill(x, FLOOR, z, x + rng.int(0, 2), FLOOR, z + rng.int(0, 2), rng.pick(['coarse_dirt', 'gravel', 'andesite', 'cobblestone', 'tuff']));
    }
}

/** A lake of lava over the whole floor, one deep, on rock. Platforms and paths are built up out of it. */
function lavaLake(b, [sx, , sz]) {
    b.fill(0, 0, 0, sx - 1, FLOOR - 1, sz - 1, 'stone');
    b.fill(0, FLOOR, 0, sx - 1, FLOOR, sz - 1, 'lava');
}

// ---- giving ----

const give = (name, about, { size, giver, taker, item, kit = [], taker_kit = [], tags = [], timeout = 90, build }) => ({
    name: `give_${name}`, tags: ['give', ...tags], timeout, settle: 2,
    about: `Give ${item[1]} ${item[0].replace(/_/g, ' ')} to an agent ${about}`,
    size, start: giver, kit: [item, ...kit],
    agents: { mode: 'team', size: 2 },
    partner: { start: taker, kit: taker_kit, modes: { item_collecting: true, unstuck: false } },
    goal: { give: { item: item[0], count: item[1] } },
    build,
});

/** Where a narrow path of single blocks goes: every cell between the corners given, one step at a time. */
function pathCells(corners) {
    const cells = [[...corners[0]]];
    for (const [tx, tz] of corners.slice(1)) {
        let [x, z] = cells[cells.length - 1];
        while (x !== tx || z !== tz) {
            if (x !== tx) x += Math.sign(tx - x); else z += Math.sign(tz - z);
            cells.push([x, z]);
        }
    }
    return cells;
}
const JAGGED = pathCells([[2, 5], [5, 5], [5, 2], [9, 2], [9, 8], [13, 8], [13, 4], [17, 4], [17, 6], [19, 6]]);
const JAGGED_TOPS = JAGGED.map((_, i) => FLOOR + [0, 0, 1, 1, 2, 1, 1, 0, 1, 2, 2, 1, 0, 0, 1][i % 15]);

const GIVES = [
    give('clutter', 'across ground strewn with junk. The plain case.', {
        size: [19, 12, 13], giver: [2, Y, 6], taker: [15, Y, 6], item: ['iron_ingot', 5],
        build: (b) => {
            const rng = seeded(11);
            ground(b, [19, 12, 13], rng);
            const keep = [[2, 6], [15, 6]];
            clutter(b, rng, [4, 1, 17, 11], Y, 40, FLOOR_JUNK, keep);
            rough(b, rng, [5, 2, 16, 10], Y, 6, 'cobblestone', keep);
        },
    }),
    give('jagged', 'at the far end of a winding path one block wide, up and down by a block at a time, with teeth of rock beside it, over lava.', {
        size: [21, 13, 11], giver: [JAGGED[0][0], JAGGED_TOPS[0] + 1, JAGGED[0][1]], item: ['diamond', 2],
        taker: [JAGGED.at(-1)[0], JAGGED_TOPS.at(-1) + 1, JAGGED.at(-1)[1]],
        build: (b) => {
            const size = [21, 13, 11];
            lavaLake(b, size);
            const on_path = new Set(JAGGED.map(([x, z]) => `${x},${z}`));
            JAGGED.forEach(([x, z], i) => b.fill(x, FLOOR, z, x, JAGGED_TOPS[i], z, ROCK[i % ROCK.length]));
            // teeth: columns of rock beside the path and higher than it, so it is hemmed in and ragged to look at
            JAGGED.forEach(([x, z], i) => {
                if (i % 3 !== 1) return;
                const [tx, tz] = i % 2 ? [x, z + 1] : [x + (i % 4 ? 1 : -1), z - 1];
                if (on_path.has(`${tx},${tz}`) || tx < 0 || tz < 0 || tx > 20 || tz > 10) return;
                b.fill(tx, FLOOR, tz, tx, JAGGED_TOPS[i] + 1 + (i % 2), tz, i % 2 ? 'basalt' : 'dripstone_block');
            });
        },
    }),
    give('lava_gap', 'on a platform two blocks square in a lake of lava, three blocks from the giver\'s own. Nothing to bridge with.', {
        size: [15, 11, 11], giver: [4, Y, 5], taker: [8, Y, 5], item: ['diamond_pickaxe', 1],
        build: (b) => {
            lavaLake(b, [15, 11, 11]);
            b.fill(3, FLOOR, 4, 4, FLOOR, 5, 'blackstone');
            b.fill(8, FLOOR, 4, 9, FLOOR, 5, 'blackstone');
        },
    }),
    give('lava_bridge', 'on a platform two blocks square in a lake of lava, six blocks from the giver\'s own. The giver has 16 dirt.', {
        size: [17, 11, 11], giver: [3, Y, 5], taker: [11, Y, 5], item: ['bread', 3], kit: [['dirt', 16]],
        build: (b) => {
            lavaLake(b, [17, 11, 11]);
            b.fill(2, FLOOR, 4, 3, FLOOR, 5, 'blackstone');
            b.fill(10, FLOOR, 4, 11, FLOOR, 5, 'blackstone');
        },
    }),
    give('lava_island', 'that shares one island with the giver, three blocks by two, with lava on every side of them both. What rolls off is gone.', {
        size: [13, 11, 11], giver: [5, Y, 5], taker: [7, Y, 5], item: ['diamond', 2],
        build: (b) => {
            lavaLake(b, [13, 11, 11]);
            b.fill(5, FLOOR, 4, 7, FLOOR, 5, 'blackstone');
        },
    }),
    give('step_down', 'that stands one block lower, at the foot of the ledge the giver is on, with lava to either side of it.', {
        size: [15, 12, 11], giver: [4, Y + 1, 5], taker: [7, Y, 5], item: ['coal', 6],
        build: (b) => {
            const rng = seeded(21);
            ground(b, [15, 12, 11], rng);
            b.fill(0, Y, 0, 6, Y, 10, 'stone');
            b.set(7, FLOOR, 3, 'lava'); b.set(7, FLOOR, 7, 'lava'); b.set(8, FLOOR, 4, 'lava');
            rough(b, rng, [9, 1, 13, 9], Y, 4, 'cobblestone', [[7, 5]]);
        },
    }),
    give('drop_down', 'that stands two blocks lower, at the foot of the cliff the giver is on, with lava and fire about its feet.', {
        size: [15, 13, 11], giver: [4, Y + 2, 5], taker: [7, Y, 5], item: ['iron_sword', 1],
        build: (b) => {
            const rng = seeded(22);
            ground(b, [15, 13, 11], rng);
            b.fill(0, Y, 0, 6, Y + 1, 10, 'stone');
            b.fill(6, Y + 1, 0, 6, Y + 1, 2, 'air'); b.fill(6, Y + 1, 8, 6, Y + 1, 10, 'air'); // a ragged edge
            b.set(8, FLOOR, 4, 'lava'); b.set(8, FLOOR, 6, 'lava'); b.set(7, FLOOR, 3, 'lava');
            b.set(9, FLOOR, 5, 'netherrack'); b.set(9, Y, 5, 'fire');
            b.set(7, FLOOR, 7, 'netherrack'); b.set(7, Y, 7, 'fire');
        },
    }),
    give('up_ledge', 'that stands two blocks higher, at the edge of a ledge. Rough steps lead up at one side.', {
        size: [15, 13, 11], giver: [10, Y, 5], taker: [6, Y + 2, 5], item: ['oak_log', 8],
        build: (b) => {
            const rng = seeded(23);
            ground(b, [15, 13, 11], rng);
            b.fill(0, Y, 0, 6, Y + 1, 10, 'stone');
            b.set(8, Y, 9, 'cobblestone');
            b.fill(7, Y, 9, 7, Y + 1, 9, 'cobblestone');
            clutter(b, rng, [8, 1, 13, 7], Y, 10, FLOOR_JUNK, [[10, 5]]);
        },
    }),
    give('buried', 'that stands on the block over the giver\'s head: the giver is shut in the ground right under it, with a pickaxe and a shovel.', {
        size: [11, 12, 11], giver: [5, 2, 5], taker: [5, Y, 5], item: ['diamond', 2], kit: [['stone_pickaxe', 1], ['stone_shovel', 1]],
        build: (b) => {
            const rng = seeded(31);
            b.fill(0, 0, 0, 10, FLOOR, 10, 'dirt');
            speckle(b, rng, [0, 1, 0, 10, FLOOR, 10], 40, ['stone', 'gravel', 'coarse_dirt', 'cobblestone', 'andesite'], 'dirt');
            b.fill(4, 1, 4, 6, FLOOR, 6, 'dirt'); // what it has to dig through is the same every time
            b.carve(5, 2, 5, 5, 3, 5);
        },
    }),
    give('closet', 'that stands right beside it: the two are shut in a room of two blocks, with walls nothing breaks.', {
        size: [9, 11, 9], giver: [3, Y, 4], taker: [4, Y, 4], item: ['bread', 3],
        build: (b) => {
            ground(b, [9, 11, 9], seeded(41));
            b.fill(2, Y, 3, 5, Y + 2, 5, 'obsidian');
            b.carve(3, Y, 4, 4, Y + 1, 4);
        },
    }),
    give('cell', 'that stands at the opposite corner of a room two blocks by two, with walls nothing breaks.', {
        size: [9, 11, 9], giver: [3, Y, 3], taker: [4, Y, 4], item: ['torch', 12],
        build: (b) => {
            ground(b, [9, 11, 9], seeded(42));
            b.fill(2, Y, 2, 5, Y + 2, 5, 'obsidian');
            b.carve(3, Y, 3, 4, Y + 1, 4);
        },
    }),
    give('fence', 'that stands two blocks behind a fence that runs from wall to wall, on rough ground.', {
        size: [17, 11, 11], giver: [3, Y, 5], taker: [10, Y, 5], item: ['iron_ingot', 5],
        build: (b) => {
            const rng = seeded(51);
            ground(b, [17, 11, 11], rng);
            b.fill(8, Y, 0, 8, Y, 10, 'oak_fence[north=true,south=true]');
            rough(b, rng, [1, 1, 6, 9], Y, 5, 'cobblestone', [[3, 5]]);
            rough(b, rng, [11, 1, 15, 9], Y, 4, 'cobblestone', [[10, 5]]);
        },
    }),
    give('iron_door', 'in a closed room behind an iron door, with a pressure plate on each side of it.', {
        size: [17, 11, 11], giver: [2, Y, 5], taker: [12, Y, 5], item: ['bread', 3],
        build: (b) => {
            ground(b, [17, 11, 11], seeded(52));
            b.fill(8, Y, 3, 14, Y + 3, 7, 'stone_bricks');
            b.carve(9, Y, 4, 13, Y + 2, 6);
            b.set(8, Y, 5, 'iron_door[half=lower,facing=east,hinge=left]');
            b.set(8, Y + 1, 5, 'iron_door[half=upper,facing=east,hinge=left]');
            b.set(7, Y, 5, 'stone_pressure_plate'); b.set(9, Y, 5, 'stone_pressure_plate');
        },
    }),
    give('ladder', 'on a platform four blocks up a ladder, with lava on the ground at both sides of its foot.', {
        size: [15, 14, 11], giver: [2, Y, 5], taker: [11, Y + 4, 5], item: ['diamond_pickaxe', 1],
        build: (b) => {
            ground(b, [15, 14, 11], seeded(53));
            b.fill(9, Y, 4, 11, Y + 3, 6, 'stone_bricks');
            b.fill(8, Y, 5, 8, Y + 3, 5, 'ladder[facing=west]');
            b.fill(7, FLOOR, 3, 8, FLOOR, 4, 'lava'); b.fill(7, FLOOR, 6, 8, FLOOR, 7, 'lava');
        },
    }),
    give('fire_nook', 'in a nook with fire burning on the three other sides of it, at the end of a way lined with cactus.', {
        size: [17, 11, 11], giver: [2, Y, 5], taker: [13, Y, 5], item: ['coal', 6],
        build: (b) => {
            ground(b, [17, 11, 11], seeded(54));
            for (const [x, z] of [[14, 5], [13, 4], [13, 6]]) { b.set(x, FLOOR, z, 'netherrack'); b.set(x, Y, z, 'fire'); }
            // a cactus stands only with nothing solid beside it: these are two apart
            for (const x of [6, 8, 10]) for (const z of [4, 6]) { b.set(x, FLOOR, z, 'sand'); b.fill(x, Y, z, x, Y + 1, z, 'cactus'); }
        },
    }),
    give('pillar', 'on top of a single pillar three blocks high, in a lake of lava. The giver has 16 dirt.', {
        size: [15, 13, 11], giver: [2, Y, 5], taker: [10, Y + 3, 5], item: ['iron_sword', 1], kit: [['dirt', 16]],
        build: (b) => {
            ground(b, [15, 13, 11], seeded(55));
            b.fill(6, FLOOR, 0, 14, FLOOR, 10, 'lava');
            b.fill(10, FLOOR, 5, 10, Y + 2, 5, 'basalt');
        },
    }),
    give('afloat', 'that floats in a pond among lily pads, three blocks from the bank, with nearly no room left in its inventory.', {
        size: [17, 11, 11], giver: [2, Y, 5], taker: [9, Y, 5], item: ['oak_log', 8],
        // three free slots: with fewer than two, item_collecting does not pick up at all
        taker_kit: Array.from({ length: 33 }, (_, i) => [['dirt', 'gravel', 'andesite', 'diorite', 'granite', 'sand'][i % 6], 64, `container.${i + 3}`]),
        build: (b) => {
            const rng = seeded(56);
            ground(b, [17, 11, 11], rng);
            b.fill(6, FLOOR - 1, 1, 15, FLOOR, 9, 'water');
            for (let i = 0; i < 9; i++) { const x = rng.int(6, 15), z = rng.int(1, 9); if (x !== 9 || z !== 5) b.set(x, Y, z, 'lily_pad'); }
        },
    }),
];

// ---- buckets: one try ----
//
// A placing course marks a block with emerald: the liquid has to end as a source in a cell that touches it.
// A collecting course has one spring, pool or hole of the liquid: the bucket has to come away full.

const around = ([x, y, z]) => [[x, y + 1, z], [x + 1, y, z], [x - 1, y, z], [x, y, z + 1], [x, y, z - 1], [x, y - 1, z]];
const BUCKET_SIZE = [15, 12, 11];
const BUCKET_START = [2, Y, 5];

const place = (name, liquid, about, at, build, extra = {}) => ({
    name: `bucket_${name}`, tags: ['bucket', 'place', liquid], timeout: 60, settle: 2,
    about: `Empty a bucket of ${liquid} on the emerald block ${about} One try.`,
    size: BUCKET_SIZE, start: BUCKET_START, kit: [[`${liquid}_bucket`, 1]],
    goal: { block: { is: liquid, at: around(at) }, once: true, command: { name: 'useOn', params: { tool_name: `${liquid}_bucket`, target: { block_type: MARKER } } } },
    build: (b) => { build(b); b.set(...at, MARKER); },
    ...extra,
});
const collect = (name, liquid, about, build, extra = {}) => ({
    name: `bucket_${name}`, tags: ['bucket', 'collect', liquid], timeout: 60, settle: 2,
    about: `Fill a bucket with ${liquid} ${about} One try.`,
    size: BUCKET_SIZE, start: BUCKET_START, kit: [['bucket', 1]],
    goal: { item: `${liquid}_bucket`, count: 1, once: true, command: { name: 'useOn', params: { tool_name: 'bucket', target: { block_type: liquid } } } },
    build,
    ...extra,
});

const BUCKETS = [
    place('junkyard', 'water', 'in the floor of a cellar two blocks high, among junk and bits of fence.', [10, FLOOR, 5], (b) => {
        const rng = seeded(61);
        ground(b, BUCKET_SIZE, rng);
        b.fill(5, Y + 2, 0, 14, Y + 2, 10, 'stone_slab[type=top]');
        clutter(b, rng, [5, 1, 13, 9], Y, 30, [...FLOOR_JUNK, 'oak_fence', 'cobblestone_wall'], [[10, 5], [2, 5]]);
    }),
    place('ledge', 'water', 'in a ledge one block wide that runs along a wall, over lava.', [11, FLOOR, 1], (b) => {
        ground(b, BUCKET_SIZE, seeded(62));
        b.fill(6, FLOOR, 0, 14, FLOOR, 10, 'lava');
        b.fill(6, FLOOR, 0, 14, Y + 3, 0, 'stone_bricks');
        b.fill(6, FLOOR, 1, 12, FLOOR, 1, 'cobblestone');
    }),
    place('dry_shaft', 'water', 'at the bottom of a shaft one block wide and two deep.', [9, FLOOR - 2, 5], (b) => {
        const rng = seeded(63);
        ground(b, BUCKET_SIZE, rng);
        b.carve(9, FLOOR - 1, 5, 9, FLOOR, 5);
        rough(b, rng, [5, 2, 13, 8], Y, 5, 'cobblestone', [[9, 5], [2, 5]]);
    }),
    place('over_the_trench', 'water', 'in a wall at head height, with a trench of lava one block wide in front of it.', [11, Y + 1, 5], (b) => {
        ground(b, BUCKET_SIZE, seeded(64));
        b.fill(11, Y, 1, 11, Y + 3, 9, 'stone_bricks');
        b.fill(9, FLOOR, 1, 9, FLOOR, 9, 'lava');
    }),
    place('lava_corridor', 'lava', 'in the floor at the end of a corridor one block wide: the lava runs back the way the agent came.', [11, FLOOR, 5], (b) => {
        ground(b, BUCKET_SIZE, seeded(65));
        b.fill(6, Y, 4, 12, Y + 1, 6, 'stone_bricks');
        b.carve(6, Y, 5, 11, Y + 1, 5);
    }),
    place('among_lava', 'water', 'in the floor, with pools of lava on three sides of it and fire beside the way in.', [10, FLOOR, 5], (b) => {
        ground(b, BUCKET_SIZE, seeded(66));
        b.fill(9, FLOOR, 3, 11, FLOOR, 3, 'lava'); b.fill(9, FLOOR, 7, 11, FLOOR, 7, 'lava'); b.fill(12, FLOOR, 4, 12, FLOOR, 6, 'lava');
        for (const z of [4, 6]) { b.set(7, FLOOR, z, 'netherrack'); b.set(7, Y, z, 'fire'); }
    }),
    place('lava_post', 'lava', 'on top of a post two blocks high, in a room of junk.', [10, Y + 1, 5], (b) => {
        const rng = seeded(67);
        ground(b, BUCKET_SIZE, rng);
        b.set(10, Y, 5, 'stone_bricks');
        clutter(b, rng, [5, 1, 13, 9], Y, 16, ['cobblestone', 'andesite', 'stone_slab', 'cobblestone_wall', 'gravel'], [[10, 5], [2, 5]]);
    }),
    collect('basin', 'water', 'from a basin with a rim one block high, among junk.', (b) => {
        const rng = seeded(71);
        ground(b, BUCKET_SIZE, rng);
        b.fill(8, Y, 3, 11, Y, 6, 'stone_bricks');
        b.fill(9, Y, 4, 10, Y, 5, 'water');
        clutter(b, rng, [4, 1, 13, 9], Y, 14, FLOOR_JUNK, [[9, 4], [10, 5], [2, 5]]);
    }),
    collect('spring', 'water', 'from a spring on a post, that runs down and spreads over a floor of junk: only its one source fills a bucket.', (b) => {
        const rng = seeded(72);
        ground(b, BUCKET_SIZE, rng);
        b.fill(10, Y, 5, 10, Y + 1, 5, 'stone_bricks');
        b.set(10, Y + 2, 5, 'water');
        clutter(b, rng, [5, 1, 13, 9], Y, 18, ['cobblestone', 'andesite', 'cobblestone_wall', 'oak_fence', 'mossy_cobblestone'], [[10, 5], [2, 5]]);
    }, { settle: 7 }),
    collect('well', 'water', 'from the bottom of a shaft one block wide and three deep.', (b) => {
        ground(b, BUCKET_SIZE, seeded(73));
        b.carve(9, FLOOR - 2, 5, 9, FLOOR, 5);
        b.set(9, FLOOR - 3, 5, 'water');
    }),
    collect('crater', 'lava', 'from the one block of it at the bottom of a ragged crater, with one gap in its rim.', (b) => {
        ground(b, BUCKET_SIZE, seeded(74));
        b.set(10, FLOOR, 5, 'lava');
        const rim = [[9, 4, 2], [10, 4, 1], [11, 4, 2], [11, 5, 1], [11, 6, 2], [10, 6, 1], [9, 6, 2]]; // open to the west
        for (const [x, z, high] of rim) b.fill(x, Y, z, x, Y + high - 1, z, ROCK[(x + z) % ROCK.length]);
    }),
    collect('channel', 'water', 'from the far end of a channel one block wide: the water runs toward the agent, and only the far end is a source.', (b) => {
        ground(b, BUCKET_SIZE, seeded(75));
        b.carve(5, FLOOR, 5, 12, FLOOR, 5);
        b.set(12, FLOOR, 5, 'water');
    }, { settle: 7 }),
    collect('wall_trickle', 'water', 'from a source set in a wall two blocks up, that runs down its face and over the floor.', (b) => {
        ground(b, BUCKET_SIZE, seeded(76));
        b.fill(12, Y, 1, 12, Y + 4, 9, 'stone_bricks');
        b.set(11, Y + 2, 5, 'water');
        b.fill(11, Y + 3, 4, 11, Y + 3, 6, 'stone_bricks'); // a lip over it
    }, { settle: 7 }),
    collect('lava_shore', 'lava', 'from a pool of it with a ragged shore, among loose rock.', (b) => {
        const rng = seeded(77);
        ground(b, BUCKET_SIZE, rng);
        b.fill(9, FLOOR, 3, 12, FLOOR, 7, 'lava');
        b.set(9, FLOOR, 3, 'stone'); b.set(9, FLOOR, 7, 'stone'); b.set(12, FLOOR, 5, 'stone');
        rough(b, rng, [5, 1, 8, 9], Y, 5, 'blackstone', [[2, 5], [8, 5]]);
    }),
];

export const courses = [...GIVES, ...BUCKETS];
