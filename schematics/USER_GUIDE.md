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
| `!findSchematicSite` | Preview a feasible site with the shared build planner. Read-only: no block edits, inventory reservation or consumption, journal writes, or cleanup; survival feasibility may read current inventory. |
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
!buildSchematic demo house elevation=4
!findSchematicSite demo house lift=4 at 120 64 -30
```

The first example uses the bot's current position and configured default policy. The second selects a numeric prefix in the `demo` pack and applies an explicit policy and orientation. The third asks for bounded horizontal search around the supplied coordinates. Coordinates are all-or-none (`x`, `y`, and `z`); supported orientations are `north`, `east`, `south`, and `west`. A prefix may also be expressed in addressed chat as `BotName, build #02 from demo`. Named command invocations accept the registered fields, including `pack`, exactly one of `name` or `prefix`, `mode`, `orientation`, `elevation` or its `lift` alias, `x`/`y`/`z`, and bounded search options. The finder accepts the same selection and planning fields as build but never performs the build.

Search is a modifier of the selected placement policy, not a separate policy. The catalogue never silently substitutes a different pack or schematic. If a selection is absent or ambiguous, inspect the listed variants and make the selection exact; where variants differ only by format, provide `format` as a named command parameter.

## CLI-style Usage & Keyword Grammar Reference

Notation: `<required>` is required, `[optional]` is optional, and `a|b` means choose one. Replace placeholders with values; do not type brackets. These are the exact core-runtime forms. Unsupported or trailing wording is rejected rather than guessed.

```text
!listSchematics
!previewSchematicMaterials("<pack>", "<name>")
!previewSchematicMaterials("<pack>", "<name>", "<sponge|mcedit>")
!buildSchematic <pack> <name> [mode=<delicate|raise|clearing>] [orientation=<direction>] [elevation=<0..128>|lift=<0..128>] [search=true|false] [x=<x> y=<y> z=<z>]
!buildSchematic <pack> prefix=<digits> [mode=<delicate|raise|clearing>] [orientation=<direction>] [elevation=<0..128>|lift=<0..128>] [search=true|false] [x=<x> y=<y> z=<z>]
!findSchematicSite <pack> <name> [mode=<delicate|raise|clearing>] [orientation=<direction>] [elevation=<0..128>|lift=<0..128>] [search=true|false] [x=<x> y=<y> z=<z>]
!findSchematicSite <pack> prefix=<digits> [mode=<delicate|raise|clearing>] [orientation=<direction>] [elevation=<0..128>|lift=<0..128>] [search=true|false] [x=<x> y=<y> z=<z>]
!continueSchematic
<bot>, build <pack>/<name> [<delicate|raise|clearing>] [facing|rotated <direction>] [nearby|search] [at <x> <y> <z>]
<bot>, build [#]<digits> <of|from> <pack> [<delicate|raise|clearing>] [facing|rotated <direction>] [nearby|search] [at <x> <y> <z>]
<bot>, where can you build <pack>/<name> [elevation phrase] [at <x> <y> <z>]
<bot>, find a spot for <pack>/<name> [elevation phrase] [at <x> <y> <z>]
<bot>, continue building
```

The addressed-chat parser also accepts `build <pack> <name>` and `build <pack> prefix=<digits>`. Prefix selectors in addressed chat use `[#]<digits> of <pack>` or `[#]<digits> from <pack>`. Coordinates may be three positional values after `at`, three labeled values in `x`, `y`, `z` order, or an all-three assignment group. A partial or mixed coordinate group is rejected. `facing` and `rotated` take one cardinal direction; a bare cardinal direction is also accepted. `nearby` and `search` request bounded search. Finder requests are addressed as `where can you build <pack>/<name>` or `find a spot for <pack>/<name>` and use the same options without granting build authority.

