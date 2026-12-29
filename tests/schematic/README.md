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
