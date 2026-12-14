# World suite

Bots in a real survival world. Each starts on the surface with a kit and one thing to collect, and is measured
on how much it collects and how often it dies. There is no course, no layout and no number to reach.

The built courses in `pathfinder` and `combat` isolate one behaviour each. This suite is the measure of how a
bot does when everything happens at once. Why it exists, and what is still open, is in `PLAN.md`.

## Running it

```
node tests/challenges/world/run.js --solutions base --bots logs=5,coal=5
node tests/challenges/world/run.js --solutions base,my_idea --parallel 2   (every target, 5 bots each, both at once)
node tests/challenges/world/run.js --solutions my_idea --repeats 4 --parallel 4
node tests/challenges/world/run.js --solutions my_idea --minutes 5 --time midnight --difficulty normal
```

**The standard run**, for results that can be set beside each other: 40 bots in the `forest` world, 10 minutes,
hard, time `split`, each solution alone in the world:

```
node tests/challenges/world/run.js --solutions base,my_idea --bots logs=7,sand=7,coal=7,iron=7,diamonds=6,obsidian=6
```

About 13 minutes a solution. Close Minecraft and other servers first: 40 bots fill this machine's processor,
and a run on a busy machine collects less. One run is one sample: the same code run twice differs by a few
deaths and a good deal per bot, so use `--repeats 2` or more before calling one solution better than another.

- `--repeats N`: runs of each solution. The bots of every run are the same ones: same starts, same kits. Their
  results are counted together, and how far two runs of the same code land apart is the noise.
- `--parallel N`: how many worlds run at once. See "Several worlds at once".

- `--bots logs=10,sand=5`: how many bots collect what. Without it, every target in `targets.json`, `--per` of
  each (5).
- `--minutes` (10), `--difficulty` (hard), `--time` (`split`: noon for the first half, midnight for the second;
  or `noon`, or `midnight` for the whole run).
- `--world`: the world to run in, from `worlds.json`. The first one there by default. `--world nether` is
  the nether of the same seed: see "The nether world".
- Results go to `tests/challenges/results/<name>/`: `summary.md`, `results.json`, a trace file for every bot
  (its path, every command with what it reported, its count over time), and the agents' log.

**Solutions never share a world.** They would take each other's ore and change each other's terrain. Every run
of every solution gets a world to itself, put back as its template has it before the run begins. Many bots of
one solution in the world at once is the point.

A run needs the server this machine has under the name `world`, with the world's template in its `templates`
folder: "Servers" in [the challenges README](../README.md) makes both from a fresh clone. `--server-dir` gives
another server's folder for one run. The runner stops and starts the server by itself, so **anyone on it is
disconnected at every reset**, and anything built there since the template was saved is lost.

Rules for whoever works on solutions:

- Do not special-case a world, its seed, its start points or coordinates in it. Other seeds are kept unseen.
- The driver that gives the bots their commands is part of the harness and the same for every solution. Do not
  change it to suit a solution.
- A full run fills the machine. While others are running, run small ones only: a few bots for a few minutes
  (`--bots quartz=3 --minutes 3`).

## The nether world

```
node tests/challenges/world/run.js --world nether --solutions base,my_idea
node tests/challenges/world/run.js --world nether --solutions my_idea --bots quartz=2,gravel=2,debris=2 --minutes 3
```

`nether` is a world in the nether of the forest's seed, around a border between a soul sand valley and nether
wastes. Its bots collect **quartz**, **gravel** and **ancient debris** (`debris`, which needs the diamond pickaxe
its bots are given). A world's entry in `worlds.json` says what is different about it:

- `dimension`: `the_nether`. Every bot is put there, and its spawn point is set there, so a bot that dies comes
  back at its start in the nether.
- `targets`: what its bots collect when `--bots` is not given.
- `kit_extras`: what the world adds to the draw of a kit. In the nether three bots in ten wear golden boots,
  which keep piglins calm.
- There is no surface in the nether. A bot starts on the highest floor of a column that has three blocks of air
  over it, between y 33 (just over the lava sea) and y 100, not over lava, fire or magma and not on a pillar.
- Day and night mean nothing there. The report still names the half of the run a death fell in.

It is scored as every world is (see "The score"), against its own par: quartz 130, glowstone dust 100 and
debris 6 per bot in 10 minutes, set from the runs of `w3` and `w4` made with the inventory kept on death.

## Several worlds at once

`--parallel N` runs N worlds side by side, each with one run in it, until every run is done. Nothing has to be
set up for it:

- The first world is the server itself. The others are **copies the runner makes** the first time they are
  needed, in the server's `instances` folder (`instances/1`, `instances/2`, ...), about 260 MB each.
- A copy has the server's settings and its ports plus its number (a server on 25569 with RCON on 25579 has
  copy 1 on 25570 and 25580, and so on). It is made again by itself when the server's jar has changed.
  **Those ports must be free**: if another server of yours is on one of them, start the copies further up
  with `--instance 2`.
- Every copy takes its world from the server's one `templates` folder, so a template saved once is there for
  all of them.
- A copy is started for a run and stopped after it. The server itself is left running.

