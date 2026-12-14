// Runs bots in a real survival world and measures what they collect and how often they die.
//
//   node tests/challenges/world/run.js --solutions base --bots logs=5,coal=5
//   node tests/challenges/world/run.js --solutions base,my_idea --parallel 2     (every target, 5 bots each)
//   node tests/challenges/world/run.js --solutions my_idea --repeats 4 --parallel 4
//
// Every run of a solution has a world to itself, put back as the template has it before the run begins, so
// every solution meets the same world and none meets another. With --parallel several worlds run at once: the
// runner makes the copies of the server it needs by itself. See README.md.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { Solution, challenge_root, solutionHash, solutionDir } from '../lib/solution.js';
import { setupScoreboard } from '../lib/job.js';
import { WorldServer, inDimension } from '../lib/world_server.js';
import { TARGETS, target, kitFor, startPoint } from '../lib/world_targets.js';
import { placeBot, runBot, deathCauses } from '../lib/world_driver.js';
import { summarize } from '../lib/world_report.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const argv = yargs(hideBin(process.argv))
    .option('solutions', { type: 'string', default: 'base', describe: 'Solutions to run, by folder name in solutions/. "base" is the repository itself. Each run of each has a world to itself' })
    .option('repeats', { type: 'number', default: 1, describe: 'Runs of each solution. The same bots start at the same places with the same kits in every one' })
    .option('parallel', { type: 'number', default: 1, describe: 'How many worlds run at once. Each is a copy of the server on its own ports, made when first needed' })
    .option('world', { type: 'string', describe: 'The world template to run in, from worlds.json. The first one there by default' })
    .option('bots', { type: 'string', describe: 'How many bots collect what, like logs=10,sand=5. Every target of the world (its targets in worlds.json) by default, --per of each' })
    .option('per', { type: 'number', default: 5, describe: 'Bots per target when --bots is not given' })
    .option('minutes', { type: 'number', default: 10, describe: 'How long a run lasts' })
    .option('difficulty', { type: 'string', default: 'hard', choices: ['peaceful', 'easy', 'normal', 'hard'] })
    .option('time', { type: 'string', default: 'split', choices: ['split', 'noon', 'midnight'], describe: 'The time of day: fixed, or split, noon for the first half and midnight for the second' })
    .option('reset', { type: 'boolean', default: true, describe: 'Put the world back as the template has it before each run. --no-reset is for trying things out: the result is not a measurement' })
    .option('max-bots', { type: 'number', describe: 'The most bots in one world, over max_bots in config.json. For finding out what the machine takes' })
    .option('server-dir', { type: 'string', describe: 'The server\'s folder. By default the server this machine has under the name "world": see "Servers" in the challenges README' })
    .option('instance', { type: 'number', default: 0, describe: 'The first server to use: 0 is the server itself, 1 and up its copies. For several run.js at the same time: give each its own --instance and --slot, further apart than its --parallel' })
    .option('slot', { type: 'number', default: 0, describe: 'Give each run.js that runs at the same time its own slot, so their ports and agent names stay apart. They also need servers of their own (--server-dir)' })
    .option('name', { type: 'string', describe: 'Name for the results folder, instead of the time' })
    .strict()
    .parse();

const list = (value) => String(value ?? '').split(',').map(s => s.trim()).filter(Boolean);
const worlds = JSON.parse(readFileSync(path.join(here, 'worlds.json'), 'utf8'));
const world = argv.world ?? Object.keys(worlds)[0];
const world_info = worlds[world];
if (!world_info) throw new Error(`No world "${world}" in worlds.json. There are: ${Object.keys(worlds).join(', ')}`);

// who collects what: [target name, how many]
const wanted = argv.bots
    ? list(argv.bots).map(entry => { const [name, count] = entry.split('='); return [name, Number(count ?? argv.per)]; })
    : (world_info.targets ?? Object.keys(TARGETS)).map(name => [name, argv.per]);
