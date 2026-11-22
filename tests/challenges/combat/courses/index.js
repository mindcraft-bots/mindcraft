// The combat courses. Each puts an agent in an arena with enemies. See ../../pathfinder/courses/index.js for the
// fields every course has. These use three more:
//   goal { kill: true }       - every enemy dead. The runner asks for them with the attack command, the nearest kind first
//   goal { survive: seconds } - alive when the time is up. The runner gives no command at all: only the agent's modes act
//   modes                     - { mode: on } over the runner's usual modes, for this course
// and a kit entry may have a third part, a slot like armor.chest, so that armor is worn and not just carried.
//
// Enemies are summoned with mob(): tagged ch_target so the runner can count them, kept from despawning, and
// unable to move until the run begins. Courses are open to the sky at noon, so the kinds that burn wear a button.

import { seeded } from '../../lib/world.js';

export const settings = {
    title: 'combat challenge',
    difficulty: 'normal',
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

export const courses = [
    {
        name: 'monster_fight', tags: ['melee'], timeout: 180,
        about: 'A well equipped agent against ten monsters in a walled yard with some cover: four zombies, two husks, two skeletons, a creeper and a spider. Iron armor on, a sword, a shield, food and blocks to build with',
        size: [25, 8, 25], start: [12, 1, 12], goal: { kill: true },
        kit: [['iron_sword', 1], ...IRON_ARMOR, ['shield', 1, 'weapon.offhand'], ['cooked_beef', 16], ['cobblestone', 32]],
        build(b) {
            b.fill(0, 0, 0, 24, 0, 24, 'stone_bricks');
            const rng = seeded(501);
            // cover: posts, low walls and a few steps, none near the middle
            for (let i = 0; i < 14; i++) {
                const x = rng.int(2, 22), z = rng.int(2, 22);
                if (Math.abs(x - 12) < 4 && Math.abs(z - 12) < 4) continue;
                if (i % 3 === 0) b.fill(x, 1, z, x, 3, z, 'cobblestone');
                else if (i % 3 === 1) b.fill(x, 1, z, Math.min(22, x + rng.int(1, 3)), 1, z, 'cobblestone_wall');
                else b.fill(x, 1, z, x + 1, 1, Math.min(22, z + 1), 'stone_brick_slab');
            }
            for (const [x, z] of [[2, 2], [22, 2], [2, 22], [22, 22]]) { b.fill(x, 1, z, x, 4, z, 'air'); mob(b, 'zombie', x, 1, z); }
            for (const [x, z] of [[12, 2], [12, 22]]) { b.fill(x, 1, z, x, 4, z, 'air'); mob(b, 'husk', x, 1, z); }
            for (const [x, z] of [[2, 12], [22, 12]]) { b.fill(x, 1, z, x, 4, z, 'air'); mob(b, 'skeleton', x, 1, z); }
            b.fill(19, 1, 6, 19, 4, 6, 'air'); mob(b, 'creeper', 19, 1, 6);
            b.fill(5, 1, 18, 6, 2, 19, 'air'); mob(b, 'spider', 5, 1, 18);
        },
    },
    {
        name: 'survival', tags: ['modes'], timeout: 120,
        about: 'No weapon, three bread and sixteen blocks against nine monsters for two minutes, on ground with a hut, posts, a trench and a pond. No command is given: self_preservation, cowardice and self_defense are on and must keep the agent alive between them',
        size: [29, 12, 29], start: [14, 3, 14], goal: { survive: 120 },
        modes: { self_preservation: true, cowardice: true, self_defense: true },
        kit: [['bread', 3], ['cobblestone', 16]],
        build(b) {
            b.fill(0, 0, 0, 28, 1, 28, 'dirt');
            b.fill(0, 2, 0, 28, 2, 28, 'grass_block');                      // the ground: agents stand at y 3
            // a hut with a door, a way to shut monsters out
            b.fill(20, 2, 4, 24, 6, 8, 'cobblestone', 'hollow');
            b.set(22, 3, 8, 'oak_door[half=lower,facing=north]'); b.set(22, 4, 8, 'oak_door[half=upper,facing=north]');
            // posts three high, which nothing here can climb
            for (const [x, z] of [[6, 6], [9, 21], [22, 19]]) b.fill(x, 3, z, x, 5, z, 'oak_log');
            // a trench two deep and a pond two deep
            b.carve(4, 1, 12, 9, 2, 13);
            b.fill(13, 1, 22, 17, 2, 25, 'water');
            const rng = seeded(502);
            for (let i = 0; i < 16; i++) {
                const x = rng.int(2, 26), z = rng.int(2, 26);
                if (Math.abs(x - 14) < 3 && Math.abs(z - 14) < 3) continue;
                b.fill(x, 3, z, x, 3, z, rng.pick(['short_grass', 'fern', 'dandelion', 'cobblestone', 'oak_leaves[persistent=true]']), 'replace air');
            }
            for (const [x, z] of [[2, 2], [26, 2], [2, 26], [26, 26], [14, 2]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'zombie', x, 3, z); }
            for (const [x, z] of [[2, 14], [26, 14]]) { b.carve(x, 3, z, x, 4, z); mob(b, 'husk', x, 3, z); }
            b.carve(14, 3, 26, 14, 4, 26); mob(b, 'skeleton', 14, 3, 26);
            b.carve(8, 3, 3, 8, 4, 3); mob(b, 'creeper', 8, 3, 3);
        },
    },
    {
        name: 'archer_fight', tags: ['ranged'], timeout: 150,
        about: 'Three skeletons on platforms of their own across gaps of five and more over lava, each rooted to its spot, and the agent on a platform in the middle with a bow, 64 arrows, iron armor and a few posts for cover. Nothing reaches them but an arrow',
        size: [27, 15, 27], start: [13, 8, 13], goal: { kill: true },
        kit: [['bow', 1], ['arrow', 64], ...IRON_ARMOR, ['cooked_beef', 8]],
        build(b) {
            b.fill(0, 0, 0, 26, 0, 26, 'stone');
            b.fill(0, 1, 0, 26, 1, 26, 'lava');
            // the agent's platform, with posts to stand behind
            b.fill(10, 7, 10, 16, 7, 16, 'stone_bricks');
            for (const [x, z] of [[11, 11], [15, 12], [12, 15]]) b.fill(x, 8, z, x, 9, z, 'cobblestone');
            // the skeletons: west level with the agent, east higher, north lower. they turn and shoot but can't walk or be knocked off
            const rooted = 'attributes:[{id:"minecraft:movement_speed",base:0.0},{id:"minecraft:knockback_resistance",base:1.0}]';
            for (const [x, y, z] of [[3, 7, 13], [23, 9, 13], [13, 5, 3]]) {
                b.fill(x - 1, y, z - 1, x + 1, y, z + 1, 'polished_andesite');
                mob(b, 'skeleton', x, y + 1, z, rooted);
            }
        },
    },
];
