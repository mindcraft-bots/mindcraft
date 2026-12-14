# The lab

Courses written while working on the bot, to isolate one problem, fix it, and keep it fixed. When a run in
the world or a playtest shows a bot doing something wrong, the way to work on it is a small course that shows
that one thing every time. Written down here, the course is there for the next agent too: to read, to run
against its own solution, and to build on.

A lab course is an ordinary course, run by the ordinary runner. What is different is who writes it and what it
may be used for.

## The rules

1. **Lab courses are no part of any evaluation.** `evaluate.js` refuses to score the lab, named or not. A
   solution is never ranked by lab courses, because they are written by the same agents whose solutions are
   ranked. **Do not change `evaluate.js`, the lab's `suite.js` or the loader to get around this, and do not
   copy a lab course into `pathfinder` or `combat`.**
2. **Agents write only in `experimental/`.** That folder is not in git. Write, change and delete
   courses there freely, your own and, with a note to their author in `NOTES.md`, others'.
3. **`saved/` is the human's.** It is in git and holds only courses moved there from `experimental/`
   with the human's explicit approval, course by course. Never create, edit or delete a file in `saved/`
   without it. To propose one, say which and why in `NOTES.md` or to the main agent.
4. **A course must fail before it is a course.** Run it on the solution that has the problem and write what
   happened in its `before` field: `final: 1/10, dead in 9`. A course its problem passes shows nothing. Write
   the course from what was seen go wrong, not from the fix you have in mind.
5. **Do not fit a solution to a course**, yours or anyone's: no special case for a course, its layout or its
   coordinates. A course is an example of a problem. The world suite and the evaluation are what say whether
   the problem is solved.

## Running

```
node tests/challenges/courses/run.js --suite lab --solutions final,my_idea --repeats 5            every lab course
node tests/challenges/courses/run.js --suite lab --courses skeleton_no_shield --solutions my_idea --repeats 10
node tests/challenges/courses/run.js --suite lab --tags saved --solutions my_idea                 only the saved ones
node tests/challenges/courses/preview.js skeleton_no_shield                                       what it builds, as text
```

Everything `run.js` does for the other suites it does here: `--repeats`, `--bots`, `--human`, `--slot`. The
lab runs on hard at noon unless a course says otherwise, and creepers break blocks.

A course may ask for a `time` and a `difficulty` of its own. The server has one of each at a time, so when the
courses of a run ask for different ones the runner holds them in runs of their own, one after another, each
with its own results folder.

## Writing a course

One file is one course: copy `saved/_template.js` to `experimental/<name>.js`. The file's name
is the course's name, and it must not be the name of any other lab course.

```js
import { mob, HUNTER } from '../../../lib/parts.js';

export default {
    about: 'Kill two skeletons across open ground with a sword and no shield or bow.',
    seen: 'The human playing beside m5c on 2026-11-24: it walks slowly at a skeleton and takes arrow after arrow.',
    author: 'main agent',
    date: '2026-11-24',
    before: 'base 1/10, final 1/10, m5c 1/10, each dead in 9 of 10',

    size: [25, 8, 13], start: [3, 1, 6], goal: { kill: true }, fatal: true, time: 'midnight',
    kit: [['iron_sword', 1], ['cooked_beef', 8]],
    timeout: 90,
    build(b) {
        b.fill(0, 0, 0, 24, 0, 12, 'grass_block');
        mob(b, 'skeleton', 19, 1, 3, HUNTER);
        mob(b, 'skeleton', 20, 1, 9, HUNTER);
    },
};
```

**Required, or the course does not load:**

| field | what |
| --- | --- |
| `about` | one line: what the agent has to do, and what makes it hard |
| `seen` | where the problem was seen: the run, the bot, what happened |
| `author`, `date` | who wrote it and when |
| `before` | how the solution with the problem does on it, measured |
| `size`, `start`, `goal`, `timeout`, `build` | the course, as in the other suites |

The other fields of a course (`kit`, `tags`, `settle`, `fatal`, `modes`, `dry`, `spill`, `protect`, `intact`)
are described at the top of `courses/pathfinder/index.js`, and the kinds of goal there and in
`courses/combat/index.js`: reach a place, end up holding items, kill every enemy, or stay alive.

**Do not copy code from another course.** What courses share is in `lib/parts.js`: kits, a sealed room, a lava
floor, clutter and rough ground, ore speckled into rock, enemies (`mob`, `mobs`), a fenced platform. If two lab
courses need the same new piece, put it in a file in `experimental/` whose name begins with `_` (such files
are not loaded as courses) and take it from there in both.

Keep a course small and about one thing. If it needs a second thing to be hard, it is two courses.

## How a course gets saved

A course that has shown its worth (it fails for the problem, a real fix passes it, and it is not a copy of one
there already) can be proposed for `saved/`. The human decides. Once saved it is in git and every later agent
has it as a regression check: run `--tags saved` before handing in a solution, and say in your notes which
saved courses your change made worse.
