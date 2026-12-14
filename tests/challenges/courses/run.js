// Runs solutions through a suite of challenge courses on a Minecraft server and scores them. No model or API key needed.
//
//   node tests/challenges/courses/run.js [--suite pathfinder|combat] --solutions base,mine [--courses a,b] [--tags water,lava] [--repeats 3] [--agents 4]
//
// See README.md here for the whole workflow.

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import os from 'os';
import { Rcon } from '../lib/rcon.js';
import { Cell, voxelize } from '../lib/cell.js';
import { Solution, HumanSolution, challenge_root } from '../lib/solution.js';
import { runJob, setupScoreboard, park } from '../lib/job.js';
import { runMatch, matchesOf, agentsPerSolution } from '../lib/match.js';
import { loadSuite, getCourses } from '../lib/suite.js';
import { summarize } from '../lib/report.js';
import { serverNamed, serverNames, startServer, SETUP_HINT } from '../lib/servers.js';

const list = (value) => value ? String(value).split(',').map(s => s.trim()).filter(Boolean) : [];
const argv = yargs(hideBin(process.argv))
    .option('suite', { type: 'string', default: 'pathfinder', describe: 'Which set of courses: a folder here with courses in it, like pathfinder or combat' })
    .option('solutions', { type: 'string', describe: 'Solutions to run, by folder name in solutions/. "base" is the repository itself, and the default unless --human is given' })
    .option('human', { type: 'string', describe: 'A player on the server who runs the courses too, by name: reset, told the goal and measured like an agent. Their inventory is cleared' })
    .option('difficulty', { type: 'string', choices: ['peaceful', 'easy', 'normal', 'hard'], describe: 'The game difficulty, instead of the one the suite asks for' })
    .option('time', { type: 'string', describe: 'The time of day the run is held at, as for /time set: noon, midnight, 18000. Instead of the one the suite asks for' })
    .option('night-vision', { type: 'boolean', default: true, describe: 'Everyone on the server sees in the dark while the run lasts, so courses can be watched at night and in caves. It lights nothing: mobs and agents are not affected' })
    .option('courses', { type: 'string', describe: 'Only these courses, by name' })
    .option('set', { type: 'string', default: 'main', choices: ['main', 'heldout', 'all'], describe: 'Which courses: the main ones, the held-out ones that solutions are not developed against, or both' })
    .option('tags', { type: 'string', describe: 'Only courses with one of these tags' })
    .option('seed', { type: 'string', describe: 'For a suite that makes its courses from a seed (arena): the seed word. "dev" if not given' })
    .option('lineups', { type: 'number', describe: 'For the arena suite: how many lineups of the seed to make. 20 if not given' })
    .option('repeats', { type: 'number', default: 2, describe: 'Runs of each course per solution' })
    .option('bots', { type: 'number', describe: 'The most bots to run at once, over all solutions. Defaults to max_bots in config.json' })
    .option('agents', { type: 'number', describe: 'Agents per solution. Defaults to an even share of --bots, and is cut back to fit under it' })
    .option('server', { type: 'string', describe: 'The server to run on, by the name this machine has it under (config.local.json). The suite\'s name if there is one by it, or "courses". It is started if it is not running' })
    .option('host', { type: 'string', describe: 'With --port and --rcon-port: a server by its address, in place of one by name' })
    .option('port', { type: 'number', describe: 'The Minecraft server\'s port. 25566 when this machine has no server by name' })
    .option('rcon-port', { type: 'number', describe: '25576 when this machine has no server by name' })
    .option('rcon-password', { type: 'string', describe: '"testpass" when this machine has no server by name' })
    .option('at', { type: 'string', default: '4000,4000', describe: 'x,z of the first cell. Cells are built in the air from here' })
    .option('y', { type: 'number', default: 230, describe: 'Height the cells are built at. Keep them more than 64 blocks above the ground' })
    .option('slot', { type: 'number', default: 0, describe: 'Give each run.js that runs at the same time its own slot (0, 1, 2, ...), so their cells, ports and agent names stay apart' })
    .option('spacing', { type: 'number', describe: 'For show only: pack the cells with this many blocks between the biggest courses (0 has them touch), in place of 128 from one cell to the next. Agents then see and reach into each other\'s courses, so the scores mean nothing' })
    .option('goal', { type: 'string', describe: 'For debugging one course: go to this x,y,z inside it (in the course own coordinates) instead of its goal' })
    .option('name', { type: 'string', describe: 'Name for the results folder, instead of the time' })
    .parse();

