# Pathfinder challenge

A set of small courses that agents get stuck on, and a runner that scores copies of the agent framework on them.
It exists to improve how agents get around in survival: towering, tunneling, jumping, doors, ladders, water,
lava, odd blocks, crowds, thin footing, falling blocks, caves, and all of it mixed.

No language model is involved. Agents run with the scripted mock model and are given commands directly
(`goToCoordinates`, and `collectBlocks` on the collect courses), so runs are free, fast and many can run at once. What is tested is
everything under the command: the pathfinder, its movement costs, the skills in `src/agent/library/skills.js`
and the modes in `src/agent/modes.js` such as `unstuck` and `self_preservation`.

## What we are optimizing, in order

1. Reach the goal position, or get the goal item.
2. Don't die, don't take damage.
3. Don't stand stuck.
4. Be quick.
5. Keep the change small and contained: in the pathfinder, the navigation skills and the modes. Not new
   systems spread through the codebase. Courses with protected blocks (houses, farms) also want them left intact.

The score per run (0 to 100) follows that order. See `scoreRun` in `lib/job.js`.

## Quick start

A Paper server must be running with RCON on. The defaults are the Paper test server: port 25566, RCON 25576,
password `testpass`. From the repository root:

```
node tests/challenges/pathfinder/run.js                                  # the repository's own code, all courses
node tests/challenges/pathfinder/fork.js my_idea                         # copy the framework to solutions/my_idea
node tests/challenges/pathfinder/run.js --solutions base,my_idea         # compare them
node tests/challenges/pathfinder/run.js --solutions my_idea --courses parkour,thin --repeats 3
node tests/challenges/pathfinder/run.js --solutions base,my_idea --tags water,lava
node tests/challenges/pathfinder/preview.js farm_house                   # print a course as text, no server needed
```

Options of `run.js`: `--solutions a,b` `--courses a,b` `--tags a,b` `--repeats 2` `--bots 40` `--agents 4` (per solution)
`--set main|heldout|all` `--port` `--rcon-port` `--rcon-password` `--at x,z` `--y 230` `--name results_folder` `--slot 0` `--goal x,y,z`.

