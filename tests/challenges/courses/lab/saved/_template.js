// A course to start from. Copy this file to ../experimental/<name>.js and fill it in. The file's name is the
// course's name. NEVER write a course into this folder: saved/ holds only courses the human has approved.
// Files that begin with _ are not loaded as courses, so this one never runs.
//
// See what it builds before running it:   node tests/challenges/courses/preview.js <name>
// Run it:                                 node tests/challenges/courses/run.js --suite lab --courses <name> --solutions final --repeats 5

import { seeded } from '../../../lib/cell.js';
import { room, PICK, mob, IRON_ARMOR } from '../../../lib/parts.js';

export default {
    // ---- what it is for. All four are required ----
    about: 'One line on what the agent has to do, and what makes it hard.',
    seen: 'Where the problem was seen: the run, the bot, what happened. So the next reader can check the course is the problem.',
    author: 'who wrote it',
    date: '2026-01-31',
    before: 'How the solution with the problem does on it, measured: "final: 2/10, drowns in 7". A course that its problem passes is not a course yet.',

    // ---- the course ----
    tags: ['water'],             // optional, for --tags
    size: [12, 8, 12],           // the box it is built in. Everything must be inside, in local coordinates from 0
    start: [2, 1, 2],            // the block the agent's feet start in
    goal: { reach: [9, 1, 9] },  // or { item: 'coal', count: 4, command: { name: 'collectBlocks', params: { type: 'coal_ore', num: 4 } } }
                                 // or { kill: true } to kill every enemy summoned with mob(), or { survive: 60 }
    kit: [PICK, ['cobblestone', 16], ...IRON_ARMOR],   // all the agent starts with. A third part is a slot: ['shield', 1, 'weapon.offhand']
    timeout: 90,                 // seconds allowed
    // optional: settle (seconds after building, for fluids to flow), fatal (true if dying ends the run),
    // difficulty and time (over the lab's hard and noon: such a course is held in a run of its own),
    // modes ({ cowardice: true } over the usual ones), dry, spill, protect, intact (see courses/pathfinder/index.js)

    build(b) {
        const rng = seeded('template');   // the same seed builds the same course every time
        room(b, 11, 7, 11);               // a sealed room with a stone floor: agents stand at y 1
        b.fill(5, 1, 0, 6, 3, 11, 'stone');             // a wall across the middle
        b.set(5, 1, rng.int(2, 9), 'coal_ore');
        // mob(b, 'zombie', 9, 1, 2);     // an enemy the runner counts, unable to move until the run begins
    },
};
