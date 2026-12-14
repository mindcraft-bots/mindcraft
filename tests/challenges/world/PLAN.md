# World suite: plan

Written 2026-11-24 from the human's proposal. **Built the same day**: the server, the template and reset, start
points, kits, the driver, measurement and the report (steps 1 to 6 below). How to use it is in `README.md`.
Not done: a score (step 9), and taking it into `evaluate.js`. This folder has no `courses/index.js`, so the
courses' `run.js` and `evaluate.js` do not see it; it has its own `run.js`.

Changed from the plan while building:
- Start points are not a stored list. They are worked out at the start of each run from the seed and checked in
  the world then, which gives the same points as long as the template is the same.
- Targets are entries in `targets.json` and worlds are entries in `worlds.json`, so either can be added without
  touching code. `template.js new` makes a fresh world from a seed.
- The bots have the survival profile's own modes (hunting, item collecting, torch placing on), not the courses'
  reduced set.
- Times `unstuck` fired is not measured: the agents of a run share one log, and it does not say whose mode ran.

## Why

The courses in `pathfinder` and `combat` are built scenes. They isolate one behaviour well, but solutions can be
fitted to them, and each new weakness found in play needs a new course. Two examples from the night of
2026-11-23: shelters that won two courses only because creepers could not break blocks there, and an approach
to skeletons that is suicidal without a shield or bow, which no course tested.

This suite tests in a real survival world instead. Bots start on the surface with a kit and one thing to
collect, and are measured on how much they collect and how often they die. There is no layout to learn, a new
seed is a free held-out test, and many bots in one world is the real use anyway.

The courses stay. A world run says that a bot died three times and got nine ore, not why; the courses are still
the quick way to isolate a behaviour and to check it has not been lost.

## What a run is

- A server holds a real world from a fixed seed, **restored from a saved template before every run**.
- N bots of **one solution** join. Each has one target and a kit, and starts at its own point on the surface.
- Each bot is told to collect as much of its target as it can. There is no number to reach.
- The run lasts a fixed time, 10 minutes by default.
- Survival mode, at a given difficulty. Creepers break blocks. `keepInventory` is on, and a bot that dies
  respawns and goes on. Deaths are counted and weigh heavily.
- Solutions are compared by running each in its own restored copy of the same world, one after another or on
  several servers at once. **Two solutions never share a world**: they would take each other's ore and change
  each other's terrain.

## Targets

| target | counted in the inventory as | kit must have |
| --- | --- | --- |
| logs | any log | (an axe helps, not needed) |
| sand | sand | (a shovel helps, not needed) |
| coal | coal | several pickaxes, wood or better |
| iron | raw iron | several pickaxes, stone or better |
| diamonds | diamond | several pickaxes, iron or better |
| obsidian | obsidian | several diamond pickaxes |

Counts are kept **separate for each target** and never summed as they are. The harder targets rate higher
(see Scoring). From a surface start, diamonds and obsidian will be nothing for most bots in 10 minutes; that
is accepted, and those two mostly measure the way down.

## Randomness

Everything random about a bot comes from three things: **the world seed, its target, and its number within
that target**. So wood bot 3 starts at the same point with the same kit in every run of that world, whether
the run has 10 wood bots alone or 10 wood and 10 sand.

- **Start point**: a point on the surface within a radius of the spot the human picks (200 blocks unless
  changed), on dry land, not in a tree or a hole. The points for a target are a fixed list made once from the
  seed and checked in the world, so a bad point is found before a run and not during one.
- **Kit**: always the tools the target needs (a few pickaxes for ores, not one), then a seeded draw from pools:
  a weapon or none, a shield or none, a bow and arrows or none, armor pieces, food, blocks. The kit never
  holds the target item. Bots without a shield or bow must be common, since that is common in play.
- Two runs with different sets of bots are close but not the same: the company a bot keeps differs, and
  other bots change the world around it. Compare like with like where it matters.

## Time of day

An option with three values: `noon` for the whole run, `midnight` for the whole run, or `split`, noon for the
first half and midnight for the second. `split` is the default. The daylight cycle is off, so the time is what
the option says.

## What drives the bot

No real model. The harness plays the model's part, as the mock model does in the other suites:

1. Ask for the target with `collectBlocks`.
2. If that finds nothing, `searchForBlock` at the largest range, then collect again.
3. After failures in a row, wait longer before each new try, up to a limit, so a bot with nothing in reach
   idles instead of spamming. An idle bot is left alive and in the world: its modes still run, it can still be
   attacked, and it still counts.
4. After a death, start again from 1.

The driver is part of the harness and the same for every solution. Solutions change skills, modes and
packages, as now.