// skills search up to 64 blocks around the agent for blocks to collect. cells are far enough apart, and high
// enough over the ground, that nothing outside an agent's own course is in that range
const CELL_PITCH = 128;
const CELLS_PER_ROW = 8;
// set on the server for the run, so every run sees the same world. newer servers use the first name of each pair
const GAMERULES = [
    ['spawn_mobs', 'doMobSpawning', false], ['advance_time', 'doDaylightCycle', false], ['advance_weather', 'doWeatherCycle', false],
    ['random_tick_speed', 'randomTickSpeed', 0], ['immediate_respawn', 'doImmediateRespawn', true], ['keep_inventory', 'keepInventory', true],
    ['mob_griefing', 'mobGriefing', true], ['spawn_phantoms', 'doInsomnia', false], ['spawn_wandering_traders', 'doTraderSpawning', false], ['spawn_patrols', 'doPatrolSpawning', false],
];

// The server: one given by its address, or one this machine has by name, which is started when it is down.
// With neither it is the address the test servers had before servers had names
const by_address = argv.port !== undefined || argv['rcon-port'] !== undefined;
const server = by_address ? null : serverNamed(argv.server ?? (serverNames().includes(argv.suite) ? argv.suite : 'courses'));
if (argv.server && !server) {
    console.error(by_address ? '--server is a server by name: leave out --port and --rcon-port with it.' : `This machine has no server named "${argv.server}". It has: ${serverNames().join(', ') || 'none'}. ${SETUP_HINT}`);
    process.exit(1);
}
argv.host = argv.host ?? server?.host ?? '127.0.0.1';
argv.port = argv.port ?? server?.port ?? 25566;
argv['rcon-port'] = argv['rcon-port'] ?? server?.rcon_port ?? 25576;
argv['rcon-password'] = argv['rcon-password'] ?? server?.rcon_password ?? 'testpass';

// with a human and no solutions named, the human runs alone
const solution_names =list(argv.solutions ?? (argv.human ? '' : 'base'));
// the held-out courses are only loaded when asked for
const suite = await loadSuite(argv.suite, argv.set, { seed: argv.seed, lineups: argv.lineups });
const courses = getCourses(list(argv.courses), list(argv.tags), suite.courses);
// A course may ask for a difficulty and a time of day of its own. The server has one of each at a time, so
// courses that want different ones are held in runs of their own, one after another: this run starts them
const wants = (course) => `${argv.difficulty ?? course.difficulty ?? suite.settings.difficulty} ${argv.time ?? course.time ?? suite.settings.time}`;
const groups = new Map();
for (const course of courses) groups.set(wants(course), [...(groups.get(wants(course)) ?? []), course.name]);
if (groups.size > 1) {
    const { spawnSync } = await import('child_process');
    const base_name = argv.name ?? new Date().toISOString().replace(/[:T]/g, '-').substring(0, 19);
    // what was asked for, without the options this sets for each group
    const mine = ['--courses', '--tags', '--name', '--difficulty', '--time'];
    const passed = [];
    const given = process.argv.slice(2);
    for (let i = 0; i < given.length; i++) {
        if (mine.includes(given[i])) { i++; continue; }
        if (mine.some(option => given[i].startsWith(option + '='))) continue;
        passed.push(given[i]);
    }
    console.log(`These courses ask for ${groups.size} different difficulties or times of day, so they are held in ${groups.size} runs.`);
    let failed = 0;
    for (const [key, names] of groups) {
        const [group_difficulty, group_time] = key.split(' ');
        const name = `${base_name}_${group_difficulty}_${group_time}`;
        console.log(`\n=== ${group_difficulty}, ${group_time}: ${names.join(', ')} (results/${name}) ===`);
        const done = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...passed, '--courses', names.join(','), '--difficulty', group_difficulty, '--time', group_time, '--name', name], { stdio: 'inherit' });
        if (done.status !== 0) failed++;
        await new Promise(resolve => setTimeout(resolve, 15000)); // the agents' ports are let go
    }
    process.exit(failed ? 1 : 0);
}
const [wanted_difficulty, wanted_time] = [...groups.keys()][0]?.split(' ') ?? [suite.settings.difficulty, suite.settings.time];
// courses one agent runs alone, and courses several run together (see lib/match.js)
const solo_courses = courses.filter(course => !course.agents);
const shared_courses = courses.filter(course => course.agents);
// how many agents of each solution the biggest shared course takes
const agents_per_match = Math.max(0, ...shared_courses.map(course => agentsPerSolution(course, solution_names.length)));