Conversational schematic requests have channel-specific addressing. In a private player whisper or the web chat, the bot name is optional; for example, `build demo/house` or `find a spot for demo/house` can be sent without a prefix. Public chat always requires the bot's name, such as `BotName, build demo/house`; an unprefixed public request is not treated as a schematic command, even when that player also uses whispers. Explicitly addressing another known bot does not address this bot. Bang commands and named commands keep their documented command syntax.

Supported placement policies in this runtime are `delicate`, `raise`, and `clearing`. The parser also accepts `please`, `the`, and `schematic` as filler in addressed build requests. List and preview use the explicit bang commands above, not the phrases `list schematics` or `preview materials`. Unknown or trailing words, malformed selectors, invalid values, and partial coordinate groups fail closed.

## Placement policies and safety

Each placement policy has a distinct safety boundary:

| Policy | Accepted token or phrase | Purpose |
| --- | --- | --- |
| `delicate` | `delicate` | Default. Does not authorize removal of nonreplaceable existing blocks. |
| `clearing` | `clearing` | May remove only reviewed vegetation after operation-specific confirmation. |
| `raise` | `raise` | Uses bounded upward placement with verified supports and entity clearance. |

All policies use bounded planning and validate the world again immediately before each edit. Containers and block entities, liquids, portals, hazards, unsafe support, stale observations, and unsupported states remain protected. A changed world, interruption, failed check, or lost operation ownership stops further edits. Placement orientation preserves supported directional state mappings and the complete declared schematic volume; unsupported transforms are rejected rather than approximated.

## Elevation, lift, and support modes

`elevation` is a non-negative integer vertical offset from the resolved base origin; it defaults to `0` and accepts at most `128`. `lift` is an alias. If both are supplied, they must be the same integer. Fractions, negative values, malformed numbers, conflicts, and values above `128` are rejected rather than rounded or clamped. The complete translated schematic grid (including declared air cells) and every temporary block must remain inside the active dimension's verified vertical bounds. The finder reports the effective origin and feasibility; a later build rechecks world, capability, shaft, and inventory state.

Addressed build and finder requests recognize these bounded, case-insensitive phrases, each followed by an integer `N`:

- English: `at height N`; `lift N`; `elevate N`; `elevation N`; `altitude N`; `N blocks high`; `N blocks above ground`; `in the air N`.
- Ukrainian: `на висоті N`; `підніми на N`; `підняти на N`; `висота N`; `на N блоків вгору`; `у повітрі на N`.

Conflicting or malformed phrases fail closed. These phrases set only numeric elevation; they cannot grant flight capability or change a placement policy. `raise` remains a separate existing policy: it searches upward for a supported base within its existing 32-block limit. Elevation offsets the base selected by the ordinary policy exactly once and does not expand that raise limit.

Support requirements depend on positively observed capability:

- Creative mode, active flight, observed zero gravity, or a trusted explicit mid-air capability bypasses terrain-support-only checks. No pillar is planned in these modes. Collision, ownership, material, world-boundary, placement, and post-edit protections still apply. A request cannot grant this capability by setting an option or including natural-language text.
- Missing or unknown capability evidence uses grounded-survival rules. At zero elevation, each occupied schematic component must have a six-directionally connected build path from a verified solid, non-liquid world anchor. Diagonal contact, liquid, air, or unknown snapshots are not anchors. All missing occupied cells must be reachable in connected placement order; disconnected unanchored components are rejected before edits. This does not bypass block-specific attachment constraints.
- At positive elevation without flight capability, the lowest eligible occupied contact needs a verified solid ground anchor directly below its unlifted position. The bot requires a clear, verified shaft from that anchor to the elevated contact, collision/protection-safe space, and enough disposable pillar blocks for the requested elevation. It checks the shaft and inventory again immediately before edits. A blocked or unknown shaft, missing anchor, unsafe height, or shortage prevents edits and reports the obstruction or required and available counts.

