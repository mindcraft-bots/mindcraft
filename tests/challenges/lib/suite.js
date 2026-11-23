// A suite is a folder beside this one holding a set of courses: <suite>/courses/index.js, and optionally
// <suite>/courses/heldout.js for courses that solutions are not developed against.
//
// courses/index.js exports `courses`, and may export `settings` for the whole suite:
//   difficulty    - 'easy' (the default), 'normal' or 'hard'
//   time          - the time of day its runs are held at, as for /time set: 'noon' (the default), 'midnight', 18000
//   mob_griefing  - false to stop creepers and the like from breaking blocks (default true)
//   fatal         - true if dying ends a run as failed, instead of the agent starting again at the start
//   title         - the heading of its results

import { existsSync, readdirSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { challenge_root } from './solution.js';

export function suiteNames() {
    return readdirSync(challenge_root).filter(name => existsSync(path.join(challenge_root, name, 'courses', 'index.js')));
}

/**
 * @param {string} name - the suite's folder.
 * @param {string} set - 'main', 'heldout' or 'all'.
 * @returns {{ name, courses, settings }} every course carries the suite's settings it has no value of its own for.
 */
export async function loadSuite(name, set = 'main') {
    const dir = path.join(challenge_root, name, 'courses');
    if (!existsSync(path.join(dir, 'index.js'))) throw new Error(`No suite "${name}". There are: ${suiteNames().join(', ')}`);
    const main = await import(pathToFileURL(path.join(dir, 'index.js')).href);
    const settings = { difficulty: 'easy', time: 'noon', mob_griefing: true, fatal: false, title: `${name} challenge`, ...(main.settings ?? {}) };
    let heldout = [];
    if (set !== 'main' && existsSync(path.join(dir, 'heldout.js'))) heldout = (await import(pathToFileURL(path.join(dir, 'heldout.js')).href)).heldout;
    const courses = set === 'heldout' ? heldout : [...main.courses, ...heldout];
    for (const course of courses) course.fatal ??= settings.fatal;
    return { name, courses, settings };
}

/**
 * @param {string[]} names - only these courses. A course marked `disabled: true` runs only when it is named here.
 * @param {string[]} tags - only courses with one of these tags.
 * @param {object[]} from - the courses to choose from.
 */
export function getCourses(names, tags, from) {
    let selected = from.filter(c => !c.disabled);
    if (names?.length) {
        const missing = names.filter(name => !from.find(c => c.name === name));
        if (missing.length) throw new Error(`No course named ${missing.join(', ')}. There are: ${from.map(c => c.name).join(', ')}`);
        selected = names.map(name => from.find(c => c.name === name));
    }
    if (tags?.length) selected = selected.filter(c => c.tags.some(tag => tags.includes(tag)));
    return selected;
}