// How many bots this machine can run at once before results suffer is its own number: see README.md.
// config.json has the default, config.local.json (not in git) overrides it for one machine, and --bots for one run.
const config = { max_bots: 40 };
for (const file of ['config.json', 'config.local.json']) {
    const config_path = path.join(challenge_root, file);
    if (existsSync(config_path)) Object.assign(config, JSON.parse(readFileSync(config_path, 'utf8')));
}
const max_bots = Math.max(1, Math.floor(argv.bots ?? config.max_bots));
if (solution_names.length > max_bots)
    throw new Error(`${solution_names.length} solutions need at least one bot each, but the limit is ${max_bots}. Raise --bots or run fewer solutions.`);
// each solution gets the same number of agents: an even share of the limit, and no more than it has runs for
const fair_share = Math.floor(max_bots / Math.max(1, solution_names.length));
const team_courses = shared_courses.filter(course => course.agents.mode === 'team');
const agents_each = Math.max(1, agents_per_match, Math.min(argv.agents ?? fair_share, fair_share, Math.max(1, solo_courses.length * argv.repeats, team_courses.length * argv.repeats * agents_per_match)));
if (agents_each > fair_share)
    throw new Error(`These courses need ${agents_each} agents of each solution, ${agents_each * solution_names.length} in all, but the limit is ${max_bots}. Raise --bots.`);
if (argv.agents && argv.agents > agents_each)
    console.log(`--agents ${argv.agents} cut back to ${agents_each} per solution${argv.agents > fair_share ? `, to stay under ${max_bots} bots in all` : ', which is all its runs need'}.`);
if (argv.goal) {
    for (const course of solo_courses) course.goal = { reach: argv.goal.split(',').map(Number) };
}
const templates = new Map(courses.map(course => [course.name, voxelize(course)]));
for (const [name, template] of templates) {
    if (template.problems.length) throw new Error(`Course ${name}: ${template.problems.join('; ')}`);
}
// --spacing packs the cells: each is as wide as the biggest course of the run and the unseen shell around it, with
// that many blocks between. Nothing of a packed cell is outside its own shell: its waiting well is over the course
const pitch = [CELL_PITCH, CELL_PITCH];
let cell_options = {};
if (argv.spacing !== undefined) {
    if (!(argv.spacing >= 0)) throw new Error('--spacing cannot be less than 0.');
    const biggest = [0, 1, 2].map(axis => Math.max(...courses.map(course => course.size[axis])));
    for (const [i, axis] of [[0, 0], [1, 2]]) pitch[i] = biggest[axis] + 2 + Math.floor(argv.spacing);
    cell_options = { reach: [biggest[0], 60, biggest[2]], well: [0, biggest[1] + 8, 0], margin: 1 };
    console.log(`Cells packed ${pitch[0]} by ${pitch[1]} blocks apart: this run is for show, its scores are not to be compared.`);
}
const stamp = argv.name ?? new Date().toISOString().replace(/[:T]/g, '-').substring(0, 19) + (argv.slot ? `-slot${argv.slot}` : '');
const out_dir = path.join(challenge_root, 'results', stamp);
mkdirSync(path.join(out_dir, 'traces'), { recursive: true });

