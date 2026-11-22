// Shows what a solution changes from the repository's own code: in src/agent, src/utils and the three navigation packages.
//
//   node tests/challenges/pathfinder/diff.js <solution>                    the files that differ, with lines added and removed
//   node tests/challenges/pathfinder/diff.js <solution> --patch > x.patch  the whole difference as a patch
//
// The patch is how a solution is brought into the main code. From the repository root:
//
//   git apply --ignore-whitespace --include="src/*" x.patch
//
// takes the source changes. The package changes are in it too, under node_modules/: apply those the same way with
// --include="node_modules/*", then keep them with: npx patch-package mineflayer-pathfinder (and the others).
// The difference is from the repository as it is now, so for an old solution it also holds, backwards, whatever the
// repository has changed since the solution was forked. SOLUTION.md names the commit it was forked at.

import { execFileSync } from 'child_process';
import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import path from 'path';
import { repo_root, solutionDir } from './lib/solution.js';

const name = process.argv.slice(2).find(arg => !arg.startsWith('--'));
const as_patch = process.argv.includes('--patch');
if (!name || name === 'base') { console.error('usage: node tests/challenges/pathfinder/diff.js <solution> [--patch]'); process.exit(1); }
const dir = solutionDir(name);
if (!existsSync(dir)) { console.error(`No solution "${name}".`); process.exit(1); }

const ROOTS = ['src/agent', 'src/utils', 'node_modules/mineflayer-pathfinder', 'node_modules/mineflayer-collectblock', 'node_modules/mineflayer-pvp'];
const files = [];
const walk = (rel) => {
    for (const entry of readdirSync(path.join(dir, rel))) {
        const child = rel + '/' + entry;
        if (statSync(path.join(dir, child)).isDirectory()) walk(child);
        else files.push(child);
    }
};
for (const root of ROOTS) if (existsSync(path.join(dir, root))) walk(root);

const text = (file) => existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
const prefix = path.relative(repo_root, dir).split(path.sep).join('/') + '/';
let patch = '';
const changed = [];
for (const file of files) {
    const ours = text(path.join(dir, file)), theirs = text(path.join(repo_root, file));
    if (ours === theirs) continue;
    let diff = '';
    try {
        execFileSync('git', ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '--', theirs === null ? '/dev/null' : file, prefix + file], { cwd: repo_root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
        diff = err.stdout; // git diff exits 1 when the files differ
    }
    patch += diff.split(prefix).join('');
    const lines = diff.split('\n');
    changed.push([file, lines.filter(line => /^\+(?!\+\+ )/.test(line)).length, lines.filter(line => /^-(?!-- )/.test(line)).length]);
}
if (as_patch) process.stdout.write(patch);
else {
    const total = (i) => changed.reduce((sum, row) => sum + row[i], 0);
    console.log(`${name}: ${changed.length} files differ from the repository, +${total(1)} -${total(2)}`);
    for (const [file, added, removed] of changed) console.log(`  +${String(added).padEnd(5)} -${String(removed).padEnd(5)} ${file}`);
}
