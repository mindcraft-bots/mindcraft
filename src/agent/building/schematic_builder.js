import prismarineItem from 'prismarine-item';
import { Vec3 } from 'vec3';
import * as world from '../library/world.js';
import * as skills from '../library/skills.js';
import pf from 'mineflayer-pathfinder';
import settings from '../settings.js';
import { walk, waitUntil } from '../modules/navigation.js';

export const MAX_SAFE_REACH = 4.2;
const BOT_HALF_WIDTH = 0.31;
const BOT_HEIGHT = 1.81;
const DEFAULT_PLACE_DELAY_MS = 135;
const DEFAULT_PLACE_JITTER_MS = 55;
const SLOT_SETTLE_MS = 60;

const INTERACTIVE_EXACT = new Set([
    'chest', 'trapped_chest', 'ender_chest', 'barrel', 'furnace', 'blast_furnace',
    'smoker', 'crafting_table', 'anvil', 'chipped_anvil', 'damaged_anvil',
    'hopper', 'dispenser', 'dropper', 'brewing_stand', 'enchanting_table',
    'lectern', 'cartography_table', 'loom', 'smithing_table', 'stonecutter',
    'grindstone', 'beacon', 'composter', 'cauldron', 'water_cauldron',
    'lava_cauldron', 'lever', 'note_block', 'repeater', 'comparator',
    'bell', 'jukebox', 'daylight_detector', 'respawn_anchor', 'crafter',
]);

export function isInteractiveBlock(name) {
    const base = String(name || '').split('[')[0];
    return INTERACTIVE_EXACT.has(base) ||
        base.endsWith('_door') ||
        base.endsWith('_trapdoor') ||
        base.endsWith('_fence_gate') ||
        base.endsWith('_shulker_box') ||
        base.endsWith('_bed') ||
        base.endsWith('_button');
}

export function overlapsBotHitbox(botPos, wx, wy, wz) {
    if (!botPos) return false;
    return (
        wx < botPos.x + BOT_HALF_WIDTH &&
        wx + 1 > botPos.x - BOT_HALF_WIDTH &&
        wy < botPos.y + BOT_HEIGHT &&
        wy + 1 > botPos.y &&
        wz < botPos.z + BOT_HALF_WIDTH &&
        wz + 1 > botPos.z - BOT_HALF_WIDTH
    );
}

const NEIGHBOR_DIRS = [
    { d: new Vec3(0, -1, 0), supportBonus: 0.45 }, // ground/below first
    { d: new Vec3(0, 0, -1), supportBonus: 0.15 },
    { d: new Vec3(0, 0, 1), supportBonus: 0.15 },
    { d: new Vec3(1, 0, 0), supportBonus: 0.15 },
    { d: new Vec3(-1, 0, 0), supportBonus: 0.15 },
    { d: new Vec3(0, 1, 0), supportBonus: 0.0 },
];

/**
 * Selects a legitimate, anti-cheat-safe block face to place against:
 *  - strictly within safe survival reach (<= 4.2 blocks from eyes)
 *  - back-face culled ((eye - clickPoint) . faceNormal > 0.02)
 *  - unoccluded by raycast (when raycastFn is provided)
 */
