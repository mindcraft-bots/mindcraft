# Challenges

Suites of small courses that agents find hard, and a runner that scores copies of the agent framework on them.
A suite is a folder in `courses/` with courses in it:

| suite | what it tests | its README |
| --- | --- | --- |
| `pathfinder` | getting around in survival: towering, tunneling, jumping, doors, ladders, water, lava, collecting | [courses/pathfinder/README.md](courses/pathfinder/README.md) |
| `arena` | chambers with a lineup of mobs drawn from a seed, overworld and nether, and no command given: how many hostiles the agent itself kills on its modes alone, then whether it lives. Not in the evaluation yet | [courses/arena/README.md](courses/arena/README.md) |
| `combat` | fighting and staying alive: a melee fight, living through an attack on modes alone, a fight with a bow, and agents against each other | [courses/combat/README.md](courses/combat/README.md) |
| `utility` | the small things an agent does with its hands, in awkward places: giving items to another agent, and emptying or filling a bucket. Not in the evaluation yet | the top of [courses/utility/index.js](courses/utility/index.js) |
| `lab` | whatever its courses were written for: each isolates one problem somebody was working on. **Never part of an evaluation** | [courses/lab/README.md](courses/lab/README.md) |

No language model is involved. Agents run with the scripted mock model and the runner gives them commands directly,
so runs are free, fast and many can run at once. What is tested is everything under the command: the pathfinder,
the skills in `src/agent/library/skills.js` and the modes in `src/agent/modes.js`.

Everything here but the courses is shared: the runner, the tools, and the solutions. Any solution can be run on
any suite.

Beside the course suites there is the **world suite**, which has no courses: it puts bots in a real survival
world and counts what they collect and how often they die. The courses isolate one behaviour each and say why
a bot failed; the world shows how it does when everything happens at once, and is much harder to fit a solution
to. It has its own runner and its own server. See [world/README.md](world/README.md).

```
node tests/challenges/world/run.js --solutions base,my_idea --bots logs=7,sand=7,coal=7,iron=7,diamonds=6,obsidian=6
```

`evaluate.js` does not run the world suite. It has a score of its own.

## For agents working on solutions

Read these before changing anything, in this order:

1. [AGENTS.md](AGENTS.md): the human's instructions, and theirs alone. Never edit it.
2. This file, for the tools: "Servers", "Solutions" and its rules, "How many bots at once".
3. [NOTES.md](NOTES.md): what earlier agents learned, what was tried and failed, and what is open. Add to it.
4. The README of whatever you run: a course suite, [the lab](courses/lab/README.md) before writing a course,
   [the world suite](world/README.md).

What each suite is for, when working on a problem:

- **The world suite is the measure that is trusted most**, because it is hard to fit a solution to. A full run
  takes about 13 minutes a solution and fills the machine, so the agent in charge of a round runs those. Anyone
  may run small ones (a few bots, a few minutes), never a full one while others are running.
- **The courses** say why a bot failed. `evaluate.js` scores pathfinder and combat.
- **The arena** is not in the evaluation. Use it to work on fighting on modes alone, on seed `dev` only.
- **The lab** is where a problem gets a course of its own: write a small course that shows that one problem
  every time, fix it there, and leave the course for the next agent. Its courses never count toward a score,
  and you write only in `courses/lab/experimental/`. Before handing in a solution, run the saved ones
  (`--suite lab --tags saved`) and say which your change made worse.

One run is one sample, on every suite: do not call a change better from one run, or read much into one death.

## Where things are

```
tests/challenges/
  courses/        the course suites and what runs them
    run.js  evaluate.js  preview.js
    pathfinder/   index.js, heldout.js
    combat/       index.js
    lab/          saved/ and experimental/, a file to a course. Never evaluated
  world/          the world suite: run.js, template.js, report.js, targets.json, worlds.json
  lib/            every module, for all of the above. The only lib folder
  fork.js diff.js making a solution, and seeing what it changed
  solutions/      copies of the agent framework that candidates are developed in (not in git)
  results/        what runs produce (not in git)
```