## What is measured

For every bot:
- the amount of its target in its inventory at the end (the kit holds none, and `keepInventory` keeps it
  through deaths)
- deaths, and for each one: the cause (the server's death message), the place, the depth, the time into the
  run, whether it was day or night, and the action that was running
- time idle (driver waiting), time standing still inside an action, times `unstuck` fired
- damage taken, distance travelled, lowest depth reached
- commands issued, and how each ended (done, failed, interrupted, timed out)
- an agent process exit, if any

For the population, by target: mean and median collected, share of bots with none, deaths per bot, share of
bots that never died, causes of death by count, and time idle.

## Scoring

Open in its details, to settle once a first run shows what the numbers look like. The intent:

- Each target is scored on its own, against a reference for that target (the base repository's bots in the
  same world and the same slots), so that "twice the reference's logs" and "twice the reference's diamonds"
  mean the same.
- Harder targets weigh more in the total.
- Every death costs a large, fixed share of that bot's score. Minimising death is a high priority, above
  collecting a little more.

## The server

- A fourth test server beside the others: `minecraft_servers\world`, a Paper clone of `test2` without its
  world, port 25569, RCON 25579 (password as the other test servers). The human is op on it. **Created
  2026-11-24**: a normal world with structures, hard, `keepInventory` on, creepers break blocks, view
  distance 8 and simulation distance 6 (`test2` has 6 and 4; to be settled by the load test). First seed, a
  random one: `-1511037026948804252`.
- The human explores it and names the spot. That world, generated out past the start radius, is saved as the
  **template**.
- **Reset** = stop the server, replace the world folder with the template, start the server. Estimated at
  under a minute (a copy of a few hundred MB and a Paper start); to be measured.
- The template is pre-generated so that no run pays for making chunks. Making chunks while 40 bots spread out
  would lag the first minutes and distort the result.
- Several worlds can run at once, each its own server on its own port. They do not interfere. What limits it
  is the machine: memory per server, and above all the CPU the bots use. 40 bots in small cells already
  peaked at 100% CPU, and bots in open terrain load more chunks each.
- Other seeds are other templates. One or two are kept unseen as held-out worlds.

## How it fits the rest

The other suites are courses in cells, run by `run.js`. This one has no cells, no courses and no goal to
pass, so it gets its own runner, `world/run.js`, that reuses `lib/` for starting a solution's agents, RCON and
reports. `evaluate.js` can take its score in beside the others once the scoring is settled.

## Steps

1. Create the `world` server with a seed; the human picks the spot. (Next.)
2. Save the template: pre-generate around the spot, and write the reset (stop, restore, start). Measure it.
3. Start points: make the seeded list for each target, check each point in the world.
4. Kits: the pools and the seeded draw.
5. The driver: collect, search, back off, idle; restart after a death.
6. Measurement: inventory counts, deaths with cause and place, idle and stuck time.
7. **Load test** with 10, 20 and 40 bots of the base repository: CPU and server tick. This sets how many bots
   a run may have, alone and with other servers running.
8. **Noise test**: the same solution twice in the same world. How far apart two runs of the same code land
   decides how many bots and runs a comparison needs.
9. Scoring, from what 7 and 8 show.
10. A first comparison: the base repository, `final` and `m5c`.

## Open questions

- **Settled 2026-11-24, the spot**: x -19, z -93 on the first seed (a forest, with water, trees and cave
  systems near; the human's pick). **Start area**: 128 by 128 blocks centred on it, so x -83 to 45 and z -157
  to -29. Bots may leave it.
- **Settled 2026-11-24, the standard run**: 40 bots in the 128-block area (7 each on logs, sand, coal and iron,
  6 each on diamonds and obsidian), 10 minutes, hard, time `split`. A 256-block area was tried with 30 bots and
  dropped: it loaded the server more (32 ms a tick against 22) and moved every start.
- **Settled, obsidian**: no bucket. The human put water sources by the lava below the spot, so there is
  obsidian in the template at about y -24. No solution reaches it yet.
- **Settled, the wait**: 5 seconds after a round that brings nothing, always. A wait that grew to 60 seconds
  was tried first and only hid behaviour.
- A longer time limit for diamonds and obsidian, or 10 minutes for all. Diamonds turned out reachable in 10.
- More monsters on the surface: there are hundreds in the loaded world, nearly all in caves. A whole run at
  midnight (`--time midnight`) or a longer night half would bring more above ground.
- A second seed, saved and kept unseen.
- A score.
- Whether bots of one run should hear each other. With the mock driver they do not talk, so it does not
  matter until a real model drives them.
