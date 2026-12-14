// Scores solutions on every suite and gives each one number: the mean of its scores on the suites, each suite
// counting the same however many courses it has.
//
//   node tests/challenges/courses/evaluate.js --solutions base,my_idea [--repeats 3] [--bots 40] [--name results_folder]
//   node tests/challenges/courses/evaluate.js --solutions my_idea --suites pathfinder
//   node tests/challenges/courses/evaluate.js --solutions my_idea --repeats 2 --repeats-for combat=5
//
// --repeats is for every suite but the ones --repeats-for names. Combat gets 10 unless told otherwise: it has
// only three courses and counts for half the score, so 3 runs of each would leave it to luck.
//   node tests/challenges/courses/evaluate.js --name results_folder --report      # write the table again from finished runs
//
// The suites run one after another, each as an ordinary run.js run, with all the solutions side by side so they
// share the server's load. A suite sets the difficulty and game rules it needs, so two suites never run on one
// server at the same time; one after another, as here, one server does for all of them.
//
// A suite runs on the server this machine has under the suite's name, or else under "courses" (config.local.json:
// see "Servers" in the challenges README), and that server is started if it is down. Another server for a suite,
// by its address: --server combat=25566,25576, with --rcon-password for all that are given so.
//
// Results go to results/<name>/: summary.md and combined.json for the whole evaluation, and a folder for each
// suite with what run.js writes.
//
// The unit tests of each solution run first (a few seconds) and are in the table as passed/all: unit.json and
// unit.<solution>.log in the results folder. A solution that fails one is not a solution to hand in.

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';
import { fileURLToPath } from 'url';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { challenge_root, readOrigin, solutionDir } from '../lib/solution.js';
import { suiteNames, loadSuite } from '../lib/suite.js';
import { serverNamed, startServer, SETUP_HINT } from '../lib/servers.js';

const argv = yargs(hideBin(process.argv))
    .option('solutions', { type: 'string', describe: 'Solutions to score, by folder name in solutions/. "base" is the repository itself, and the default unless --human is given' })
    .option('human', { type: 'string', describe: 'As for run.js: a player on the server who runs the courses too. Give every suite the server they are on with --server' })
    .option('difficulty', { type: 'string', choices: ['peaceful', 'easy', 'normal', 'hard'], describe: 'As for run.js: the game difficulty for every suite, instead of the one each asks for' })
    .option('suites', { type: 'string', describe: 'Which suites, in the order to run them. All of them by default' })
    .option('repeats', { type: 'number', default: 3, describe: 'Runs of each course per solution' })
    .option('repeats-for', { type: 'array', string: true, default: ['combat=10'], describe: 'Runs of each course in one suite, as suite=number. A suite with few courses needs more runs for a steady score' })
    .option('bots', { type: 'number', describe: 'The most bots at once. Defaults to max_bots in config.json' })
    .option('server', { type: 'array', string: true, default: [], describe: 'A suite\'s server, as suite=port,rcon_port' })
    .option('host', { type: 'string', default: '127.0.0.1' })
    .option('rcon-password', { type: 'string', default: 'testpass', describe: 'For the servers given by address with --server' })
    .option('slot', { type: 'number', default: 0, describe: 'As for run.js: its own slot for each evaluation that runs at the same time on the same servers' })
    .option('name', { type: 'string', describe: 'Name for the results folder, instead of the time' })
    .option('report', { type: 'boolean', default: false, describe: 'Run nothing: write the table again from the results in --name' })
    .parse();

const SERVERS = {};  // suite -> [port, rcon port]
const NAMED = {};    // suite -> the server this machine has for it by name, when it was not given by address
for (const entry of argv.server) {
    const [suite, ports] = entry.split('=');
    SERVERS[suite] = (ports ?? '').split(',').map(Number);
    if (SERVERS[suite].length !== 2 || SERVERS[suite].some(Number.isNaN)) throw new Error(`--server ${entry}: write it as suite=port,rcon_port`);
}
const REPEATS = {};
for (const entry of argv['repeats-for'].flatMap(e => e.split(','))) {
    const [suite, count] = entry.split('=');
    REPEATS[suite] = Number(count);
    if (!Number.isInteger(REPEATS[suite]) || REPEATS[suite] < 1) throw new Error(`--repeats-for ${entry}: write it as suite=number`);
}
const repeatsOf = (suite) => REPEATS[suite] ?? argv.repeats;
const list = (value) => value ? String(value).split(',').map(s => s.trim()).filter(Boolean) : [];
// a suite that says it is not evaluated (the lab) is never scored, named or not: its courses are written by the
// same agents whose solutions are scored here
const evaluated = [];
for (const suite of suiteNames()) if ((await loadSuite(suite)).settings.evaluated) evaluated.push(suite);
const barred = list(argv.suites).filter(suite => suiteNames().includes(suite) && !evaluated.includes(suite));
if (barred.length) throw new Error(`${barred.join(', ')} is no part of the evaluation and can not be scored here. Run it with run.js --suite ${barred[0]}.`);
const suites = list(argv.suites).length ? list(argv.suites) : evaluated;
const solutions = list(argv.solutions ?? (argv.human ? '' : 'base'));
const name = argv.name ?? 'eval-' + new Date().toISOString().replace(/[:T]/g, '-').substring(0, 19);
const out_dir = path.join(challenge_root, 'results', name);
if (argv.report && !argv.name) throw new Error('--report needs --name, the results folder to read');
for (const suite of suites) {
    if (SERVERS[suite]) continue;
    NAMED[suite] = serverNamed(suite) ?? serverNamed('courses');
    // with no server by name, the addresses the test servers had before servers had names
    SERVERS[suite] = NAMED[suite] ? [NAMED[suite].port, NAMED[suite].rcon_port] : { combat: [25568, 25578] }[suite] ?? [25566, 25576];
}

