// What a bot of a world run is sent to collect, what it starts with, and where. Everything random about a bot
// comes from the world's name, its target and its number within that target, so "logs 3" starts at the same
// place with the same kit in every run of that world, whoever else is in the run.

import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { inDimension } from './world_server.js';

// The targets are in targets.json, one entry each. A new target is a new entry:
//   collect - block names asked for with !collectBlocks, in the order tried (an ore's deepslate kind comes with it)
//   search  - block names asked for with !searchForBlock when nothing is in reach. The same as collect if left out
//   item    - what is counted in the inventory at the end, as an item or an item tag
//   weight  - how much harder it is than the easiest, for the report. 1 if left out
//   tools   - [tool, [materials to draw from], chance of having it]. A pickaxe comes as two or three
const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'world', 'targets.json');
export const TARGETS = JSON.parse(readFileSync(file, 'utf8'));

/**
 * A target by name. A name that is not in targets.json is taken as a block to collect as it is, counted as the
 * item of the same name, with no tools given: enough to try a new target before writing it down.
 */
export function target(name) {
    const entry = TARGETS[name] ?? { collect: [name], item: `minecraft:${name}` };
    return { name, weight: 1, tools: [], search: entry.collect, ...entry };
}

/** A random number source from words: the same words always give the same numbers. */
export function seeded(...words) {
    let a = createHash('sha256').update(words.join('|')).digest().readUInt32LE(0);
    return () => { // mulberry32
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];

/**
 * A bot's starting things: the tools its target needs, then a draw of weapon, shield, bow, armor, food and
 * blocks. Many draws come out without a shield or a bow, as is usual in play.
 * @param {[string, number, string|null, number][]} extras - what a world adds to the draw: item, count, slot and
 *   the chance of having it (the nether's golden boots, which keep piglins calm). Drawn last, so a world with
 *   extras gives the same kit otherwise.
 * @returns {[string, number, string?][]} item, count and, for what is worn or held, the slot.
 */
export function kitFor(world, target_name, index, extras = []) {
    const rng = seeded(world, target_name, index, 'kit');
    const kit = [];
    for (const [tool, tiers, chance] of target(target_name).tools) {
        if (rng() >= chance) continue;
        // an ore wears through pickaxes, so there are a few, not one
        const count = tool === 'pickaxe' ? 2 + Math.floor(rng() * 2) : 1;
        for (let i = 0; i < count; i++) kit.push([`${pick(rng, tiers)}_${tool}`, 1]);
    }
    const weapon = pick(rng, [null, null, 'wooden_sword', 'stone_sword', 'stone_sword', 'iron_sword', 'stone_axe']);
    if (weapon) kit.push([weapon, 1]);
    if (rng() < 0.3) kit.push(['shield', 1, 'weapon.offhand']);
    if (rng() < 0.25) kit.push(['bow', 1], ['arrow', 16 + Math.floor(rng() * 3) * 16]);
    const armor = pick(rng, ['none', 'none', 'leather', 'leather', 'chain', 'iron', 'iron']);
    if (armor !== 'none') {
        const material = armor === 'chain' ? 'chainmail' : armor;
        for (const [piece, slot] of [['helmet', 'head'], ['chestplate', 'chest'], ['leggings', 'legs'], ['boots', 'feet']])
            if (rng() < 0.7) kit.push([`${material}_${piece}`, 1, `armor.${slot}`]);
    }
    if (rng() < 0.85) kit.push([pick(rng, ['bread', 'bread', 'cooked_beef', 'apple', 'baked_potato']), 4 + Math.floor(rng() * 4) * 4]);
    const blocks = pick(rng, [0, 0, 16, 32, 64]);
    if (blocks) kit.push([pick(rng, ['dirt', 'cobblestone']), blocks]);
    if (rng() < 0.3) kit.push(['torch', 16]);
    for (const [item, count, slot, chance] of extras ?? []) {
        if (rng() >= chance) continue;
        // what is worn takes the place of what the draw put in that slot
        if (slot) kit.splice(0, kit.length, ...kit.filter(entry => entry[2] !== slot));
        kit.push(slot ? [item, count, slot] : [item, count]);
    }
    return kit;
}

/**
 * Where a bot starts: a point on the surface of the world's start area, on dry ground with room to stand.
 * The points tried come from the seed, and the first one that will do is taken.
 * @param {Rcon} rcon - the start area has to be loaded.
 * @param {{ center: number[], area: number, min_y?: number, max_y?: number, dimension?: string }} world_info - min_y: the lowest
 *   a start may be, 60 if not given. In the nether there is no surface: a start is the highest floor of a column
 *   between min_y (33, just over the lava sea) and max_y (100) with three blocks of air over it, not over lava,
 *   fire or magma, and with ground on all four sides, so that it is not a pillar or a ledge's lip
 * @returns {Promise<number[]>} x, y, z of the block the bot's feet are in.
 */
export async function startPoint(rcon, world, world_info, target, index) {
    const rng = seeded(world, target, index, 'start');
    const [cx, cz] = world_info.center;
    const half = world_info.area / 2;
    if (world_info.dimension === 'the_nether') {
        const test = async (x, y, z, conditions) => /passed/i.test(await rcon.run(inDimension('the_nether', `execute positioned ${x} ${y} ${z} ${conditions}`)));
        const open = 'if block ~ ~ ~ air if block ~ ~1 ~ air if block ~ ~2 ~ air';
        const floor = ['air', 'lava', 'fire', 'soul_fire', 'magma_block', '#minecraft:replaceable'].map(block => `unless block ~ ~-1 ~ ${block}`).join(' ');
        const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => `unless block ~${dx} ~-1 ~${dz} air unless block ~${dx} ~-1 ~${dz} lava`).join(' ');
        for (let tries = 0; tries < 300; tries++) {
            const x = Math.floor(cx - half + rng() * world_info.area), z = Math.floor(cz - half + rng() * world_info.area);
            for (let y = world_info.max_y ?? 100; y >= (world_info.min_y ?? 33); y--) {
                if (!await test(x, y, z, open)) continue;
                if (await test(x, y, z, `${floor} ${sides}`)) return [x, y, z];
                y -= 2; // open here and no floor: the next floor is further down
            }
        }
        throw new Error(`No place to start ${target} ${index} was found in the start area of "${world}".`);
    }
    for (let tries = 0; tries < 300; tries++) {
        const x = Math.floor(cx - half + rng() * world_info.area), z = Math.floor(cz - half + rng() * world_info.area);
        // the highest block that is not leaves, with nothing wet or wooden under the feet and air to stand in
        await rcon.run(`execute positioned ${x} 0 ${z} positioned over motion_blocking_no_leaves ` +
            'unless block ~ ~-1 ~ water unless block ~ ~-1 ~ lava unless block ~ ~-1 ~ #minecraft:logs unless block ~ ~-1 ~ #minecraft:leaves ' +
            'if block ~ ~ ~ #minecraft:replaceable unless block ~ ~ ~ water if block ~ ~1 ~ #minecraft:replaceable ' +
            'run summon minecraft:marker ~ ~ ~ {Tags:["ws_probe"]}');
        const reply = await rcon.run('data get entity @e[type=minecraft:marker,tag=ws_probe,limit=1] Pos');
        await rcon.run('kill @e[type=minecraft:marker,tag=ws_probe]');
        const y = reply.match(/\[-?[\d.]+d, (-?[\d.]+)d, -?[\d.]+d\]/)?.[1];
        // the floor of a ravine is open to the sky too, and is not the surface
        if (y !== undefined && Number(y) >= (world_info.min_y ?? 60)) return [x, Math.floor(Number(y)), z];
    }
    throw new Error(`No place to start ${target} ${index} was found in the start area of "${world}".`);
}
