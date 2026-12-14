// A suite is a folder in courses/ holding a set of courses. Courses come two ways, and a suite may use both:
//
//   <suite>/index.js    exports `courses`, a list, and may export `settings`. Many courses in one file.
//                       It may export `generate(options)` in place of or beside the list: courses made from
//                       what the run was asked for (the arenas, from --seed and --lineups).
//   <suite>/<name>.js   one course to a file, as its default export. The file's name is the course's name.
//                       Such files may also be in folders inside the suite, one level down. The folder's name
//                       becomes a tag of its courses (the lab's saved/ and experimental/). Files and folders
//                       that begin with _ are not courses: a place for what several courses share.
//
// <suite>/heldout.js exports `heldout`: courses that solutions are not developed against.
//
// The suite's settings are `settings` from its index.js, or from <suite>/suite.js when it has no index.js:
//   difficulty    - 'easy' (the default), 'normal' or 'hard'
//   time          - the time of day its runs are held at, as for /time set: 'noon' (the default), 'midnight', 18000
//   mob_griefing  - false to stop creepers and the like from breaking blocks (default true)
//   fatal         - true if dying ends a run as failed, instead of the agent starting again at the start
//   title         - the heading of its results
//   evaluated     - false for a suite that evaluate.js must never score (the lab). True if not given
//   require       - fields every course of the suite must have, over the ones every course needs
//
// A course may name a `difficulty` and a `time` of its own, over the suite's. The server has one of each at a
// time, so run.js holds such courses in runs of their own, one after another.

import { existsSync, readdirSync, statSync } from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { challenge_root } from './solution.js';

export const courses_root = path.join(challenge_root, 'courses');
const NOT_COURSES = ['index.js', 'heldout.js', 'suite.js'];
const NEEDED = ['about', 'size', 'start', 'goal', 'timeout', 'build'];

/** The course files of a suite's folder, as paths from it: the ones in it, and the ones in each folder inside it. */
function courseFiles(dir) {
    const isCourse = (file) => file.endsWith('.js') && !file.startsWith('_');
    const files = readdirSync(dir).filter(file => isCourse(file) && !NOT_COURSES.includes(file));
    for (const folder of readdirSync(dir).filter(entry => !entry.startsWith('_') && statSync(path.join(dir, entry)).isDirectory()))
        files.push(...readdirSync(path.join(dir, folder)).filter(isCourse).map(file => `${folder}/${file}`));
    return files.sort();
}

export function suiteNames() {
    return readdirSync(courses_root).filter(name => {
        const dir = path.join(courses_root, name);
        return statSync(dir).isDirectory() && (existsSync(path.join(dir, 'index.js')) || existsSync(path.join(dir, 'suite.js')));
    });
}

const load = (file) => import(pathToFileURL(file).href);

/**
 * @param {string} name - the suite's folder in courses/.
 * @param {string} set - 'main', 'heldout' or 'all'.
 * @param {object} options - for a suite whose index.js makes its courses with generate(): what to make them from.
 * @returns {{ name, courses, settings }} every course carries the suite's settings it has no value of its own for.
 */
export async function loadSuite(name, set = 'main', options = null) {
    const dir = path.join(courses_root, name);
    const has_index = existsSync(path.join(dir, 'index.js'));
    const suite_file = path.join(dir, 'suite.js');
    if (!has_index && !existsSync(suite_file)) throw new Error(`No suite "${name}". There are: ${suiteNames().join(', ')}`);
    let main = has_index ? await load(path.join(dir, 'index.js')) : { courses: [] };
    if (main.generate && options && Object.values(options).some(value => value !== undefined))
        main = { settings: main.settings, courses: main.generate(Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))) };
    const own = existsSync(suite_file) ? (await load(suite_file)).settings : null;
    const settings = { difficulty: 'easy', time: 'noon', mob_griefing: true, fatal: false, evaluated: true, require: [], title: `${name} challenge`, ...(main.settings ?? {}), ...(own ?? {}) };

    // the courses that are a file each
    const single = [];
    for (const file of courseFiles(dir)) {
        const where = `courses/${name}/${file}`;
        const course = (await load(path.join(dir, file))).default;
        if (!course || typeof course !== 'object') throw new Error(`${where} has no course as its default export.`);
        course.name ??= path.basename(file, '.js');
        course.file = where;
        // the folder a course is in is a tag of it, so --tags saved runs the saved ones
        course.folder = file.includes('/') ? file.split('/')[0] : null;
        course.tags = [...new Set([...(course.tags ?? []), ...(course.folder ? [course.folder] : [])])];
        const missing = [...NEEDED, ...settings.require].filter(field => course[field] === undefined || course[field] === '');
        if (missing.length) throw new Error(`${where} is missing: ${missing.join(', ')}. See courses/${name}/README.md for what a course needs.`);
        single.push(course);
    }
    const twice = single.find(course => main.courses.some(other => other.name === course.name) || single.some(other => other !== course && other.name === course.name));
    if (twice) throw new Error(`${twice.file} has the name of another course of the ${name} suite. Names are one of a kind.`);

    let heldout = [];
    if (set !== 'main' && existsSync(path.join(dir, 'heldout.js'))) heldout = (await load(path.join(dir, 'heldout.js'))).heldout;
    const courses = set === 'heldout' ? heldout : [...main.courses, ...single, ...heldout];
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