const listening = (port) => new Promise(resolve => {
    const socket = net.connect({ host: argv.host, port, timeout: 2000 });
    socket.on('connect', () => { socket.destroy(); resolve(true); });
    for (const event of ['error', 'timeout']) socket.on(event, () => { socket.destroy(); resolve(false); });
});

// The unit tests of every solution, on its own code: a solution carries its own copy of tests/unit (fork.js gives
// it one). They are no part of the score: a solution that fails any is marked in the table, whatever it scored.
function unitTests(solution) {
    const dir = solutionDir(solution);
    if (!existsSync(path.join(dir, 'tests', 'unit'))) return { missing: true };
    const run = spawnSync(process.execPath, ['--test', 'tests/unit/*.test.js'], { cwd: dir, encoding: 'utf8', timeout: 600000 });
    const output = (run.stdout ?? '') + (run.stderr ?? '');
    const count = (word) => Number(output.match(new RegExp(`^. ${word} (\\d+)`, 'm'))?.[1] ?? NaN);
    const failed = [...output.matchAll(/^\s*(?:✖|not ok \d+ -) (.+?)(?: \([\d.]+ms\))?$/gm)].map(match => match[1]);
    return { pass: count('pass'), fail: count('fail'), ok: run.status === 0, failed: [...new Set(failed)], output };
}

if (!argv.report) {
    mkdirSync(out_dir, { recursive: true });
    console.log('\n===== unit tests =====');
    const unit = {};
    for (const solution of solutions.filter(s => s !== 'human')) {
        const { output, ...result } = unitTests(solution);
        unit[solution] = result;
        if (output !== undefined) writeFileSync(path.join(out_dir, `unit.${solution}.log`), output);
        console.log(`${solution}: ${result.missing ? 'no tests/unit in the solution' : `${result.pass} passed, ${result.fail} failed${result.ok ? '' : '   <-- FAILING'}`}`);
    }
    writeFileSync(path.join(out_dir, 'unit.json'), JSON.stringify(unit, null, 1));
    // every server is checked before anything runs, so a long evaluation does not stop half way for a missing one
    for (const suite of suites) {
        if (NAMED[suite] && await startServer(NAMED[suite])) console.log(`Started the "${NAMED[suite].name}" server in ${NAMED[suite].dir}.`);
        for (const [what, port] of [['Minecraft', SERVERS[suite][0]], ['RCON', SERVERS[suite][1]]])
            if (!await listening(port)) throw new Error(`The ${suite} suite's server is not answering on ${what} port ${port}. Start it, or name another with --server ${suite}=port,rcon_port. ${SETUP_HINT}`);
    }
    mkdirSync(out_dir, { recursive: true });
    const run_js = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.js');
    for (const suite of suites) {
        console.log(`\n===== ${suite} =====`);
        const args = [run_js, '--suite', suite, ...(solutions.length ? ['--solutions', solutions.join(',')] : []), ...(argv.human ? ['--human', argv.human] : []),
            ...(argv.difficulty ? ['--difficulty', argv.difficulty] : []), '--repeats', String(repeatsOf(suite)), '--name', `${name}/${suite}`,
            '--host', NAMED[suite]?.host ?? argv.host, '--port', String(SERVERS[suite][0]), '--rcon-port', String(SERVERS[suite][1]), '--rcon-password', NAMED[suite]?.rcon_password ?? argv['rcon-password'], '--slot', String(argv.slot)];
        if (argv.bots) args.push('--bots', String(argv.bots));
        const run = spawnSync(process.execPath, args, { stdio: 'inherit' });
        if (run.status !== 0) console.log(`The ${suite} run ended with code ${run.status}. Its results so far are still counted.`);
    }
}

