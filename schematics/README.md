# Schematic runtime architecture

The runtime loads compiled schematic files from an external content directory; this repository includes neither compiled packs nor the compiler. The default directory is `schematics/packs`. `SCHEMATICS_DIR` overrides `schematics_dir` in [`settings.js`](../settings.js), which overrides that default; relative paths are rooted at the Mindcraft runtime directory. Content uses `<root>/<pack>/<schematic>/<java-release>.schem` (Sponge) or `.schematic` (MCEdit). Catalogue and format validation reject unsafe paths, ambiguous selectors, unknown release provenance, unmapped block states, and unsupported properties rather than guessing.

The schematic runtime is organized around clear boundaries:

- The catalogue and NBT/format readers resolve exact content and validate it against the active Java registry before planning.
- The planner uses bounded observations to evaluate the `delicate`, `clearing`, `raise`, `grading`, and `destructive` placement policies.
- The executor rechecks the world immediately before edits; clearing uses operation-scoped consent, and interrupted work is revalidated before explicit continuation.
- The request parser and registered command metadata expose the same supported commands and normalized action fields. Explicit parameters take precedence over settings, which take precedence over built-in defaults; invalid values are rejected.

For player syntax, placement policies, configuration, and safety, see the [user guide](USER_GUIDE.md). Core commands include `!listSchematics`, `!previewSchematicMaterials`, `!findSchematicSite`, `!buildSchematic`, and `!continueSchematic`.

## Runtime verification

Run `npm test` for unit and schematic coverage, `npm run test:schematic` for all eight schematic suites, and `npm run test:ownership` for ownership regressions. The current suites cover NBT and formats, catalog and registry, transforms and symmetry, planning and search, site validation and support, execution and scaffolding, recovery and memory, and commands and grammar; [`tests/schematic/README.md`](../tests/schematic/README.md) lists each suite and its purpose. These deterministic offline tests do not replace validation in a controlled live Minecraft world; server physics, plugins, and registry-specific behavior require separate environment testing.
