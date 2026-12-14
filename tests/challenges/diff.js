// Shows what a solution changes from the repository's own code: in src/agent, src/utils and the three navigation packages.
//
//   node tests/challenges/diff.js <solution>                    the files that differ, with lines added and removed
//   node tests/challenges/diff.js <solution> --patch > x.patch  the whole difference as a patch
//   node tests/challenges/diff.js <solution> --against parent   compared with the solution it was forked from
//   node tests/challenges/diff.js <solution> --against <other>  compared with any other solution
//
// The patch is how a solution is brought into the main code. From the repository root:
//
//   git apply --ignore-whitespace --include="src/*" x.patch
//
// takes the source changes. The package changes are in it too, under node_modules/: apply those the same way with
// --include="node_modules/*", then keep them with: npx patch-package mineflayer-pathfinder (and the others).
// The difference is from the repository as it is now, so for an old solution it also holds, backwards, whatever the
// repository has changed since the solution was forked. SOLUTION.md and origin.json name the commit it was forked at.
// Against a parent it is from the parent as it is now: a note says so if the parent has changed since the fork.

import { execFileSync } from 'child_process';
import { readFileSync, existsSync } from 'fs';
import path from 'path';
import { repo_root, solutionDir, solutionFiles, solutionHash, readOrigin } from './lib/solution.js';

const args = process.argv.slice(2);
const against_index = args.indexOf('--against');
let against = against_index >= 0 ? args[against_index + 1] : 'base';
const name = args.find((arg, i) => !arg.startsWith('--') && (against_index < 0 || i !== against_index + 1));
const as_patch = args.includes('--patch');
if (!name || name === 'base' || !against) {
    console.error('usage: node tests/challenges/diff.js <solution> [--against parent|<other solution>] [--patch]');
    process.exit(1);
}
const dir = solutionDir(name);
if (!existsSync(dir)) { console.error(`No solution "${name}".`); process.exit(1); }
if (against === 'parent') {
    const origin = readOrigin(name);
    if (!origin?.parent) { console.error(`${name} does not record what it was forked from.`); process.exit(1); }
    against = origin.parent;
    if (against !== 'base' && origin.parent_hash && existsSync(solutionDir(against)) && solutionHash(solutionDir(against)) !== origin.parent_hash)
        console.error(`Note: ${against} has changed since ${name} was forked from it.`);
}
const other = solutionDir(against);
if (!existsSync(other)) { console.error(`No solution "${against}".`); process.exit(1); }

const text = (file) => existsSync(file) ? readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null;
const prefixOf = (folder) => folder === repo_root ? '' : path.relative(repo_root, folder).split(path.sep).join('/') + '/';
const prefix = prefixOf(dir), other_prefix = prefixOf(other);
let patch = '';
const changed = [];
for (const file of solutionFiles(dir)) {
    const ours = text(path.join(dir, file)), theirs = text(path.join(other, file));
    if (ours === theirs) continue;
    let diff = '';
    try {
        execFileSync('git', ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '--', theirs === null ? '/dev/null' : other_prefix + file, prefix + file],
            { cwd: repo_root, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (err) {
        diff = err.stdout; // git diff exits 1 when the files differ
    }
    // paths as they are in the repository, whichever folders were compared
    diff = diff.split(prefix).join('');
    if (other_prefix) diff = diff.split(other_prefix).join('');
    patch += diff;
    const lines = diff.split('\n');
    changed.push([file, lines.filter(line => /^\+(?!\+\+ )/.test(line)).length, lines.filter(line => /^-(?!-- )/.test(line)).length]);
}
if (as_patch) process.stdout.write(patch);
else {
    const total = (i) => changed.reduce((sum, row) => sum + row[i], 0);
    console.log(`${name}: ${changed.length} files differ from ${against === 'base' ? 'the repository' : against}, +${total(1)} -${total(2)}`);
    for (const [file, added, removed] of changed) console.log(`  +${String(added).padEnd(5)} -${String(removed).padEnd(5)} ${file}`);
}