const dimension = world_info.dimension ?? null; // the overworld if the world names none
// the world's own template if it names one: a world in another dimension of a seed can share the seed's template
const template = world_info.template ?? world;
const slots = wanted.flatMap(([name, count]) => Array.from({ length: count }, (_, index) => ({ target: target(name), index })));
const target_names = wanted.map(([name]) => name);
const config = JSON.parse(readFileSync(path.join(challenge_root, 'config.json'), 'utf8'));
const local = path.join(challenge_root, 'config.local.json');
const max_bots = argv['max-bots'] ?? (existsSync(local) ? JSON.parse(readFileSync(local, 'utf8')).max_bots : null) ?? config.max_bots;
if (slots.length > max_bots) throw new Error(`${slots.length} bots asked for in a world, and the limit is ${max_bots} (max_bots in config.json, or --max-bots).`);
if (!slots.length) throw new Error('No bots to run.');

const solution_names = list(argv.solutions);
const repeats = Math.max(1, Math.floor(argv.repeats));
// one job is one run of one solution in a world of its own
const jobs = [];
for (let repeat = 0; repeat < repeats; repeat++) for (const solution of solution_names)
    jobs.push({ number: jobs.length, solution, repeat, label: repeats > 1 ? `${solution}_r${repeat + 1}` : solution });
const parallel = Math.max(1, Math.min(Math.floor(argv.parallel), jobs.length));
if (jobs.length > 20) throw new Error('More than 20 runs in one go: split it up.');

const stamp = argv.name ?? 'world-' + new Date().toISOString().replace(/[:T]/g, '-').substring(0, 19) + (argv.slot ? `-slot${argv.slot}` : '');
const out_dir = path.join(challenge_root, 'results', stamp);
mkdirSync(path.join(out_dir, 'traces'), { recursive: true });
const seconds = Math.round(argv.minutes * 60);

// the survival profile's own modes: these are bots as they are played with
const MODES = { self_preservation: true, unstuck: true, cowardice: false, self_defense: true, aggression: true, hunting: true, item_collecting: true, torch_placing: true, elbow_room: true, idle_staring: true, cheat: false };
// set for the run. newer servers use the first name of each pair
const GAMERULES = [
    ['advance_time', 'doDaylightCycle', false], ['advance_weather', 'doWeatherCycle', false], ['keep_inventory', 'keepInventory', true],
    ['immediate_respawn', 'doImmediateRespawn', true], ['mob_griefing', 'mobGriefing', true], ['spawn_mobs', 'doMobSpawning', true],
];

// the kinds counted as monsters about, for the load line
const MONSTERS = ['zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'bogged', 'creeper', 'spider', 'cave_spider', 'enderman', 'witch',
    'piglin', 'piglin_brute', 'hoglin', 'ghast', 'blaze', 'magma_cube', 'wither_skeleton'];
const running = new Set(); // solutions with agents up
process.on('SIGINT', async () => {
    console.log('\nStopping...');
    await Promise.all([...running].map(solution => solution.stop()));
    process.exit(1);
});

const cpuTimes = () => os.cpus().reduce((sum, cpu) => {
    const t = cpu.times;
    return { idle: sum.idle + t.idle, all: sum.all + t.user + t.nice + t.sys + t.irq + t.idle };
}, { idle: 0, all: 0 });
const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;

console.log(`World "${world}" (seed ${world_info.seed}${dimension ? ', ' + dimension.replace(/_/g, ' ') : ''}), ${slots.length} bots a run: ${wanted.map(([name, count]) => `${count} ${name}`).join(', ')}. ${argv.minutes} minutes, ${argv.difficulty}, time ${argv.time}.`);
console.log(`${jobs.length} run${jobs.length > 1 ? 's' : ''}${parallel > 1 ? `, ${parallel} worlds at once (${parallel * slots.length} bots at once)` : ''}. Results in ${out_dir}`);

const rows = [];
const runs = [];

