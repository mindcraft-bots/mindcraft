import pf from 'mineflayer-pathfinder';
import { approach, waitUntil, walk } from './navigation.js';

const crops = {
    carrots: ['carrot', 7], potatoes: ['potato', 7], wheat: ['wheat_seeds', 7],
    beetroots: ['beetroot_seeds', 3], nether_wart: ['nether_wart', 3],
};

// Sweep the longest crop axis, reversing at the end of each row.
export function rowOrder(points, origin) {
    if (!points.length) return [];
    const span = axis => Math.max(...points.map(p => p[axis])) - Math.min(...points.map(p => p[axis]));
    const along = span('x') >= span('z') ? 'x' : 'z';
    const across = along === 'x' ? 'z' : 'x';
    const rows = new Map();
    for (const p of points) {
        const key = p.y + '/' + p[across];
        if (!rows.has(key)) rows.set(key, []);
        rows.get(key).push(p);
    }
    const ordered = [...rows.values()].sort((a, b) => a[0].y - b[0].y || a[0][across] - b[0][across]);
    const distance = row => Math.min(...row.map(p => origin.distanceTo(p)));
    if (distance(ordered.at(-1)) < distance(ordered[0])) ordered.reverse();
    let reverse;
    return ordered.flatMap(row => {
        row.sort((a, b) => a[along] - b[along]);
        if (reverse === undefined) reverse = origin.distanceTo(row.at(-1)) < origin.distanceTo(row[0]);
        if (reverse) row.reverse();
        reverse = !reverse;
        return row;
    });
}

export async function farm({ bot }, crop, amount, radius) {
    crop = crop.replace(/^minecraft:/, '').toLowerCase();
    if (crop === 'potato') crop = 'potatoes';
    if (!Object.hasOwn(crops, crop) && Object.hasOwn(crops, crop + 's')) crop += 's';
    if (!Object.hasOwn(crops, crop)) return 'Choose carrots, potatoes, wheat, beetroots or nether_wart.';
    const [seed, age] = crops[crop];
    const soil = crop === 'nether_wart' ? 'soul_sand' : 'farmland';
    const ripe = block => block?.name === crop && Number(block.getProperties().age) >= age;
    const origin = bot.entity.position.clone();
    const targets = rowOrder(bot.findBlocks({ point: origin, matching: bot.registry.blocksByName[crop].id,
        maxDistance: radius, count: 4096, useExtraInfo: ripe }), origin).reverse();
    let harvested = 0, replanted = 0, missed = 0;
    const seeds = () => bot.inventory.items().find(i => i.name === seed);
    while (targets.length && harvested < amount && !bot.interrupt_code) {
        const here = bot.entity.position;
        const pos = targets.pop();
        const block = bot.blockAt(pos);
        if (!ripe(block) || bot.blockAt(pos.offset(0, -1, 0))?.name !== soil) continue;
        if (!(await approach(bot, block)) || !ripe(bot.blockAt(pos))) { missed++; continue; }
        if (bot.inventory.emptySlotCount() === 0) break;
        await bot.dig(bot.blockAt(pos), true);
        if (!await waitUntil(() => bot.blockAt(pos)?.name === 'air', 1200, bot)) { missed++; continue; }
        harvested++;
        if (here.distanceTo(pos.offset(0.5, 0, 0.5)) > 1.1)
            await walk(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 0.9), 6000);
        if (!await waitUntil(seeds, 1500, bot)) break;
        const ground = bot.blockAt(pos.offset(0, -1, 0));
        if (ground?.name !== soil || !await approach(bot, ground)) break;
        await bot.equip(seeds(), 'hand');
        if (bot.interrupt_code || bot.blockAt(pos)?.name !== 'air') break;
        await bot.activateBlock(ground);
        if (!await waitUntil(() => bot.blockAt(pos)?.name === crop, 1200, bot)) break;
        replanted++;
    }
    return crop + ' • Harvested ' + harvested + ', replanted ' + replanted + ', unreachable ' + missed +
        (replanted < harvested ? '. Replant failed. Check seeds and access.' : '. Young plants left alone.');
}
