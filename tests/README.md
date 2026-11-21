# Tests

Three kinds, from quick to thorough. None needs a language model or an API key.

| what | where | needs | run with |
| --- | --- | --- | --- |
| Unit tests | `unit/` | nothing | `npm test` |
| In-world tests | `agent/` | a Minecraft world with cheats | `npm run test:agent` |
| Pathfinder challenge | `challenges/pathfinder/` | a Paper server with RCON | `npm run challenge` |

## Unit tests

Plain functions with no game: command parsing, the reachability walker, and so on. A second.

## In-world tests

Each test checks one small ability and should pass or fail the same way every time: a skill does what it says
(`placeBlock` places a block), a command reaches the agent, a bug that was fixed stays fixed. A bot named
`skill_tester` builds a platform in the air and the tests run on it, then a real agent process with a scripted
mock model runs the agent tests. See the top of `agent/run.js` for options. About five minutes.

Keep these minimal. A test that asks "can the bot get through this situation" is a challenge course, not a test.

## Pathfinder challenge

Courses that agents get stuck on, and a runner that scores copies of the agent framework on them: how often
they reach the goal, how much they get hurt, how long they stand stuck, how long they take. It measures how
good navigation is, where the tests above only say whether something works. It is how changes to the pathfinder
and navigation skills are developed and compared before they go into the main code. See
[challenges/pathfinder/README.md](challenges/pathfinder/README.md).
