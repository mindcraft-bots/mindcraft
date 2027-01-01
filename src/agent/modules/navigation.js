import pf from 'mineflayer-pathfinder';
import { setTimeout as sleep } from 'node:timers/promises';

export async function waitUntil(test, ms, bot) {
    const end = Date.now() + ms;
    do {
        if (bot.interrupt_code) return false;
        if (test()) return true;
        await sleep(50);
    } while (Date.now() < end);
    return false;
}

// Use the installed A* planner. Travel must never dig a trading hall, trample a
// row by jumping a gap, or spend the materials reserved for a schematic.
export async function walk(bot, goal, timeout = 12000) {
    if (bot.interrupt_code || !bot.entity) return false;
    const previous = bot.pathfinder.movements;
    const moves = new pf.Movements(bot);
    moves.canDig = false;
    moves.allow1by1towers = false;
    moves.allowParkour = false;
    moves.allowSprinting = false;
    moves.scafoldingBlocks = [];
    bot.pathfinder.setMovements(moves);
    const end = Date.now() + timeout;
    const timer = setInterval(() => {
        if (bot.interrupt_code || Date.now() > end) bot.pathfinder.setGoal(null);
    }, 100);
    try {
        await bot.pathfinder.goto(goal);
        return !bot.interrupt_code;
    } catch {
        return false;
    } finally {
        clearInterval(timer);
        bot.pathfinder.setGoal(null);
        if (previous) bot.pathfinder.setMovements(previous);
    }
}

export function visible(bot, block, reach = 4.1) {
    if (!block || !bot.entity) return false;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const ray = block.position.offset(0.5, 0.5, 0.5).minus(eye);
    if (ray.norm() > reach) return false;
    const hit = bot.world.raycast(eye, ray.normalize(), ray.norm());
    return !hit || hit.position.equals(block.position);
}

export async function approach(bot, block) {
    if (bot.interrupt_code || !block) return false;
    if (visible(bot, block)) return true;
    await walk(bot, new pf.goals.GoalLookAtBlock(block.position, bot.world, { reach: 3.7 }));
    return !bot.interrupt_code && visible(bot, block);
}
