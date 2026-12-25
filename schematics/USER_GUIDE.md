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
| `!findSchematicSite` | Run bounded, read-only discovery and list up to five spaced site options. Read-only: no block edits or journal writes. |
| `!buildSchematic` | Plan and execute one selected schematic with a distinct preparation policy, orientation, origin, and optional bounded search. |
| `!continueSchematic` | Explicitly analyze and, if allowed, continue the latest remembered operation after fresh validation. |

List content with `!listSchematics`. Preview a named entry with the legacy player command form `!previewSchematicMaterials("pack", "schematic")`; for example, `!previewSchematicMaterials("pack1", "house")`. When needed, add a third comma-separated quoted argument, as in `!previewSchematicMaterials("pack", "schematic", "sponge")`, `!previewSchematicMaterials("pack1", "house", "sponge")`, or `!previewSchematicMaterials("pack", "schematic", "mcedit")`. The legacy form requires parentheses and comma-separated arguments; whitespace-separated preview arguments are not accepted. Model-issued commands use the normal command block and named `params`, for example:

```command
{"name":"previewSchematicMaterials","params":{"pack":"demo","name":"house"}}
```

Build and finder requests identify one exact pack and either one exact schematic name or a numeric filename prefix. Examples of complete player requests are listed in the grammar reference below. Search is a modifier, not a preparation policy; a finder result or remembered option never silently changes the selected schematic and never grants permission to edit. If a selection is absent or ambiguous, inspect the listed variants and make it exact; specify `format` when otherwise-identical variants require disambiguation.
Named command invocations accept the registered selector, policy, orientation, elevation, coordinate, and bounded-search fields. The finder accepts planning settings but never performs a build. A finder result or remembered option never grants permission to edit.

## CLI-style Usage & Keyword Grammar Reference

Notation: `<required>` is required, `[optional]` is optional, and `a|b` means choose one. A trailing `...` means repeat only members of the named, documented set; it is not permission to insert arbitrary words. Replace placeholders with values and do not type the brackets or ellipses.

```text
!listSchematics
!previewSchematicMaterials("<pack>", "<name>")
!previewSchematicMaterials("<pack>", "<name>", "<sponge|mcedit>")
!findSchematicSite <pack> <name> [<north|east|south|west>] [<finder-assignment>...]
!findSchematicSite <pack> prefix=<digits> [<north|east|south|west>] [<finder-assignment>...]
!buildSchematic <pack> <name> [<north|east|south|west>] [elevation=<0..128>|lift=<0..128>] [<build-assignment>...]
!buildSchematic <pack> prefix=<digits> [<north|east|south|west>] [elevation=<0..128>|lift=<0..128>] [<build-assignment>...]
!buildSchematic option=<N>
!continueSchematic
<bot>, find [<N> [spots|places]|a spot|a flat spot] [for] [schematic] <selector> [<modifier>...]
<bot>, check [for] [schematic] <selector> [<modifier>...]
<bot>, where can you build [schematic] <selector> [<modifier>...]
<bot>, build [schematic] <selector> [<modifier>...]
<bot>, build <selector> [<policy>] [facing|rotated <direction>] [nearby|search] [at <x> <y> <z>]
<bot>, build option [#]<N>
<bot>, use spot [#]<N>
<bot>, go with [#]<N>
<bot>, <continue the last schematic|continue building|resume the build|resume building|finish the schematic|finish schematic>
```

`<selector>` is `<pack>/<name>` or `[#]<digits> <of|from> <pack>`. Finder requests also accept an exact `<name> <of|from> <pack>`; an all-numeric selection is a prefix, not an exact name. The optional word `schematic` may precede a natural-language selector. Natural selectors require one unambiguous selection; a cozy cottage or small house phrase cannot supply a missing selector. Bang commands require a pack and name, or a pack and `prefix=<digits>`. Bang requests are full-message commands with no surrounding chat.

Conversational schematic requests have channel-specific addressing. In a private player whisper or the web chat, the bot name is optional; for example, `build demo/house` or `find a spot for demo/house` can be sent without a prefix. Public chat always requires the bot's name, such as `BotName, build demo/house`; an unprefixed public request is not treated as a schematic command, even when that player also uses whispers. Explicitly addressing another known bot does not address this bot. Bang commands and named commands keep their documented command syntax.

Supported placement policies in this runtime are `delicate`, `clearing`, `raise`, `grading`, and separately consented `destructive`. The parser also accepts the documented benign filler phrases only in their anchored positions. List and preview use the explicit bang commands above, not the phrases `list schematics` or `preview materials`. Unknown or trailing words, malformed selectors, invalid values, and partial coordinate groups fail closed.

Unknown or trailing words are rejected rather than stripped or guessed.

Natural-language verbs are exactly `find`, `check`, `where can you build`, `build`, `build option`, `use spot`, `go with`, and the continuation phrases shown above. `find` accepts a bare selector, `a spot`, `a flat spot`, or a count from 1 through 5 with optional `spots`/`places`; optional `for` may introduce the selector. `find a flat spot` enables horizontal search. `search` and `nearby` also enable bounded horizontal search; neither is a preparation policy. `find ... spots` is a grammar family with a required selector, not a literal ellipsis command. In direct player whispers and web chat, these natural forms may omit `<bot>,`; public chat continues to require an explicit bot address.

