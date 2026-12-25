# Schematic tests

The six canonical suites cover these areas:

| Suite | Purpose |
| --- | --- |
| `nbt-and-formats.test.mjs` | NBT wire and tree handling, schematic formats, and validated readers. |
| `catalog-and-registry.test.mjs` | Configuration, catalog discovery and selection, and registry adaptation. |
| `transforms-and-symmetry.test.mjs` | State and coordinate transforms and symmetry diagnostics. |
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
