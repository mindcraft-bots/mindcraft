// What the bot does by reflex, on the physics tick, whatever else is moving it: it is not carried into lava, it
// does not let go of an edge over a drop, and it bats a ghast's fireball back. They run from the one tick loop
// (src/utils/tick.js), which says how cheap anything here has to be.
import { Vec3 } from 'vec3';
import { onTick } from '../utils/tick.js';

/** Starts the reflexes for a bot. Called once, right after initBot. */
export function installReflexes(bot) {
    watchFireballs(bot);
    watchHazards(bot);
    watchHollows(bot);
}

// (x1b) Out of a hollow block. A composter, a cauldron and a hopper are open boxes: a bot that walks or falls on
// to one is inside it, on a floor a little above its bottom, with walls it can not walk through. The pathfinder
// does not plan a step on to one any more, but a bot can still be knocked or dropped into one, or start in one.
// Whenever its feet are in one it jumps and walks out over the side that is open, whatever else is steering it.
// Nearly always this returns at its first test: one block type looked up a tick.
const HOLLOW = ['composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'hopper'];
function watchHollows(bot) {
    let hollow_ids = null;
    let way_out = null; // { x, z } the cell it is leaving by, while it is getting out
    const cell = new Vec3(0, 0, 0);
    const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    onTick(bot, 'hollow blocks', () => {
        const entity = bot.entity;
        if (!entity || !bot.registry) return;
        hollow_ids ??= new Set(HOLLOW.map(name => bot.registry.blocksByName[name]?.id).filter(id => id !== undefined));
        const pos = entity.position;
        cell.set(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z));
        if (!hollow_ids.has(bot.world.getBlockType(cell))) {
            if (way_out) { way_out = null; bot.setControlState('jump', false); bot.setControlState('forward', false); }
            return;
        }
        if (bot.game?.gameMode === 'creative' || bot.game?.gameMode === 'spectator') return;
        if (!way_out) {
            // a side with room over it for the bot, and nothing bad to come down in
            const free = (x, y, z) => { const block = bot.blockAt(new Vec3(x, y, z), false); return !block || block.boundingBox !== 'block'; };
            const bad = (x, y, z) => { const name = bot.blockAt(new Vec3(x, y, z), false)?.name; return name === 'lava' || name === 'fire' || HOLLOW.includes(name); };
            const side = SIDES.find(([dx, dz]) => free(cell.x + dx, cell.y + 1, cell.z + dz) && free(cell.x + dx, cell.y + 2, cell.z + dz) && free(cell.x, cell.y + 2, cell.z) &&
                !bad(cell.x + dx, cell.y, cell.z + dz) && !bad(cell.x + dx, cell.y - 1, cell.z + dz));
            if (!side) return;
            way_out = { x: cell.x + side[0] + 0.5, z: cell.z + side[1] + 0.5 };
        }
        // the yaw that faces the way out: mineflayer's 0 looks toward -z, and it turns to the left
        bot.look(Math.atan2(pos.x - way_out.x, pos.z - way_out.z), 0, true);
        bot.setControlState('sneak', false);
        bot.setControlState('sprint', false);
        bot.setControlState('back', false);
        bot.setControlState('jump', true);
        bot.setControlState('forward', true);
    });
}

// A ghast's fireball that is hit flies off the way the one who hit it is looking: a player bats it back.
// The bot does the same. When one comes within seven blocks it stops, looks at it, and hits it as soon as it is
// near enough. That is three or four ticks standing still, and the fireball goes back the way it came.
function watchFireballs(bot) {
    const balls = new Map(); // entity id -> { entity, last distance }
    bot.on('entitySpawn', (entity) => { if (entity?.name === 'fireball') balls.set(entity.id, { entity, last: Infinity }); });
    bot.on('entityGone', (entity) => { if (entity) balls.delete(entity.id); });
    onTick(bot, 'fireballs', () => {
        if (balls.size === 0 || !bot.entity || bot.health <= 0) return;
        const eye = bot.entity.position.offset(0, 1.62, 0);
        for (const [id, ball] of balls) {
            const entity = ball.entity;
            if (entity.isValid === false || !bot.entities[id]) { balls.delete(id); continue; }
            const distance = entity.position.distanceTo(eye);
            const coming = distance < ball.last;
            ball.last = distance;
            if (distance > 10 || !coming) continue;
            for (const key of ['forward', 'back', 'left', 'right', 'sprint']) bot.setControlState(key, false);
            bot.lookAt(entity.position, true).catch(() => {});
            if (distance < 5.6) {
                try { bot.attack(entity); } catch (err) { /* gone already */ }
            }
            break;
        }
    }, { phase: 'early' });
}

