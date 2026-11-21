// Saves what a solution changes as a patch, so it can be kept in git and applied to the main code.
//
//   node tests/challenges/pathfinder/export.js <solution>
//
// Writes saved/<solution>.patch, the difference from the repository's own code in src/agent, src/utils and the
// three navigation packages, and saved/<solution>.md, its SOLUTION.md. Apply the patch from the repository root:
//
//   git apply --ignore-whitespace --include="src/*" tests/challenges/pathfinder/saved/<solution>.patch
//
// That takes the source changes. The package changes are in the patch too, under node_modules/: apply those the
// same way with --include="node_modules/*", then keep them with: npx patch-package mineflayer-pathfinder (and the others).

import { execFileSync } from 'child_process';
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync, statSync, copyFileSync } from 'fs';
import path from 'path';
import { repo_root, challenge_root, solutionDir } from './lib/solution.js';

const name = process.argv[2];
if (!name || name === 'base') { console.error('usage: node tests/challenges/pathfinder/export.js <solution>'); process.exit(1); }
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
    changed.push(file);
    let diff = '';
    try {
        execFileSync('git', ['diff', '--no-index', '--no-color', '--ignore-cr-at-eol', '--', theirs === null ? '/dev/null' : file, prefix + file], { cwd: repo_root, encoding: 'utf8', maxBuffer: 1 << 28 });
    } catch (err) {
        diff = err.stdout; // git diff exits 1 when the files differ
    }
    patch += diff.split(prefix).join('');
}
const out = path.join(challenge_root, 'saved');
mkdirSync(out, { recursive: true });
writeFileSync(path.join(out, `${name}.patch`), patch);
if (existsSync(path.join(dir, 'SOLUTION.md'))) copyFileSync(path.join(dir, 'SOLUTION.md'), path.join(out, `${name}.md`));
console.log(`${changed.length} files differ from the repository:\n  ${changed.join('\n  ')}\nSaved to ${path.join(out, name + '.patch')}`);
