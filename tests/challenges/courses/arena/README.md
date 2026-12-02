# Arena suite

Large chambers, each with a lineup of mobs drawn from a seed, and an agent that is given **no command**. Only
its modes act, `self_defense` among them. The measure is how many of the hostile mobs the agent itself killed,
and after that whether it lived. How solutions work is in [../README.md](../README.md).

```
node tests/challenges/courses/run.js --suite arena --solutions base,my_idea
node tests/challenges/courses/run.js --suite arena --solutions my_idea --courses dev_07 --repeats 40
node tests/challenges/courses/run.js --suite arena --solutions my_idea --seed other --lineups 40 --repeats 1
```

- `--seed word`: the lineups are made from this word. `dev` if not given.
- `--lineups N`: how many lineups of the seed, 20 if not given. Lineup 7 of a seed is the same arena whatever N is.
- `--courses dev_07 --repeats 40`: forty agents on one lineup. `--tags wastes,ranged`: only lineups with a tag.

A lineup is a course named `<seed>_<number>`. Everything about it comes from the seed word and its number: the
theme, the ground, which mobs and where, and the agent's kit. So every solution and every agent meets the same
arena. What the mobs then do is not seeded, so one run of one lineup says little.

**Develop on `dev`.** Any other seed word gives lineups nobody has seen. Do not run other seeds while working
on a solution, and do not fit a solution to a lineup: the lineups stand for mobs in general.

## What we are optimizing, in order

1. Kill the hostile mobs, and live. Neither alone is a good run.
   Only the agent's own kills count, by the server's count for the player. A creeper that
   blew itself up, a skeleton shot by another, a mob that walked into lava: none of these is a kill.
2. One life: dying ends the arena, and costs the 40 points for living.
3. Take little damage.

The score of a run is up to 60 for the share of the hostiles the agent killed, plus 35 for living and up to 5
for being unhurt (`scoreArena` in `../../lib/job.js`): the split the world suite makes between collecting and
staying alive. An agent that walls itself in and lives gets about 40. One that kills everything and then dies
gets 60. One that kills half and lives gets about 70, so living with some kills is worth more than dying with
all of them, and hiding is worth less than fighting well. A run passes when the agent killed every hostile and
lived.

## Themes and mobs

Every chamber is 45 by 45 and 19 high inside, with rock to climb or go round, walls with gaps, posts for cover
and pools level with the ground. Runs are at midnight on hard, and mobs break blocks.

| theme | ground | hostiles | standing by |
| --- | --- | --- | --- |
| `overworld` | grass and stone, a pond, at most one lava pool | zombie, husk, spider, cave spider, skeleton, stray, creeper, witch, pillager, vindicator, and phantoms over eight in ten | endermen |
| `wastes` | netherrack with soul sand, magma and gravel, lava pools, fires | wither skeleton, magma cube, blaze, ghast, hoglin, skeleton | zombified piglins |
| `bastion` | blackstone, lava pools | piglins with swords, piglins with crossbows, a piglin brute, magma cube, blaze, ghast | none |

- **The mobs standing by are neutral** (tag `neutral`). They are no enemy and killing them earns nothing: a
  zombified piglin that is struck brings every other one down on the agent, and an enderman that is looked at
  attacks. The run's row counts them as `neutral_kills`. A good `self_defense` leaves them alone.
- The agent never has gold on, so piglins are hostile. Piglins and hoglins are kept from turning into zombies,
  which they would do outside the nether.
- Piglins flee zombified piglins and hunt hoglins and wither skeletons, so the bastion has none of those.
- **Phantoms** (tag `phantom`, since 2 Dec 2026): eight in ten overworld lineups have one or two, circling thirteen
  blocks up and swooping at the agent. They are drawn apart from the rest of the lineup, so a lineup from before
  is the same but for its phantoms, and its kit always has a bow. Scores of overworld lineups from before 2 Dec
  do not compare. `--lineups 60 --tags phantom` gives about a dozen arenas with phantoms to work on.
- A ghast hangs ten blocks over the ground. Magma cubes are the middle size and split when killed: the halves
  are not counted.

## Kits

A kit is one of three strengths, and the lineup's size goes with it: a stone sword and leather or chain meets
8 to 12 points of mobs, an iron sword 13 to 17, a diamond sword and iron or diamond armor 19 to 23. A zombie is
2 points, a skeleton 3, a blaze 4, a ghast or a brute 6.

- Every kit has a sword and food. Six in ten have a shield, half have blocks.
- A lineup with a blaze or a ghast (tag `ranged`) always comes with a bow and arrows: a sword does not reach
  them. Four in ten of the others have a bow too.

## Not in the evaluation yet

`evaluate.js` does not score this suite (`evaluated: false` in its settings): it has no server of its own
there. It runs on any course server, by default the test server on port 25566.
