# Pathfinder suite

Courses that agents get stuck on, to improve how they get around in survival: towering, tunneling, jumping, doors,
ladders, water, lava, odd blocks, crowds, thin footing, falling blocks, caves, and all of it mixed. Agents are given
`goToCoordinates`, and `collectBlocks` on the collect courses.

How to run it, and how solutions work, is in [../README.md](../README.md).

## What we are optimizing, in order

1. Reach the goal position, or get the goal item.
2. Don't die, don't take damage.
3. Don't get stuck.
4. Be quick.
5. Keep the change small and contained: in the pathfinder, the navigation skills and the modes. Not new
   systems spread through the codebase. Courses with protected blocks (houses, farms) also want them left intact.

The score per run (0 to 100) follows that order. See `scoreRun` in `../lib/job.js`.

## Held-out courses

`courses/heldout.js` has a second, smaller set of courses that solutions are **not** developed against. They
check that a gain on the main courses is a real improvement and not a fit to those particular courses.

- Working on a solution: don't read that file, don't run those courses, don't look at their results.
- Judging solutions: `run.js --set heldout` runs only them, `--set all` runs both sets.

A solution that gains on the main courses and loses on the held-out ones has been overfitted.

## Courses

All in `courses/index.js`, each a few lines against a `Builder` (`../lib/world.js`). The header of that file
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
| water | water_cross, water_dive, water_maze, swim_long (42 of swimming, 14 of it under a roof, for pace), waterfall_gauntlet (winding one-wide flooded tunnels: stairways with and against the stream, waterfall shafts up and down, a submerged stretch, and dead ends that the current runs down) |
| lava | lava_field, lava_flow |
| odd blocks | weird_blocks, hazard_blocks |
| entities | crowd, monsters |
| falling blocks, caves | gravel_tunnel, cave, cave_dead_ends |
| collecting | collect_logs, collect_ore, collect_obsidian (beside lava and water), collect_sand, collect_dam, collect_dam_bare (water let out counts as flooding), collect_seabed (ore under water, shallow to deep), collect_pools (ore round still water on three levels of cave, most of it in veins at the top of dead-end stairways that flood as they are mined: all water let out counts as flooding) |
| long sessions | mine_session, mine_waterfall (ore up a dry shaft, each one holding water back: behind it, over it, beside it, under it, or as the rim of a pond), mine_flooded (all twelve ore in a cave that water already runs through: a cascade down ten ledges with lava out of its ceiling, a room with a spring and a lava fall, and a flooded tunnel to a dead end) (20 ore from a large block of mixed rock with caves, water and lava, up to 12 minutes) |
| mixed | farm_house, mine, ruins, gauntlet |

Raised courses (parkour, thin, scraps_run) have lava over the floor under them (`lavaFloor` in `courses/index.js`).
Without it, an agent that finds no way along a course walks along the floor to the spot under the goal, and its
closest approach looks like progress. Do the same for any new course whose way is above a floor.

## Working on this as an agent

A good loop: run `base` to see what fails, read the trace and the log of a failing run, form one idea, fork,
change, run only the affected courses with `--repeats 3`, then run everything to check nothing else broke.
Several ideas can be tried at once by forking several solutions and passing them all to one `run.js`.
