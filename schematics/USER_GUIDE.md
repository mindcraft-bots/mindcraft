# Schematic runtime user guide

This guide covers the core runtime for externally supplied compiled schematics. No compiled packs or content-generation tool are included.

## External content and compatibility

The content root is resolved in this order:

1. `SCHEMATICS_DIR` environment variable.
2. `schematics_dir` in [`settings.js`](../settings.js).
3. `<Mindcraft runtime>/schematics/packs`.

Relative paths are rooted at the runtime directory. Place each versioned file under `<root>/<pack>/<schematic>/<java-release>.schem` (Sponge) or `<root>/<pack>/<schematic>/<java-release>.schematic` (MCEdit). Keep the directory tree under your control: symlinks, non-canonical paths, and paths escaping the root are rejected.

Only Sponge and MCEdit content whose release provenance maps exactly to the connected bot's active Java release and whose block palette and properties map to that release's registry can be used. Format revision numbers, protocol identifiers, or generated version labels alone do not establish compatibility. Unknown releases, states, properties, or legacy mappings fail closed; the runtime does not guess or fall back to another release. Malformed or unsupported data is rejected before planning. Raw and inflated NBT are bounded to 32 MiB each.

## Commands

The runtime registers these player-facing commands:

| Command | Purpose |
| --- | --- |
| `!listSchematics` | List safely discovered versioned content and its pack, name, release, format, and dimensions. Read-only. |
| `!previewSchematicMaterials` | Show a material preview for one exact pack and schematic, interpreted against the connected bot's registry. Read-only. |
| `!buildSchematic` | Plan and execute one selected schematic with a placement policy, cardinal orientation, and optional bounded search. |
| `!continueSchematic` | Explicitly analyze and, if allowed, continue the latest remembered operation after fresh validation. |

List content with `!listSchematics`. Preview a named entry with the legacy player command form `!previewSchematicMaterials("pack", "schematic")`; when needed, add a third comma-separated quoted argument, as in `!previewSchematicMaterials("pack", "schematic", "sponge")` or `!previewSchematicMaterials("pack", "schematic", "mcedit")`. The legacy form requires parentheses and comma-separated arguments; whitespace-separated preview arguments are not accepted. Model-issued commands use the normal command block and named `params`, for example:

```command
{"name":"previewSchematicMaterials","params":{"pack":"demo","name":"house"}}
```

Build requests identify one exact pack and either a schematic name or a numeric filename prefix:

```text
!buildSchematic demo house
!buildSchematic demo prefix=02 mode=delicate orientation=east
!buildSchematic demo house clearing search at 120 64 -30
```

The first example uses the bot's current position and configured default policy. The second selects a numeric prefix in the `demo` pack and applies an explicit policy and orientation. The third asks for bounded horizontal search around the supplied coordinates. Coordinates are all-or-none (`x`, `y`, and `z`); supported orientations are `north`, `east`, `south`, and `west`. A prefix may also be expressed in addressed chat as `BotName, build #02 from demo`. Named command invocations accept the registered fields, including `pack`, exactly one of `name` or `prefix`, `mode`, `orientation`, `x`/`y`/`z`, and bounded search options.

Search is a modifier of the selected placement policy, not a separate policy. The catalogue never silently substitutes a different pack or schematic. If a selection is absent or ambiguous, inspect the listed variants and make the selection exact; where variants differ only by format, provide `format` as a named command parameter.

## CLI-style Usage & Keyword Grammar Reference

Notation: `<required>` is required, `[optional]` is optional, and `a|b` means choose one. Replace placeholders with values; do not type brackets. These are the exact core-runtime forms. Unsupported or trailing wording is rejected rather than guessed.

```text
!listSchematics
!previewSchematicMaterials("<pack>", "<name>")
!previewSchematicMaterials("<pack>", "<name>", "<sponge|mcedit>")
!buildSchematic <pack> <name> [mode=<delicate|raise|clearing>] [orientation=<direction>] [search=true|false] [x=<x> y=<y> z=<z>]
!buildSchematic <pack> prefix=<digits> [mode=<delicate|raise|clearing>] [orientation=<direction>] [search=true|false] [x=<x> y=<y> z=<z>]
!continueSchematic
<bot>, build <pack>/<name> [<delicate|raise|clearing>] [facing|rotated <direction>] [nearby|search] [at <x> <y> <z>]
<bot>, build [#]<digits> <of|from> <pack> [<delicate|raise|clearing>] [facing|rotated <direction>] [nearby|search] [at <x> <y> <z>]
<bot>, continue building
```

