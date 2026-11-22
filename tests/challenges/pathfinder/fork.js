// Makes a solution: a copy of the agent framework to change freely, without touching the repository's own code.
//
//   node tests/challenges/pathfinder/fork.js <name> [--from base|<other solution>]
//
// The copy gets the framework's source and its own copies of the navigation packages, so those can be edited too:
//   solutions/<name>/src/                              the agent code (skills, modes, ...)
//   solutions/<name>/node_modules/mineflayer-pathfinder  and -collectblock, -pvp, with this repository's patches applied
// Everything else is still loaded from the repository's node_modules.

import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { repo_root, solutions_dir, solutionDir } from './lib/solution.js';

const args = process.argv.slice(2);
const name = args.find(arg => !arg.startsWith('--'));
const from_index = args.indexOf('--from');
const from = from_index >= 0 ? args[from_index + 1] : 'base';
if (!name || !/^[A-Za-z0-9_-]+$/.test(name) || name === 'base') {
    console.error('usage: node tests/challenges/pathfinder/fork.js <name> [--from base|<other solution>]   (name: letters, digits, - and _)');
    process.exit(1);
}
const source = solutionDir(from);
const target = path.join(solutions_dir, name);
if (!existsSync(path.join(source, 'main.js'))) { console.error(`No solution "${from}" to copy from.`); process.exit(1); }
if (existsSync(target)) { console.error(`${target} already exists. Pick another name, or delete it first.`); process.exit(1); }

const PACKAGES = ['mineflayer-pathfinder', 'mineflayer-collectblock', 'mineflayer-pvp'];
mkdirSync(path.join(target, 'node_modules'), { recursive: true });
for (const file of ['main.js', 'settings.js', 'package.json']) cpSync(path.join(source, file), path.join(target, file));
cpSync(path.join(source, 'src'), path.join(target, 'src'), { recursive: true, filter: (file) => !file.includes(path.join('src', 'models', 'logs')) });
cpSync(path.join(source, 'profiles', 'defaults'), path.join(target, 'profiles', 'defaults'), { recursive: true });
mkdirSync(path.join(target, 'bots'), { recursive: true });
for (const file of ['execTemplate.js', 'lintTemplate.js']) cpSync(path.join(source, 'bots', file), path.join(target, 'bots', file));
for (const pkg of PACKAGES) {
    // a solution's own copy if it has one, else the repository's
    const own = path.join(source, 'node_modules', pkg);
    cpSync(existsSync(own) ? own : path.join(repo_root, 'node_modules', pkg), path.join(target, 'node_modules', pkg), { recursive: true });
}
// the commit the repository was at, so that later what the solution changed can be told from what the repository did since
let commit = 'an unknown commit';
try { commit = 'commit ' + execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo_root, encoding: 'utf8' }).trim(); } catch { /* not a git checkout */ }
writeFileSync(path.join(target, 'SOLUTION.md'), `# ${name}\n\nForked from ${from} on ${new Date().toISOString().substring(0, 10)}, with the repository at ${commit}.\n\n## What this changes\n\n(describe the idea and list the files changed)\n`);
console.log(`Created ${target}\nRun it with: node tests/challenges/pathfinder/run.js --solutions base,${name}`);
