# Combat suite

Courses that put an agent in an arena with enemies. How to run it, and how solutions work, is in
[../README.md](../README.md):

```
node tests/challenges/courses/run.js --suite combat --solutions base,my_idea --repeats 4
```

Mobs can't be seeded, so one run says little. Use more repeats than the pathfinder suite needs.

## What we are optimizing, in order

1. Don't die. Dying ends the run as failed.
2. Kill every enemy.
3. Take little damage.

The score per run follows that order: at most 15 for an agent that died (by its share of the kills), 30 to 50 for
one that lived but left enemies standing, 60 to 100 for one that did it all (by damage taken, and a little by
time). See `scoreFight` in `../lib/job.js`.

## Courses

| course | what it is |
| --- | --- |
| `monster_fight` | Iron armor on, a sword, a shield, food and blocks, against twelve monsters, one of them a skeleton nine blocks from the start, spread over a 45 by 45 field of walled yards, rock mounds with caves, a pond, lava pools and loose cover, with a waterfall running off one mound and a lava fall off the other. The agent starts at one edge. Zombies and husks come for it from across the field, a skeleton holds the top of a mound, and a spider waits in each cave. The runner walks the agent toward the nearest enemy when none is close, then asks for that kind with `attack`. |
| `survival` | No weapon, three bread and sixteen blocks against eleven monsters for two minutes, on the same kind of field, lava and running water included, with a walled camp, a hut with a door and a cave. The agent starts in the camp, in sight of a spider in a dark den at the camp's gap, so it has to move at once. Three monsters come for it from the far side, and the rest only notice it close up. No command is given at all: `self_preservation`, `cowardice` and `self_defense` are on, and the test is how they act together. Alive at the end is a pass. |
| `archer_fight` | A bow, 64 arrows, a shield and a helmet against three skeletons on fenced platforms of their own across gaps over lava, moving as skeletons do. Nothing reaches them but an arrow, and no command is given: only the modes act, so this is whether an agent defends itself against archers. |
| `survival_hard` | No weapon, two bread and six dirt for two and a half minutes, starting in the middle of the field with thirteen monsters in a ring round it, three of them skeletons. The field is lava pools, a lava fall, a waterfall, a pond and a trench, with one wall for cover. Modes only, as `survival`. |
| `monster_fight_hard` | Fifteen monsters on nine platforms seven blocks up, joined by walkways with no rail: six skeletons, four zombies, two husks, two spiders and a creeper. A sword, a bow, a shield, iron armor, food and dirt. Two ladders and a stair lead back up to the middle platform after a fall. |
| `skeleton_gauntlet` | Seven skeletons and nothing to build with. Two come from the far end of a long fenced platform, 24 blocks off; five stand on fenced platforms across gaps that only an arrow crosses. The attack command is given from 40 blocks, so the agent has to deal with archers at long range. |
| `duel` | One agent against another in the colosseum, each from its own solution, starting at opposite sides with the same kit: iron armor on, a sword, a shield, food and blocks. Every two solutions in the run meet. With one solution, two of its agents fight each other. |
| `battle_royale` | Every solution in the run puts agents into the colosseum, at least six in all and eight at most, each for itself. The last one alive wins. |

## How the suite runs

- Normal difficulty. Creepers break blocks, as in play: a shelter of dirt is blown open. (Until 2026-11-24 they
  did not, and results on `survival_hard` and `monster_fight_hard` from before then are not comparable.)
- Arenas are open to the sky at noon so they can be watched. The kinds of monster that burn wear a button on their heads.
- Spiders are only hostile in the dark, so they are put in the chambers of the caves, which are deep enough to be
  dark at noon. One that follows an agent out loses interest after a few seconds in daylight.
- An enemy summoned with `HUNTER` sees the agent from anywhere in the arena, one with `LURKER` from 14 blocks.
- Enemies are summoned unable to move and let go the moment the run begins. The runner counts them by their tag
  (`ch_target`), so use `mob()` from `lib/parts.js` for every enemy. It also gives each kind what it fights with:
  a mob summoned with data of its own gets none of its usual gear, so a skeleton would have no bow.
- A kit entry with a slot, like `['iron_helmet', 1, 'armor.head']`, is worn.

## Agents against agents

`duel` and `battle_royale` are run by several agents together (`../lib/match.js`). They happen in the colosseum:
a round floor of sand with a wall and stands, four clusters of pillars, water running out along a cross of
channels from a spring in the middle, lava pits on one diagonal, cactus on magma on the other, and campfires.
It is the same on every side, and who starts where moves round with each repeat.

- The runner stands in for the model as it does elsewhere: an agent with nothing to do is walked toward its nearest
  living opponent, and told to `attack` it by name once it is within 14 blocks. A solution from before commands took
  targets is sent the commands it knows (`lib/solution.js`).
- An agent that dies is out, and is taken from the arena. The match ends when one side is left, or at the timeout.
- Every agent gets a row of its own: its place, the damage it dealt and took, how long it lasted. The summary lists
  each match with its winner.
- Scored in the same order as the other fights: at most 15 for an agent that died (more for lasting longer and
  dealing more than it took), 30 to 50 for one still alive when time ran out, 60 to 100 for the winner.
- One match says little. Use many repeats, and read the wins, not one fight.