Direct player whispers and web chat accept these same natural commands without the bot prefix:

```text
find pack1/house
check pack1/house
where can you build pack1/house
build option 2
use spot 2
go with 2
```

Natural modifiers accept a bare cardinal direction or `facing <direction>`, `rotated <direction>`, or `to the <direction>`, where direction is `north`, `east`, `south`, or `west`. Coordinates are either `at <x> <y> <z>`, `at x=<x> y=<y> z=<z>`, or an all-three assignment group `x=<x> y=<y> z=<z>`; values must be finite, and axes cannot be mixed or omitted. Orientation and coordinates can each be supplied only once.

Preparation policies and their accepted natural-language synonyms are:

| Policy | Accepted token or phrase | Purpose |
| --- | --- | --- |
| `delicate` | `delicate`, `exact`, `don't dig`, `without clearing` | Place without removing existing nonreplaceable blocks. |
| `clearing` | `clearing`, `clear vegetation`, `clear plants`, `clear grass` | Remove reviewed vegetation only. |
| `raise` | `raise`, `with a foundation`, `above ground` | Build on a bounded, supported foundation. |
| `grading` | `grading`, `level the ground`, `flatten terrain`, `grade the slope` | Allow bounded cut/fill of verified natural terrain at a fixed origin. |
| `destructive` | `destructive`, `demolish and rebuild`, `tear down and build`, `replace existing` | Rebuild the full footprint after separate consent. |

Use at most one policy phrase. In finder requests a policy phrase sets the maximum discovery tier, not a build mode. `including demolition` is an additional finder-only synonym for the destructive maximum tier; it is not accepted as a build phrase and never authorizes demolition. The policy values for assignments are exactly `delicate`, `clearing`, `raise`, `grading`, and `destructive`.

Assignments use `key=value` with one `=` and one value. The finder accepts `options=1..5`, `maxTier=<policy>`, `minSpacing=2..32`, `search=true|false`, `radius=0..16`, `strategy=all|stepped|bisect`, `step=1..16`, `bisectDepth=0..3`, `orientation=<direction>`, `format=sponge|mcedit`, and the grading budget keys below. The build accepts `mode=<delicate|clearing|raise|grading|destructive>`, `search=true|false`, `radius=0..16`, `threshold=1..4097`, `strategy=all|stepped|bisect`, `step=1..16`, `selection=first_valid|exhaustive`, `bisectDepth=0..3`, `orientation=<direction>`, `format=sponge|mcedit`, the grading budget keys, and the all-or-none coordinate group. Natural finder/build requests also accept the corresponding bare phrases and coordinate/orientation forms. Bang commands accept a bare direction or these action-specific assignments; indexed bang selection accepts only the single `option=N` argument.

The exact indexed forms are one-based and limited to 1–5: `build option N`, `use spot N`, `go with N`, and `!buildSchematic option=N`. Selection takes no selector, coordinates, orientation, policy, search, or budget overrides. It refers only to the current session's remembered finder options.

Representative commands that are parsed and dispatched by the runtime:

```text
!previewSchematicMaterials("pack1", "house")
!previewSchematicMaterials("pack1", "house", "sponge")
Andy, find 3 spots for 04 of pack1 grade the slope to the north at 120 64 -30
Andy, find 3 spots for 02_bee_hot_air_balloon of pack1 facing east at height 12
Andy, find a spot pack1/house
Andy, find a flat spot for #02 from pack1
Andy, check pack1/house including demolition
Andy, where can you build schematic #02 from pack1 facing east
!findSchematicSite pack1 04_pagoda east options=3 maxTier=destructive
Andy, build pack1/04_pagoda grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64
Andy, build pack1/house format=sponge facing south at x=1 y=64 z=-2
Andy, build option 2
!buildSchematic option=2
Andy, could you please find a cozy cottage pack1/house nearby around here
Andy, please build a small house pack1/house
```

The requested benign phrases are position-specific: `could you please` and `please` may lead a request; `please`, `a cozy cottage`, `a small house`, `around here`, `cozy cottage`, and `for` are accepted only in the parser's anchored phrase positions. They do not grant a selector, coordinates, search, a policy, or authorization. `around here` does not pick a location. The list and preview actions require their explicit bang commands; phrases such as `list schematics` and `preview materials` are not schematic request verbs. Unaddressed casual chat is ignored. Any unsupported or trailing word, malformed or ambiguous selector, repeated/conflicting policy, invalid value, or partial coordinate triple is rejected rather than stripped or guessed.

## Placement policies and safety

The five policies are distinct. `delicate` is the default and does not authorize removal of existing nonreplaceable blocks. `clearing` may remove only reviewed vegetation. `raise` uses a bounded supported foundation. `grading` permits only bounded cut/fill of conservatively verified natural terrain at a fixed origin. `destructive` is a separately consented full-footprint rebuild. Search controls where a candidate is considered; they do not make a policy more permissive.

