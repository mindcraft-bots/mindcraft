# Schematic content

Mindcraft's schematic runtime reads compiled schematic files from an external content directory. This repository includes no packs or compiler. The default directory is `schematics/packs`; set `SCHEMATICS_DIR` or `schematics_dir` in [`settings.js`](../settings.js) to use another location. The environment variable takes precedence over the setting, which takes precedence over the default. Relative paths are resolved from the Mindcraft runtime directory.

Organize content as `<content-root>/<pack>/<schematic>/<java-release>.schem` for Sponge files or `<content-root>/<pack>/<schematic>/<java-release>.schematic` for MCEdit files. The catalogue rejects unsafe paths and links and reports missing or ambiguous selections rather than guessing.

Only files that can be mapped exactly to the connected bot's active Java release and canonical block states can be previewed or built. Unknown release provenance, block states, or state properties are rejected; a format revision or generated identifier does not establish compatibility. See the [user guide](USER_GUIDE.md) for commands, placement policies, consent, continuation, and verification scope.

The runtime provides four commands: `!listSchematics`, `!previewSchematicMaterials`, `!buildSchematic`, and `!continueSchematic`. Builds use one of the three policies—`delicate`, `raise`, or `clearing`—with optional bounded search as a modifier.

**Verification limitation:** Prior `npm test` diagnostics failed in out-of-inventory unit/session checks: the default-DNS attempt timed out, and a separate session diagnostic reported localhost connection failures; an IPv4-first run reached 88/89 tests and failed an [`actions.test.js`](../tests/unit/actions.test.js) assertion (`6 !== 2`). These previously observed failures are not re-run for this task; the `npm test` script remains unchanged. The schematic and ownership suites plus scoped lint form the task gate; details are in the [user guide](USER_GUIDE.md#verification-scope).
