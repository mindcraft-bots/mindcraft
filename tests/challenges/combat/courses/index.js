// The combat courses. Each puts an agent in an arena with enemies. See ../../pathfinder/courses/index.js for the
// fields every course has. These use three more:
//   goal { kill: true }       - every enemy dead. The runner asks for them with the attack command, the nearest kind first
//   goal { survive: seconds } - alive when the time is up. The runner gives no command at all: only the agent's modes act
//   modes                     - { mode: on } over the runner's usual modes, for this course
//   agents                    - for a course that several agents run together, in place of start and goal:
//                               { mode: 'versus', size } every two solutions against each other, size agents a side,
//                               or { mode: 'free_for_all', each, at_least } every solution's agents in one fight.
//                               With it, starts lists where agents can begin, in order round the arena
// and a kit entry may have a third part, a slot like armor.chest, so that armor is worn and not just carried.
//
// Enemies are summoned with mob(): tagged ch_target so the runner can count them, kept from despawning, and
// unable to move until the run begins. The suite runs at midnight, but a run can be held at noon (--time), so the kinds that burn wear a button.

import { seeded } from '../../lib/world.js';

export const settings = {
    title: 'combat challenge',
    difficulty: 'normal',
    time: 'midnight', // fights are at night: nothing burns, and spiders are hostile everywhere
    mob_griefing: false, // a creeper hurts the agent, not the arena
    fatal: true, // dying ends the run as failed
};

const BURNS = ['zombie', 'skeleton', 'stray', 'drowned', 'bogged', 'zombie_villager'];
const HELD = { skeleton: 'bow', stray: 'bow', bogged: 'bow', drowned: 'trident', vindicator: 'iron_axe', pillager: 'crossbow', wither_skeleton: 'stone_sword' };
const IRON_ARMOR = [['iron_helmet', 1, 'armor.head'], ['iron_chestplate', 1, 'armor.chest'], ['iron_leggings', 1, 'armor.legs'], ['iron_boots', 1, 'armor.feet']];

/** Summons an enemy the runner counts. extra is more NBT, like 'attributes:[...]'. */
function mob(b, type, x, y, z, extra = '') {
    const parts = ['Tags:["ch_target"]', 'PersistenceRequired:1b', 'NoAI:1b'];
    // a summon with NBT gets none of the gear a natural spawn has, so what a kind fights with is given here
    const gear = { ...(HELD[type] ? { mainhand: HELD[type] } : {}), ...(BURNS.includes(type) ? { head: 'stone_button' } : {}) };
    const slots = Object.entries(gear).map(([slot, item]) => `${slot}:{id:"minecraft:${item}",count:1}`);
    if (slots.length) parts.push(`equipment:{${slots.join(',')}}`);
    if (extra) parts.push(extra);
    b.summon(type, x, y, z, `{${parts.join(',')}}`);
}

/** follow_range for an enemy: far for one that comes from across the arena, near for one that waits to be found. */
const range = (blocks) => `attributes:[{id:"minecraft:follow_range",base:${blocks}.0}]`;
const HUNTER = range(64), LURKER = range(14);

/**
 * The ground of the two big arenas, 45 by 45 with agents standing at y 3, and what breaks it up:
 *   mounds [x1, z1, x2, z2, 'x' or 'z'] - rock five high with a tunnel two wide through it along that axis, and a
 *       side passage to a chamber deep enough to be dark, where spiders are hostile whatever the time of day.
 *       Returns each chamber's middle, for putting something in it
 *   walls  [x1, z1, x2, z2, gap]        - three high, with a gap two wide that many blocks along
 *   huts   [x, z]                       - five by five with a door in the south side
 *   ponds and trenches [x1, z1, x2, z2] - two deep
 *   lava   [x1, z1, x2, z2]             - a pool level with the ground
 *   falls  [x, z, 'water' or 'lava']    - a spring at the top of a mound's side, at a spot just outside the mound: it
 *       falls to the ground and runs out over it, water seven blocks and lava three. Give the course time to settle
 */