function watchHazards(bot) {
    // The lava guard. Whoever moves the bot (a skill by the controls, a current in shallow water, a mob's
    // blow, a path that drifted), it is not carried into a cell that is lava or has lava under it with
    // nothing solid between. Every tick, when the bot's side is within 0.2 of such a cell beside it, its
    // speed toward that cell is turned into a small speed away — only when pushing away does not send the bot
    // into another hazard block or off a narrow bridge/cliff. Left alone: a bot already in lava (it has to
    // get out, any way); on dry ground while pathfinding, lava pits below (fy-1/fy-2) are trusted to the
    // pathfinder (which may jump or bridge over them), while feet/head-level lava (fy/fy+1) is still guarded.
    const HAZARD_NAMES = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'magma_block', 'campfire', 'soul_campfire', 'sweet_berry_bush', 'wither_rose', 'powder_snow']);
    const lavaGuard = () => {
        const entity = bot.entity;
        if (!entity || entity.isInLava || bot.game?.gameMode === 'creative') return;
        const hasGoal = !!(bot.pathfinder?.goal || bot.pathfinder?.isMoving?.());
        const dryPathing = !entity.isInWater && hasGoal;
        const pos = entity.position;
        const fx = Math.floor(pos.x), fy = Math.floor(pos.y + 0.5), fz = Math.floor(pos.z);
        const typeAt = (x, y, z) => bot.world.getBlockType(new Vec3(x, y, z));
        const lava = bot.registry.blocksByName.lava.id;
        const open = (x, y, z) => { const block = bot.blockAt(new Vec3(x, y, z), false); return !block || block.boundingBox !== 'block'; };
        const deadly = (x, z) => {
            if (typeAt(x, fy, z) === lava || typeAt(x, fy + 1, z) === lava) return true;
            if (dryPathing) return false;
            if (!open(x, fy, z)) return false; // a wall
            if (typeAt(x, fy - 1, z) === lava) return true;
            return open(x, fy - 1, z) && typeAt(x, fy - 2, z) === lava;
        };
        const safePushTo = (tx, tz) => {
            for (const dy of [-1, 0, 1]) {
                const b = bot.blockAt(new Vec3(tx, fy + dy, tz), false);
                if (b && HAZARD_NAMES.has(b.name)) return false;
            }
            if (!entity.isInWater) {
                // never shove a bot off a narrow bridge or cliff
                const floor1 = bot.blockAt(new Vec3(tx, fy - 1, tz), false);
                const floor2 = bot.blockAt(new Vec3(tx, fy - 2, tz), false);
                if (floor1?.boundingBox !== 'block' && floor2?.boundingBox !== 'block') return false;
            }
            return true;
        };
        const reach = 0.5; // from the bot's middle: its half width and 0.2
        const off_x = pos.x - fx, off_z = pos.z - fz;
        const push = 0.08;
        let guarded = false;
        for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const near_x = dx === 0 || (dx > 0 ? 1 - off_x : off_x) < reach;
            const near_z = dz === 0 || (dz > 0 ? 1 - off_z : off_z) < reach;
            if (!near_x || !near_z) continue;
            if (dx !== 0 && dz !== 0 && !open(fx + dx, fy, fz) && !open(fx, fy, fz + dz)) continue;
            if (!deadly(fx + dx, fz + dz)) continue;
            if (!safePushTo(fx - dx, fz - dz)) {
                // still damp velocity toward the lava without pushing off the opposite edge
                if (dx !== 0 && entity.velocity.x * dx > 0) entity.velocity.x = 0;
                if (dz !== 0 && entity.velocity.z * dz > 0) entity.velocity.z = 0;
                guarded = true;
                continue;
            }
            if (dx !== 0 && entity.velocity.x * dx > -push) entity.velocity.x = -dx * push;
            if (dz !== 0 && entity.velocity.z * dz > -push) entity.velocity.z = -dz * push;
            guarded = true;
        }
        if (guarded) bot.lava_guarded = Date.now();
    };
    // Edge-sneak guard: when bridging, pathfinder sneaks 0.3 blocks past the block edge over empty air.
    // If a path reset, place_error, or partial-search switch clears sneak before a block is placed beneath
    // the bot, gravity immediately drops the bot into the void/lava. Keep sneak held until solid ground is
    // back under the bot's center.
    let wasSneaking = false;
    const edgeSneakGuard = () => {
        const entity = bot.entity;
        if (!entity || bot.game?.gameMode === 'creative') { wasSneaking = false; return; }
        const sneakingNow = bot.getControlState('sneak');
        if (wasSneaking && !sneakingNow && entity.onGround && !entity.isInWater && !entity.isInLava && !bot.getControlState('jump')) {
            const pos = entity.position;
            const underCenter = bot.blockAt(pos.offset(0, -0.1, 0), false);
            if (!underCenter || underCenter.boundingBox !== 'block') {
                // Check whether there is a dangerous drop (>=3 blocks) or lava under the bot's center
                const fx = Math.floor(pos.x), fy = Math.floor(pos.y), fz = Math.floor(pos.z);
                let dangerous = true;
                for (let dy = 1; dy <= 3; dy++) {
                    const b = bot.blockAt(new Vec3(fx, fy - dy, fz), false);
                    if (b?.name === 'lava' || b?.name === 'fire') { dangerous = true; break; }
                    if (b && b.boundingBox === 'block') { dangerous = false; break; }
                }
                if (dangerous) {
                    bot.setControlState('sneak', true);
                    wasSneaking = true;
                    return;
                }
            }
        }
        wasSneaking = bot.getControlState('sneak');
    };
    // one handler for the two, so that the second does not run in a tick where the first threw, as it always was
    onTick(bot, 'hazard guards', () => {
        lavaGuard();
        edgeSneakGuard();
    }, { quiet: true }); // a chunk not loaded: nothing to guard against
}