const newRcon = () => new Rcon(argv.host, argv['rcon-port'], argv['rcon-password']).connect();
const [base_x, base_z] = argv.at.split(',').map(Number);
const solutions = [];
const cells = [];
let stopping = false;

async function cleanup() {
    if (stopping) return;
    stopping = true;
    await Promise.all(solutions.map(solution => solution.stop()));
    for (const cell of cells) await cell.release().catch(() => {});
    for (const cell of cells) {
        await cell.unload().catch(() => {});
        cell.rcon.close();
    }
}
process.on('SIGINT', async () => {
    console.log('\nStopping...');
    await cleanup();
    try { if (argv['night-vision']) await darkSight(false); } catch { /* stopped before the server was reached */ }
    process.exit(1);
});

// started only now, when everything asked for has been found to exist
if (server && await startServer(server)) console.log(`Started the "${server.name}" server in ${server.dir}.`);
const admin = await newRcon().catch((err) => {
    console.error(`Could not reach RCON at ${argv.host}:${argv['rcon-port']} (${err.message}). Is the server running with RCON on? ${server ? '' : SETUP_HINT}`);
    process.exit(1);
});
for (const [name, old_name, value] of GAMERULES) {
    const set = name === 'mob_griefing' ? suite.settings.mob_griefing : value; // the one rule a suite may choose
    const reply = await admin.run(`gamerule ${name} ${set}`);
    if (/^(Unknown|Incorrect)/.test(reply)) await admin.run(`gamerule ${old_name} ${set}`);
}
const difficulty = wanted_difficulty;
const time_of_day = wanted_time;
await admin.run(`time set ${time_of_day}`);
await admin.run('weather clear');
await admin.run(`difficulty ${difficulty}`);
// whoever is on the server when the run starts sees in the dark, given once for long enough and taken away when
// the run ends. a person running the courses gets it again at each one, since a course starts by clearing effects
const darkSight = (give) => admin.run(give ? 'effect give @a minecraft:night_vision 7200 0 true' : 'effect clear @a minecraft:night_vision').catch(() => {});
if (argv['night-vision']) await darkSight(true);
await setupScoreboard(admin);

if (!suite.settings.evaluated) console.log(`The ${suite.name} suite is for isolating and fixing problems. Its courses are no part of any evaluation.`);
console.log(`Suite ${suite.name}: ${solo_courses.length} courses x ${argv.repeats} repeats x ${solution_names.length} solutions = ${solo_courses.length * argv.repeats * solution_names.length} runs` +
    (shared_courses.length ? `, and ${shared_courses.length} courses that agents run together` : ''));
console.log(`${agents_each} agents per solution, ${agents_each * solution_names.length} bots in all (limit ${max_bots})${argv.human ? `, and ${argv.human} as "human"` : ''}`);
console.log(`Difficulty ${difficulty}, time ${time_of_day}`);
console.log(`Results in ${out_dir}\n`);

