// Runs several agents through one course together, and measures each of them. This is how agents meet each other:
// today to fight, one side against another or each for itself. As in job.js everything measured comes from the
// Minecraft server, and the runner stands in for the model: an agent with nothing to do is sent at its nearest
// living opponent, walked toward it while it is far and told to attack it once it is near.
//
// A course is run this way when it has `agents` (see the header of courses/combat/index.js). What a match needs
// from the runner is a list of entrants, each { solution, agent, side }: agents with the same side are allies.

import { MODES } from './solution.js';
import { position, score, teleport, park, FIGHT_RANGE } from './job.js';
import { runTeam } from './team.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const POLL_MS = 500;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const round1 = (value) => Math.round(value * 10) / 10;

/** How many agents of each solution a course takes, in a run with this many solutions. */
export function agentsPerSolution(course, solution_count) {
    const { mode, size = 1, each = 1, at_least = 2 } = course.agents;
    if (mode === 'team') return size;
    if (mode === 'versus') return solution_count === 1 ? size * 2 : size;
    const most = Math.max(1, Math.floor(course.starts.length / solution_count));
    return Math.min(most, Math.max(each, Math.ceil(at_least / solution_count)));
}

/**
 * The matches of a course for these solutions, each a list of { solution, n, side }: the n-th agent of that
 * solution for this match. versus: every two solutions against each other, or one against itself when it is alone.
 * free_for_all: one match with every solution in it, each agent a side of its own.
 */
export function matchesOf(course, solutions) {
    const { mode, size = 1 } = course.agents;
    const per = agentsPerSolution(course, solutions.length);
    const range = (count, from = 0) => Array.from({ length: count }, (_, i) => from + i);
    if (mode === 'versus') {
        const pairs = [];
        if (solutions.length === 1) pairs.push([solutions[0], solutions[0]]);
        for (let i = 0; i < solutions.length; i++) for (let j = i + 1; j < solutions.length; j++) pairs.push([solutions[i], solutions[j]]);
        return pairs.map(([a, b]) => [
            ...range(size).map(n => ({ solution: a, n, side: 0 })),
            ...range(size, a === b ? size : 0).map(n => ({ solution: b, n, side: 1 })),
        ]);
    }
    // team: every solution on its own, its agents working together (lib/team.js)
    if (mode === 'team') return solutions.map(solution => range(size).map(n => ({ solution, n, side: 0 })));
    if (mode === 'free_for_all') {
        let side = 0;
        return [solutions.flatMap(solution => range(per).map(n => ({ solution, n, side: side++ })))];
    }
    throw new Error(`Course ${course.name}: no such agents mode "${mode}"`);
}

/**
 * @param {object} match - course, repeat, cell, and entrants: [{ solution (a Solution), agent (its name), side }].
 * @returns {object[]} one result row per entrant.
 */