export function selectPlacementFace(eyePos, targetPos, getBlock, raycastFn = null, maxReach = MAX_SAFE_REACH) {
    let best = null;
    for (const { d, supportBonus } of NEIGHBOR_DIRS) {
        const nbPos = targetPos.plus(d);
        const nb = getBlock(nbPos);
        if (!nb || isReplaceableName(nb.name)) continue;

        const face = new Vec3(d.x ? -d.x : 0, d.y ? -d.y : 0, d.z ? -d.z : 0);
        const clickPoint = new Vec3(
            nbPos.x + 0.5 + face.x * 0.5,
            nbPos.y + 0.5 + face.y * 0.5,
            nbPos.z + 0.5 + face.z * 0.5
        );
        const toEye = eyePos.minus(clickPoint);
        const dist = toEye.norm();
        if (dist <= 0.01 || dist > maxReach) continue;

        const dot = toEye.x * face.x + toEye.y * face.y + toEye.z * face.z;
        if (dot <= 0.02) continue; // back-face culled (cannot click through solid block)

        if (raycastFn) {
            const dir = clickPoint.minus(eyePos).scaled(1 / dist);
            const hit = raycastFn(eyePos, dir, dist + 0.15);
            if (hit?.position) {
                const sameBlock =
                    Math.floor(hit.position.x) === Math.floor(nbPos.x) &&
                    Math.floor(hit.position.y) === Math.floor(nbPos.y) &&
                    Math.floor(hit.position.z) === Math.floor(nbPos.z);
                if (!sameBlock) continue; // occluded by another solid block
            }
        }

        const score = supportBonus + (dot / dist) * 0.6 - dist * 0.05;
        if (!best || score > best.score) {
            best = { buildOff: nb, neighborPos: nbPos, face, clickPoint, dist, score };
        }
    }
    return best;
}

/**
 * Orders blocks bottom-up and support-first (BFS frontier per phase/layer)
 * so physical placement attaches to existing solid blocks instead of air.
 */
export function orderBlocksForPhysicalBuild(blocks) {
    const filtered = blocks.filter(b => !b.stilt);
    const byKey = new Map();
    const keyOf = (x, y, z) => `${x},${y},${z}`;
    const remaining = new Set();
    for (const b of filtered) {
        const k = keyOf(b.x, b.y, b.z);
        byKey.set(k, b);
        remaining.add(k);
    }

    const placed = new Set();
    const ordered = [];
    const dirs = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]];

    for (const phase of [0, 1, 2, 3]) {
        const phaseItems = filtered
            .filter(b => (b.phase ?? 1) === phase)
            .sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
        const pending = new Set(phaseItems.map(b => keyOf(b.x, b.y, b.z)));

        while (pending.size > 0) {
            const ready = [];
            for (const k of pending) {
                const b = byKey.get(k);
                if (b.y === 0 || placed.has(keyOf(b.x, b.y - 1, b.z)) || dirs.some(([dx, dy, dz]) => placed.has(keyOf(b.x + dx, b.y + dy, b.z + dz)))) {
                    ready.push(b);
                }
            }
            if (ready.length === 0) {
                // Fallback to lowest remaining block in this phase to keep progress moving
                const nextLowest = phaseItems.find(b => pending.has(keyOf(b.x, b.y, b.z)));
                ready.push(nextLowest);
            }
            ready.sort((a, b) => a.y - b.y || a.z - b.z || a.x - b.x);
            for (const b of ready) {
                const k = keyOf(b.x, b.y, b.z);
                if (!pending.has(k)) continue;
                pending.delete(k);
                remaining.delete(k);
                placed.add(k);
                ordered.push(b);
            }
        }
    }
    return ordered;
}

const REPLACEABLE = new Set([
    'air', 'cave_air', 'void_air', 'short_grass', 'tall_grass', 'grass',
    'fern', 'large_fern', 'dead_bush', 'dandelion', 'poppy', 'oxeye_daisy',
    'snow', 'water', 'flowing_water', 'vine', 'leaf_litter', 'wildflowers',
]);

function isReplaceableName(name) {
    return !name || REPLACEABLE.has(name);
}

function findGroundY(bot, x, z, refY) {
    const startY = Math.min(319, Math.round(refY) + 8);
    const minY = Math.max(-64, Math.round(refY) - 12);
    for (let y = startY; y >= minY; y--) {
        const blk = bot.blockAt(new Vec3(x, y, z));
        const above = bot.blockAt(new Vec3(x, y + 1, z));
        if (blk && !isReplaceableName(blk.name) && (!above || isReplaceableName(above.name))) {
            return y + 1;
        }
    }
    return Math.round(refY);
}

