// Writes the summary of a finished world run again, from its results.json: after the report has changed, or to
// read a run with only some of its solutions or in another order.
//
//   node tests/challenges/world/report.js world_compare1
//   node tests/challenges/world/report.js world_compare1 --solutions base,m5c

import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { challenge_root } from '../lib/solution.js';
import { summarize } from '../lib/world_report.js';

const argv = yargs(hideBin(process.argv))
    .command('$0 <run>', 'Summarize a finished world run again')
    .option('solutions', { type: 'string', describe: 'Only these solutions, in this order' })
    .option('write', { type: 'boolean', default: true, describe: 'Write summary.md in the run\'s folder too' })
    .strict()
    .parse();

const dir = path.isAbsolute(argv.run) ? argv.run : path.join(challenge_root, 'results', argv.run);
const { args, runs, results } = JSON.parse(readFileSync(path.join(dir, 'results.json'), 'utf8'));
const all = [...new Set(results.map(r => r.solution))];
const solution_names = argv.solutions ? argv.solutions.split(',').map(s => s.trim()).filter(name => all.includes(name)) : all;
const rows = results.filter(r => solution_names.includes(r.solution));
// scored with the world's par as it is now, so a change of par or of the weights scores an old run again
const worlds = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'worlds.json'), 'utf8'));
const summary = summarize(rows, solution_names, Object.keys(args.bots), `World run: ${args.world}`, { world_info: worlds[args.world], minutes: args.minutes }) +
    `\nWorld "${args.world}", seed ${args.seed}. ${args.minutes} minutes, difficulty ${args.difficulty}, time ${args.time}.` +
    `${args.repeats > 1 ? ` ${args.repeats} runs of each solution, their bots counted together.` : ''}${args.parallel > 1 ? ` ${args.parallel} worlds at once.` : ''}\n` +
    (args.reset === false ? 'The world was NOT put back before the run (--no-reset): not a measurement.\n' : '') +
    'Load, 50 ms a tick is where the server falls behind. The processor figure is the whole machine\'s:\n' +
    runs.filter(run => solution_names.includes(run.solution)).map(run => '- ' + run.line).join('\n') + '\n';
console.log(summary);
if (argv.write && !argv.solutions) writeFileSync(path.join(dir, 'summary.md'), summary);