Pillar inventory is separate from schematic materials. Eligible disposable blocks must be known ordinary full solid blocks that are non-liquid, non-gravity, non-interactive, non-block-entity, and have no special placement behavior. Falling blocks (including sand and gravel), liquids, containers, torches and other special blocks, schematic-material reservations, and protected ownership reservations are ineligible. Unknown eligibility is rejected. The aggregate temporary-block limit, including any bounded access scaffolding, is `128`; safe access that would exceed it stops before the extra edit.

Temporary support is journaled before edits and confirmed after each placement. The pillar is placed bottom-to-top, then the connected schematic work is built from confirmed support. Completion, cancellation, interruption, and resume use the same cleanup path, removing only recorded temporary blocks top-to-bottom; the ground anchor and final schematic are never cleanup targets. If a temporary block is changed, replaced, belongs to another world/dimension, has ambiguous ownership after a crash, or its removal could damage a dependent final block, recovery preserves it and retains the cleanup obligation. The diagnostic identifies the unresolved location for manual review; the guide does not promise clean completion while unresolved obligations remain. Already-air entries are reconciled idempotently. Resume reconciles old temporary state before replanning and does not apply elevation twice.

## Reach, temporary access, and placement references

Every non-cheat placement and removal must be within 4.5 blocks of the bot's eyes, measured to the target block center. The runtime may approach using available authorized creative flight or a bounded safe grounded route; survival movement does not dig unreviewed terrain or place arbitrary route blocks. A successful move is not permission to edit: reach, world state, and safety checks are repeated immediately before each edit. If a safe route is unavailable or a fresh check fails, the operation stops without an out-of-reach edit or automatic switch to cheat behavior.

Where needed, temporary access scaffolding and creative placement anchors use eligible disposable inventory and the same operation journal and cleanup protections as elevated pillars. Their combined limit is 128 temporary blocks, including pillars, scaffolding, and anchors; inventory and the reviewed access area can impose tighter limits. The runtime does not extend the build footprint to improvise access. Temporary blocks are cleaned up top-to-bottom when safe and still owned; changed, unsafe, unreachable, or ambiguous blocks are preserved and reported for review.

Vanilla-compatible placement always needs a fresh, adjacent solid placement reference. Flight does not make air a valid reference. If a target has no adjacent solid face, a bounded ground-connected anchor chain may be used when safe, within the reviewed area, and within inventory and journal limits. If no safe chain is available—especially for a target floating in empty void—the bot refuses placement. Provide a ground-connected solid anchor or use cheat placement only where that behavior is already explicitly authorized; the bot will not silently enable it.

## Chat, web output, and consent

Schematic results and refusals are routed to web chat once, appear in History, and use the applicable existing in-game response route. Conversational requests in web chat use direct-message addressing rules. Web output does not make a request or approval safer by itself, and an `ADMIN` web source is not an in-game player to whisper.

When a clearing build encounters allowlisted vegetation, the bot asks for consent to remove only those reviewed plants. A player receives the prompt by private message and corresponding web output; an `ADMIN` request receives the prompt through web output without an in-game whisper. Reply with the exact prompted `yes <token>` or `no <token>` within 30 seconds on the same direct channel. A prompt is not approval: the reply must match the pending operation, requester, and channel. Declining, timing out, interruption, failed prompt delivery, or a world-state change stops or refuses the operation. Approval is specific to that operation and current site; it is never saved for later or applied to other blocks. Exact block state is checked again after approval and immediately before removal.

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

The offline runtime checks are `npm test`, `npm run test:schematic`, and `npm run test:ownership`. `npm test` runs the unit tests and all eight schematic suites; `npm run test:schematic` runs those eight suites directly, while `npm run test:ownership` runs the recovery, command, and standalone ownership checks. The [schematic test overview](../tests/schematic/README.md) describes the current suite areas, and the standalone ownership checks live in [`tests/ownership.test.mjs`](../tests/ownership.test.mjs). These deterministic checks cover parsing, validation, site validation and support, planning, ownership, and controlled execution; they do not connect to a live Minecraft world or prove behavior on a particular server. Verify the active server version and content in a controlled world before relying on a build.