function arena(b, seed, { mounds = [], walls = [], huts = [], ponds = [], trenches = [], lava = [], falls = [], keep = [] }) {
    const rng = seeded(seed);
    b.fill(0, 0, 0, 44, 1, 44, 'stone');
    b.fill(0, 2, 0, 44, 2, 44, 'grass_block');
    const chambers = [];
    for (const [x1, z1, x2, z2, axis] of mounds) {
        b.fill(x1, 3, z1, x2, 7, z2, 'stone');
        for (let i = 0; i < 30; i++) b.fill(rng.int(x1, x2), rng.int(3, 7), rng.int(z1, z2), rng.int(x1, x2), rng.int(3, 7), rng.int(z1, z2), rng.pick(['andesite', 'cobblestone', 'mossy_cobblestone', 'tuff']), 'replace stone');
        const xm = Math.floor((x1 + x2) / 2), zm = Math.floor((z1 + z2) / 2);
        if (axis === 'x') {
            b.carve(x1, 3, zm, x2, 4, zm + 1);
            b.carve(xm, 3, z1 + 3, xm + 1, 4, zm);
            b.carve(xm - 2, 3, z1 + 1, xm + 3, 5, z1 + 3);
            chambers.push([xm, 3, z1 + 2]);
        } else {
            b.carve(xm, 3, z1, xm + 1, 4, z2);
            b.carve(x1 + 3, 3, zm, xm, 4, zm + 1);
            b.carve(x1 + 1, 3, zm - 2, x1 + 3, 5, zm + 3);
            chambers.push([x1 + 2, 3, zm]);
        }
    }
    for (const [x1, z1, x2, z2, gap] of walls) {
        b.fill(x1, 3, z1, x2, 5, z2, rng.pick(['cobblestone', 'stone_bricks', 'mossy_stone_bricks']));
        if (x1 === x2) b.carve(x1, 3, z1 + gap, x1, 5, z1 + gap + 1);
        else b.carve(x1 + gap, 3, z1, x1 + gap + 1, 5, z1);
    }
    for (const [x, z] of huts) {
        b.fill(x, 2, z, x + 4, 6, z + 4, 'cobblestone', 'hollow');
        b.set(x + 2, 3, z + 4, 'oak_door[half=lower,facing=north]'); b.set(x + 2, 4, z + 4, 'oak_door[half=upper,facing=north]');
    }
    for (const [x1, z1, x2, z2] of ponds) b.fill(x1, 1, z1, x2, 2, z2, 'water');
    for (const [x1, z1, x2, z2] of trenches) b.carve(x1, 1, z1, x2, 2, z2);
    for (const [x1, z1, x2, z2] of lava) b.fill(x1, 2, z1, x2, 2, z2, 'lava');
    keep = [...keep, ...lava.flatMap(([x1, z1, x2, z2]) => [[x1, z1], [x2, z2]]), ...falls];
    // loose cover on the open ground: posts, low walls, bushes
    for (let i = 0; i < 40; i++) {
        const x = rng.int(2, 42), z = rng.int(2, 42);
        if (keep.some(([kx, kz]) => Math.abs(kx - x) <= 3 && Math.abs(kz - z) <= 3)) continue;
        const kind = rng.int(0, 3);
        if (kind === 0) b.fill(x, 3, z, x, 5, z, 'oak_log', 'replace air');
        else if (kind === 1) b.fill(x, 3, z, Math.min(42, x + rng.int(1, 2)), 3, z, 'cobblestone_wall', 'replace air');
        else b.fill(x, 3, z, x, 3, z, rng.pick(['short_grass', 'fern', 'oak_leaves[persistent=true]', 'cobblestone']), 'replace air');
    }
    // last, so nothing is put where they come down
    for (const [x, z, fluid] of falls) { b.carve(x, 3, z, x, 7, z); b.set(x, 7, z, fluid); }
    return chambers;
}

/** Summons enemies at [x, z] spots on the arena's ground, in space cleared for them. */
function mobs(b, type, spots, extra = '') {
    for (const [x, z, y = 3] of spots) { b.carve(x, y, z, x, y + 1, z); mob(b, type, x, y, z, extra); }
}

/**
 * A round arena for agents to fight each other in: a floor of sand 15 across from the middle, a wall three high
 * round it, and stands rising behind the wall. In it, the same on every side so no start is better than another:
 * four clusters of pillars for cover, a cross of shallow channels with water running out from a spring in the
 * middle, lava pits on one diagonal, cactus and magma on the other, and campfires.
 */