// start every solution's agents at once, each agent with a cell of its own
solution_names.forEach((name, index) => solutions.push(new Solution(name, { index, slot: argv.slot, agents: agents_each, host: argv.host, port: argv.port, out_dir })));
// a person takes the place of a solution's one agent: the same courses, the same measuring
if (argv.human) solutions.push(new HumanSolution(argv.human, { rcon: await newRcon() }));
const all_names = solutions.map(solution => solution.name);
// A bot joins where it last logged off, which is a cell of an earlier run that is gone, so it falls. Until its
// first course begins nothing can hurt it: each waiting bot is made immune again every second, since dying or
// rejoining clears that. Its first course takes this off before anything is measured.
const waiting = new Set();
const guard = setInterval(() => {
    for (const agent of waiting) admin.run(`effect give ${agent} minecraft:resistance 30 255 true`).catch(() => {});
}, 1000);
for (const solution of solutions) for (const agent of solution.agent_names) waiting.add(agent);

const started = await Promise.all(solutions.map(async (solution) => {
    try {
        const agents = await solution.start();
        console.log(`${solution.name}: ${agents.length} agents in game`);
        return agents;
    } catch (err) {
        console.log(`${solution.name}: FAILED TO START. ${err.message}`);
        return [];
    }
}));

// how loaded the machine and the server are while the run goes, sampled every 5 seconds: all processors
// together, free memory, and how long the server takes over a tick (50 ms is the limit before it falls behind)
const load = [];
const cpuTimes = () => os.cpus().reduce((sum, cpu) => {
    const t = cpu.times;
    return { idle: sum.idle + t.idle, all: sum.all + t.user + t.nice + t.sys + t.irq + t.idle };
}, { idle: 0, all: 0 });
let last_cpu = cpuTimes();
const run_began = Date.now();
const sampler = setInterval(async () => {
    const now = cpuTimes();
    const cpu = 100 * (1 - (now.idle - last_cpu.idle) / Math.max(1, now.all - last_cpu.all));
    last_cpu = now;
    let mspt = null;
    try {
        const reply = (await admin.run('mspt')).replace(/§./g, '');
        const numbers = reply.match(/[\d.]+\/[\d.]+\/[\d.]+/);
        if (numbers) mspt = numbers[0].split('/').map(Number); // average, least, most over the last 5 seconds
    } catch { /* server busy */ }
    load.push({ t: Math.round((Date.now() - run_began) / 1000), cpu: Math.round(cpu), free_gb: Math.round(os.freemem() / 2 ** 30), mspt, running: workers_running });
}, 5000);
let workers_running = 0;

const results = [];
// solutions with enough agents in game for the shared courses take part in them
const contenders = solutions.filter((solution, i) => !solution.human && started[i].length >= Math.max(1, agents_per_match));
const match_queue = [];
for (let repeat = 0; repeat < argv.repeats; repeat++) for (const course of shared_courses)
    for (const match of contenders.length ? matchesOf(course, contenders) : []) match_queue.push({ course, repeat, match });
