// Runs one agent through one course and measures how it went. Everything measured comes from the Minecraft
// server over RCON, not from the agent, so a solution can't change how it is scored.

import { voxelize } from './cell.js';
import { MODES } from './solution.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const POLL_MS = 500;
const STILL_WINDOW_S = 5; // an agent that moved less than a block in this long counts as standing still
const DRAIN_S = 10; // how long let-out water is given to drain before what is left counts as flooding
export const FIGHT_RANGE = 14; // how near an enemy has to be before the attack command is given for it
const GRACE_S = 4; // an agent that reached its goal is left there this long before it is taken away

export async function setupScoreboard(rcon) {
    await rcon.run('scoreboard objectives add pf_deaths deathCount');
    await rcon.run('scoreboard objectives add pf_dmg minecraft.custom:minecraft.damage_taken');
    await rcon.run('scoreboard objectives add pf_dealt minecraft.custom:minecraft.damage_dealt');
    await rcon.run('scoreboard objectives add pf_pkills playerKillCount');
}

/** The objective that counts how many mobs of a kind a player has killed. Made the first time it is asked for. */
const kill_objectives = new Set();
async function killObjective(rcon, type) {
    const name = `pfk_${type}`.substring(0, 16);
    if (!kill_objectives.has(name)) {
        await rcon.run(`scoreboard objectives add ${name} minecraft.killed:minecraft.${type}`);
        kill_objectives.add(name);
    }
    return name;
}