The addressed-chat parser also accepts `build <pack> <name>` and `build <pack> prefix=<digits>`. Prefix selectors in addressed chat use `[#]<digits> of <pack>` or `[#]<digits> from <pack>`. Coordinates may be three positional values after `at`, three labeled values in `x`, `y`, `z` order, or an all-three assignment group. A partial or mixed coordinate group is rejected. `facing` and `rotated` take one cardinal direction; a bare cardinal direction is also accepted. `nearby` and `search` request bounded search.

Supported placement policies in this runtime are `delicate`, `raise`, and `clearing`. The parser also accepts `please`, `the`, and `schematic` as filler in addressed build requests. List and preview use the explicit bang commands above, not the phrases `list schematics` or `preview materials`. Unknown or trailing words, malformed selectors, invalid values, and partial coordinate groups fail closed.

## Placement policies and safety

Each placement policy has a distinct safety boundary:

| Policy | Accepted token or phrase | Purpose |
| --- | --- | --- |
| `delicate` | `delicate` | Default. Does not authorize removal of nonreplaceable existing blocks. |
| `clearing` | `clearing` | May remove only reviewed vegetation after operation-specific confirmation. |
| `raise` | `raise` | Uses bounded upward placement with verified supports and entity clearance. |

All policies use bounded planning and validate the world again immediately before each edit. Containers and block entities, liquids, portals, hazards, unsafe support, stale observations, and unsupported states remain protected. A changed world, interruption, failed check, or lost operation ownership stops further edits. Placement orientation preserves supported directional state mappings and the complete declared schematic volume; unsupported transforms are rejected rather than approximated.

When a clearing build encounters allowlisted vegetation, the bot asks the requesting player by private message whether to clear only those reviewed plants. Reply `yes` or `no` within 30 seconds. Declining, timing out, interruption, or a world-state change stops or refuses the operation. Approval is specific to that operation and current site; it is never saved for later or applied to other blocks. Exact block state is checked again after approval and immediately before removal.

## Configuration

Optional settings in [`settings.js`](../settings.js) resolve after explicit command parameters and before built-in defaults. Invalid configured values are rejected even when a command supplies an override; unknown schematic settings and unsupported command parameters fail closed.

| Setting | Built-in default | Accepted values |
| --- | --- | --- |
| `schematics_dir` | `schematics/packs` | External compiled-content directory |
| `schematic_placement_mode` | `delicate` | `delicate`, `clearing`, `raise` |
| `schematic_search_radius` | `4` | Integer 0–16 blocks |
| `schematic_search_threshold` | `9` | Integer 1–4097 |
| `schematic_search_strategy` | `stepped` | `all`, `stepped`, `bisect` |
| `schematic_search_step` | `2` | Integer 1–16 |
| `schematic_search_policy` | `first_valid` | `first_valid`, `exhaustive` |
| `schematic_search_bisect_depth` | `2` | Integer 0–3 |

`SCHEMATICS_DIR` takes precedence over `schematics_dir`, which takes precedence over the default content directory. Search controls affect candidate generation and selection only; they do not change the safety policy.

## Continuation and recovery limits

If an operation is interrupted or cannot complete, it is not replayed automatically. Use `!continueSchematic` to ask the bot to analyze its latest remembered operation. The runtime rechecks ownership, content identity, world and dimension context, and remaining work; it refuses when required context is missing or has changed. Continuation is explicit, not a guarantee that every interrupted build can resume.

The bot asks the requesting player for fresh confirmation before continuing. If the remaining work would require clearing reviewed vegetation, a separate fresh clearing approval is required as well. Earlier approval is never reused. There is no promise that remembered progress survives a process restart.

## Verification scope

The offline runtime checks are `npm test`, `npm run test:schematic`, and `npm run test:ownership`. They cover parsing, validation, planning, ownership, and controlled execution with deterministic tests; they do not connect to a live Minecraft world or prove behavior on a particular server. Verify the active server version and content in a controlled world before relying on a build.