if (solutions.length === 0) throw new Error('Nothing to run: name solutions with --solutions, or a player with --human.');
const total = solo_courses.length * argv.repeats * solutions.filter((_, i) => started[i].length).length + match_queue.reduce((sum, m) => sum + (m.course.agents.mode === 'team' ? 1 : m.match.length), 0);
const cell_of = new Map(); // agent name -> its cell
let cell_index = 0;
const workers = [];
for (const [i, solution] of solutions.entries()) {
    // each solution works through the same list of runs, shared out between its agents
    const queue = [];
    for (let repeat = 0; repeat < argv.repeats; repeat++) for (const course of solo_courses) queue.push({ course, repeat });
    for (const agent of started[i]) {
        const n = cell_index++;
        const origin = [base_x + (n % CELLS_PER_ROW) * pitch[0], argv.y, base_z + (argv.slot * 8 + Math.floor(n / CELLS_PER_ROW)) * pitch[1]];
        const cell = new Cell(await newRcon(), origin, cell_options);
        cells.push(cell);
        cell_of.set(agent, cell);
        workers.push((async () => {
            // each worker prepares its own cell, so all the cells are made ready at the same time
            await cell.prepare();
            workers_running++;
            await park(cell.rcon, agent, cell).catch(() => {}); // out of the fall and into its well
            waiting.delete(agent);
            if (waiting.size === 0) clearInterval(guard);
            // an agent takes the course it has run least, so each goes through all of them and not one over and
            // over. Taking just the next in line gives a quick course to whoever keeps finishing it first
            const times_run = new Map();
            while (queue.length > 0 && !stopping) {
                const least = Math.min(...queue.map(job => times_run.get(job.course.name) ?? 0));
                const [{ course, repeat }] = queue.splice(queue.findIndex(job => (times_run.get(job.course.name) ?? 0) === least), 1);
                times_run.set(course.name, (times_run.get(course.name) ?? 0) + 1);
                let result;
                try {
                    result = await runJob({ course, repeat, solution, agent, cell, template: templates.get(course.name), night_vision: argv['night-vision'] });
                } catch (err) {
                    result = { solution: solution.name, course: course.name, repeat, agent, success: false, time: course.timeout, deaths: 0, damage: 0, still: 0, attempts: 0, griefed: 0, flooded: 0, progress: 0, score: 0, note: `runner error: ${err.message}`, trace: [] };
                    console.error(err);
                }
                result.score ??= 0;
                const { trace, reports, ...row } = result;
                writeFileSync(path.join(out_dir, 'traces', `${solution.name}.${course.name}.${repeat}.json`), JSON.stringify({ ...row, origin: cell.origin, reports, trace }));
                results.push(row);
                // how far a failed run got: blocks from the goal at its closest, or items of those wanted
                const got = row.targets ? `  killed ${row.kills}/${row.targets}` : row.success ? '' : row.items_wanted ? `  got ${row.items}/${row.items_wanted}` : row.closest != null ? `  closest ${row.closest} of ${row.start_distance} blocks` : '';
                console.log(`[${results.length}/${total}] ${solution.name.padEnd(12)} ${course.name.padEnd(16)} ${row.success ? 'ok  ' : 'FAIL'} ${String(row.time).padStart(6)}s  score ${String(row.score).padStart(5)}${got}` +
                    `${row.deaths ? `  deaths ${row.deaths}` : ''}${row.damage ? `  dmg ${row.damage}` : ''}${row.still >= 5 ? `  still ${row.still}s` : ''}${row.griefed ? `  griefed ${row.griefed}` : ''}${row.flooded ? `  flooded ${row.flooded}` : ''}${row.note ? `  (${row.note.substring(0, 110)})` : ''}`);
                writeFileSync(path.join(out_dir, 'results.json'), JSON.stringify({ args: argv, suite: suite.name, difficulty, time: time_of_day, courses: courses.map(c => c.name), results }, null, 1));
            }
            // nothing left for this agent: take it out of its course and empty the cell, so it is plainly done
            workers_running--;
            if (!stopping) { await park(cell.rcon, agent, cell).catch(() => {}); await cell.clear().catch(() => {}); }
        })());
    }
}
await Promise.all(workers);

