// Makes a solution: a copy of the agent framework to change freely, without touching the repository's own code.
//
//   node tests/challenges/fork.js <name> [--from base|<other solution>]
//
// The copy gets the framework's source and its own copies of the packages a bot's body is made of, so those can
// be edited too:
//   solutions/<name>/src/                              the agent code (skills, modes, ...)
//   solutions/<name>/tests/                            the unit and in-world tests, which then test this code
//   solutions/<name>/node_modules/mineflayer-pathfinder  and -collectblock, -pvp, mineflayer itself and
//                                                      prismarine-physics, with this repository's patches applied
// Everything else is still loaded from the repository's node_modules: a package in the solution's node_modules
// looks there first for what it requires, and in the repository's for the rest. So the solution's mineflayer
// runs the solution's prismarine-physics. A solution forked from one made before 29 Nov 2026 gets the last two
// from the repository.

import { cpSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { repo_root, solutions_dir, solutionDir, solutionHash, repoState, readOrigin } from './lib/solution.js';

const args = process.argv.slice(2);
const name = args.find(arg => !arg.startsWith('--'));
const from_index = args.indexOf('--from');
const from = from_index >= 0 ? args[from_index + 1] : 'base';
if (!name || !/^[A-Za-z0-9_-]+$/.test(name) || name === 'base') {
    console.error('usage: node tests/challenges/fork.js <name> [--from base|<other solution>]   (name: letters, digits, - and _)');
    process.exit(1);
}
const source = solutionDir(from);
const target = path.join(solutions_dir, name);
if (!existsSync(path.join(source, 'main.js'))) { console.error(`No solution "${from}" to copy from.`); process.exit(1); }
if (existsSync(target)) { console.error(`${target} already exists. Pick another name, or delete it first.`); process.exit(1); }

const PACKAGES = ['mineflayer-pathfinder', 'mineflayer-collectblock', 'mineflayer-pvp', 'mineflayer', 'prismarine-physics'];
mkdirSync(path.join(target, 'node_modules'), { recursive: true });
for (const file of ['main.js', 'settings.js', 'package.json']) cpSync(path.join(source, file), path.join(target, file));
cpSync(path.join(source, 'src'), path.join(target, 'src'), { recursive: true, filter: (file) => !file.includes(path.join('src', 'models', 'logs')) });
cpSync(path.join(source, 'profiles', 'defaults'), path.join(target, 'profiles', 'defaults'), { recursive: true });
mkdirSync(path.join(target, 'bots'), { recursive: true });
for (const file of ['execTemplate.js', 'lintTemplate.js']) cpSync(path.join(source, 'bots', file), path.join(target, 'bots', file));
// the tests come along, so they test the solution's code and a solution that changes what a command takes changes
// its test with it: evaluate.js runs the unit tests of every solution
for (const tests of ['tests/unit', 'tests/agent', 'tests/talk.js']) {
    const own = path.join(source, tests);
    cpSync(existsSync(own) ? own : path.join(repo_root, tests), path.join(target, tests), { recursive: true });
}
for (const pkg of PACKAGES) {
    // a solution's own copy if it has one, else the repository's
    const own = path.join(source, 'node_modules', pkg);
    cpSync(existsSync(own) ? own : path.join(repo_root, 'node_modules', pkg), path.join(target, 'node_modules', pkg), { recursive: true });
}
// Where it came from, so that later what the solution changed can be told from what its parent held and from what
// the repository did since: the commit the repository is at, and for a fork of another solution that solution,
// a hash of its files as they were copied, and the solutions and commits it came from in turn.
const repo = repoState();
const today = new Date().toISOString().substring(0, 10);
const parent = from === 'base' ? null : readOrigin(from);
const origin = {
    name, created: today, parent: from,
    parent_hash: from === 'base' ? null : solutionHash(source),
    repo_commit: repo.commit, repo_dirty: repo.dirty,
    // oldest first: every solution this one descends from, with the commit the repository was at when each was forked
    lineage: from === 'base' ? [] : [...(parent.lineage ?? []), { name: from, repo_commit: parent.repo_commit, created: parent.created }],
};
writeFileSync(path.join(target, 'origin.json'), JSON.stringify(origin, null, 2) + '\n');

const short = (commit) => commit ? `commit ${commit.substring(0, 7)}` : 'an unknown commit';
let came_from = `Forked from ${from} on ${today}, with the repository at ${short(repo.commit)}.`;
if (repo.dirty.length) came_from += `\nThe repository had uncommitted changes in: ${repo.dirty.join(', ')}.`;
if (from !== 'base') {
    came_from += `\n${from} was copied as it stood (files hash ${origin.parent_hash}). So this code does not start from the commit above, but from the first one in the lineage.`;
    came_from += '\n\nLineage, oldest first:\n\n' + [...origin.lineage, { name, repo_commit: repo.commit, created: today }]
        .map(step => `- ${step.name}: forked ${step.created ?? 'at an unknown date'}, repository at ${short(step.repo_commit)}`).join('\n');
}
writeFileSync(path.join(target, 'SOLUTION.md'), `# ${name}\n\n${came_from}\n\n## What this changes\n\n(describe the idea and list the files changed)\n`);
console.log(`Created ${target}\nRun it with: node tests/challenges/courses/run.js --solutions base,${name}`);
if (from !== 'base') console.log(`See what it changes from ${from} with: node tests/challenges/diff.js ${name} --against parent`);