In `lib/`, the files that begin with `world_` belong to the world suite, `solution.js` and `rcon.js` are used
by everything, and the rest belong to the courses: `suite.js` loads them, `cell.js` builds them, `job.js` and
`match.js` run an agent through them, `report.js` sums up, and `parts.js` is what courses are built from.

## Servers

Everything here runs on a dedicated Minecraft server with RCON on: the runners build courses, reset worlds and
count results through the server's console. A world opened to LAN has no RCON and will not do (the in-world
tests in `tests/agent` are the ones that run on a LAN world). Nothing about where a server is kept is assumed:
this machine's servers are named in `config.local.json`, which is not in git, and `server.js` writes it.

From a fresh clone, with a [Paper](https://papermc.io/downloads/paper) jar downloaded for a Minecraft version
the bots support, and Java on the PATH:

```
node tests/challenges/server.js new courses <folder> --jar <paper.jar> --flat --eula               the courses
node tests/challenges/server.js new world <folder> --jar <paper.jar> --port 25569 --eula           the world suite
node tests/challenges/world/template.js build forest                                               its worlds, made from their seeds
node tests/challenges/world/template.js build nether
node tests/challenges/server.js list
```

- `new` makes the folder, copies the jar in as `server.jar` and writes a `server.properties` for bots: RCON on,
  offline mode, flight allowed, listening on 127.0.0.1 only. `--eula` says you agree to the
  [Minecraft EULA](https://aka.ms/MinecraftEULA); without it the server will not start. Keep the folders
  outside the repository.
- `add <name> <folder>` names a server you already have. It needs `enable-rcon=true`, a `rcon.port` and a
  `rcon.password` in its `server.properties`; ports and password are read from there, never typed again.
- `java <path>` sets the Java servers are started with, when it is not the one on the PATH.
- `start <name>`, `stop <name>`, `list`, `forget <name>`. The runners start the server they need by
  themselves, with no window, and leave it running.

The names the runners look for:

| name | used by |
| --- | --- |
| `courses` | `run.js` and `evaluate.js`, for every suite that has no server of its own |
| a suite's name, like `combat` | that suite, in place of `courses`. Only worth having to run two suites at the same time |
| `world` | the world suite. Its `templates` folder holds the saved worlds, and copies of it are made in its `instances` folder |

`run.js --server <name>` picks another, and `--port` with `--rcon-port` (and `--host`, `--rcon-password`) gives
a server by its address instead, for one that is not on this machine.

Things to know before running on a server:

- **A run changes the server and does not put it back**: difficulty, time, weather and a dozen game rules.
  Do not run on a world you play in.
- A course run builds high in the air (y 230 around 4000, 4000, `--at` and `--y`) and removes what it built.
  The world suite **replaces the server's whole world** at every run.
- Two suites must not run on one server at the same time: each sets the difficulty it needs.
- Paper is what everything here has been run on. Game rules are read and set by both their new and old names.
  Other server software is untried.
- On Paper, phantoms attack only players who have not slept, so the phantoms of the arena's lineups do nothing
  until `phantoms-only-attack-insomniacs` is set to `false` in the server's `config/paper-world-defaults.yml`
  (the file is there after the server's first start).

## Quick start

With a `courses` server named (above), from the repository root:

```
node tests/challenges/courses/run.js                                  # the repository's own code, all pathfinder courses
node tests/challenges/courses/run.js --suite combat --solutions base,my_idea
node tests/challenges/fork.js my_idea                         # copy the framework to solutions/my_idea
node tests/challenges/courses/run.js --solutions base,my_idea         # compare them
node tests/challenges/courses/run.js --solutions my_idea --courses parkour,thin --repeats 3
node tests/challenges/courses/run.js --solutions base,my_idea --tags water,lava
node tests/challenges/courses/preview.js farm_house                   # print a course as text, no server needed
node tests/challenges/courses/evaluate.js --solutions base,my_idea    # every suite, and one score for each solution
```

## One score over every suite

`evaluate.js` runs each suite in turn as an ordinary `run.js` run, all the solutions side by side, and writes one
table: a solution's score is the mean of its scores on the suites, each suite counting the same however many
courses it has. Results go to `results/<name>/`, with a folder for each suite inside.

Suites set the difficulty and game rules they need, so they never share a server at the same time. One after
another, as here, the `courses` server does for all of them; a suite with a server under its own name runs
there (see "Servers"). `--server combat=25566,25576` gives a suite a server by its address. `--repeats` is for every suite but combat, which gets 10
runs of each course since it has only three and counts for half the score: `--repeats-for combat=5` changes
that, for any suite. Options: `--solutions` `--suites` `--repeats 3` `--repeats-for combat=10` `--bots`
`--slot` `--name`, and `--report --name <folder>` to write the table again from runs that are already there.

Options of `run.js`: `--suite pathfinder` `--solutions a,b` `--courses a,b` `--tags a,b` `--repeats 2` `--bots 40` `--agents 4` (per solution)
`--set main|heldout|all` `--server name` (or `--host` `--port` `--rcon-port` `--rcon-password`) `--at x,z` `--y 230` `--name results_folder` `--slot 0` `--goal x,y,z`.

Also: `--difficulty peaceful|easy|normal|hard` and `--time noon|midnight|<ticks>` in place of what the suite
asks for, `--human <player>` and `--no-night-vision` (all three below).

`--spacing 8` is for show: it packs the cells so that many courses can be seen at once, each cell as wide as the
biggest course of the run with that many blocks between (0 has them touch, but for the unseen shell of
barriers each course has), and the waiting wells are over the courses. Without it there are 128 blocks from one cell to the
next. Agents then find blocks and monsters in each other's courses, so such a run measures nothing, and its
summary says so.

## Difficulty, time of day and seeing in the dark

A suite says what difficulty and time of day its runs are held at (`settings` in its `index.js`):
pathfinder on easy at noon, combat on normal at midnight. `--difficulty` and `--time` change either for one run,
and `evaluate.js --difficulty` for every suite. Difficulty matters on pathfinder courses too: it decides how
much a fall, a fire or a mob hurts, and whether hunger can kill. Scores from different difficulties are not for
comparing, so every summary and `results.json` says which it was run at.

Combat is at night, when nothing burns in the sun and spiders are hostile wherever they are. No lights are
built into the courses: a light bright enough to see by would make the spiders in it peaceful, and a light block
in the air is in the way of an agent that builds. In place of that, everyone on the server when a run starts is given
night vision, once, and it is taken away when the run ends. A person running the courses gets it again at the
start of each one, since a course begins by clearing effects. It changes what a person
watching sees and nothing else: the light level that mobs go by stays as dark as it is, and agents do not see
at all. `--no-night-vision` leaves it off.

## Running the courses as a person

```
node tests/challenges/courses/run.js --human Steve --courses door_gauntlet,parkour --repeats 1
node tests/challenges/courses/run.js --human Steve --solutions base,my_idea     # beside agents, each in a cell of their own
```

`--human` puts a player who is on the server through the courses as a solution named `human`, with one agent:
them. Everything a run measures comes from the server, so a person is reset, timed and scored exactly as an
agent is, and their rows stand beside the agents' in the summary. That gives a course a mark to hold agents to.

What differs is the command. An agent is given one and given it again when it ends; a person is shown the goal,
as a title and in chat: the gold block to reach and where it is, what to collect, to kill every monster, or how
long to stay alive. They see it while the course is built, again with "Go!" when the clock starts, "Done!" the
moment the goal is seen to be reached, and their score in chat once it is counted. The modes a course switches on or off are an agent's and do nothing for a person.

For each course the player is put in survival, their inventory is cleared and the course's kit given, and their
spawn point is set to its start. Between courses they wait in the well beside the cell, able to breathe there.
When the run ends they get back their game mode, the place they stood and their spawn point. **Not their
inventory: run it as a player with nothing to lose.** With no `--solutions`, only the person runs. Courses that
agents run together leave the person out.

`--goal` is for finding where a course stops an agent: it sends the agent to that point inside the course (in
the course's own coordinates) instead of the real goal. Try points just past each obstacle.

Several `run.js` can run at the same time on one server if each gets its own `--slot` (0, 1, 2, ...). The slot
keeps their cells, MindServer ports and agent names apart. Two runs with the same slot will wreck each other.

Results go to `results/<name>/`:

- `summary.md`: a table of solutions, a table of courses by solution, and a list of every failed run with how
  close it got and what its last command reported.
- `results.json`: one row per run. Besides success, time and score, each row has `start_distance`, `closest`
  and `end_distance` (blocks from the goal at the start, at its nearest and at the end), `items` of
  `items_wanted` on collect courses, `kills` of `targets` in a fight, `progress` (0 to 1), `deaths`, `damage`, `still` (seconds without
  moving a block), `attempts` (times the command had to be given), `griefed` and `flooded` (blocks of water where a course
  wants none, see `dry` and `spill` in the course fields).
- `traces/<solution>.<course>.<repeat>.json`: where the agent was every half second, in world coordinates with
  the cell's `origin` to subtract, and `reports`: what the command reported each time it ended.
- `logs/<solution>.log`: everything that solution's agents printed.

Agents are named for people and their solution, like `Ada_base` or `Finn_gates`, so they can be told apart in
game. `/tp Ada_base` goes to one.

## How many bots at once

One number sets how many bots a run uses in total, over all its solutions: `max_bots` in `config.json`. The
runner shares it out evenly, so 40 bots is 40 agents for one solution or 10 each for four. More bots finish a
run sooner, since more courses go at once.

- `config.json` holds the default, 40.
- `config.local.json`, if it exists, overrides it for this machine. It is not in git. `{ "max_bots": 24 }`
- `--bots 60` overrides both for one run. `--agents` still sets agents per solution, but never past the limit.

The right number depends on the machine. Each bot is its own process of about 200 MB, and the Minecraft server
has to keep up with all of them. Measured on an 8 core, 16 thread machine with 64 GB: up to about 50 bots the
results match a run with 8, the server ticks in under 20 ms and CPU averages under 45%. Past about 55 courses in
progress the server's tick goes over its 50 ms limit, and 222 bot processes left 2 GB of memory free. Every run
prints its load at the end and saves the samples in `load.json`: if the server's mean tick nears 50 ms, or free
memory gets low, lower the limit.

## Solutions

A solution is a folder in `solutions/` here (not in git) holding a copy of the framework made by `fork.js`:

- `src/` is the agent code. Navigation lives mostly in `src/agent/library/skills.js` (`goToPosition`,
  `goToGoal`, `collectBlock`, ...), `src/agent/modes.js` and `src/utils/mcdata.js` (`initBot`).
- `node_modules/mineflayer-pathfinder`, `-collectblock`, `-pvp`, `mineflayer` and `prismarine-physics` (the
  last two for solutions forked from 29 Nov 2026 on) are the solution's own copies, with the
  repository's patches already applied. Edit them freely. Everything else loads from the repository's `node_modules`.
- `SOLUTION.md` is where to write what the idea is and which files changed. It starts with the commit the repository was at.

`base` is the repository itself and needs no fork. `fork.js <name> --from <other>` copies another solution, so
the current best can be built on. Either way the fork records where it came from, in `origin.json` and at the
top of `SOLUTION.md`: the commit the repository was at, and for a fork of a solution that solution, a hash of
its files as they were copied, and the whole line of solutions and commits behind it. A copied solution keeps
the code of the commit its line started from, so it does not pick up what the repository changed since.
`diff.js <name> --against parent` shows what a solution changed from the one it was forked from. Different solutions run side by side in the same world, each with its own
MindServer port, agents and cells.

Rules for solutions:

- Survival only. No commands, no cheats, no creative mode. The agent has only the course's kit.
- Don't special-case courses or coordinates. Courses are examples of the world, and a suite may have held-out ones.
- Don't change how the runner talks to agents: the `run-command` socket event and the commands' names and params.
- Never remove the auto-kill of actions that ignore an interrupt (`cleanKill`). Fix the action instead.

Solutions are kept as whole folders, on the machine they were made on, and never go into this repository: only
the one that wins does, as changes to the real code.

## What a solution changes

```
node tests/challenges/diff.js my_idea                     # the files that differ, with lines added and removed
node tests/challenges/diff.js my_idea --patch > my.patch  # the whole difference as a patch
```

Both compare the solution with the repository as it is now, in `src/agent`, `src/utils` and the three navigation
packages. When a solution wins, the patch is how it comes into the main code: the header of `diff.js` says how to
apply it. Changes to the copied packages end up in `patches/` with `npx patch-package <package>`.

## How a run works

Each agent gets a cell: a square of sky at `--y`, far from spawn (`--at`), kept loaded while the run lasts. Cells
are 144 blocks apart and well above the ground, so a skill that searches 64 blocks around the agent (collecting
does) finds nothing but its own course.
For every run the runner, over RCON:

1. Moves the agent to a small well of water beside the cell (which puts out any fire), clears the cell and
   builds the course into it. The block under the goal is turned to gold, so the goal can be seen.
2. Resets the agent: survival, empty inventory plus the kit, full health and food, spawn point at the start.
3. Sends the goal command, and sends it again whenever it ends before the goal is reached, until the timeout.
   That stands in for a model that keeps trying. Which command depends on the goal: go to a place, collect an
   item, or attack the nearest kind of enemy. A course that only asks the agent to stay alive gets none.
4. Reads the agent's position twice a second, and deaths and damage from scoreboards, all from the server.
5. The moment the run ends, reads the final numbers and makes the agent immune to harm, so a fire still burning
   or a mob still chasing doesn't count. An agent that reached its goal is left standing there for 4 seconds.

An agent with no runs left is taken back to its well and its cell is emptied, so idle agents are plainly done.

It sets these on the server while running: no mob spawning, a fixed time of day (noon unless the suite says
otherwise), clear weather, random ticks off, immediate respawn, inventory kept on death, and the difficulty the
suite asks for (easy unless it says otherwise).
An agent that dies comes back at the start of its course with its kit, so a death costs score and time and the
run goes on, except in a suite where dying ends the run (combat). These are the server's settings, so two suites
that want different ones should not run on one server at the same time.

Every course is sealed in a shell of barrier blocks built just outside its box, on all six sides. Barriers
can't be broken in survival and are invisible, so a course looks the same and can be watched from anywhere.
An agent can't leave its course, fall out of it, or get round an obstacle by going outside. Inside the box a course decides what can be dug: where a course wants to
force a route it uses barrier blocks itself, for walls, ceilings and where it matters the floor too (see `gauntlet`,
and the `room` helper in `lib/parts.js`). Use them freely for that when writing courses, and never bedrock or
a visible wall that is only there to hold the agent in.

Things that make results noisy: 16 agents pathfinding at once share the CPU, and the pathfinder's search has
time limits, so heavy runs can differ a little. Use `--repeats` and compare means, not single runs.

## Courses that agents run together

These are switched off for now: `duel` and `battle_royale` in the combat suite carry `disabled: true`, so a run
leaves them out unless they are asked for by name (`--courses duel,battle_royale`). Any course can be switched
off the same way.

A course with `agents` is run by several agents in one cell, from one solution or several (`lib/match.js`). The
runner works out the matches from the solutions it was given: for `{ mode: 'versus' }` every two solutions against
each other, for `{ mode: 'free_for_all' }` all of them in one. It starts as many agents of each solution as the
biggest such course takes, runs the ordinary courses first, and then the matches, several side by side when there
are agents enough. Each agent in a match gets its own row in `results.json`, and the summary lists the matches.

So far the only thing agents do together is fight. A match is told which agents are on which side, so a course
where one side works together toward a goal, with nobody against it, needs a new `mode` and a goal in
`lib/match.js`, and nothing else in the runner.

## Adding a suite

To add a course while working on a problem, do not add a suite: write it in the lab
([courses/lab/README.md](courses/lab/README.md)).

Make a folder in `courses/` with an `index.js` exporting `courses`, and optionally a `heldout.js` exporting
`heldout`. `index.js` may also export `settings` for the whole suite (difficulty, whether dying ends a
run, a title): see `lib/suite.js`. A course can also be a file of its own in the suite, with the course as its
default export and the file's name as its name; a suite of only such files keeps its settings in `suite.js`
in its folder. What courses share for building (kits, rooms, clutter, enemies) is in `lib/parts.js`. The fields of a course are described at the top of
`courses/pathfinder/index.js`, and the ones fights add at the top of `courses/combat/index.js`. A new kind of goal
needs three things in `lib/job.js`: when it is reached, what command pursues it, and how it is scored.
