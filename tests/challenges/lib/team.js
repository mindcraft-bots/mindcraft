// Runs two agents of one solution through a course they do together: one hands the other something. As in job.js
// everything measured comes from the Minecraft server, and the runner stands in for the model: the giver is told
// to give for as long as it still holds any, as a model that sees "it was never received" would tell it again.
//
// A course is run this way when it has `agents: { mode: 'team', size: 2 }` (see courses/utility/index.js). The
// first agent is the giver and gets course.start and course.kit. The second is the one it gives to, and gets
// course.partner: { start, kit, modes }. The goal is `give: { item, count }`:
//   passed   the moment the partner holds that many
//   failed   the moment some of them are gone for good (burned, in lava, on a cactus), or when time runs out
//
// One row comes back for the pair, shaped like a row of job.js, so that summaries count a course run once.

import { MODES } from './solution.js';
import { position, score, teleport, park, itemCount, scoreRun } from './job.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const POLL_MS = 500;
const STILL_WINDOW_S = 5;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const round1 = (value) => Math.round(value * 10) / 10;

/**
 * @param {object} run - course, repeat, cell, and entrants: [{ solution, agent }], the giver first.
 * @returns {object[]} one result row, for the pair.
 */
export async function runTeam({ course, repeat, cell, entrants }) {
    const rcon = cell.rcon;
    const [giver, taker] = entrants;
    const solution = giver.solution;
    const { item, count } = course.goal.give;
    const row = {
        solution: solution.name, course: course.name, repeat, agent: giver.agent, partner: taker.agent,
        success: false, time: course.timeout, deaths: 0, damage: 0, still: 0, attempts: 0, griefed: 0, flooded: 0, progress: 0,
        items: 0, items_wanted: count, note: '', score: 0,
    };
    for (const { agent } of entrants) {
        for (let i = 0; i < 60 && !solution.inGame(agent) && !solution.exited; i++) await sleep(1000);
        if (!solution.inGame(agent)) return [{ ...row, note: `${agent} not in game` }];
        solution.command(agent, 'stop');
        await park(rcon, agent, cell);
    }
    const failures = await cell.build(course);
    if (failures.length) row.note = `build problems: ${failures.slice(0, 3).join(' | ')}`;
    await sleep((course.settle ?? 1) * 1000);
    await cell.killEntities(course.size, 'item');

    const roles = [
        { agent: giver.agent, start: course.start, kit: course.kit ?? [], modes: course.modes ?? {} },
        { agent: taker.agent, start: course.partner.start, kit: course.partner.kit ?? [], modes: course.partner.modes ?? {} },
    ];
    for (const role of roles) {
        await Promise.all(Object.entries({ ...MODES, ...role.modes }).map(([mode_name, on]) => solution.command(role.agent, 'setMode', { mode_name, on })));
        const start = cell.abs(role.start);
        await rcon.run(`gamemode survival ${role.agent}`);
        await rcon.run(`clear ${role.agent}`);
        for (const [what, how_many, slot] of role.kit)
            await rcon.run(slot ? `item replace entity ${role.agent} ${slot} with ${what} ${how_many}` : `give ${role.agent} ${what} ${how_many}`);
        await rcon.run(`spawnpoint ${role.agent} ${start[0]} ${start[1]} ${start[2]}`);
        // with a facing, as a single agent's start has: without one the look is what the course before left
        await teleport(rcon, role.agent, `${start[0] + 0.5} ${start[1]} ${start[2] + 0.5} -90 0`);
        await rcon.run(`effect give ${role.agent} minecraft:instant_health 1 20 true`);
        await rcon.run(`effect give ${role.agent} minecraft:saturation 1 20 true`);
    }
    await sleep(2500); // the agents' clients catch up with their new place and kit
    for (const role of roles) {
        await rcon.run(`effect clear ${role.agent}`);
        for (const objective of ['pf_deaths', 'pf_dmg']) await rcon.run(`scoreboard players set ${role.agent} ${objective} 0`);
    }

    // where the items are. Asked in the order they travel, giver, ground, taker, so that one on its way is counted
    // at least once and never missed. On the ground only whether any lie there is known, not how many
    const [bx, by, bz] = cell.abs([-1, -1, -1]);
    const box = `x=${bx},y=${by},z=${bz},dx=${course.size[0] + 2},dy=${course.size[1] + 2},dz=${course.size[2] + 2}`;
    const whereabouts = async () => {
        const held = await itemCount(rcon, giver.agent, item);
        const lying = !/failed/i.test(await rcon.run(`execute if entity @e[type=item,${box},nbt={Item:{id:"minecraft:${item}"}}]`));
        const got = await itemCount(rcon, taker.agent, item);
        return { held, lying, got };
    };

    const began = Date.now();
    const elapsed = () => (Date.now() - began) / 1000;
    const trace = [];
    const reports = [];
    let running = false;
    let last_report = '';
    let lost_polls = 0;
    let at = await whereabouts();
    const give = () => {
        running = true;
        row.attempts++;
        solution.command(giver.agent, 'givePlayer', { player_name: taker.agent, items: { [item]: at.held } }).then((res) => {
            const report = String(res.error ?? res.result ?? '');
            last_report = report.replace(/\s+/g, ' ').substring(0, 300);
            reports.push([round1(elapsed()), report.substring(0, 1500)]);
            running = false;
        });
    };
    if (at.held > 0) give();
    while (elapsed() < course.timeout) {
        await sleep(POLL_MS);
        const pos = await position(rcon, giver.agent);
        if (pos) trace.push([round1(elapsed()), ...pos.map(round1)]);
        at = await whereabouts();
        row.items = at.got;
        if (at.got >= count) { row.success = true; row.time = elapsed(); break; }
        // nothing lies on the ground and the two hold fewer than there were: the rest is gone. Seen twice running
        // before it counts, since an item picked up between two of the questions is missed once
        lost_polls = !at.lying && at.held + at.got < count ? lost_polls + 1 : 0;
        if (lost_polls >= 2) {
            row.time = elapsed();
            row.note = `${row.note} ${count - at.held - at.got} of ${count} ${item} destroyed`.trim();
            break;
        }
        if (!solution.inGame(giver.agent) || !solution.inGame(taker.agent)) {
            row.note = (row.note + ' agent process restarted').trim();
            for (let i = 0; i < 60 && !(solution.inGame(giver.agent) && solution.inGame(taker.agent)) && !solution.exited; i++) await sleep(1000);
            if (!(solution.inGame(giver.agent) && solution.inGame(taker.agent))) break;
            running = false;
        }
        // told again whenever it ends with some still in hand. With none in hand there is nothing to tell it:
        // what it dropped lies where the other has not picked it up
        if (!running && at.held > 0) { await sleep(500); give(); }
    }

    row.time = round1(row.time);
    for (const role of roles) row.deaths += await score(rcon, role.agent, 'pf_deaths');
    row.damage = await score(rcon, giver.agent, 'pf_dmg') / 10;
    row.progress = Math.round(100 * Math.min(1, row.items / count)) / 100;
    if (!row.success && !/destroyed/.test(row.note)) {
        if (at.lying) row.note = `${row.note} time ran out with ${item} lying where it was not picked up`.trim();
        else row.note = `${row.note} time ran out with ${at.held} of ${count} ${item} still in the giver's hands`.trim();
    }
    if (!row.success && last_report) row.note = (row.note + ' last: ' + last_report).trim();
    const window = Math.round(STILL_WINDOW_S * 1000 / POLL_MS);
    let still_polls = 0;
    for (let i = window; i < trace.length; i++) if (distance(trace[i].slice(1), trace[i - window].slice(1)) < 1) still_polls++;
    row.still = round1(still_polls * POLL_MS / 1000);
    row.score = scoreRun(row, course);
    if (row.success) await sleep(2000);
    for (const role of roles) {
        solution.command(role.agent, 'stop');
        await rcon.run(`effect give ${role.agent} minecraft:resistance 60 255 true`);
        await rcon.run(`effect give ${role.agent} minecraft:fire_resistance 60 0 true`);
        await park(rcon, role.agent, cell).catch(() => {});
    }
    return [{ ...row, reports, trace }];
}
