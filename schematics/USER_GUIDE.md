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

The shared command registry exposes these four schematic commands:

| Command | Purpose |
| --- | --- |
| `!listSchematics` | List safely discovered versioned content and its pack, name, release, format, and dimensions. This is read-only. |
| `!previewSchematicMaterials` | Show a read-only material preview for one exact pack and schematic, interpreted against the connected bot's registry. |
| `!buildSchematic` | Plan and execute one selected schematic using a placement policy, optional cardinal orientation, and optional target coordinates or bounded search. |
| `!continueSchematic` | Explicitly request a fresh validation and continuation of the latest remembered operation. |

For a player command, list content with `!listSchematics`. Preview a named entry with the legacy command form `!previewSchematicMaterials("pack", "schematic")`; an optional third argument selects the exact `sponge` or `mcedit` format when needed. For model-issued commands, use the normal command block with a JSON `name` and named `params`, for example:

```command
{"name":"previewSchematicMaterials","params":{"pack":"demo","name":"house"}}
```

Build requests use the core chat grammar. The selector must identify one exact pack and either a schematic name or a numeric filename prefix:

```text
!buildSchematic demo house
!buildSchematic demo prefix=02 mode=delicate orientation=east
!buildSchematic demo house clearing search at 120 64 -30
```

The first example uses the bot's current position and the configured default policy. The second selects a numeric prefix in the `demo` pack and applies an explicit policy and orientation. The third asks for bounded horizontal search around the supplied coordinates. Coordinates are all-or-none (`x`, `y`, and `z`); supported orientations are `north`, `east`, `south`, and `west`. A prefix may also be expressed in addressed chat as `BotName, build #02 from demo`. Named command invocations may supply the same supported build fields, including `pack`, exactly one of `name` or `prefix`, `mode`, `orientation`, `x`/`y`/`z`, `search`, and the search parameters.

Search is a modifier of the selected placement policy, not a separate policy. The catalogue never silently substitutes a different pack or schematic. If a selection is absent or ambiguous, inspect the listed variants and make the selection exact; where variants differ only by format, provide `format` as a named command parameter.

## CLI-style Usage & Keyword Grammar Reference

Notation: `<required>` is required, `[optional]` is optional, and `a|b` means choose one. These are exact core-runtime forms; chat wording that is not listed as accepted below is rejected rather than guessed.

```text
!listSchematics
!previewSchematicMaterials <pack> <name> [<sponge|mcedit>]
!buildSchematic <pack>/<name> [<delicate|raise|clearing>] [facing|rotated <north|east|south|west>] [nearby|search] [at [x=]<x> [y=]<y> [z=]<z>]
!buildSchematic <pack> prefix=<prefix> [<delicate|raise|clearing>] [orientation=<north|east|south|west>] [search=true] [x=<x> y=<y> z=<z>]
!continueSchematic
<bot>, build <pack>/<name> [<delicate|raise|clearing>] [facing|rotated <north|east|south|west>] [nearby|search] [at [x=]<x> [y=]<y> [z=]<z>]
<bot>, build [#]<prefix> <of|from> <pack> [<delicate|raise|clearing>] [facing|rotated <north|east|south|west>] [nearby|search] [at [x=]<x> [y=]<y> [z=]<z>]
<bot>, continue building
```

The addressed-chat parser also accepts `build <pack> <name>`; prefix selectors require a numeric prefix and an `of` or `from` pack phrase. `at` coordinates must be all positional or all labeled, in `x`, `y`, `z` order. `facing` and `rotated` take one cardinal direction; a bare cardinal direction is also accepted. The only placement modes are `delicate`, `raise`, and `clearing`; `nearby` and `search` request bounded search.

