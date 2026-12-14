// One bot of a world run: the part a model would play, and what is measured of it.
//
// The bot is asked to collect its target. When a request brings nothing in, it is sent to search for the block
// at the largest range and asked again. After a round that brings nothing it waits five seconds before the
// next, so a bot with nothing in reach is not asked without a pause. It is never taken out of the world: while
// it waits its modes still run and it can still be attacked.
//
// Everything measured comes from the Minecraft server, not from the agent.

import { position, score, teleport } from './job.js';
import { inDimension } from './world_server.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const round1 = (value) => Math.round(value * 10) / 10;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

const BATCH = 16; // blocks asked for in one request
const SEARCH_RANGE = 511; // just under the largest range searchForBlock took, which every saved solution still has
const WAIT_S = 5; // seconds idle after a round that brought nothing, before the next
const POLL_MS = 1000;
const STILL_WINDOW_S = 5;

export async function itemCount(rcon, agent, item) {
    const reply = await rcon.run(`execute if items entity ${agent} container.* ${item}`);
    return Number(reply.match(/count: (\d+)/i)?.[1] ?? 0);
}

/** Gives a bot its kit and puts it at its start, alive, fed and with nothing else on it. */
export async function placeBot(rcon, bot) {
    const { agent, start, kit, dimension } = bot;
    await rcon.run(`gamemode survival ${agent}`);
    await rcon.run(`clear ${agent}`);
    for (const [item, count, slot] of kit)
        await rcon.run(slot ? `item replace entity ${agent} ${slot} with ${item} ${count}` : `give ${agent} ${item} ${count}`);
    // in the world's dimension: a bot that dies in the nether comes back in the nether
    await rcon.run(inDimension(dimension, `spawnpoint ${agent} ${start[0]} ${start[1]} ${start[2]}`));
    await teleport(rcon, agent, `${start[0] + 0.5} ${start[1]} ${start[2] + 0.5}`, dimension);
    await rcon.run(`effect give ${agent} minecraft:instant_health 1 20 true`);
    await rcon.run(`effect give ${agent} minecraft:saturation 1 20 true`);
}

/**
 * Drives one bot until the run's time is up and returns its row.
 * @param {object} bot - agent, target (from targets.js), index, start, kit, rcon (its own connection).
 * @param {Solution} solution
 * @param {object} clock - began (ms), seconds (length of the run), phase() -> 'day' | 'night'.
 */
