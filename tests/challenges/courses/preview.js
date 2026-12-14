// Prints a course layer by layer as text, to check its design without a server.
//
//   node tests/challenges/courses/preview.js <course> [from_y] [to_y]
//
// S is the start, G the goal, both at the height of the agent's feet. Other blocks show by their first letter,
// with ~ for water, ! for lava and # for stone.

import { voxelize } from '../lib/cell.js';
import { loadSuite, suiteNames } from '../lib/suite.js';

const [name, from_y, to_y] = process.argv.slice(2);
if (!name) { console.error('usage: node tests/challenges/courses/preview.js <course> [from_y] [to_y]'); process.exit(1); }
// the course is looked for in every suite, held-out courses too
const all = [];
for (const suite of suiteNames()) all.push(...(await loadSuite(suite, 'all')).courses);
const course = all.find(c => c.name === name);
if (!course) { console.error(`No course named ${name}. There are: ${all.map(c => c.name).join(', ')}`); process.exit(1); }
const { grid, problems, entities } = voxelize(course);
const SYMBOLS = { stone: '#', water: '~', lava: '!', air: ' ' };
const [sx, sy, sz] = course.size;
console.log(`${course.name}: ${course.about}\nsize ${course.size}, start ${course.start}, goal ${JSON.stringify(course.goal)}, kit ${JSON.stringify(course.kit)}`);
for (const problem of problems) console.log('PROBLEM:', problem);
for (let y = Number(to_y ?? from_y ?? sy - 1); y >= Number(from_y ?? 0); y--) {
    const rows = [];
    for (let z = 0; z < sz; z++) {
        let row = '';
        for (let x = 0; x < sx; x++) {
            const block = grid.get(`${x},${y},${z}`) ?? 'air';
            if (course.start[0] === x && course.start[1] === y && course.start[2] === z) row += 'S';
            else if (course.goal?.reach?.[0] === x && course.goal.reach[1] === y && course.goal.reach[2] === z) row += 'G';
            else row += SYMBOLS[block] ?? block[0];
        }
        rows.push(row.trimEnd());
    }
    if (rows.every(row => row === '')) continue;
    console.log(`\ny=${y}  (x right, z down)`);
    console.log(rows.map((row, z) => `${String(z).padStart(2)} ${row}`).join('\n'));
}
if (entities.length) console.log(`\nentities: ${entities.map(e => `${e.entity}@${e.at}`).join(' ')}`);
