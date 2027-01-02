import pf from 'mineflayer-pathfinder';
import { walk, waitUntil } from './navigation.js';

const terrain = /^(?:dirt|grass_block|coarse_dirt|rooted_dirt|stone|deepslate|granite|diorite|andesite|tuff|netherrack|snow|snow_block|clay|[a-z_]+_leaves|short_grass|tall_grass|fern|cobweb)$/;
const danger = /^(?:lava|water|fire|soul_fire|powder_snow|cactus|magma_block|campfire|sweet_berry_bush|sand|red_sand|gravel|.*_concrete_powder|.*anvil|pointed_dripstone)$/;
const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const air = b => b && ['air', 'cave_air', 'void_air'].includes(b.name);
const risky = b => !b || danger.test(b.name) || b.getProperties?.().waterlogged === true;

export function tryingToMove(bot) {
    if (!bot.entity || bot.currentWindow || bot.interrupt_code || bot.searchingSeed) return false;
    return !!(bot.pathfinder?.goal || bot.targetDigBlock || ['forward', 'back', 'left', 'right'].some(k => bot.getControlState?.(k)));
}

export function exits(bot, moves) {
    const here = bot.entity.position.floored();
    const options = [];
    for (const [x, z] of directions) {
        const pos = here.offset(x, 0, z);
        const floor = bot.blockAt(pos.offset(0, -1, 0));
        if (risky(floor) || floor.boundingBox !== 'block') continue;
        const blocks = [bot.blockAt(pos.offset(0, 1, 0)), bot.blockAt(pos)];
        if (blocks.some(risky)) continue;
        const dig = blocks.filter(b => !air(b));
        if (dig.some(b => !terrain.test(b.name) || !b.diggable || !moves.safeToBreak(b, false, true) ||
            risky(bot.blockAt(b.position.offset(0, 1, 0))) ||
            directions.some(([dx, dz]) => risky(bot.blockAt(b.position.offset(dx, 0, dz)))))) continue;
        options.push({ pos, dig });
    }
    return options.sort((a, b) => a.dig.length - b.dig.length);
}

// Try a walkable exit first. Cut at most one two-block passage, never the floor.
export async function recover({ bot }, canClear = true) {
    if (bot.interrupt_code || bot.currentWindow || !bot.entity?.onGround) return 'Recovery paused. Need stable ground and a closed window.';
    const moves = new pf.Movements(bot);
    const start = bot.entity.position.floored();
    for (const { pos, dig } of exits(bot, moves)) {
        if (bot.interrupt_code) return 'Recovery cancelled.';
        if (dig.length && !canClear) break;
        for (const b of dig) {
            const current = bot.blockAt(b.position);
            if (bot.interrupt_code || current?.name !== b.name || !moves.safeToBreak(current, false, true) ||
                !exits(bot, moves).some(e => e.pos.equals(pos))) return 'Exit changed. Stopped digging.';
            const tool = bot.pathfinder.bestHarvestTool(current);
            if (tool) await bot.equip(tool, 'hand');
            if (bot.interrupt_code || bot.digTime(current) > 5500 || !bot.canDigBlock(current)) return 'Cannot clear this exit with the available tools.';
            await bot.dig(current);
            if (!await waitUntil(() => air(bot.blockAt(b.position)), 1200, bot)) return 'Could not confirm the opening.';
        }
        if (await walk(bot, new pf.goals.GoalBlock(pos.x, pos.y, pos.z), 3200) && !bot.entity.position.floored().equals(start))
            return 'Moved to ' + pos + '. Cleared ' + dig.length + ' blocks.';
        if (dig.length) return 'Cleared an opening but could not confirm movement.';
    }
    return 'No safe exit found. Check the surrounding blocks.';
}
