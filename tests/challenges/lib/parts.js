// Parts for building courses that are not about any one suite: kits, floors, rooms, clutter, and enemies.
// A course file takes what it needs from here, so that no course copies another's code.
//
//   import { room, mob, IRON_ARMOR } from '../../lib/parts.js';
//
// b is the Builder a course's build() is given (lib/cell.js): b.fill, b.set, b.carve, b.summon.
// rng is a seeded source of random numbers: seeded('any words') from lib/cell.js, with rng(), rng.int(a, b)
// and rng.pick(list). The same seed builds the same course every time.

// ---- what an agent starts with, and floors, rooms and clutter ----

export const PICK = ['stone_pickaxe', 1];
export const AXE = ['stone_axe', 1];
export const SHOVEL = ['stone_shovel', 1];

/**
 * Lava over the whole floor under a raised course. Without it an agent that finds no way along the course walks
 * along the floor to the spot under the goal, which looks like progress. With it a fall is a death, and the agent
 * starts again from the start. Random ticks are off in a run, so the lava sets nothing on fire.
 */
export function lavaFloor(b, [sx, , sz]) {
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
export const ROCK_MIX = ['gravel', 'dirt', 'andesite', 'granite', 'coal_ore', 'iron_ore', 'cobblestone', 'tuff'];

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

// ---- enemies ----
//
// Enemies are summoned with mob(): tagged ch_target so the runner can count them, kept from despawning, and
// unable to move until the run begins. The kinds that burn in daylight wear a button, so a fight can be held
// at noon.

export const BURNS = ['zombie', 'skeleton', 'stray', 'drowned', 'bogged', 'zombie_villager'];
export const HELD = { skeleton: 'bow', stray: 'bow', bogged: 'bow', drowned: 'trident', vindicator: 'iron_axe', pillager: 'crossbow', wither_skeleton: 'stone_sword' };
export const IRON_ARMOR = [['iron_helmet', 1, 'armor.head'], ['iron_chestplate', 1, 'armor.chest'], ['iron_leggings', 1, 'armor.legs'], ['iron_boots', 1, 'armor.feet']];

/** Summons an enemy the runner counts. extra is more NBT, like 'attributes:[...]'. */
export function mob(b, type, x, y, z, extra = '') {
    const parts = ['Tags:["ch_target"]', 'PersistenceRequired:1b', 'NoAI:1b'];
    // a summon with NBT gets none of the gear a natural spawn has, so what a kind fights with is given here
    const gear = { ...(HELD[type] ? { mainhand: HELD[type] } : {}), ...(BURNS.includes(type) ? { head: 'stone_button' } : {}) };
    const slots = Object.entries(gear).map(([slot, item]) => `${slot}:{id:"minecraft:${item}",count:1}`);
    if (slots.length) parts.push(`equipment:{${slots.join(',')}}`);
    if (extra) parts.push(extra);
    b.summon(type, x, y, z, `{${parts.join(',')}}`);
}

/** follow_range for an enemy: far for one that comes from across the arena, near for one that waits to be found. */
export const range = (blocks) => `attributes:[{id:"minecraft:follow_range",base:${blocks}.0}]`;
export const HUNTER = range(64), LURKER = range(14);

/**
 * A platform with a fence round its edge, open at the [x, z] cells in gaps. A skeleton that strafes walks off any
 * open edge, so a platform that is to keep its skeletons has one. The floor inside has to be level with the
 * fence's foot: from a floor half a block up they jump it.
 */
export function pen(b, x1, z1, x2, z2, y, block = 'polished_andesite', gaps = []) {
    b.fill(x1, y, z1, x2, y, z2, block);
    b.fill(x1, y + 1, z1, x2, y + 1, z2, 'nether_brick_fence');
    b.carve(x1 + 1, y + 1, z1 + 1, x2 - 1, y + 1, z2 - 1);
    for (const [x, z] of gaps) b.carve(x, y + 1, z, x, y + 1, z);
}

/** Summons enemies at [x, z] spots on the arena's ground, in space cleared for them. */
export function mobs(b, type, spots, extra = '') {
    for (const [x, z, y = 3] of spots) { b.carve(x, y, z, x, y + 1, z); mob(b, type, x, y, z, extra); }
}