export async function runBot(bot, solution, clock) {
    const { agent, target, rcon } = bot;
    const elapsed = () => (Date.now() - clock.began) / 1000;
    const over = () => elapsed() >= clock.seconds;
    const time_up = sleep(clock.seconds * 1000).then(() => null);
    const row = {
        solution: solution.name, target: target.name, index: bot.index, agent, start: bot.start, kit: bot.kit.map(([item, count]) => `${item}${count > 1 ? ' x' + count : ''}`),
        collected: 0, deaths: 0, death_list: [], damage: 0, idle: 0, still: 0, travelled: 0, lowest_y: bot.start[1], ended: null,
        requests: 0, requests_gained: 0, searches: 0, restarts: 0, note: '',
        commands: [], counts: [], trace: [],
    };
    let current = null; // the command that is running, for the record of a death
    let last_pos = [bot.start[0] + 0.5, bot.start[1], bot.start[2] + 0.5];
    let fruitless = 0; // rounds in a row that brought nothing

    // watching: place and deaths every second, the count every ten
    let watching = true;
    const watch = (async () => {
        for (let polls = 0; watching && !over(); polls++) {
            await sleep(POLL_MS);
            try {
                const pos = await position(rcon, agent);
                const deaths = await score(rcon, agent, 'pf_deaths');
                if (deaths > row.deaths) {
                    for (let i = row.deaths; i < deaths; i++) row.death_list.push({
                        t: round1(elapsed()), at: last_pos.map(Math.round), phase: clock.phase(), during: current, cause: null,
                    });
                    row.deaths = deaths;
                    fruitless = 0; // back at its start: it begins again from the first step
                }
                else if (pos) {
                    const step = distance(pos, last_pos);
                    if (step < 20) row.travelled += step; // a bigger jump is the way back from a death
                    last_pos = pos;
                    row.lowest_y = Math.min(row.lowest_y, Math.floor(pos[1]));
                    row.trace.push([round1(elapsed()), ...pos.map(round1)]);
                }
                // only while it is in the world: the count of a bot that is offline comes back as nothing
                if (pos && polls % 5 === 4) row.counts.push([Math.round(elapsed()), await itemCount(rcon, agent, target.item)]);
            } catch { /* the server was busy for a moment */ }
        }
    })();

    const command = async (name, params) => {
        const began = elapsed();
        const type = params.type ?? params.target?.block_type;
        current = `${name} ${type}`;
        const res = await Promise.race([solution.command(agent, name, params), time_up]);
        current = null;
        const report = res ? String(res.error ?? res.result ?? '').replace(/\s+/g, ' ') : 'still running when the time was up';
        row.commands.push({ t: round1(began), seconds: round1(elapsed() - began), name, type, report: report.substring(0, 400) });
        // a command that ends at once is not asked again at once
        if (elapsed() - began < 1) await sleep(1000);
        return report;
    };

    let turn = 0; // which of the block names to search for next
    while (!over()) {
        if (solution.exited) {
            // the whole solution went down, every agent with it. The framework ends itself when one agent's
            // process dies badly (out of memory, say). What was measured up to here stands
            row.ended = Math.round(elapsed());
            row.note = `the solution's process ended at ${row.ended} s`;
            break;
        }
        if (!solution.inGame(agent)) {
            // its process died, usually killed for an action that would not stop. it restarts by itself
            row.restarts++;
            for (let i = 0; i < 90 && !solution.inGame(agent) && !solution.exited && !over(); i++) await sleep(1000);
            if (!solution.inGame(agent)) { row.note = 'agent not in game'; break; }
            await sleep(3000);
            continue;
        }
        // one round: ask for each kind of the block until one brings something in
        let gained = false;
        for (const type of target.collect) {
            if (over()) break;
            const before = await itemCount(rcon, agent, target.item).catch(() => 0);
            row.requests++;
            await command('collectBlocks', { type, num: BATCH });
            const after = await itemCount(rcon, agent, target.item).catch(() => before);
            if (after > before) { gained = true; row.requests_gained++; break; }
        }
        if (gained) { fruitless = 0; continue; }
        if (over()) break;
        // nothing in reach: go and look for it, then wait a moment before asking again
        fruitless++;
        row.searches++;
        await command('goTo', { target: { block_type: target.search[turn++ % target.search.length] }, closeness: 4, search_range: SEARCH_RANGE });
        const waited_from = elapsed();
        while (!over() && elapsed() - waited_from < WAIT_S && fruitless > 0) await sleep(500);
        row.idle += Math.min(elapsed(), clock.seconds) - waited_from;
    }

    watching = false;
    await watch;
    // a bot that is not in the world at the end is counted as it was last seen
    const present = await position(rcon, agent).catch(() => null);
    row.collected = present ? await itemCount(rcon, agent, target.item).catch(() => row.counts.at(-1)?.[1] ?? 0) : (row.counts.at(-1)?.[1] ?? 0);
    row.deaths = await score(rcon, agent, 'pf_deaths').catch(() => row.deaths);
    row.damage = await score(rcon, agent, 'pf_dmg').then(v => v / 10).catch(() => 0);
    solution.command(agent, 'stop');
    let still = 0;
    for (let i = STILL_WINDOW_S; i < row.trace.length; i++)
        if (distance(row.trace[i].slice(1), row.trace[i - STILL_WINDOW_S].slice(1)) < 1) still++;
    row.still = round1(still * POLL_MS / 1000);
    row.idle = round1(row.idle);
    row.travelled = Math.round(row.travelled);
    return row;
}

/**
 * What killed whom, from the server's log: the lines that begin with a bot's name and are not it coming, going
 * or being told something. They are in the order the deaths happened.
 * @returns {Map<string, string[]>} agent -> causes.
 */
export function deathCauses(log_text, agents) {
    const causes = new Map(agents.map(agent => [agent, []]));
    for (const line of log_text.split(/\r?\n/)) {
        const match = line.match(/\[Server thread\/INFO\]: (\S+) (.+)$/);
        if (!match || !causes.has(match[1])) continue;
        const text = match[2];
        if (/^(joined|left) the game|^lost connection|^has (made|completed|reached)|^issued server command|^moved (too quickly|wrongly)|^\(formerly|^logged in/.test(text)) continue;
        causes.get(match[1]).push(text.replace(/\s+/g, ' '));
    }
    return causes;
}