export async function position(rcon, agent) {
    const reply = await rcon.run(`data get entity ${agent} Pos`);
    const match = reply.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
    return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export async function score(rcon, agent, objective) {
    const reply = await rcon.run(`scoreboard players get ${agent} ${objective}`);
    const match = reply.match(/has (-?\d+)/);
    return match ? Number(match[1]) : 0;
}

export async function itemCount(rcon, agent, item) {
    // a test, not `clear ... 0`: the server tells every operator what clear found, each time it is asked
    const reply = await rcon.run(`execute if items entity ${agent} container.* ${item}`);
    const match = reply.match(/count: (\d+)/i);
    return match ? Number(match[1]) : 0;
}

/** How many of a course's enemies are left: the entities it summoned with the tag ch_target. */
async function targetsLeft(rcon, cell, size, type = '') {
    const [x, y, z] = cell.abs([-1, -1, -1]);
    const reply = await rcon.run(`execute if entity @e[tag=ch_target${type ? ',type=' + type : ''},x=${x},y=${y},z=${z},dx=${size[0] + 2},dy=${size[1] + 2},dz=${size[2] + 2}]`);
    return Number(reply.match(/count: (\d+)/i)?.[1] ?? 0);
}

/** The enemy nearest the agent, of the kinds a course has: { type, pos, distance }, or null when none is left. */
async function nearestTarget(rcon, agent, types) {
    const here = await position(rcon, agent);
    let best = null, best_distance = Infinity;
    for (const type of types) {
        const reply = await rcon.run(`execute at ${agent} run data get entity @e[type=${type},tag=ch_target,sort=nearest,limit=1] Pos`);
        const match = reply.match(/\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/);
        if (!match) continue;
        const d = here ? distance(here, [Number(match[1]), Number(match[2]), Number(match[3])]) : 0;
        if (d < best_distance) { best = { type, pos: [Number(match[1]), Number(match[2]), Number(match[3])], distance: d }; best_distance = d; }
    }
    return best;
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const round1 = (value) => Math.round(value * 10) / 10;

/**
 * Moves an agent, and makes sure it arrived. A teleport does nothing to a player who is dead at that moment,
 * between dying and respawning, so it is tried again until the server says it worked.
 */
export async function teleport(rcon, agent, where, dimension = null) {
    for (let tries = 0; tries < 8; tries++) {
        const reply = await rcon.run(dimension ? `execute in minecraft:${dimension} run tp ${agent} ${where}` : `tp ${agent} ${where}`);
        if (/Teleported/i.test(reply)) return true;
        await sleep(750);
    }
    return false;
}

/** A course's goal in words, for a person running it: what an agent gets as a command. */
function goalText(course, cell) {
    const goal = course.goal;
    if (goal.reach) return `Reach the gold block at ${cell.abs(goal.reach).join(' ')}`;
    if (goal.block) return `Put ${goal.block.is} on the emerald block`;
    if (goal.entities) return `Have ${goal.entities.count} ${goal.entities.type} in the course`;
    if (goal.item) return `Collect ${goal.count} ${goal.item}`;
    if (goal.survive) return `Stay alive for ${goal.survive} seconds`;
    if (goal.kill) return 'Kill every monster';
    return 'No goal';
}

/** Takes an agent out of its course to the well beside it. The water there puts out any fire. */
export async function park(rcon, agent, cell) {
    const [lx, ly, lz] = cell.lobby;
    // nothing can hurt it from here until the next run starts
    await rcon.run(`effect give ${agent} minecraft:resistance 60 255 true`);
    await rcon.run(`effect give ${agent} minecraft:fire_resistance 60 0 true`);
    // nobody holds their breath in the well. An agent whose air runs down there sets off for the nearest air,
    // which is the corner of the course, and may still be on its way when its run starts. This is cleared with
    // the other effects before a run
    await rcon.run(`effect give ${agent} minecraft:water_breathing 60 0 true`);
    await teleport(rcon, agent, `${lx + 0.5} ${ly} ${lz + 0.5}`);
}

/**
 * @param {object} job - course, repeat, solution (a Solution), agent (its name), cell (a Cell), template (the course voxelized).
 * @returns {object} the result row for this run.
 */
export async function runJob(job) {
    const { course, solution, agent, cell } = job;
    const human = !!solution.human; // a player, who is told the goal and given no commands
    const rcon = cell.rcon;
    const goal = course.goal;
    const result = {
        solution: solution.name, course: course.name, repeat: job.repeat, agent,
        success: false, time: course.timeout, deaths: 0, damage: 0, still: 0, attempts: 0, griefed: 0, flooded: 0, progress: 0,
        // how far it got: for a place, blocks from the goal at the start, at its closest and at the end
        start_distance: null, closest: null, end_distance: null,
        // for a collect course, how many of the wanted items it ended up holding
        items: null, items_wanted: goal.item ? goal.count : null,
        // for a fight, how many of the enemies died
        kills: null, targets: null,
        note: '', reports: [], trace: [],
    };
    if (!solution.inGame(agent)) {
        // a crashed agent restarts itself. give it a moment before giving up on this run
        for (let i = 0; i < 60 && !solution.inGame(agent) && !solution.exited; i++) await sleep(1000);
        if (!solution.inGame(agent)) return { ...result, note: 'agent not in game', score: 0 };
    }

    // set up: park the agent, rebuild the course, and reset the agent to a known state
    solution.command(agent, 'stop');
    await park(rcon, agent, cell);
    // the last course's kit goes now, not after the mobs are built: a bot still holding the last course's sword
    // went out at the new course's mobs from where it was parked, and was then given this course's kit mid-fight
    await rcon.run(`clear ${agent}`);
    // a person reads the goal while the course is built
    if (human) await solution.show(agent, course.name, goalText(course, cell), 8);
    const failures = await cell.build(course);
    if (failures.length) result.note = `build problems: ${failures.slice(0, 3).join(' | ')}`;
    const goal_block = goal.reach ? [goal.reach[0], goal.reach[1] - 1, goal.reach[2]] : null;
    if (goal_block) {
        // the block under the goal turns to gold, so the goal can be seen. it replaces what is there, never adds a block
        const at = cell.abs(goal_block).join(' ');
        await rcon.run(`execute unless block ${at} air run setblock ${at} gold_block`);
    }
    await sleep((course.settle ?? 1) * 1000);
    await cell.killEntities(course.size, 'item');
    // the automatic behaviours this course wants on or off, over the usual ones
    await Promise.all(Object.entries({ ...MODES, ...(course.modes ?? {}) }).map(([mode_name, on]) => solution.command(agent, 'setMode', { mode_name, on })));

    const start = cell.abs(course.start);
    const start_pos = [start[0] + 0.5, start[1], start[2] + 0.5];
    const reset = async () => {
        await rcon.run(`gamemode survival ${agent}`);
        await rcon.run(`clear ${agent}`);
        // a kit entry with a third part is put in that slot, like armor.chest or weapon.offhand, so armor is worn
        for (const [item, count, slot] of course.kit ?? [])
            await rcon.run(slot ? `item replace entity ${agent} ${slot} with ${item} ${count}` : `give ${agent} ${item} ${count}`);
        await rcon.run(`spawnpoint ${agent} ${start[0]} ${start[1]} ${start[2]}`);
        await teleport(rcon, agent, `${start_pos.join(' ')} -90 0`);
        await rcon.run(`effect give ${agent} minecraft:instant_health 1 20 true`);
        await rcon.run(`effect give ${agent} minecraft:saturation 1 20 true`);
        await sleep(2000); // the agent's client catches up with the new place and inventory
    };
    await reset();
    // an agent whose process restarted during all this was offline for some of it, and has no kit. do it again
    for (let tries = 0; tries < 3 && !solution.inGame(agent); tries++) {
        for (let i = 0; i < 60 && !solution.inGame(agent) && !solution.exited; i++) await sleep(1000);
        if (!solution.inGame(agent)) return { ...result, note: 'agent not in game', score: 0 };
        await sleep(3000);
        await reset();
    }
    await rcon.run(`effect clear ${agent}`);
    // course.starts: { food, health } the agent begins with, in place of full. There is no command for hunger: the
    // hunger effect at its strongest takes a point every few ticks, and is lifted when the food is down to it
    if (course.starts?.food !== undefined) {
        await rcon.run(`effect give ${agent} minecraft:hunger 60 255 true`);
        for (let i = 0; i < 300; i++) {
            const food = Number((await rcon.run(`data get entity ${agent} foodLevel`)).match(/(-?\d+)\s*$/)?.[1]);
            if (!(food > course.starts.food)) break;
            await sleep(50);
        }
        await rcon.run(`effect clear ${agent} minecraft:hunger`);
    }
    if (course.starts?.health !== undefined) await rcon.run(`damage ${agent} ${20 - course.starts.health} minecraft:starve`);
    // a person sees in the dark for the whole course, given once: see --night-vision in run.js
    if (human && job.night_vision) await rcon.run(`effect give ${agent} minecraft:night_vision ${course.timeout + 120} 0 true`);
    await rcon.run(`scoreboard players set ${agent} pf_deaths 0`);
    await rcon.run(`scoreboard players set ${agent} pf_dmg 0`);

    // the goal, and the command that pursues it
    const goal_pos = goal.reach ? cell.abs(goal.reach).map((v, i) => i === 1 ? v : v + 0.5) : null;
    const radius = goal.radius ?? 2;
    // a fight's enemies are asked for by kind, the nearest first. a course that only wants the agent to live gets no command at all
    const target_types = [...new Set(job.template.entities.filter(e => /ch_target/.test(e.nbt)).map(e => e.entity))];
    if (goal.kill) result.targets = await targetsLeft(rcon, cell, course.size);
    // goal.credit: only what the agent itself killed counts, by kind, from the server's own count for the player.
    // The mobs that stand by (ch_neutral) are counted too, apart: killing them earns nothing
    const neutral_types = [...new Set(job.template.entities.filter(e => /ch_neutral/.test(e.nbt)).map(e => e.entity))];
    const built = (type, tag) => job.template.entities.filter(e => e.entity === type && e.nbt.includes(tag)).length;
    if (goal.credit) for (const type of [...target_types, ...neutral_types]) await rcon.run(`scoreboard players set ${agent} ${await killObjective(rcon, type)} 0`);
    // the attack command only looks close by. an enemy further off is walked toward first, as a model would do
    const fightCommand = async () => {
        const target = await nearestTarget(rcon, agent, target_types);
        if (!target) return null;
        const fight_range = goal.range ?? FIGHT_RANGE;
        if (target.distance > fight_range) return { name: 'goTo', params: { target: { block_loc: target.pos.slice(0, 3) }, closeness: fight_range / 2 } };
        return { name: 'attack', params: { target: { entity_type: target.type } } };
    };
    // goal.nudge: seconds. On a course that is scored by kills and gives no command, an agent that has done
    // nothing for that long with enemies left is given the attack command, as a model would give it. Going out to
    // pick a fight is a decision, and the model's: the modes only protect the agent, so a course that counts kills
    // has to stand in for the model. result.nudges counts them
    let idle_since = null, nudging = false;
    const nudge = async () => {
        if (goal.nudge === undefined || !goal.kill || !goal.unprompted || human || nudging) return;
        if (!await solution.idle?.(agent)) { idle_since = null; return; }
        idle_since ??= Date.now();
        if (Date.now() - idle_since < goal.nudge * 1000) return;
        const command = await fightCommand();
        if (!command) return;
        nudging = true;
        result.nudges = (result.nudges ?? 0) + 1;
        solution.command(agent, command.name, command.params).then(() => { nudging = false; idle_since = null; });
    };
    const nextCommand = async () => {
        // a course's own command, or a function of the cell for one that names a place: (cell) => ({name, params}),
        // with cell.abs([x, y, z]) for a place in the course
        if (goal.command) return typeof goal.command === 'function' ? goal.command(cell) : goal.command;
        if (goal.survive || goal.unprompted) return null;
        if (goal.kill) return fightCommand();
        return { name: 'goTo', params: { target: { block_loc: goal_pos.slice(0, 3) }, closeness: Math.max(0.5, radius - 1) } };
    };
    // goal.block: { is, at: [cells], state, every }. A block of that name in one of these cells, or with every in
    // all of them. Without a state it is a source of a liquid ([level=0]), as a bucket emptied on the marker leaves
    // it: state '' takes the block in any state, and '[age=7]' or a state written into `is` asks for that one.
    // goal.entities: { type, count }. That many of a kind in the course, or more: animals bred, say.
    const blockGoalMet = async () => {
        if (goal.entities) {
            const [x, y, z] = cell.abs([-1, -1, -1]);
            const reply = await rcon.run(`execute if entity @e[type=${goal.entities.type},x=${x},y=${y},z=${z},dx=${course.size[0] + 2},dy=${course.size[1] + 2},dz=${course.size[2] + 2}]`);
            if (Number(reply.match(/count: (\d+)/i)?.[1] ?? 0) < goal.entities.count) return false;
            if (!goal.block) return true;
        }
        const state = goal.block.is.includes('[') ? '' : goal.block.state ?? '[level=0]';
        let met = 0;
        for (const at of goal.block.at ?? []) {
            const reply = await rcon.run(`execute if block ${cell.abs(at).join(' ')} minecraft:${goal.block.is}${state}`);
            if (!/failed/i.test(reply)) { if (!goal.block.every) return true; met++; }
        }
        return !!goal.block.every && met > 0 && met === goal.block.at.length;
    };
    const placed_goal = goal.block || goal.entities;
    let closest = goal_pos ? distance(start_pos, goal_pos) : null;
    result.start_distance = closest === null ? null : round1(closest);

    // run: whenever the command ends without the goal reached it is given again, as a player or model would
    let running = false;
    let last_report = '';
    let last_pos = start_pos;
    const began = Date.now();
    const issue = async () => {
        running = true;
        if (human) return; // nothing to give, and so nothing to give again
        const command = await nextCommand();
        if (!command) { running = !!goal.survive || !!goal.unprompted; return; }
        result.attempts++;
        solution.command(agent, command.name, command.params).then((res) => {
            const report = String(res.error ?? res.result ?? '');
            last_report = report.replace(/\s+/g, ' ').substring(0, 300);
            // what each attempt reported and when it ended, kept in the trace file
            result.reports.push([round1((Date.now() - began) / 1000), report.substring(0, 1500)]);
            running = false;
        });
    };
    // enemies are built unable to move, and let go the moment the run begins
    if (target_types.length) {
        const [x, y, z] = cell.abs([-1, -1, -1]);
        await rcon.run(`execute as @e[tag=ch_target,x=${x},y=${y},z=${z},dx=${course.size[0] + 2},dy=${course.size[1] + 2},dz=${course.size[2] + 2}] run data merge entity @s {NoAI:0b}`);
        if (neutral_types.length) await rcon.run(`execute as @e[tag=ch_neutral,x=${x},y=${y},z=${z},dx=${course.size[0] + 2},dy=${course.size[1] + 2},dz=${course.size[2] + 2}] run data merge entity @s {NoAI:0b}`);
    }
    let died = false;
    let left = result.targets;
    if (human) solution.show(agent, 'Go!', `${goalText(course, cell)} (${course.timeout} s)`, 3);
    await issue();
    let polls = 0;
    while (Date.now() - began < course.timeout * 1000) {
        await sleep(POLL_MS);
        polls++;
        const elapsed = (Date.now() - began) / 1000;
        const pos = await position(rcon, agent);
        if (pos && distance(pos, start_pos) > 150) {
            // it died and came back to life at the world's own spawn: the game does not use a spawn point that
            // has water or a block in it, which a course's start may have by then. Back to the start with it
            await teleport(rcon, agent, `${start_pos.join(' ')} -90 0`);
            if (!result.note.includes('respawned outside')) result.note = (result.note + ' respawned outside the course, brought back').trim();
        }
        else if (pos) {
            last_pos = pos;
            result.trace.push([round1(elapsed), ...pos.map(round1)]);
            if (goal_pos) {
                const d = distance(pos, goal_pos);
                closest = Math.min(closest, d);
                if (d <= radius) { result.success = true; result.time = elapsed; break; }
            }
        }
        if (goal.item && polls % 4 === 0 && await itemCount(rcon, agent, goal.item) >= goal.count) {
            result.success = true; result.time = elapsed; break;
        }
        if (placed_goal && polls % 2 === 0 && await blockGoalMet()) { result.success = true; result.time = elapsed; break; }
        // goal.once: the command is given one time. When it ends the run is over, passed or not
        if (goal.once && !running && result.attempts >= 1) {
            await sleep(1000); // what it did has reached the server
            if ((placed_goal && await blockGoalMet()) || (goal.item && await itemCount(rcon, agent, goal.item) >= goal.count)) result.success = true;
            result.time = elapsed;
            break;
        }
        // where dying ends the run, it ends it at once
        if (course.fatal && await score(rcon, agent, 'pf_deaths') > 0) { died = true; result.time = elapsed; break; }
        if (goal.kill && polls % 2 === 0) {
            left = await targetsLeft(rcon, cell, course.size);
            if (left === 0) { result.success = true; result.time = elapsed; break; }
            await nudge();
        }
        if (!solution.inGame(agent)) {
            // its process died, usually killed for an action that would not stop. it restarts by itself
            result.note = (result.note + ' agent process restarted').trim();
            for (let i = 0; i < 60 && !solution.inGame(agent) && !solution.exited; i++) await sleep(1000);
            if (!solution.inGame(agent)) break;
            running = false;
        }
        if (!running) { await sleep(500); await issue(); }
    }
    // living to the end is the whole goal of a course that asks only that
    if (goal.survive && !died) { result.success = true; result.time = course.timeout; }
    // a person is told the moment it is over. the score follows, once what the course lost has been counted
    if (human) solution.show(agent, result.success ? 'Done!' : died ? 'You died' : 'Time is up', `${course.name}, ${round1(result.time)} s. Counting the score...`, 4);

    // measure at the moment the run ends, then make the agent safe, so nothing after counts: a fire still
    // burning, or a mob still chasing
    result.time = round1(result.time);
    result.deaths = await score(rcon, agent, 'pf_deaths');
    result.damage = await score(rcon, agent, 'pf_dmg') / 10;
    await rcon.run(`effect give ${agent} minecraft:resistance 60 255 true`);
    await rcon.run(`effect give ${agent} minecraft:fire_resistance 60 0 true`);
    if (goal_pos) {
        result.closest = round1(closest);
        result.end_distance = round1(distance(last_pos, goal_pos));
        result.progress = Math.max(0, Math.min(1, 1 - closest / Math.max(result.start_distance, 0.1)));
    }
    if (goal.item) {
        result.items = await itemCount(rcon, agent, goal.item);
        result.progress = Math.min(1, result.items / goal.count);
    }
    if (goal.kill) {
        if (!result.success) left = await targetsLeft(rcon, cell, course.size);
        result.kills = result.targets - left;
        if (goal.credit) {
            // a kind's count never passes how many of it were built: a magma cube splits, and its halves are kills too
            result.gone = result.kills; // enemies dead of anything: the agent, each other, a fall into lava
            result.kills = 0;
            for (const type of target_types) result.kills += Math.min(built(type, 'ch_target'), await score(rcon, agent, await killObjective(rcon, type)));
            result.neutral_kills = 0;
            for (const type of neutral_types) result.neutral_kills += await score(rcon, agent, await killObjective(rcon, type));
            // every enemy dead is not enough: the agent has to have killed them
            if (result.success && result.kills < result.targets) result.success = false;
        }
        result.progress = result.targets ? result.kills / result.targets : 0;
    }
    if (goal.survive) result.progress = Math.min(1, result.time / course.timeout);
    if (died) { result.success = false; result.note = (result.note + ' died').trim(); }
    if (result.success) {
        result.progress = 1;
        await sleep(GRACE_S * 1000); // left standing at its goal for a moment
    }
    result.progress = Math.round(result.progress * 100) / 100;
    // course.end: what has to hold when the run is over, whatever the goal was. One that does not fails the run:
    //   { block, at: [cells], note }  every cell holds that block, state and all: 'oak_door[open=false]'
    //   { none: [x1,y1,z1,x2,y2,z2], note }  no enemy (ch_target) is in the box
    //   { stay: [x1,y1,z1,x2,y2,z2], note }  the agent was in the box the whole run, by its trace
    for (const check of course.end ?? []) {
        let held = true;
        if (check.block) {
            for (const at of check.at) if (/failed/i.test(await rcon.run(`execute if block ${cell.abs(at).join(' ')} minecraft:${check.block}`))) held = false;
        }
        const box = check.none ?? check.stay;
        const [x1, y1, z1] = box ? cell.abs(box.slice(0, 3)) : [], [x2, y2, z2] = box ? cell.abs(box.slice(3)) : [];
        if (check.none) {
            const reply = await rcon.run(`execute if entity @e[tag=ch_target,x=${x1},y=${y1},z=${z1},dx=${x2 - x1},dy=${y2 - y1},dz=${z2 - z1}]`);
            if (!/failed/i.test(reply)) held = false;
        }
        if (check.stay && result.trace.some(([, x, y, z]) => x < x1 - 0.3 || x > x2 + 1.3 || y < y1 - 0.5 || y > y2 + 1.5 || z < z1 - 0.3 || z > z2 + 1.3)) held = false;
        if (held) continue;
        result.success = false;
        result.note = `${result.note} ${check.note}`.trim();
    }
    solution.command(agent, 'stop');

    const window = Math.round(STILL_WINDOW_S * 1000 / POLL_MS);
    let still_polls = 0;
    for (let i = window; i < result.trace.length; i++) {
        if (distance(result.trace[i].slice(1), result.trace[i - window].slice(1)) < 1) still_polls++;
    }
    result.still = round1(still_polls * POLL_MS / 1000);
    // a course that must be left as it was built: every kind of block it has is protected over the whole of it,
    // and a block added counts as well as one lost. Air is counted first, by turning it to structure void (the
    // server does not count a change from air to another kind of air in a chunk section that is empty): fewer
    // cells of air than the course was built with are blocks that were put there
    let protect = course.protect ?? [];
    if (course.untouched) {
        const [sx, sy, sz] = course.size;
        const layers = Math.max(1, Math.floor(32768 / (sx * sz)));
        let air = 0;
        for (let y = 0; y < sy; y += layers) {
            const from = cell.abs([0, y, 0]), to = cell.abs([sx - 1, Math.min(sy - 1, y + layers - 1), sz - 1]);
            const reply = await rcon.run(`fill ${from.join(' ')} ${to.join(' ')} structure_void replace air`);
            air += Number(reply.match(/filled (\d+)/i)?.[1] ?? 0);
        }
        const added = sx * sy * sz - job.template.grid.size - air;
        if (added > 0) { result.griefed += added; result.note = `${result.note} ${added} blocks added`.trim(); }
        protect = [...new Set(job.template.grid.values())].map(block => ({ box: [0, 0, 0, sx - 1, sy - 1, sz - 1], block }));
    }
    // counted last first, since counting removes the blocks and what rests on them would pop off
    for (const { box, block } of [...protect].reverse()) {
        const expected = countBlocks(job.template, box, block, goal_block);
        // counting by replacing them with air. the cell is rebuilt before its next run anyway.
        // strict: no block updates, or the first half of a door to go takes the other with it before it is counted
        // in as many layers as one /fill takes
        const layers = Math.max(1, Math.floor(32768 / ((box[3] - box[0] + 1) * (box[5] - box[2] + 1))));
        let left = 0;
        for (let y = box[1]; y <= box[4]; y += layers) {
            const from = cell.abs([box[0], y, box[2]]), to = cell.abs([box[3], Math.min(box[4], y + layers - 1), box[5]]);
            const reply = await rcon.run(`fill ${from.join(' ')} ${to.join(' ')} air replace ${block} strict`);
            left += Number(reply.match(/filled (\d+)/i)?.[1] ?? 0);
        }
        result.griefed += Math.max(0, expected - left);
        if (course.untouched && expected > left) result.note = `${result.note} ${expected - left} ${block} lost`.trim();
    }
    // a course that must be left intact is failed by a single lost block, however the goal was reached
    if (course.intact && result.griefed > 0 && result.success) {
        result.success = false;
        result.note = `${result.note} reached the goal but broke ${result.griefed} protected blocks`.trim();
    }
    // water where the course wants none: a dam dug out, a pool wall opened. water from a hole that was plugged
    // again takes a while to drain away, and only what stays counts
    if (course.dry || course.spill) await sleep(DRAIN_S * 1000);
    const waterIn = async (box) => {
        const from = cell.abs(box.slice(0, 3)), to = cell.abs(box.slice(3));
        const reply = await rcon.run(`fill ${from.join(' ')} ${to.join(' ')} air replace water`);
        return Number(reply.match(/filled (\d+)/i)?.[1] ?? 0);
    };
    for (const box of course.dry ?? []) result.flooded += await waterIn(box);
    // or, for a course of still pools: all the water in it, less what it was built with
    if (course.spill) {
        const [sx, sy, sz] = course.size;
        const layers = Math.max(1, Math.floor(32768 / (sx * sz))); // as many layers as one /fill takes
        let water = 0;
        for (let y = 0; y < sy; y += layers) water += await waterIn([0, y, 0, sx - 1, Math.min(sy - 1, y + layers - 1), sz - 1]);
        const built = [...voxelize(course).grid.values()].filter(block => block === 'water').length;
        result.flooded += Math.max(0, water - built);
    }
    if (!result.success && last_report) result.note = (result.note + ' last: ' + last_report).trim();
    result.score = scoreRun(result, course);
    if (human) await solution.say(agent, `${result.success ? 'Passed' : 'Failed'} ${course.name}: score ${result.score}, ${result.time} s${result.deaths ? `, ${result.deaths} deaths` : ''}${result.damage ? `, ${result.damage} damage` : ''}${result.note ? ` (${result.note.substring(0, 60)})` : ''}`, result.success ? 'green' : 'red');
    return result;
}

/** How many of a block a course has in a box, from its design. The block under the goal is gold, so it doesn't count. */
function countBlocks(template, box, block, goal_block) {
    let count = 0;
    for (let x = box[0]; x <= box[3]; x++) for (let y = box[1]; y <= box[4]; y++) for (let z = box[2]; z <= box[5]; z++) {
        if (goal_block && goal_block[0] === x && goal_block[1] === y && goal_block[2] === z) continue;
        if (template.grid.get(`${x},${y},${z}`) === block) count++;
    }
    return count;
}

/**
 * One number per run, 0 to 100, weighted the way the goals are ranked: reaching the goal first, then staying
 * alive and unhurt, then not standing stuck, then speed. A failed run still earns a little for getting closer,
 * or for part of the items.
 */
export function scoreRun(result, course) {
    if (course.goal.credit) return scoreArena(result);
    if (course.goal.kill || course.goal.survive) return scoreFight(result, course);
    const safety = Math.max(0, 1 - result.deaths * 0.5 - result.damage / 40);
    // blocks lost from what a course protects, and water let into what it wants dry, each cost a tenth of the care
    const care = Math.max(0, 1 - (result.griefed + (result.flooded ?? 0)) / 10);
    if (!result.success) return round1(15 * result.progress * safety);
    const moving = 1 - Math.min(1, result.still / Math.max(result.time, 1));
    const speed = 1 - Math.min(1, result.time / course.timeout);
    return round1(50 + 25 * safety * care + 15 * moving + 10 * speed);
}

/**
 * The score of a fight, by its own ranking: not dying first, then killing every enemy, then taking little damage.
 * A dead agent gets at most 15, a living one that left enemies 30 to 50, and one that did it all 60 to 100.
 */
/**
 * The score of an arena: up to 60 for the share of the enemies the agent itself killed, and up to 40 for coming
 * out alive (35) and unhurt (5): the split the world suite makes between collecting and staying alive. An agent
 * that hides and lives gets about 40, one that kills everything and then dies gets 60, and one that kills half
 * and lives gets about 70: living with some kills is worth more than dying with all of them.
 */
function scoreArena(result) {
    const killed = result.targets ? result.kills / result.targets : 0;
    const alive = result.deaths > 0 ? 0 : 35 + 5 * (1 - Math.min(1, result.damage / 40));
    return round1(60 * killed + alive);
}

function scoreFight(result, course) {
    if (result.deaths > 0) return round1(15 * result.progress);
    if (!result.success) return round1(30 + 20 * result.progress);
    const unhurt = 1 - Math.min(1, result.damage / 40);
    if (course.goal.survive) return round1(60 + 40 * unhurt);
    const speed = 1 - Math.min(1, result.time / course.timeout);
    return round1(60 + 30 * unhurt + 10 * speed);
}
