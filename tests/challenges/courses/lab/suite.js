// The lab: courses written to isolate one problem, fix it, and keep it fixed. Anyone working on the bot adds
// to it. See README.md here.
//
// These courses are no part of any evaluation. evaluate.js refuses to score a suite that says `evaluated: false`,
// because the lab's courses are written by the same agents whose solutions are scored.

export const settings = {
    title: 'lab courses',
    evaluated: false,
    difficulty: 'hard',
    time: 'noon',
    mob_griefing: true,
    fatal: false,
    // over what every course needs: what it reproduces and where that was seen, who wrote it and when, and how
    // the solution with the problem does on it. A course that its problem does not fail is not a course yet
    require: ['seen', 'author', 'date', 'before'],
};