export async function runMatch({ course, repeat, cell, entrants }) {
    if (course.agents.mode === 'team') return runTeam({ course, repeat, cell, entrants });
    const rcon = cell.rcon;
    const label = [...new Set(entrants.map(e => e.solution.name))].sort().join(' vs ') + (entrants.length > 2 ? ` (${entrants.length})` : '');
    const fighters = entrants.map((entrant, i) => ({
        ...entrant, alive: true, running: false, pos: null, out_at: null, last_report: '',
        row: {
            solution: entrant.solution.name, course: course.name, repeat, agent: entrant.agent, match: label, side: entrant.side,
            success: false, time: course.timeout, deaths: 0, damage: 0, dealt: 0, kills: 0, place: null, of: entrants.length,
            still: 0, attempts: 0, griefed: 0, flooded: 0, progress: 0, note: '', score: 0,
        },
        // spaced evenly round the arena in the order given, so two sides start opposite each other
        start: course.starts[Math.floor(i * course.starts.length / entrants.length) % course.starts.length],
    }));

    // an agent whose process is restarting gets a moment, then forfeits
    for (const f of fighters) {
        for (let i = 0; i < 60 && !f.solution.inGame(f.agent) && !f.solution.exited; i++) await sleep(1000);
        if (!f.solution.inGame(f.agent)) { f.alive = false; f.row.note = 'agent not in game'; continue; }
        f.solution.command(f.agent, 'stop');
        await park(rcon, f.agent, cell);
    }
    const failures = await cell.build(course);
    await sleep((course.settle ?? 1) * 1000);
    await cell.killEntities(course.size, 'item');
    const middle = cell.abs([course.size[0] / 2, 0, course.size[2] / 2]);
    for (const f of fighters.filter(f => f.alive)) {
        if (failures.length) f.row.note = `build problems: ${failures.slice(0, 2).join(' | ')}`;
        await Promise.all(Object.entries({ ...MODES, ...(course.modes ?? {}) }).map(([mode_name, on]) => f.solution.command(f.agent, 'setMode', { mode_name, on })));
        const start = cell.abs(f.start);
        await rcon.run(`gamemode survival ${f.agent}`);
        await rcon.run(`clear ${f.agent}`);
        for (const [item, count, slot] of course.kit ?? [])
            await rcon.run(slot ? `item replace entity ${f.agent} ${slot} with ${item} ${count}` : `give ${f.agent} ${item} ${count}`);
        await rcon.run(`spawnpoint ${f.agent} ${start[0]} ${start[1]} ${start[2]}`);
        await teleport(rcon, f.agent, `${start[0] + 0.5} ${start[1]} ${start[2] + 0.5} facing ${middle[0]} ${start[1]} ${middle[2]}`);
        await rcon.run(`effect give ${f.agent} minecraft:instant_health 1 20 true`);
        await rcon.run(`effect give ${f.agent} minecraft:saturation 1 20 true`);
    }
    await sleep(2500); // the agents' clients catch up with their new place and kit
    for (const f of fighters.filter(f => f.alive)) {
        // nobody can be hurt until every agent is in its place, so they all begin at the same moment
        await rcon.run(`effect give ${f.agent} minecraft:resistance 3 255 true`);
        for (const objective of ['pf_deaths', 'pf_dmg', 'pf_dealt', 'pf_pkills']) await rcon.run(`scoreboard players set ${f.agent} ${objective} 0`);
    }
    for (const f of fighters.filter(f => f.alive)) await rcon.run(`effect clear ${f.agent}`);

    const began = Date.now();
    const elapsed = () => (Date.now() - began) / 1000;
    const sidesLeft = () => new Set(fighters.filter(f => f.alive).map(f => f.side)).size;
    const eliminate = (f, note) => {
        f.alive = false;
        f.out_at = elapsed();
        if (note) f.row.note = (f.row.note + ' ' + note).trim();
        f.solution.command(f.agent, 'stop');
    };
    /** Sends an agent at its nearest living opponent. */
    const issue = (f) => {
        const foes = fighters.filter(o => o.alive && o.side !== f.side && o.pos);
        if (!foes.length || !f.pos) return;
        const foe = foes.reduce((a, b) => distance(f.pos, a.pos) <= distance(f.pos, b.pos) ? a : b);
        const command = distance(f.pos, foe.pos) > FIGHT_RANGE
            ? { name: 'goToCoordinates', params: { x: foe.pos[0], y: foe.pos[1], z: foe.pos[2], closeness: FIGHT_RANGE / 2 } }
            : { name: 'attackPlayer', params: { player_name: foe.agent } };
        f.running = true;
        f.row.attempts++;
        f.solution.command(f.agent, command.name, command.params).then((res) => {
            f.last_report = String(res.error ?? res.result ?? '').replace(/\s+/g, ' ').substring(0, 200);
            f.running = false;
        });
    };

    while (elapsed() < course.timeout && sidesLeft() > 1) {
        await sleep(POLL_MS);
        for (const f of fighters.filter(f => f.alive)) {
            if (await score(rcon, f.agent, 'pf_deaths') > 0) {
                eliminate(f, 'died');
                await park(rcon, f.agent, cell); // it comes back to life at its start: out of the arena with it
                continue;
            }
            if (!f.solution.inGame(f.agent)) { eliminate(f, 'agent process ended'); continue; }
            f.pos = await position(rcon, f.agent) ?? f.pos;
        }
        for (const f of fighters.filter(f => f.alive && !f.running)) issue(f);
    }
    const ended = elapsed();

    // measure at the moment it ends, then make everyone safe
    for (const f of fighters) {
        f.row.deaths = await score(rcon, f.agent, 'pf_deaths');
        f.row.damage = await score(rcon, f.agent, 'pf_dmg') / 10;
        f.row.dealt = await score(rcon, f.agent, 'pf_dealt') / 10;
        f.row.kills = await score(rcon, f.agent, 'pf_pkills');
        f.row.time = round1(f.out_at ?? ended);
        await rcon.run(`effect give ${f.agent} minecraft:resistance 60 255 true`);
        await rcon.run(`effect give ${f.agent} minecraft:fire_resistance 60 0 true`);
        f.solution.command(f.agent, 'stop');
    }
    // places: the living first, by damage dealt if there are several, then the dead from the last to fall
    const standing = fighters.filter(f => f.alive).sort((a, b) => b.row.dealt - a.row.dealt);
    const fallen = fighters.filter(f => !f.alive).sort((a, b) => (b.out_at ?? 0) - (a.out_at ?? 0));
    const won = sidesLeft() === 1;
    [...standing, ...fallen].forEach((f, i) => {
        f.row.place = f.alive && won ? 1 : i + 1;
        f.row.success = f.alive && won;
        if (f.alive && !won) f.row.note = (f.row.note + ' time ran out').trim();
        if (!f.row.success && f.last_report) f.row.note = (f.row.note + ' last: ' + f.last_report).trim();
        f.row.progress = Math.round(100 * (entrants.length - f.row.place) / Math.max(1, entrants.length - 1)) / 100;
        f.row.score = scoreMatch(f.row, course);
    });
    await sleep(3000); // the winner is left standing for a moment
    for (const f of fighters) await park(rcon, f.agent, cell).catch(() => {});
    return fighters.map(f => f.row);
}

/**
 * A match scored like a fight: not dying first, then winning, then taking little damage. A dead agent gets at
 * most 15, more the later it fell and the more damage it dealt. One alive when time ran out gets 30 to 50, by its
 * share of the damage it dealt and took. The winner gets 60 to 100.
 */
export function scoreMatch(row, course) {
    const share = row.dealt + row.damage > 0 ? row.dealt / (row.dealt + row.damage) : 0.5;
    if (row.deaths > 0 || row.place === null || /not in game|process ended/.test(row.note)) return round1(15 * (0.5 * row.progress + 0.5 * share));
    if (!row.success) return round1(30 + 20 * share);
    const unhurt = 1 - Math.min(1, row.damage / 40);
    const speed = 1 - Math.min(1, row.time / course.timeout);
    return round1(60 + 30 * unhurt + 10 * speed);
}
