# Schematic tests

The four canonical suites cover these areas:

| Suite | Purpose |
| --- | --- |
| `core-formats.test.mjs` | Configuration, catalogs, registries, NBT, schematic formats, and transforms. |
| `planner-and-site.test.mjs` | Candidate generation, placement planning, and site evaluation. |
| `executor-and-recovery.test.mjs` | Execution, operation memory, recovery, and continuation. |
| `commands.test.mjs` | Command parsing and dispatch, documentation, and suite inventory. |

## Run

```sh
npm test
npm run test:schematic
npm run test:ownership
```

These suites use offline fixtures and test doubles. Passing them does not verify live Minecraft-world behavior, including server integration, physics, placement, reachability, or multiplayer behavior.