function detectBuildSite(bot, schematic) {
    const botPos = bot.entity.position.floored();
    const players = world.getNearbyPlayerNames(bot);
    let viewerPos = botPos;
    if (players.length > 0) {
        const pEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === players[0]);
        if (pEntity?.position) viewerPos = pEntity.position.floored();
    }

    // Place the build offset away from the player/bot so neither is trapped inside it.
    const dx = botPos.x - viewerPos.x;
    const dz = botPos.z - viewerPos.z;
    let dirX = 0, dirZ = 1, preferredEntrance = 'north';
    if (Math.abs(dx) > Math.abs(dz)) {
        dirX = dx >= 0 ? 1 : -1;
        dirZ = 0;
        preferredEntrance = dirX > 0 ? 'west' : 'east';
    } else if (dz !== 0) {
        dirX = 0;
        dirZ = dz >= 0 ? 1 : -1;
        preferredEntrance = dirZ > 0 ? 'north' : 'south';
    } else {
        // Fallback: use bot yaw to place in front of where the bot looks
        const yaw = bot.entity.yaw ?? 0;
        const lookX = -Math.sin(yaw);
        const lookZ = -Math.cos(yaw);
        if (Math.abs(lookX) > Math.abs(lookZ)) {
            dirX = lookX >= 0 ? 1 : -1;
            preferredEntrance = dirX > 0 ? 'west' : 'east';
        } else {
            dirZ = lookZ >= 0 ? 1 : -1;
            preferredEntrance = dirZ > 0 ? 'north' : 'south';
        }
    }

    const sizeX = schematic.size?.x ?? 15;
    const sizeZ = schematic.size?.z ?? 15;
    const gap = 3;

    let ox, oz;
    if (dirX > 0) {
        ox = Math.max(viewerPos.x, botPos.x) + gap;
        oz = botPos.z - Math.floor(sizeZ / 2);
    } else if (dirX < 0) {
        ox = Math.min(viewerPos.x, botPos.x) - gap - sizeX;
        oz = botPos.z - Math.floor(sizeZ / 2);
    } else if (dirZ > 0) {
        ox = botPos.x - Math.floor(sizeX / 2);
        oz = Math.max(viewerPos.z, botPos.z) + gap;
    } else {
        ox = botPos.x - Math.floor(sizeX / 2);
        oz = Math.min(viewerPos.z, botPos.z) - gap - sizeZ;
    }

    // Sample terrain heights across footprint corners + center to pick median ground Y
    const samples = [
        findGroundY(bot, ox + 2, oz + 2, botPos.y),
        findGroundY(bot, ox + sizeX - 3, oz + 2, botPos.y),
        findGroundY(bot, ox + 2, oz + sizeZ - 3, botPos.y),
        findGroundY(bot, ox + sizeX - 3, oz + sizeZ - 3, botPos.y),
        findGroundY(bot, ox + Math.floor(sizeX / 2), oz + Math.floor(sizeZ / 2), botPos.y),
    ].sort((a, b) => a - b);

    const oy = samples[Math.floor(samples.length / 2)];
    return { origin: new Vec3(ox, oy, oz), preferredEntrance };
}

export function chooseSiteOrientation(bot) {
    const botPos = bot.entity.position.floored();
    const players = world.getNearbyPlayerNames(bot);
    if (players.length > 0) {
        const pEntity = Object.values(bot.entities).find(e => e.type === 'player' && e.username === players[0]);
        if (pEntity?.position) {
            const pPos = pEntity.position.floored();
            const dx = botPos.x - pPos.x;
            const dz = botPos.z - pPos.z;
            if (Math.abs(dx) >= Math.abs(dz)) {
                return dx >= 0 ? 'west' : 'east';
            }
            return dz >= 0 ? 'north' : 'south';
        }
    }
    return 'south';
}

function wrapAngleRad(angle) {
    while (angle > Math.PI) angle -= Math.PI * 2;
    while (angle < -Math.PI) angle += Math.PI * 2;
    return angle;
}

