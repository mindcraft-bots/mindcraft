import { Vec3 } from 'vec3';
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
    let last = bot.entity.position.clone();
    let progressed = Date.now();
    const timer = setInterval(() => {
        if (bot.entity && last.distanceTo(bot.entity.position) > 0.5) {
            last = bot.entity.position.clone();
            progressed = Date.now();
        }
        if (!bot.entity || bot.interrupt_code || Date.now() > end || Date.now() - progressed > 8000)
            bot.pathfinder.setGoal(null);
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

// GoalFollow and GoalLookAtBlock can finish behind a wall or miss a thin
// button. Search for an actual standing position with a clear interaction ray.
function clearRay(bot, feet, to, block, range) {
    const eye = feet.offset(0, 1.62, 0);
    const ray = to.minus(eye);
    if (ray.norm() > range) return false;
    const hit = bot.world.raycast(eye, ray.normalize(), ray.norm());
    return !hit || !!block && hit.position.equals(block);
}

export async function walkToUse(bot, target, block = null, range = 3.1) {
    const canUse = feet => clearRay(bot, feet, target(), block, range);
    for (let attempt = 0; attempt < 3 && !bot.interrupt_code; attempt++) {
        if (canUse(bot.entity.position)) return true;
        const start = target().clone();
        const goal = new pf.goals.GoalNear(start.x, start.y, start.z, range);
        goal.isEnd = node => canUse(new Vec3(node.x + 0.5, node.y, node.z + 0.5));
        let tracked = start;
        goal.hasChanged = () => {
            const current = target();
            if (tracked.distanceTo(current) <= 1) return false;
            tracked = current.clone();
            goal.x = Math.floor(current.x);
            goal.y = Math.floor(current.y);
            goal.z = Math.floor(current.z);
            return true;
        };
        const distance = bot.entity.position.distanceTo(start);
        await walk(bot, goal, Math.min(90000, 7000 + distance * 650));
        if (bot.interrupt_code || !bot.entity) return false;
        if (canUse(bot.entity.position)) return true;
        if (start.distanceTo(target()) < 0.3 && distance - bot.entity.position.distanceTo(start) < 1) break;
    }
    return false;
}