`--goal` is for finding where a course stops an agent: it sends the agent to that point inside the course (in
the course's own coordinates) instead of the real goal. Try points just past each obstacle.

Several `run.js` can run at the same time on one server if each gets its own `--slot` (0, 1, 2, ...). The slot
keeps their cells, MindServer ports and agent names apart. Two runs with the same slot will wreck each other.

Results go to `results/<name>/`:

- `summary.md`: a table of solutions, a table of courses by solution, and a list of every failed run with how
  close it got and what its last command reported.
- `results.json`: one row per run. Besides success, time and score, each row has `start_distance`, `closest`
  and `end_distance` (blocks from the goal at the start, at its nearest and at the end), `items` of
  `items_wanted` on collect courses, `progress` (0 to 1), `deaths`, `damage`, `still` (seconds without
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

A solution is a folder in `solutions/` (not in git) holding a copy of the framework made by `fork.js`:

- `src/` is the agent code. Navigation lives mostly in `src/agent/library/skills.js` (`goToPosition`,
  `goToGoal`, `collectBlock`, ...), `src/agent/modes.js` and `src/utils/mcdata.js` (`initBot`).
- `node_modules/mineflayer-pathfinder`, `-collectblock` and `-pvp` are the solution's own copies, with the
  repository's patches already applied. Edit them freely. Everything else loads from the repository's `node_modules`.
- `SOLUTION.md` is where to write what the idea is and which files changed. It starts with the commit the repository was at.

`base` is the repository itself and needs no fork. `fork.js <name> --from <other>` copies another solution, so
the current best can be built on. Different solutions run side by side in the same world, each with its own
MindServer port, agents and cells.

Rules for solutions:

- Survival only. No commands, no cheats, no creative mode. The agent has only the course's kit.
- Don't special-case courses or coordinates. Courses are examples of the world, and held-out ones will be added.
- Don't change how the runner talks to agents: the `run-command` socket event and the commands' names and params.
- Never remove the auto-kill of actions that ignore an interrupt (`cleanKill`). Fix the action instead.

Solutions are kept as whole folders, on the machine they were made on, and never go into this repository: only
the one that wins does, as changes to the real code.

## Held-out courses

`courses/heldout.js` has a second, smaller set of courses that solutions are **not** developed against. They
check that a gain on the main courses is a real improvement and not a fit to those particular courses.

- Working on a solution: don't read that file, don't run those courses, don't look at their results.
- Judging solutions: `run.js --set heldout` runs only them, `--set all` runs both sets.

A solution that gains on the main courses and loses on the held-out ones has been overfitted.

## What a solution changes

```
node tests/challenges/pathfinder/diff.js my_idea                     # the files that differ, with lines added and removed
node tests/challenges/pathfinder/diff.js my_idea --patch > my.patch  # the whole difference as a patch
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
   That stands in for a model that keeps trying.
4. Reads the agent's position twice a second, and deaths and damage from scoreboards, all from the server.
5. The moment the run ends, reads the final numbers and makes the agent immune to harm, so a fire still burning
   or a mob still chasing doesn't count. An agent that reached its goal is left standing there for 4 seconds.

An agent with no runs left is taken back to its well and its cell is emptied, so idle agents are plainly done.

It sets these on the server while running: no mob spawning, fixed noon, clear weather, random ticks off, easy
difficulty, immediate respawn, and inventory kept on death. An agent that dies comes back at the start of its
course with its kit, so a death costs score and time, and the run goes on.

Raised courses (parkour, thin, scraps_run) have lava over the floor under them (`lavaFloor` in `courses/index.js`).
Without it, an agent that finds no way along a course walks along the floor to the spot under the goal, and its
closest approach looks like progress. Do the same for any new course whose way is above a floor.

Every course is sealed in a shell of barrier blocks built just outside its box, on all six sides. Barriers
can't be broken in survival and are invisible, so a course looks the same and can be watched from anywhere.
An agent can't leave its course, fall out of it, or get round an obstacle by going outside. Inside the box a course decides what can be dug: where a course wants to
force a route it uses barrier blocks itself, for walls, ceilings and where it matters the floor too (see `gauntlet`,
and the `room` helper in `courses/index.js`). Use them freely for that when writing courses, and never bedrock or
a visible wall that is only there to hold the agent in.

Things that make results noisy: 16 agents pathfinding at once share the CPU, and the pathfinder's search has
time limits, so heavy runs can differ a little. Use `--repeats` and compare means, not single runs.

## Courses

All in `courses/index.js`, each a few lines against a `Builder` (`lib/world.js`). The header of that file
describes the fields. `preview.js` prints one. To add a course, append to the list, keep everything inside
`size`, leave two blocks of air above the highest place an agent stands (the shell's roof sits right on top
of the box), and check it with `preview.js` and a run.

Each course tests one skill, not a plan. Go-to courses give the agent the tools and blocks it might need in
its kit, so nothing has to be gathered first. Jumping courses (parkour, thin) give no blocks on purpose.
Traversal courses should not be a straight line of like pieces: mix jumps, single blocks, turns, doorways, blocks
overhead, odd hitboxes and hazards, and check with a planner or a run that every step can be taken.
Collect courses are the other kind: there, gathering the blocks is the goal. Most courses carry seeded
clutter (rubble, plants, furniture, cobwebs, ores in the rock), the same every run.

| kind | courses |
| --- | --- |
| towering, tunneling | tower_up, tunnel_stone, tunnel_hand, tunnel_long (30 of mixed rock, for pace), dig_down, dig_down_lava, materials_wall |
| climbing with few blocks | climb (46 up by sixteen stages with 20 dirt), scraps_run (mixed small stacks) |
| jumping, thin footing, bridging | parkour, thin, bridge_lava (a long bridge round obstacles, over lava) |
| doors, ladders | doors, openables, ladders, door_gauntlet (doors, trapdoors, ladders and gates through two storeys) |
| water | water_cross, water_current, water_dive, water_maze, swim_long (42 of swimming, 14 of it under a roof, for pace), waterfall_gauntlet (winding one-wide flooded tunnels: stairways with and against the stream, waterfall shafts up and down, a submerged stretch, and dead ends that the current runs down) |
| lava | lava_field, lava_flow |
| odd blocks | weird_blocks, hazard_blocks |
| entities | crowd, monsters |
| falling blocks, caves | gravel_tunnel, cave, cave_dead_ends |
| collecting | collect_logs, collect_ore, collect_obsidian (beside lava and water), collect_sand, collect_dam, collect_dam_bare (water let out counts as flooding), collect_seabed (ore under water, shallow to deep), collect_pools (ore round still water on three levels of cave, most of it in veins at the top of dead-end stairways that flood as they are mined: all water let out counts as flooding) |
| long sessions | mine_session (20 ore from a large block of mixed rock with caves, water and lava, up to 12 minutes) |
| mixed | farm_house, mine, ruins, gauntlet |

## Working on this as an agent

A good loop: run `base` to see what fails, read the trace and the log of a failing run, form one idea, fork,
change, run only the affected courses with `--repeats 3`, then run everything to check nothing else broke.
Several ideas can be tried at once by forking several solutions and passing them all to one `run.js`.