async function sleep(ms) {
    if (ms > 0) await new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Smooth multi-step rotation toward the exact clicked face point so anti-cheat
 * never flags instant yaw/pitch snaps (KillAura/Scaffold/Rotation).
 */
async function smoothLookAt(bot, targetPoint) {
    if (!bot.entity) return;
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const dx = targetPoint.x - eye.x;
    const dy = targetPoint.y - eye.y;
    const dz = targetPoint.z - eye.z;
    const horiz = Math.hypot(dx, dz);
    const goalYaw = Math.atan2(-dx, -dz);
    const goalPitch = Math.max(-Math.PI / 2 + 0.01, Math.min(Math.PI / 2 - 0.01, Math.atan2(dy, Math.max(1e-4, horiz))));

    const startYaw = bot.entity.yaw ?? 0;
    const startPitch = bot.entity.pitch ?? 0;
    const dYaw = wrapAngleRad(goalYaw - startYaw);
    const dPitch = goalPitch - startPitch;
    const maxAngle = Math.max(Math.abs(dYaw), Math.abs(dPitch));
    const steps = maxAngle > 1.2 ? 4 : maxAngle > 0.45 ? 3 : 2;

    for (let i = 1; i <= steps; i++) {
        if (bot.interrupt_code) return;
        const t = i / steps;
        const ease = 1 - Math.pow(1 - t, 2);
        const yaw = startYaw + dYaw * ease;
        const pitch = startPitch + dPitch * ease;
        await bot.look(yaw, pitch, false);
        if (i < steps) await sleep(52); // stays aligned with 50ms server tick packet throttle
    }
}

async function waitForGroundSettle(bot, timeoutMs = 180) {
    const start = Date.now();
    while (bot.entity && !bot.entity.onGround && !bot.entity.isInWater && Date.now() - start < timeoutMs) {
        if (bot.interrupt_code) return;
        await sleep(30);
    }
}

function getSafeDelayMs(options = {}) {
    const configured = Number(options.placeDelayMs ?? settings.block_place_delay ?? 0);
    const base = Math.max(DEFAULT_PLACE_DELAY_MS, Number.isFinite(configured) ? configured : 0);
    return base + Math.floor(Math.random() * DEFAULT_PLACE_JITTER_MS);
}

function parseSpec(spec) {
    const [name, raw] = spec.replace(/^minecraft:/, '').split('[');
    const props = Object.fromEntries(raw ? raw.replace(']', '').split(',').map(pair => pair.split('=')) : []);
    return { name, props };
}

export function matchesBlock(block, spec) {
    const { name, props } = parseSpec(spec);
    if (block?.name !== name) return false;
    const actual = block.getProperties?.() ?? {};
    return Object.entries(props).every(([key, value]) => String(actual[key]) === value);
}

function placementOptions(name, props) {
    const options = { range: MAX_SAFE_REACH, LOS: true };
    const axis = props.axis;
    const half = props.half ?? props.type;
    if (['top', 'bottom'].includes(half)) options.half = half;
    const dirs = NEIGHBOR_DIRS.map(n => n.d).filter(d =>
        (!axis || Math.abs(d[axis]) === 1) && (half !== 'top' || d.y >= 0) && (half !== 'bottom' || d.y <= 0));
    options.faces = dirs;
    if (props.facing) {
        const opposite = { north: 'south', south: 'north', west: 'east', east: 'west' };
        options.facing = /_(stairs|door|bed)$/.test(name) ? opposite[props.facing] : props.facing;
    }
    return options;
}

async function place(bot, pos, spec, options) {
    const { name, props } = parseSpec(spec);
    if (matchesBlock(bot.blockAt(pos), spec)) return true;
    const item = bot.inventory.items().find(i => i.name === name);
    if (!item || !isReplaceableName(bot.blockAt(pos)?.name)) return false;
    const placement = placementOptions(name, props);
    const goal = new pf.goals.GoalPlaceBlock(pos, bot.world, placement);
    // The planner's half filter measures height on the supporting block.
    // A bottom slab clicks the TOP of the floor, a top slab the ceiling.
    // Keep the half filter on side faces only.
    if (placement.half) {
        const vertical = new pf.goals.GoalPlaceBlock(pos, bot.world, {
            ...placement, half: undefined, faces: placement.faces.filter(d => d.y !== 0),
        });
        goal.facesPos = [...vertical.facesPos, ...goal.facesPos.filter(([face]) => face.y === 0)];
    }
    if (!goal.facesPos.length) return false;
    const face = () => goal.getFaceAndRef(bot.entity.position.offset(0, 1.62, 0));
    // A third layer can be placed from a jump when the top face is hidden at standing height.
    const jumpFace = () => goal.getFaceAndRef(bot.entity.position.offset(0, 2.55, 0));
    if (overlapsBotHitbox(bot.entity.position, pos.x, pos.y, pos.z) || (!face() && !jumpFace())) {
        if (!await walk(bot, goal, 8000)) return false;
    }
    await waitForGroundSettle(bot);
    if (bot.interrupt_code || overlapsBotHitbox(bot.entity.position, pos.x, pos.y, pos.z)) return false;
    if (bot.heldItem?.name !== item.name) {
        await bot.equip(item, 'hand');
        await sleep(SLOT_SETTLE_MS);
    }
    let hit = face();
    if (!hit && bot.entity.onGround && jumpFace()) {
        await smoothLookAt(bot, jumpFace().to);
        if (bot.interrupt_code) return false;
        bot.setControlState('jump', true);
        try {
            await waitUntil(face, 500, bot);
            hit = face();
        } finally {
            bot.setControlState('jump', false);
        }
    }
    if (!hit || bot.interrupt_code) return false;
    const support = bot.blockAt(hit.ref);
    if (!support || isReplaceableName(support.name)) return false;
    const sneak = isInteractiveBlock(support.name);
    try {
        if (bot.entity.onGround) await smoothLookAt(bot, hit.to);
        if (sneak) {
            bot.setControlState('sneak', true);
            await sleep(75);
        }
        if (bot.interrupt_code || !isReplaceableName(bot.blockAt(pos)?.name)) return false;
        await bot._placeBlockWithOptions(support, hit.face.scaled(-1), {
            delta: hit.to.minus(hit.ref), swingArm: 'right', forceLook: false,
        });
        await sleep(getSafeDelayMs(options));
        return await waitUntil(() => matchesBlock(bot.blockAt(pos), spec), 450, bot);
    } catch {
        return matchesBlock(bot.blockAt(pos), spec);
    } finally {
        if (sneak) bot.setControlState('sneak', false);
    }
}

export async function constructSchematicInWorld(bot, schematic, options = {}) {
    const start = Date.now();
    const origin = options.origin ?? detectBuildSite(bot, schematic).origin;
    const position = b => origin.offset(b.x, b.y, b.z);
    const required = new Map();
    const blocked = [];
    const todo = [];
    const requested = schematic.blocks.filter(b => !b.stilt || isReplaceableName(bot.blockAt(position(b))?.name));
    for (const b of requested) {
        const current = bot.blockAt(position(b));
        if (matchesBlock(current, b.block)) continue;
        if (!current || !isReplaceableName(current.name)) { blocked.push(position(b)); continue; }
        const { name, props } = parseSpec(b.block);
        // Upper door halves and bed heads are created together with the other half.
        if (props.half === 'upper' || props.part === 'head') continue;
        required.set(name, (required.get(name) ?? 0) + 1);
        todo.push({ ...b, stilt: false });
    }
    const have = world.getInventoryCounts(bot);
    const missing = [];
    const supply = [];
    const cheat = bot.modes?.isOn?.('cheat') && ['survival', 'creative'].includes(bot.game.gameMode);
    const free = bot.inventory.slots.slice(9, 45).flatMap((item, index) => item ? [] : [index + 9]).reverse();
    for (const [name, count] of required) {
        const needed = bot.game.gameMode === 'creative' ? 1 : count;
        if ((have[name] ?? 0) >= needed) continue;
        if (cheat && bot.registry.itemsByName[name]?.id) {
            if (!have[name]) supply.push(name);
        } else missing.push(name + ' × ' + (needed - (have[name] ?? 0)));
    }
    if (supply.length > free.length) missing.push('Free up ' + (supply.length - free.length) + ' inventory slots for creative items');
    if (blocked.length || missing.length || !requested.length) {
        const reason = [!requested.length && 'Empty design', blocked.length && 'Occupied, wrong state or unloaded at ' + blocked.slice(0, 3).join(', '),
            missing.length && 'Missing inventory or unsupported items: ' + missing.slice(0, 12).join(', ')].filter(Boolean).join('. ');
        skills.log(bot, 'Build paused before placement. ' + reason);
        return { built: false, reason, origin, placed: 0, skipped: todo.length + blocked.length };
    }

    const temporary = cheat && bot.game.gameMode === 'survival' && [...required].some(([name, count]) => (have[name] ?? 0) < count);
    try {
        if (temporary) {
            bot.chat('/gamemode creative');
            if (!await waitUntil(() => bot.game.gameMode === 'creative', 3500, bot))
                throw new Error('Creative mode unavailable. Check permission or supply survival materials.');
        }
        if (supply.length) {
            const Item = prismarineItem(bot.registry);
            for (const name of supply) {
                const slot = free.shift();
                if (bot.interrupt_code || !bot.modes.isOn('cheat') || bot.game.gameMode !== 'creative' || bot.inventory.slots[slot])
                    throw new Error('Creative supply interrupted. Check slots and mode.');
                const item = new Item(bot.registry.itemsByName[name].id, 1);
                // Check serialization before Mineflayer marks the slot as busy.
                Item.toNotch(item);
                await bot.creative.setInventorySlot(slot, item);
                if (bot.inventory.slots[slot]?.name !== name) throw new Error('Creative item rejected: ' + name);
            }
        }
        return await placePlan(bot, options, origin, position, todo, requested, start);
    } catch (error) {
        const reason = 'Build stopped. ' + error.message;
        skills.log(bot, reason);
        return { built: false, reason, origin };
    } finally {
        if (temporary && bot.entity) {
            bot.chat('/gamemode survival');
            if (!await waitUntil(() => bot.game.gameMode === 'survival', 3000, {}))
                skills.log(bot, 'Could not confirm restoration of survival mode. Check your game mode.');
        }
    }
}

async function placePlan(bot, options, origin, position, todo, requested, start) {
    skills.log(bot, 'Physical build at ' + origin + ' • ' + todo.length + ' placements.');
    let queue = orderBlocksForPhysicalBuild(todo);
    let placed = 0;
    for (let pass = 0; pass < 3 && queue.length; pass++) {
        const retry = [];
        for (const b of queue) {
            if (bot.interrupt_code) return { built: false, interrupted: true, placed, origin };
            if (await place(bot, position(b), b.block, options)) placed++;
            else retry.push(b);
        }
        if (retry.length === queue.length) break;
        queue = retry;
    }
    const wrong = requested.filter(b => !matchesBlock(bot.blockAt(position(b)), b.block));
    const elapsedSec = ((Date.now() - start) / 1000).toFixed(1);
    const reason = wrong.length ? wrong.length + ' unverified blocks. ' +
        wrong.slice(0, 4).map(b => b.block + ' at ' + position(b)).join(', ') : '';
    skills.log(bot, reason || 'Verified all ' + requested.length + ' blocks in ' + elapsedSec + 's.');
    return { built: !wrong.length, reason, mode: 'physical', placed, skipped: wrong.length, origin, elapsedSec };
}