How many worlds and bots the machine takes at once is the limit, not the servers: see the load lines at the
end of every summary. `max_bots` in `config.json` is the most bots in one world; `--max-bots` goes over it, for
finding out what the machine takes.

## What a bot goes through

1. It is given its kit and put at its start, with its spawn point there.
2. It is asked to collect 16 of its target (`!collectBlocks`), and again as long as that brings some in.
3. When a request brings nothing in, it is sent to look (`!searchForBlock`, at its largest range, 511) and asked again.
4. After a round that brings nothing in it waits 5 seconds before the next. It stays in the world while it
   waits: its modes run and it can be attacked.
5. A death does not end its run. It comes back at its start with its things (`keepInventory`) and begins again.

The driver is the same for every solution and plays the part of a model. The bots have the survival profile's
own modes.

## Randomness

A bot's start and kit come from **the world's name, its target, and its number within that target**, and from
nothing else. `logs 3` is the same place and the same kit in every run of that world, whether the run has ten
log bots alone or sixty bots of every kind. What differs between such runs is the company.

- The start is a point on the surface of the world's start area (128 by 128 blocks round its centre), on dry
  ground, not in a ravine.
- The kit always has the tools the target needs, a few pickaxes for an ore, then a draw of weapon, shield, bow,
  armor, food, blocks and torches. Bots with no shield, no bow or no weapon are common on purpose.

## What is measured

All of it comes from the Minecraft server, not from the agent.

- **collected**: what the bot holds of its target at the end. Counts are kept apart by target and never added.
- **deaths**, each with its cause (the server's death message), place, depth, time into the run, day or night,
  and the command that was running.
- **idle** (seconds the driver waited), **still** (seconds without moving a block), damage taken, blocks
  travelled, lowest depth, requests that paid, searches, agent process restarts.
- The load on the machine and the server during the run.

## The score

Each target gets a score from 0 to 100, from that target's bots alone, and the solution's score is their mean,
weighted by each target's `weight` in `targets.json` (logs and sand 1, coal and iron 2, diamonds and obsidian 3).

- **Collecting, up to 60 points**: `per bot / (per bot + par)`. Nothing collected is 0, par is half, and more
  always counts for more, by less and less. Par is what a decent run collects per bot in 10 minutes. It is
  fixed for each world in `worlds.json` (`par`), so a run is scored by itself, with no reference run beside it.
- **Staying alive, up to 40 points**: `1 / (1 + deaths per bot)`. No deaths is all of it, one death a bot half.

The parts are added, so a target nobody collects still tells apart those who died for it and those who did
not, and a bot that hides and never dies gets at most 40.

**The range beside a score** holds nine in ten of the scores got by drawing the run's bots again, target by
target. It shows how much the score hangs on single bots. Where two solutions' ranges overlap, the run does not
tell them apart: run more (`--repeats`). The same code run twice in 20-bot worlds scored 51 and 47.

`node tests/challenges/world/report.js <run>` scores a finished run again from its stored results, with the
par and weights as they are now. Only runs of the same world, start area, length and bots compare.

## Adding a target

A target is an entry in `targets.json`:

```json
"copper": {
    "collect": ["copper_ore"],
    "search": ["copper_ore", "deepslate_copper_ore"],
    "item": "minecraft:raw_copper",
    "weight": 2,
    "tools": [["pickaxe", ["stone", "iron"], 1]]
}
```

- `collect`: block names for `!collectBlocks`, tried in order. An ore's deepslate kind comes with it.
- `search`: block names for `!searchForBlock`. The same as `collect` if left out.
- `item`: what is counted, an item or an item tag (`#minecraft:logs`).
- `tools`: `[tool, [materials drawn from], chance]`. A pickaxe comes as two or three.
- `weight`: how much harder it is than the easiest, for when there is a score.

To try a block without writing it down, name it: `--bots gravel=3` collects `gravel` and counts
`minecraft:gravel`, with no tools given.

## Adding a world

A world is a saved copy of a server's world, a **template**, kept in the server's `templates` folder, with an
entry in `worlds.json` (its seed, centre and start area).

```
node tests/challenges/world/template.js new --seed 12345         a fresh world on the server (no --seed: random)
   ... join the server, look round, change what you want ...
node tests/challenges/world/template.js save hills --center yourname      or --center=-120,340
node tests/challenges/world/run.js --world hills
```

- `new` throws the server's present world away. Templates are not touched.
- `save` makes the terrain 384 blocks to each side of the centre first (`--radius`), so that no run pays for
  making chunks, then copies the world. **What the world holds at that moment is in every run from then on.**
- `--center` is `x,z` or the name of a player standing there. With a negative number write `--center=-19,-93`.
- `--area` is the side of the square the bots start in (128).
- `template.js reset <name>` puts a template back by hand, and `template.js list` shows them.
- `template.js build <name>` makes the template of a world that is in `worlds.json` on a machine that does not
  have it: a new world from the entry's seed, its terrain made, then saved. Templates are big and not in git,
  so this is how a fresh clone gets `forest` and `nether`. It gives the same terrain on the same Minecraft
  version; anything that was built by hand in the original is not there.
- A world with no good start in its area (all water) fails at the start of a run, not during it.

To keep a world unseen for a held-out check, save it and do not run solutions in it while they are developed.