// then the courses agents run together. Each lane is a set of agents, the same few of every solution, with a cell:
// lanes run their matches side by side
if (match_queue.length && !stopping) {
    const agentsOf = (solution) => started[solutions.indexOf(solution)];
    const lanes = Math.floor(Math.min(...contenders.map(solution => agentsOf(solution).length)) / agents_per_match);
    await Promise.all(Array.from({ length: lanes }, async (_, lane) => {
        const pick = (solution, n) => agentsOf(solution)[lane * agents_per_match + n];
        const cell = cell_of.get(pick(contenders[0], 0));
        workers_running++;
        while (match_queue.length > 0 && !stopping) {
            const { course, repeat, match } = match_queue.shift();
            let entrants = match.map(e => ({ solution: e.solution, agent: pick(e.solution, e.n), side: e.side }));
            // who starts where moves round with each repeat, so no side keeps the same end of the arena
            const turn = course.agents.mode === 'team' ? 0 : repeat % entrants.length;
            entrants = [...entrants.slice(turn), ...entrants.slice(0, turn)];
            let rows;
            try {
                rows = await runMatch({ course, repeat, cell, entrants });
            } catch (err) {
                console.error(err);
                rows = entrants.map(e => ({ solution: e.solution.name, course: course.name, repeat, agent: e.agent, match: 'error', success: false, time: course.timeout, deaths: 0, damage: 0, dealt: 0, kills: 0, place: null, of: entrants.length, still: 0, attempts: 0, griefed: 0, flooded: 0, progress: 0, score: 0, note: `runner error: ${err.message}` }));
            }
            for (const result of rows.filter(r => r.match === undefined)) {
                // a team's run: reported like a run of one agent, with its trace kept
                const { trace, reports, ...row } = result;
                writeFileSync(path.join(out_dir, 'traces', `${row.solution}.${course.name}.${repeat}.json`), JSON.stringify({ ...row, origin: cell.origin, reports, trace }));
                results.push(row);
                console.log(`[${results.length}/${total}] ${row.solution.padEnd(12)} ${course.name.padEnd(16)} ${row.success ? 'ok  ' : 'FAIL'} ${String(row.time).padStart(6)}s  score ${String(row.score).padStart(5)}${row.success ? '' : `  got ${row.items}/${row.items_wanted}`}${row.deaths ? `  deaths ${row.deaths}` : ''}${row.note ? `  (${row.note.substring(0, 110)})` : ''}`);
            }
            for (const row of rows.filter(r => r.match !== undefined)) {
                results.push(row);
                console.log(`[${results.length}/${total}] ${row.solution.padEnd(12)} ${course.name.padEnd(16)} ${row.success ? 'won ' : row.deaths ? 'died' : 'draw'} ${String(row.time).padStart(6)}s  score ${String(row.score).padStart(5)}  place ${row.place}/${row.of}  dealt ${row.dealt}  took ${row.damage}  (${row.match}${row.note ? ': ' + row.note.substring(0, 80) : ''})`);
            }
            writeFileSync(path.join(out_dir, 'results.json'), JSON.stringify({ args: argv, suite: suite.name, difficulty, time: time_of_day, courses: courses.map(c => c.name), results }, null, 1));
        }
        workers_running--;
        if (!stopping) await cell.clear().catch(() => {});
    }));
}
clearInterval(sampler);
clearInterval(guard);
const busy = load.filter(sample => sample.running > 0);
const peak = (key) => Math.max(0, ...busy.map(sample => sample[key] ?? 0));
const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
const ticks = busy.filter(sample => sample.mspt);
const load_line = `Load with ${cell_index} agents: CPU mean ${mean(busy.map(s => s.cpu)).toFixed(0)}% peak ${peak('cpu')}%, ` +
    `server tick mean ${mean(ticks.map(s => s.mspt[0])).toFixed(1)} ms worst ${Math.max(0, ...ticks.map(s => s.mspt[2])).toFixed(0)} ms, ` +
    `least free memory ${Math.min(...busy.map(s => s.free_gb), 999)} GB, ${Math.round((Date.now() - run_began) / 1000)} s in all.`;
writeFileSync(path.join(out_dir, 'load.json'), JSON.stringify({ agents: cell_index, line: load_line, samples: load }));
await cleanup();
if (argv['night-vision']) await darkSight(false);
admin.close();

const summary = summarize(results, courses, all_names, suite.settings.title) + `\nDifficulty ${difficulty}, time of day ${time_of_day}.\n` + (argv.spacing !== undefined ? `Cells packed with --spacing ${argv.spacing}: for show, not a measurement.\n` : '') + load_line + '\n';
writeFileSync(path.join(out_dir, 'summary.md'), summary);
console.log('\n' + summary);
console.log(`Saved to ${path.join(out_dir, 'summary.md')}`);
process.exit(0);