// ---- the table ----
const mean = (values) => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const fmt = (value, digits = 1) => value === null || value === undefined ? '-' : Number(value).toFixed(digits);
const rows_of = {};      // suite -> its result rows
const scored = [];       // the solutions that have results, in the order they were given or found
for (const suite of suites) {
    const file = path.join(out_dir, suite, 'results.json');
    rows_of[suite] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).results : [];
    for (const row of rows_of[suite]) if (!scored.includes(row.solution)) scored.push(row.solution);
}
const order = [...solutions.filter(s => scored.includes(s)), ...scored.filter(s => !solutions.includes(s))];
const exits = (suite, solution) => {
    const log = path.join(out_dir, suite, 'logs', `${solution}.log`);
    return existsSync(log) ? (readFileSync(log, 'utf8').match(/Agent process exited/g) ?? []).length : null;
};
const unit_file = path.join(out_dir, 'unit.json');
const unit_of = existsSync(unit_file) ? JSON.parse(readFileSync(unit_file, 'utf8')) : {};
const combined = order.map(solution => {
    const per_suite = {};
    for (const suite of suites) {
        const rows = rows_of[suite].filter(row => row.solution === solution);
        per_suite[suite] = rows.length === 0 ? null : {
            runs: rows.length, successes: rows.filter(row => row.success).length, score: mean(rows.map(row => row.score)),
            deaths: rows.reduce((sum, row) => sum + (row.deaths ?? 0), 0), agent_exits: exits(suite, solution),
        };
    }
    const scores = suites.map(suite => per_suite[suite]?.score ?? null);
    const origin = solution === 'human' ? null : readOrigin(solution);
    return {
        solution, suites: per_suite, unit_tests: unit_of[solution] ?? null,
        // only a solution with results on every suite gets the one number, or it would not compare with the others
        score: scores.includes(null) ? null : mean(scores),
        parent: origin?.parent ?? null, repo_commit: origin?.repo_commit ?? null,
    };
});
combined.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));

const header = ['solution', 'score', ...suites.flatMap(suite => [`${suite} score`, `${suite} runs won`]), 'deaths', 'agent exits', 'unit tests', 'forked from'];
const body = combined.map(row => [
    row.solution, fmt(row.score),
    ...suites.flatMap(suite => { const s = row.suites[suite]; return s ? [fmt(s.score), `${s.successes}/${s.runs}`] : ['-', '-']; }),
    suites.reduce((sum, suite) => sum + (row.suites[suite]?.deaths ?? 0), 0),
    suites.reduce((sum, suite) => sum + (row.suites[suite]?.agent_exits ?? 0), 0),
    !row.unit_tests ? '-' : row.unit_tests.missing ? 'none' : `${row.unit_tests.pass}/${row.unit_tests.pass + row.unit_tests.fail}${row.unit_tests.ok ? '' : ' FAILING'}`,
    row.parent ? `${row.parent}${row.repo_commit ? ` at ${row.repo_commit.substring(0, 7)}` : ''}` : '',
]);
const widths = header.map((h, i) => Math.max(h.length, ...body.map(row => String(row[i]).length)));
const line = (row) => '| ' + row.map((cell, i) => String(cell).padEnd(widths[i])).join(' | ') + ' |';
const table = [line(header), '| ' + widths.map(w => '-'.repeat(w)).join(' | ') + ' |', ...body.map(line)].join('\n');
const summary = [
    `# Evaluation ${name}`, '',
    `Score is the mean of the suite scores (${suites.join(', ')}), each suite counting the same. A suite's score is the mean score of its runs, 0 to 100.`,
    `${argv.report ? 'Read from finished runs' : `Runs of each course: ${suites.map(suite => `${suite} ${repeatsOf(suite)}`).join(', ')}`}. Each suite's own summary, with every course and failed run, is in its folder here.`, '',
    table, '',
    ...combined.filter(row => row.unit_tests && !row.unit_tests.missing && !row.unit_tests.ok).map(row => `${row.solution} fails unit tests: ${row.unit_tests.failed.join('; ') || `see unit.${row.solution}.log`}`),
    ...(combined.some(row => row.unit_tests?.missing) ? [`No tests/unit in: ${combined.filter(row => row.unit_tests?.missing).map(row => row.solution).join(', ')}. Copy the repository's tests/unit, tests/agent and tests/talk.js into the solution.`] : []), '',
].join('\n');
mkdirSync(out_dir, { recursive: true });
writeFileSync(path.join(out_dir, 'summary.md'), summary);
writeFileSync(path.join(out_dir, 'combined.json'), JSON.stringify({ name, suites, repeats: Object.fromEntries(suites.map(suite => [suite, repeatsOf(suite)])), solutions: combined }, null, 1));
console.log('\n' + table + `\n\nSaved to ${path.join(out_dir, 'summary.md')}`);