/** One run of one solution, on the server it is given. */
async function runJob(job, server) {
    const say = (text) => console.log(`${job.label}: ${text}`);
    const run = { solution: job.solution, repeat: job.repeat, label: job.label, instance: server.instance, hash: solutionHash(solutionDir(job.solution)), reset_seconds: null, load: [], line: '' };
    runs.push(run);
    if (argv.reset) {
        run.reset_seconds = await server.reset(template);
        say(`world put back in ${run.reset_seconds} s${server.instance ? ` (server copy ${server.instance}, port ${server.port})` : ''}`);
    }
    else if (!await server.running()) await server.start();
    const admin = await server.rcon();
    for (const [name, old_name, value] of GAMERULES) {
        const reply = await admin.run(`gamerule ${name} ${value}`);
        if (/^(Unknown|Incorrect)/.test(reply)) await admin.run(`gamerule ${old_name} ${value}`);
        // a server may keep its rules for each dimension apart (Paper does), and the console's are the overworld's.
        // Without this a bot in the nether loses all it holds when it dies, its tools with it
        if (dimension) {
            const there = await admin.run(inDimension(dimension, `gamerule ${name} ${value}`));
            if (/^(Unknown|Incorrect)/.test(there)) await admin.run(inDimension(dimension, `gamerule ${old_name} ${value}`));
        }
    }
    await admin.run(`difficulty ${argv.difficulty}`);
    await admin.run('time set noon');
    await admin.run('weather clear');
    await setupScoreboard(admin);

    // where each bot starts and with what. the start area is held loaded while the places are looked up
    const [cx, cz] = world_info.center, half = world_info.area / 2;
    // in boxes of at most 128 blocks a side: a /forceload takes no more than 256 chunks at once
    const area_boxes = [];
    for (let x = cx - half; x < cx + half; x += 128) for (let z = cz - half; z < cz + half; z += 128)
        area_boxes.push([x, z, Math.min(x + 127, cx + half), Math.min(z + 127, cz + half)]);
    for (const box of area_boxes) {
        const reply = await admin.run(inDimension(dimension, `forceload add ${box.join(' ')}`));
        if (/^(Unknown|Incorrect|Too many)/i.test(reply)) throw new Error(`The start area could not be held loaded: ${reply}`);
    }
    for (const [x1, z1, x2, z2] of area_boxes)
        for (let i = 0; i < 60 && !(/passed/i.test(await admin.run(inDimension(dimension, `execute if loaded ${x1} 0 ${z1}`))) && /passed/i.test(await admin.run(inDimension(dimension, `execute if loaded ${x2} 0 ${z2}`)))); i++) await sleep(500);
    await sleep(2000);
    const mine = [];
    for (const slot of slots) mine.push({
        ...slot, dimension, start: await startPoint(admin, world, world_info, slot.target.name, slot.index), kit: kitFor(world, slot.target.name, slot.index, world_info.kit_extras),
    });

    const job_dir = path.join(out_dir, 'runs', job.label);
    const solution = new Solution(job.solution, { index: job.number, slot: argv.slot, agents: mine.length, host: server.host, port: server.port, out_dir: job_dir, modes: MODES, view_distance: 8 }); // the world server's own cap
    running.add(solution);
    // nothing can hurt a bot until the run begins: each is made immune again every second, since dying or
    // rejoining clears that
    const guard = setInterval(() => admin.run('effect give @a[gamemode=survival] minecraft:resistance 30 255 true').catch(() => {}), 1000);
    let joined = [];
    try {
        joined = await solution.start();
    } catch (err) {
        say(`FAILED TO START. ${err.message}`);
    }
    say(`${joined.length} of ${mine.length} agents in game`);
    run.joined = joined.length;
    const blank = (slot, agent) => ({
        solution: job.solution, repeat: job.repeat, target: slot.target.name, index: slot.index, agent, start: slot.start, kit: [],
        collected: 0, deaths: 0, death_list: [], damage: 0, idle: 0, still: 0, travelled: 0, lowest_y: slot.start[1], ended: null,
        requests: 0, requests_gained: 0, searches: 0, restarts: 0, note: 'never joined', commands: [], counts: [], trace: [],
    });
    const bots = [];
    for (const [i, slot] of mine.entries()) {
        const agent = solution.agent_names[i];
        if (!joined.includes(agent)) { rows.push(blank(slot, agent)); continue; }
        const bot = { ...slot, agent, rcon: await server.rcon() };
        await placeBot(admin, bot);
        bots.push(bot);
    }
    await sleep(3000); // every client catches up with its new place and things
    clearInterval(guard);
    await sleep(300);
    await admin.run('effect clear @a[gamemode=survival]');
    await admin.run('scoreboard players reset * pf_deaths');
    await admin.run('scoreboard players reset * pf_dmg');
    await admin.run(inDimension(dimension, 'forceload remove all'));
    await admin.run(`time set ${argv.time === 'midnight' ? 'midnight' : 'noon'}`);

    const clock = {
        began: Date.now(), seconds,
        phase: () => argv.time === 'noon' ? 'day' : argv.time === 'midnight' ? 'night' : (Date.now() - clock.began < seconds * 500 ? 'day' : 'night'),
    };
    const dusk = argv.time === 'split' ? setTimeout(() => admin.run('time set midnight').catch(() => {}), seconds * 500) : null;
    // how loaded the machine and this server are while the run goes, sampled every 5 seconds. The processor
    // figure is the whole machine's, so runs side by side report the same one
    let last_cpu = cpuTimes();
    const sampler = setInterval(async () => {
        const now = cpuTimes();
        const cpu = 100 * (1 - (now.idle - last_cpu.idle) / Math.max(1, now.all - last_cpu.all));
        last_cpu = now;
        let mspt = null;
        try {
            const numbers = (await admin.run('mspt')).replace(/§./g, '').match(/[\d.]+\/[\d.]+\/[\d.]+/);
            if (numbers) mspt = numbers[0].split('/').map(Number); // average, least, most over the last 5 seconds
        } catch { /* server busy */ }
        // how many monsters there are, in the loaded world: few of them means the bots were not much troubled
        let monsters = null;
        try {
            monsters = 0;
            for (const type of MONSTERS) monsters += Number((await admin.run(`execute if entity @e[type=minecraft:${type}]`)).match(/count: (\d+)/i)?.[1] ?? 0);
        } catch { monsters = null; }
        run.load.push({ t: Math.round((Date.now() - clock.began) / 1000), cpu: Math.round(cpu), free_gb: Math.round(os.freemem() / 2 ** 30), mspt, monsters, phase: clock.phase() });
    }, 5000);
    const ticker = setInterval(() => {
        const t = Math.round((Date.now() - clock.began) / 1000);
        if (parallel === 1) process.stdout.write(`\r${job.label}: ${t} of ${seconds} s (${clock.phase()})   `);
        else if (t % 60 < 5) say(`${t} of ${seconds} s`);
    }, 5000);

    say('run begins');
    const these = await Promise.all(bots.map(bot => runBot(bot, solution, clock)));
    clearInterval(sampler);
    clearInterval(ticker);
    clearTimeout(dusk);
    if (parallel === 1) process.stdout.write('\n');

    // what each one died of, from the server's log, in the order it happened
    await sleep(1000);
    const log_file = path.join(server.dir, 'logs', 'latest.log');
    const causes = deathCauses(existsSync(log_file) ? readFileSync(log_file, 'utf8') : '', these.map(r => r.agent));
    for (const row of these) {
        row.repeat = job.repeat;
        const found = causes.get(row.agent) ?? [];
        // the log may hold deaths from before the run began, when nothing could hurt: the last ones are the run's
        const from = Math.max(0, found.length - row.death_list.length);
        row.death_list.forEach((death, i) => { death.cause = found[from + i] ?? null; });
        writeFileSync(path.join(out_dir, 'traces', `${job.label}_${row.target}_${row.index}.json`), JSON.stringify(row));
        rows.push(row);
    }
    await solution.stop();
    running.delete(solution);
    for (const bot of bots) bot.rcon.close();
    admin.close();

    const ticks = run.load.filter(sample => sample.mspt);
    // counted from the agents' log: a bot that is back before its command ends is not seen to have been away
    const agent_log = path.join(job_dir, 'logs', `${job.solution}.log`);
    run.restarts = existsSync(agent_log) ? (readFileSync(agent_log, 'utf8').match(/Agent process exited with code/g) ?? []).length : 0;
    run.cpu = [Math.round(mean(run.load.map(s => s.cpu))), Math.max(0, ...run.load.map(s => s.cpu))];
    run.tick = [Math.round(mean(ticks.map(s => s.mspt[0])) * 10) / 10, Math.round(Math.max(0, ...ticks.map(s => s.mspt[2])))];
    run.line = `${job.label}: ${bots.length} bots, CPU mean ${run.cpu[0]}% peak ${run.cpu[1]}%, server tick mean ${run.tick[0]} ms worst ${run.tick[1]} ms, ` +
        `least free memory ${Math.min(...run.load.map(s => s.free_gb), 999)} GB, ${run.restarts} agent restarts, ` +
        `monsters about on average ${['day', 'night'].filter(phase => run.load.some(s => s.phase === phase && s.monsters !== null)).map(phase => `${Math.round(mean(run.load.filter(s => s.phase === phase && s.monsters !== null).map(s => s.monsters)))} by ${phase}`).join(', ') || 'not counted'}${run.reset_seconds !== null ? `, world reset in ${run.reset_seconds} s` : ''}.`;
    const ended = these.map(r => r.ended).filter(t => t !== null && t !== undefined);
    if (ended.length) {
        // the framework ends itself, every agent with it, when one agent's process dies badly
        run.ended_early = Math.min(...ended);
        run.line += ` THE SOLUTION'S PROCESS ENDED AT ${run.ended_early} OF ${seconds} s: its bots are measured up to then. See runs/${job.label}/logs/${job.solution}.log`;
    }
    console.log(run.line);
    say(`${these.reduce((sum, r) => sum + r.deaths, 0)} deaths. ` + target_names.map(name => `${name} ${these.filter(r => r.target === name).map(r => r.collected).join(' ')}`).join(' | '));
}