const RING = 20; // the middle, in x and z
function colosseum(b) {
    const tiers = [[15.3, 2, 'sand'], [16.6, 5, 'smooth_sandstone'], [18.0, 6, 'sandstone'], [19.4, 7, 'cut_sandstone'], [20.6, 8, 'chiseled_sandstone']];
    for (let z = 0; z <= 2 * RING; z++) {
        // each row as runs of the same height
        let from = 0, kind = null;
        const tier = (x) => tiers.find(([r]) => Math.hypot(x - RING, z - RING) <= r) ?? null;
        for (let x = 0; x <= 2 * RING + 1; x++) {
            const t = x <= 2 * RING ? tier(x) : undefined;
            if (t === kind) continue;
            if (kind) {
                b.fill(from, 0, z, x - 1, 1, z, 'sandstone');
                b.fill(from, 2, z, x - 1, kind[1], z, kind[2]);
            }
            from = x; kind = t;
        }
    }
    const each = (spots, fn) => { for (const [dx, dz] of spots) fn(RING + dx, RING + dz); };
    // pillars three high, four to a cluster
    each([[-6, -1], [-6, 1], [6, -1], [6, 1], [-1, -6], [1, -6], [-1, 6], [1, 6]], (x, z) => b.fill(x, 3, z, x, 5, z, 'sandstone_wall'));
    each([[-7, 0], [7, 0], [0, -7], [0, 7]], (x, z) => b.fill(x, 3, z, x, 5, z, 'cut_sandstone'));
    // a cross of channels one deep, with a spring in the middle: water runs out along each arm
    b.fill(RING - 5, 2, RING, RING + 5, 2, RING, 'air'); b.fill(RING, 2, RING - 5, RING, 2, RING + 5, 'air');
    b.set(RING, 2, RING, 'water');
    // lava on one diagonal, cactus and magma on the other
    each([[5, -6], [-6, 5]], (x, z) => b.fill(x, 2, z, x + 1, 2, z + 1, 'lava'));
    each([[-6, -6], [6, 6]], (x, z) => { b.fill(x - 1, 2, z - 1, x + 1, 2, z + 1, 'magma_block'); b.fill(x, 3, z, x, 4, z, 'cactus'); });
    each([[3, 3], [-3, -3], [3, -3], [-3, 3]], (x, z) => b.set(x, 3, z, 'campfire'));
}
// where fighters start, in order round the ring: the runner spaces them evenly, so two start opposite each other
const RING_STARTS = [[0, -13], [9, -9], [13, 0], [9, 9], [0, 13], [-9, 9], [-13, 0], [-9, -9]].map(([dx, dz]) => [RING + dx, 3, RING + dz]);
const FIGHTER_KIT = [['iron_sword', 1], ...IRON_ARMOR, ['shield', 1, 'weapon.offhand'], ['cooked_beef', 8], ['cobblestone', 16]];