Token boundaries are strict: `build` is the accepted build verb (not `construct`, `place`, or `make`); `facing`/`rotated` do not accept `to the`; `find a flat spot`, `clear grass`, `exact`, and `with a foundation` are not aliases. The list and preview actions use the explicit bang commands above, not the phrases `list schematics` or `preview materials`. Of the listed conversational filler, only `please` is ignored (as are the parser's grammatical `the` and `schematic` tokens); `could you please`, `a cozy cottage`, `a small house`, and `around here` are not ignored filler. Any other unknown or trailing word fails closed.

## Placement policies and safety

The only placement policies are:

- **`delicate`** (default): plans at the requested origin or bounded searched candidates without authorizing removal of nonreplaceable existing blocks.
- **`raise`**: plans a bounded upward placement and checks active dimension bounds, a safe support path, entity clearance, and bot support before edits.
- **`clearing`**: may remove only reviewed vegetation states. It never grants general block-removal permission.

All policies use read-only, bounded planning and validate the world again immediately before each edit. Containers and block entities, liquids, portals, hazards, unsafe support, stale observations, and unsupported states remain protected. A changed world, interruption, failed check, or lost operation ownership stops further edits. Placement orientation preserves supported directional state mappings and the complete declared schematic volume; unsupported transforms are rejected rather than approximated.

When a clearing build encounters allowlisted vegetation, the bot asks the requesting player by private message whether to clear only those reviewed plants. Reply `yes` or `no` within 30 seconds. Declining, timing out, interruption, or a world-state change stops or refuses the operation. Approval is specific to that operation and current site; it is never saved for later or applied to other blocks. Exact block state is checked again after approval and immediately before removal.

## Configuration

The optional settings in [`settings.js`](../settings.js) are limited to the compiled-content root, the default placement policy, and these six search controls. When unset, built-in defaults apply.

| Setting | Meaning | Accepted values |
| --- | --- | --- |
| `schematic_search_radius` | Maximum horizontal candidate radius | Integer 0–16; default 4 |
| `schematic_search_threshold` | Maximum candidate mismatch count | Integer 1–4097; default 9 |
| `schematic_search_strategy` | Candidate sampling strategy | `all`, `stepped`, or `bisect`; default `stepped` |
| `schematic_search_step` | Spacing for stepped sampling | Integer 1–16; default 2 |
| `schematic_search_policy` | Which eligible candidate to select | `first_valid` or `exhaustive`; default `first_valid` |
| `schematic_search_bisect_depth` | Sampling depth for bisection | Integer 0–3; default 2 |

`schematic_placement_mode` accepts `delicate`, `raise`, or `clearing` and defaults to `delicate`. Search controls affect candidate generation and selection only; they do not change the safety policy. Unknown schematic settings and unsupported command parameters are rejected.

## Continuation and recovery limits

If an operation is interrupted or cannot complete, it is not replayed automatically. Use `!continueSchematic` to ask the bot to analyze its latest remembered operation. The runtime rechecks ownership, content identity, world and dimension context, and remaining work; it refuses when required context is missing or has changed. Continuation is explicit, not a guarantee that every interrupted build can resume.

The bot asks the requesting player for fresh confirmation before continuing. If the remaining work would require clearing reviewed vegetation, a separate fresh clearing approval is required as well. Earlier approval is never reused. There is no promise that remembered progress survives a process restart.

## Verification scope

The task 3.3 gate runs `npm run test:schematic`, `npm run test:ownership`, and scoped ESLint over the adapted runtime and schematic files. These checks cover parsing, validation, planning, ownership, and controlled execution logic, but they do not connect to a live Minecraft world or prove behavior on a particular server. Verify the active server version and content in a controlled world before relying on a build.

The existing `npm test` script is unchanged, but its previously observed failures are a verification limitation because the implicated unit/session files and runtime modules are outside this schematic inventory. The default-DNS diagnostic was stopped at an 18-second timeout; an isolated session run passed six tests and then repeatedly failed to connect to localhost (`ECONNREFUSED 127.0.0.1:8141`). An IPv4-first unit-suite diagnostic reached 88/89 tests and failed [`actions.test.js`](../tests/unit/actions.test.js) at line 132 (`6 !== 2`); the earlier diagnosis associated generated-code lint retries with out-of-inventory [`coder.js`](../src/agent/coder.js) and [`lintTemplate.js`](../bots/lintTemplate.js). These are recorded results, not checks rerun for task 3.3; `npm test` is deliberately excluded from its approved gate.