// each world at once is a server of its own: the first is the server itself, the others copies made here.
// each takes the next job when it has finished one
const queue = [...jobs];
const servers = Array.from({ length: parallel }, (_, i) => new WorldServer(argv['server-dir'], argv.instance + i));
await Promise.all(servers.map(async (server) => {
    for (let job = queue.shift(); job; job = queue.shift()) {
        try {
            await runJob(job, server);
        } catch (err) {
            console.log(`${job.label}: FAILED. ${err.stack ?? err.message}`);
        }
    }
    // a copy is only up while it is in use
    if (server.instance) await server.stop().catch(() => {});
}));

runs.sort((a, b) => solution_names.indexOf(a.solution) - solution_names.indexOf(b.solution) || a.repeat - b.repeat);
const slim = rows.map(({ trace, commands, counts, ...row }) => row); // the rest of a bot is in its trace file
writeFileSync(path.join(out_dir, 'results.json'), JSON.stringify({
    args: { world, seed: world_info.seed, bots: Object.fromEntries(wanted), minutes: argv.minutes, difficulty: argv.difficulty, time: argv.time, reset: argv.reset, repeats, parallel },
    runs, results: slim,
}, null, 1));
const summary = summarize(rows, solution_names, target_names, `World run: ${world}`, { world_info, minutes: argv.minutes }) +
    `\nWorld "${world}", seed ${world_info.seed}. ${argv.minutes} minutes, difficulty ${argv.difficulty}, time ${argv.time}.` +
    `${repeats > 1 ? ` ${repeats} runs of each solution, their bots counted together.` : ''}${parallel > 1 ? ` ${parallel} worlds at once.` : ''}\n` +
    (argv.reset ? '' : 'The world was NOT put back before the run (--no-reset): not a measurement.\n') +
    'Load, 50 ms a tick is where the server falls behind. The processor figure is the whole machine\'s:\n' + runs.map(run => '- ' + run.line).join('\n') + '\n';
writeFileSync(path.join(out_dir, 'summary.md'), summary);
console.log('\n' + summary);
console.log(`Saved to ${path.join(out_dir, 'summary.md')}`);
process.exit(0);