Finder discovery is incremental and read-only. Its ordered tiers are delicate at the requested origin, clearing at that origin, horizontal clearing candidates, raise at the requested origin, grading candidates, then destructive candidates. The default maximum tier is `grading`; setting `maxTier=destructive` or `including demolition` expands discovery only. Finder results do not edit blocks, request demolition consent, or create operation-journal entries. Each result is a complete site summary; if a shared read/time ceiling is reached, the response marks the scan truncated/incomplete rather than presenting uninspected work as verified.

Grading requires bounded observations, conservative natural-terrain provenance and stability evidence, safe supports, and limits on cut depth, fill depth, reads, and edits. Natural-looking or unknown terrain is not enough. All policies recheck fresh cell snapshots immediately before edits. Containers and block entities, liquids, portals, protected blocks, hazards, bot footing, unsafe supports, unknown states, and cells outside the validated footprint remain protected. A changed snapshot, interruption, failed safety check, or lost operation ownership stops further edits. Orientation preserves supported directional block properties and the full declared schematic volume; unsupported transforms are rejected.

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

A destructive build separately asks for confirmation describing the occupied-cell count, schematic footprint, and origin: “Approve this build only?” Reply `yes` or `no` within 30 seconds. That confirmation is never inferred from a finder tier or remembered option, does not persist, and cannot exceed the freshly validated full footprint. Protected or changed cells remain excluded even after approval.

## Configuration

Optional settings in [`settings.js`](../settings.js) resolve after explicit command parameters and before built-in defaults. Invalid configured values are rejected even when a command supplies an override; unknown schematic settings and unsupported command parameters fail closed.

| Setting | Built-in default | Accepted values |
| --- | --- | --- |
| `schematics_dir` | `schematics/packs` | External compiled-content directory (overridden by `SCHEMATICS_DIR`) |
| `schematic_placement_mode` | `delicate` | `delicate`, `clearing`, `raise`, `grading`, `destructive` |
| `schematic_continuation_policy` | `ask` | `ask`, `allow`, `deny`, `off` |
| `schematic_search_radius` | `4` | Integer 0–16 blocks |
| `schematic_search_threshold` | `9` | Integer 1–4097 |
| `schematic_search_strategy` | `stepped` | `all`, `stepped`, `bisect` |
| `schematic_search_step` | `2` | Integer 1–16 |
| `schematic_search_policy` | `first_valid` | `first_valid`, `exhaustive` |
| `schematic_search_bisect_depth` | `2` | Integer 0–3 |
| `schematic_search_options` | `1` | Integer 1–5 |
| `schematic_search_max_tier` | `grading` | One of the five policy values |
| `schematic_search_min_spacing` | `6` | Integer 2–32 blocks |
| `schematic_grading_max_cut` | `2` | Nonnegative safe integer; 0 disables cutting |
| `schematic_grading_max_fill` | `2` | Nonnegative safe integer; 0 disables filling |
| `schematic_grading_max_reads` | `4096` | Positive safe integer |
| `schematic_grading_max_edits` | `128` | Positive safe integer |

Shared discovery is bounded by a 250,000-world-read and 2,000 ms scan ceiling; raise checks have a 100,000-read cap. Grading is additionally constrained by the configured grading read/edit/cut/fill budgets. Exhausting a limit is not success and cannot authorize an incomplete edit.

## Continuation and recovery limits

Continuation is explicit. `!continueSchematic` takes no arguments; addressed natural language accepts only the exact continuation phrases listed in the grammar. The default `ask` policy requires fresh player confirmation. `allow` permits eligible continuation without that prompt; `deny` and `off` refuse it. Continuation rechecks the remembered owner, source/content identity, origin, world, dimension, and remaining work, then reloads and validates before edits. A missing, changed, cancelled, or already-complete operation is not blindly replayed; earlier clearing or destructive approval is never reused.

An eligible temporary safety interruption can retain confirmed progress in bounded in-memory recovery state. Repeat the same build request from the same player to continue at its remembered site after fresh validation. Recovery is invalidated by explicit cancellation/replacement or mismatched source, origin, orientation, policy/options, owner, world, or dimension. Grading and destructive work require fresh validation before resuming. Finder option memory is separate, session-private, and not stored in files or the operation journal; a new discovery/build, cancellation, restored/replaced session, source or world change, stale snapshot, or conflicting override invalidates/rejects selection. There is no promise that in-memory recovery survives process restart.

## Verification scope

The offline runtime checks are `npm test`, `npm run test:schematic`, and `npm run test:ownership`. `npm test` runs the unit tests and all eight schematic suites; `npm run test:schematic` runs those eight suites directly, while `npm run test:ownership` runs the recovery, command, and standalone ownership checks. The [schematic test overview](../tests/schematic/README.md) describes the current suite areas, and the standalone ownership checks live in [`tests/ownership.test.mjs`](../tests/ownership.test.mjs). These deterministic checks cover parsing, validation, site validation and support, planning, ownership, and controlled execution; they do not connect to a live Minecraft world or prove behavior on a particular server. Verify the active server version and content in a controlled world before relying on a build.
