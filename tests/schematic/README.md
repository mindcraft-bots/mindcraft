# Schematic tests

The nine current schematic suites cover these areas:

| Suite | Purpose |
| --- | --- |
| `nbt-and-formats.test.mjs` | NBT wire and tree handling, schematic formats, and validated readers. |
| `catalog-and-registry.test.mjs` | Configuration, catalog discovery and selection, and registry adaptation. |
| `transforms-and-symmetry.test.mjs` | State and coordinate transforms and symmetry diagnostics. |
| `planner-and-search.test.mjs` | Candidate generation, placement planning, search, and raise planning. |
| `site-validation-and-grading.test.mjs` | Site validation, snapshots, capabilities, site evaluation, and grading. |
| `executor-and-scaffolding.test.mjs` | Execution, reach movement, scaffolding, and temporary blocks. |
| `live-sandbox-safety.test.mjs` | Sandbox bounds, authorized identities and commands, bounded cleanup, and failure-safe helper behavior. |
| `recovery-and-memory.test.mjs` | Continuation and operation memory. |
| `commands-and-grammar.test.mjs` | Command parsing and dispatch, documentation, and suite inventory. |

## Run

```sh
npm test
npm run test:schematic
npm run test:ownership
make test-schematic
```

`npm test` runs the unit tests and all nine schematic suites. `npm run test:schematic` runs all nine suites; `npm run test:ownership` runs ownership-related cases from recovery and commands plus the standalone [`tests/ownership.test.mjs`](../ownership.test.mjs). The Make target delegates to `npm run test:schematic`. These suites use offline fixtures and test doubles. Passing them does not verify live Minecraft-world behavior, including server integration, physics, placement, reachability, or multiplayer behavior.

## Live sandbox calibration

[`live-sandbox-calibration.mjs`](live-sandbox-calibration.mjs) runs a bounded live-world calibration and can change blocks. Run it only after the offline gates pass and the required fixture and runtime configuration are available. The Minecraft service must accept the disposable `ProbeBuilder` identity, whose own-entity permission status is checked read-only over the protocol: status 24 verifies permission level 0; statuses 25 through 28 reject the identity. Unrelated entity IDs and other statuses are ignored; a missing status fails closed on timeout and the listeners are removed. This check adds no RCON commands: RCON remains limited to ProbeBuilder's creative gamemode, teleport, and bounded air fills.

All planned edits and cleanup stay within the inclusive sandbox bounds x from -114 through -14, y from 156 through 256, and z from 40 through 140. The tree-top anchor at (-64, 155, 90), terrain below y=156, and all other world regions remain outside the permitted edit area. The run uses the pack1/02_bee_hot_air_balloon fixture with east orientation and elevation 0; it does not construct a scaffold tower.

Run from the repository root:

```sh
node tests/schematic/live-sandbox-calibration.mjs --live
```

The runner establishes a `finally` cleanup path before its first world mutation. On success or failure, it stops and quiesces construction before attempting every bounded airspace cleanup fill, then closes its connections. This guarantees cleanup attempts, not successful world restoration if the server is unavailable; cleanup errors are preserved in the outcome. Secret-free run evidence is written to [`tmp/live-sandbox-calibration-result.json`](../../tmp/live-sandbox-calibration-result.json), without credential values.