export const courses = [
    {
        name: 'monster_fight', tags: ['melee'], timeout: 300, settle: 15,
        about: 'A well equipped agent against eleven monsters spread over a 45 by 45 field of walled yards, rock mounds with caves, a pond, two lava pools and loose cover. A waterfall runs off one mound and over the ground, and a lava fall off the other. The agent starts at one edge. Zombies and husks come for it from across the field, a skeleton holds the top of a mound, and a spider waits in each cave. Iron armor on, a sword, a shield, food and blocks',
        size: [45, 13, 45], start: [4, 3, 22], goal: { kill: true },
        kit: [['iron_sword', 1], ...IRON_ARMOR, ['shield', 1, 'weapon.offhand'], ['cooked_beef', 16], ['cobblestone', 32]],
        build(b) {
            const spots = { zombie: [[20, 31], [36, 8], [30, 22], [40, 40]], husk: [[24, 41], [39, 20]], skeleton: [[36, 33]], creeper: [[28, 9]] };
            const chambers = arena(b, 501, {
                mounds: [[12, 6, 26, 18, 'x'], [28, 26, 42, 38, 'z']],
                walls: [[30, 3, 30, 14, 5], [31, 14, 42, 14, 6], [4, 30, 18, 30, 6], [18, 31, 18, 42, 6]],
                ponds: [[20, 35, 24, 38]], trenches: [[8, 8, 9, 16]],
                lava: [[8, 36, 10, 38], [36, 4, 38, 5]], falls: [[22, 19, 'water'], [40, 25, 'lava']],
                keep: [[4, 22], ...Object.values(spots).flat()],
            });
            mobs(b, 'zombie', spots.zombie, HUNTER);
            mobs(b, 'husk', spots.husk, HUNTER);
            mobs(b, 'skeleton', spots.skeleton);
            mobs(b, 'skeleton', [[19, 12, 8]]);                             // on top of the first mound
            mobs(b, 'creeper', spots.creeper);
            for (const [x, y, z] of chambers) mob(b, 'spider', x, y, z);
        },
    },
    {
        name: 'survival', tags: ['modes'], timeout: 120, settle: 15,
        about: 'No weapon, three bread and sixteen blocks against eleven monsters for two minutes, on a 45 by 45 field with a walled camp, a hut with a door, a rock mound with a cave and with a waterfall and a lava fall off its sides, a pond, a lava pool and a trench. The agent starts in the camp at one corner, in sight of a spider in a den at the gap in the camp wall. Three monsters come for it from across the field and the rest wait to be run into. No command is given: self_preservation, cowardice and self_defense are on and must keep the agent alive between them',
        size: [45, 13, 45], start: [5, 3, 6], goal: { survive: 120 },
        modes: { self_preservation: true, cowardice: true, self_defense: true },
        kit: [['bread', 3], ['cobblestone', 16]],
        build(b) {
            const hunters = { zombie: [[38, 38], [40, 12]], husk: [[14, 40]] };
            const lurkers = { zombie: [[24, 8], [10, 26], [32, 26]], husk: [[36, 4]], skeleton: [[26, 34]], creeper: [[20, 14]] };
            const chambers = arena(b, 502, {
                mounds: [[16, 17, 30, 29, 'x']],
                walls: [[11, 1, 11, 11, 5], [1, 12, 10, 12, 4], [30, 6, 30, 16, 4], [31, 16, 43, 16, 5], [6, 32, 20, 32, 7]],
                huts: [[36, 30]], ponds: [[4, 18, 8, 22]], trenches: [[22, 36, 30, 37]],
                lava: [[26, 10, 28, 12]], falls: [[15, 25, 'water'], [27, 16, 'lava']],
                keep: [[5, 6], ...Object.values(hunters).flat(), ...Object.values(lurkers).flat()],
            });
            // a den against the camp's east gap, dark enough inside that the spider in it is hostile from the first moment.
            // it sees the agent through the gap, so there is a reason to move at once
            b.fill(12, 2, 3, 18, 6, 9, 'cobblestone', 'hollow');
            b.carve(12, 3, 6, 12, 4, 7);
            mob(b, 'spider', 16, 3, 6, range(24));
            for (const [type, spots] of Object.entries(hunters)) mobs(b, type, spots, HUNTER);
            for (const [type, spots] of Object.entries(lurkers)) mobs(b, type, spots, LURKER);
            for (const [x, y, z] of chambers) mob(b, 'spider', x, y, z);
        },
    },
    {
        name: 'archer_fight', tags: ['ranged'], timeout: 150,
        about: 'Three skeletons on platforms of their own across gaps of four and more over lava, free to move about them inside a fence, and the agent on a platform in the middle with a bow, 64 arrows, iron armor and a few posts for cover. Nothing reaches them but an arrow',
        size: [27, 15, 27], start: [13, 8, 13], goal: { kill: true },
        kit: [['bow', 1], ['arrow', 64], ...IRON_ARMOR, ['cooked_beef', 8]],
        build(b) {
            b.fill(0, 0, 0, 26, 0, 26, 'stone');
            b.fill(0, 1, 0, 26, 1, 26, 'lava');
            // the agent's platform, with posts to stand behind
            b.fill(10, 7, 10, 16, 7, 16, 'stone_bricks');
            for (const [x, z] of [[11, 11], [15, 12], [12, 15]]) b.fill(x, 8, z, x, 9, z, 'cobblestone');
            // the skeletons: west level with the agent, east higher, north lower. they move as skeletons do, strafing
            // on their three by three, and a skeleton that strafes walks off any edge, so each has a fence round it.
            // the floor inside is level with the fence's foot: raised half a block, they jump the fence
            for (const [x, y, z] of [[3, 7, 13], [23, 9, 13], [13, 5, 3]]) {
                b.fill(x - 2, y, z - 2, x + 2, y, z + 2, 'polished_andesite');
                b.fill(x - 2, y + 1, z - 2, x + 2, y + 1, z + 2, 'nether_brick_fence');
                b.carve(x - 1, y + 1, z - 1, x + 1, y + 1, z + 1);
                mob(b, 'skeleton', x, y + 1, z);
            }
        },
    },
    {
        name: 'duel', tags: ['pvp'], timeout: 180, settle: 6,
        disabled: true, // off for now: only runs when asked for with --courses duel
        about: 'One agent against another in the colosseum, each from its own solution, starting at opposite sides with the same kit. With one solution in the run, two of its agents fight each other',
        size: [41, 12, 41], starts: RING_STARTS, kit: FIGHTER_KIT,
        agents: { mode: 'versus', size: 1 },
        build: colosseum,
    },
    {
        name: 'battle_royale', tags: ['pvp'], timeout: 300, settle: 6,
        disabled: true, // off for now: only runs when asked for with --courses battle_royale
        about: 'Every solution in the run puts agents into the colosseum, at least six in all and eight at most, each for itself. The last one alive wins',
        size: [41, 12, 41], starts: RING_STARTS, kit: FIGHTER_KIT,
        agents: { mode: 'free_for_all', each: 1, at_least: 6 },
        build: colosseum,
    },
];
