# Schematic Test Coverage Migration

## Task 1.1 — Core formats

Before deleting any source suite, this inventory records every original test
case identity and its destination. The cases below move unchanged into
[`core-formats.test.mjs`](core-formats.test.mjs); assertions, fixture setup, and
cleanup remain intact. No expectations or behavior are intentionally changed.

### [`catalog.test.mjs`](catalog.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **environment SCHEMATICS_DIR takes precedence and catalogs synthetic packs and exact releases** — environment source priority, exact release catalog entries, warnings, and explicit selection.
2. **configured relative paths resolve through the shared directory configuration** — relative path resolution and discovered pack.
3. **missing and empty optional directories return distinct structured warnings** — empty results and distinct warning codes.
4. **selection honors pack, exact release and format without fallback** — ambiguity, explicit format selection, missing release, aliases, and unsafe names.
5. **catalog ingress rejects symlink roots, pack paths and schematic files** — rejects symlink roots, pack directories, and schematic files.
6. **catalog ingress rejects version aliases instead of treating them as variants** — rejects non-release aliases.
7. **catalog validates each configured root and child path once** — one `lstat` per root, pack, asset, schematic, and ignored child.
8. **catalog rejects symlink ancestors, asset directories and ignored or dangling entries** — rejects linked ancestors/assets and linked ignored entries.
9. **numeric filename prefixes are pack-scoped strings with leading zeros preserved** — prefix scope, leading-zero preservation, format/release selection, and invalid prefixes.
10. **numeric prefix resolution refuses filename collisions and lists actionable variants** — collision diagnostics and explicit disambiguation.
11. **numeric prefix collisions across releases and formats require explicit filters** — release/format disambiguation and actionable missing variants.

### [`formats.test.mjs`](formats.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **selected Sponge v2 validates default shape and preserves palette voxel semantics** — validated shape, palette interpretation, and compiler structure requirements.
2. **Sponge exposes only isolated complete shopping metadata validated against mandatory wire frequencies** — immutable complete summary and validated metadata propagation.
3. **malformed, legacy, duplicate, air, and same-volume-stale summaries are nonfatal structured fallbacks** — rejects invalid optional summaries with warnings and permits absent legacy metadata.
4. **empty summary is valid for an all-air grid, while malformed optional metadata cannot bypass fatal validation** — all-air summary and fatal wire/registry/root-metadata validation.
5. **selected MCEdit maps own exact metadata first and discloses own zero fallback** — exact mappings and disclosed zero-metadata fallback.
6. **legacy mappings must be own entries and missing mappings reject** — rejects inherited or missing legacy mappings.
7. **release, DataVersion, and active block-state mismatches fail closed** — rejects registry release/version/state mismatches and missing blocks.
8. **selected malformed structures never fall through to another format or injected reader** — no alternate reader fallback and selected-format validation.
9. **MCEdit structural validator rejects malformed arrays and incomplete WorldEdit offsets** — validates required offsets and byte-array lengths.

### [`nbt.test.mjs`](nbt.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **explicit encodings decode equivalent isolated typed NBT trees** — all explicit encodings, typed values, input immutability, and non-aliasing.
2. **wire validation requires one explicit supported encoding and full-document consumption** — supported encodings, truncation/trailing data, and ambiguous headers.
3. **negative list lengths are rejected at the wire boundary in every encoding** — empty-list acceptance and negative-length rejection.
4. **scanner rejects malformed tag forms, invalid varints, and prototype members** — malformed tags, invalid varints, and `__proto__` safety.
5. **depth, work, aggregate arrays, and byte ceilings are independently bounded** — documented bounds and independently enforced parse limits.
6. **bounded gzip output accepts one layer, rejects nested and oversized expansion** — bounded single-layer expansion and nested/oversized gzip rejection.
7. **shared memory and unsupported or spoofed byte inputs are rejected safely** — shared/unsupported inputs and spoof-resistant byte handling.
8. **bounded structural limits do not claim wall-clock or complete gzip-framing guarantees** — concatenated-member framing behavior remains explicit.

### [`registry.test.mjs`](registry.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **active minecraft-data registry derives the zero-property stone_bricks state** — derives state and material/shopping-list item identity.
2. **active minecraft-data registry decodes oak_door enum and bool properties in state ID order** — canonical property order and unresolved variant handling.
3. **active registry rejects derived states when the metadata range disagrees with its properties** — rejects invalid derived states in both preview paths.
4. **explicit schematicStates remain authoritative when registry metadata is also present** — explicit state metadata takes precedence.
5. **metadata-derived states work through remembered continuation and build transforms** — registry-backed load, material preview, transform, and continuation reconstruction.

### [`transforms.test.mjs`](transforms.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **rotation preserves standard invariant vanilla properties on real minecraft-data block states** — real registry rotation transforms facing while preserving invariant properties.

### [`config.test.mjs`](config.test.mjs) → [`core-formats.test.mjs`](core-formats.test.mjs)

1. **SCHEMATICS_DIR environment value overrides configuration** — environment override priority.
2. **configured relative paths resolve from the runtime root** — runtime-root-relative configuration.
3. **default content path is rooted at the runtime repository rather than the working directory** — default and alternate project-root resolution.
4. **blank overrides fall through to the tracked runtime pack directory** — blank override fallback.
5. **the empty default pack directory stays empty and never searches the former scratch path** — empty default and no implicit scratch-path lookup.
6. **the former scratch directory remains selectable explicitly through settings** — explicit former-scratch configuration.
7. **absolute overrides are preserved** — absolute environment override preservation.
8. **exact Java release validation rejects aliases and non-release identifiers** — valid exact releases and invalid aliases/identifiers.
9. **active registry adapter retains the bot registry identity and reads its own entries** — registry identity, own-property lookup, bounds, and frozen adapter.
10. **active registry adapter accepts an exact two-component release** — exact two-component release acceptance.
11. **active registry adapter rejects a missing or invalid bot release or registry** — rejects invalid releases and absent active registry.

**Recorded source cases:** 45 across six suites. **Destination:** one thematic
suite, [`core-formats.test.mjs`](core-formats.test.mjs). **Expectation changes:**
none. **Verification:** `npm run test:schematic` passed (191 tests, 0 failures),
and `git diff --check` passed after the migration and runner updates.

## Task 1.2 — Planner, search, policy, and placement options

Before removing any source suite, this inventory records every original test and subtest identity. All bodies, fixture setup, assertions, and cleanup move unchanged into [`planner-and-site.test.mjs`](planner-and-site.test.mjs); no expectation or behavior changes are intended. The former suites do not mutate process-wide environment or mock state, so their file-local fixtures remain isolated in lexical sections.

### [`candidate-generator.test.mjs`](candidate-generator.test.mjs) → [`planner-and-site.test.mjs`](planner-and-site.test.mjs)

- **candidate generation is lazy, origin-first, disk ordered, and stably deduplicated**
- **all, stepped, and bisect preserve their deterministic horizontal samples**
- **vertical scopes increase absolute displacement, prefer positive ties, and respect Y bounds**
- **raise-style vertical generation can be constrained to upward shifts**
- **surface anchors rank height before distance and preserve signed endpoint and X/Z ties**
- **radius zero retains all signed anchors, bounds filter endpoints, and the origin is unique**

### [`planner.test.mjs`](planner.test.mjs) → [`planner-and-site.test.mjs`](planner-and-site.test.mjs)

- **default stepped offsets are deterministic, circular, nearest-first and first-valid wins**
- **clearing with horizontal search disabled inspects only the requested origin**
- **all and bisect sampling preserve deterministic distance and midpoint ties**
- **strict threshold pruning never qualifies an incomplete candidate**
- **exhaustive selection prunes only when a partial score cannot beat its incumbent**
- **excluded legacy selection policy is rejected before reading the world**
- **protected blocks cannot qualify and planning never mutates the world**
- **interruption and world replacement abort instead of returning partial evidence**
- **fake monotonic clock and read limit bound the search**
- **one shared scan context accounts reads across planner calls without resetting its budget**
- **candidate orchestration yields within large candidates and between candidates**
- **a read-budget stop inside a later candidate refuses the earlier incumbent as a partial scan**
- **fresh pre-edit revalidation accepts unchanged snapshots and rejects stale terrain**
- **fresh validation rechecks interruption and refuses unreadable or protected site states**
- **candidate and fresh-site checks allow air placement and reviewed vegetation only**
- **planning and site revalidation retain the complete declared grid including air margins**
- **budgets cannot be raised above the hard runtime maxima**
- **shared search ranks same-height distance before signed surface offsets and accepts both endpoints**
- **search preserves stepped and bisect sampling and exhaustive score/tie compatibility**
- **surface search applies verified dimension limits before evaluation and shares one read budget**
- **unavailable observations retain only bounded evidence from the closest evaluated candidate**
- **nearest rejection evidence uses squared three-dimensional distance then candidate rank**
- **nearest rejection ranks the evaluated placement coordinate instead of the candidate anchor**
- **budget-truncated search preserves its budget code and marks evaluated-only evidence**
- **budget evidence excludes an interrupted first candidate and does not select an earlier policy incumbent**
- **deadline between candidates reports completed rejections without counting the next candidate**
- **clearing rejection evidence distinguishes consented vegetation from unavailable destructive removal**
- **search-disabled policy planning evaluates only the exact requested origin**
- **raise terrain support and foundation columns follow sparse occupied base cells**
- **leading air uses the occupied base elevation and creates only its foundation column**
- **raise support uses only the globally lowest occupied layer, not every column minimum**
- **all-air raise schematics fail closed without accepting an empty support footprint**
- **raise fails closed when occupied-base support is unavailable**
- **raise search preserves completed missing-support evidence when observations remain available**
- **raise budget truncation retains only completed support evidence**
- **raise budget before the first completed rejection reports the requested coordinate only**
- **raise evaluator budget before candidate inspection retains requested-origin stop evidence**
- **outer search retains the inner raise budget reason and evaluated placement**
- **raise deadline between candidates counts the completed rejection**
- **reduced terrain footprint retains full declared-air obstruction checks**
- **delicate attachment support remains six-directional without a blanket floor gate**
- **delicate support evidence counts every completed unsupported placement**
- **raise exact-origin planning and maximum upward displacement remain bounded**

### [`raise.test.mjs`](raise.test.mjs) → [`planner-and-site.test.mjs`](planner-and-site.test.mjs)

- **raise evaluation uses the shared scan context and deterministic vertical origins**
- **raise evaluates one supplied origin and shared orchestration visits higher candidates in order**
- **raise respects shared prior reads, execution reserve, and cancellation between candidates**
- **prior read leaves too little budget for an incomplete candidate**
- **fresh execution reserve includes the shared context ceiling**
- **interruption on the shared candidate yield refuses selection**
- **shared deadline is not restarted when raise evaluation begins**
- **raise selects the lowest safe higher Y at fixed X/Z and never digs**
- **raise lays only the air foundation bottom-up, then the full schematic, with no recovery authority**
- **raise preserves registered alternate air states in the declared grid**
- **raise refuses changed ground during fresh preflight before any edit**
- **raise refuses occupied foundation space, unknown dimension bounds, and unreachable edits before mutation**
- **occupied foundation**
- **unverified bounds**
- **out of reach**

### [`placement-options.test.mjs`](placement-options.test.mjs) → [`planner-and-site.test.mjs`](planner-and-site.test.mjs)

- **core settings remain inert and the resolver uses the three-policy defaults**
- **settings.js documents only the core content root, policy, and six search settings**
- **the six search settings resolve independently and record their source**
- **named arguments override settings and defaults without losing zero radius**
- **every policy is distinct and only clearing enables reviewed vegetation clearing**
- **all search bounds and enum values are validated for settings and arguments**
- **excluded and unknown command parameters are rejected rather than ignored**
- **excluded and unknown schematic settings are rejected rather than ignored**
- **the content root is accepted only through the core directory setting**

**Recorded test/subtest identities:** 73 across four suites. **Destination:** [`planner-and-site.test.mjs`](planner-and-site.test.mjs). **Expectation changes:** none. **Verification:** `npm run test:schematic` passed (191 tests, 0 failures), and `git diff --check` passed after migration and runner updates.

## Task 1.3 — Execution, material, and recovery

Before deleting any source suite, this inventory records every original test
identity and its destination. The bodies, fixtures, assertions, and cleanup are
being moved unchanged into [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs).
Each source's declarations remain in a lexical block so fixture names and
process-local state do not collide after consolidation. No expectation changes
are intended.

### [`anchor-placement.test.mjs`](anchor-placement.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **strict Sponge v2 reader preserves supported Offset and optional declared-grid anchor** — checks supported Offset, authored anchor, dimensions, and warnings.
2. **third-party Sponge v2 without custom anchor uses implicit grid origin; malformed metadata rejects** — checks absent/optional anchor behavior and rejects out-of-grid or malformed anchor metadata.
3. **anchor placement remains a coordinate/state bijection for supported rotations and reflections** — checks transformed coordinate uniqueness, authored anchor placement, and transformed states across rotations/reflections.
4. **no-anchor transformed grids retain the existing transformed minimum corner** — checks transformed origin and minimum-corner semantics across operations.
5. **clearing relocation preserves rotated authored anchor and Offset coordinates** — checks relocation retains transformed cell/state mapping and does not overwrite a protected obstruction.

### [`compiler-shopping-list.test.mjs`](compiler-shopping-list.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **production compiler output parses as Sponge v2 and synthetic identity remains release-rejected** — checks emitted structure, shopping-list frequencies/metadata, and rejection of synthetic release identity.
2. **production encoder exact-release fixture matches the full-grid fallback through runtime preview** — checks active-registry encoding, valid and corrupted-summary fallback equivalence, material shortage output, lookup counts, and temporary `SCHEMATICS_DIR` restoration/cleanup.

### [`continuation.test.mjs`](continuation.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **reconstructs the stored grid minimum once across anchor, Offset, and cardinal rotation** — checks saved origin, full dimensions, cell order, and air cells.
2. **analyzes the full grid in deterministic order and executes only missing cells after one ask** — checks one confirmation, complete snapshot order, missing-only writes, and completion details.
3. **a later occupied mismatch rejects before any placement** — checks conflict refusal and zero writes.
4. **an occupied intended-air cell is rejected and missing-cell support is mandatory** — checks both changed air and absent support refuse without writes.
5. **fully exact volume reports already complete without placement** — checks already-complete status and zero writes.
6. **ask revalidates after yes and refuses a changed site without writing** — checks post-confirmation site validation and zero writes.
7. **raise continuation is refused without an independently verifiable foundation plan** — checks fail-closed foundation policy.
8. **policy precedence is explicit input, config, then ask; off/deny never inspect memory** — checks policy precedence and no journal read when disabled.
9. **continuation requires an explicit request and cannot run from a startup-style call** — checks explicit-request requirement.
10. **replacement during the one-shot ask cancels stale continuation without deleting newer memory** — checks generation identity and preservation of replacement records.

### [`modes.test.mjs`](modes.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **the evaluator boundary exposes only the three core policies** — checks policy inventory, unsupported-policy rejection, and no world reads.
2. **delicate remains fixed-origin, rejects protected mismatches, and proves placement support** — checks protected-state refusal, fixed origin, support evidence, and no mutation.
3. **clearing planning recognizes reviewed vegetation without storing consent and rejects protected blocks** — checks vegetation evaluation without consent state and protected-block refusal.
4. **raise evaluates the lowest supported origin and rejects intersecting entities without mutation** — checks lowest supported placement, entity collision, and no mutation.
5. **planning results are request-scoped and deterministic without retaining site-selection state** — checks deterministic concurrent independent evaluations, no retained selection state, and no writes.

### [`operation-memory.test.mjs`](operation-memory.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **explicit restart read returns the compact record and never runs it** — checks persisted field whitelist and restart read behavior.
2. **removed balanced operation records are rejected** — checks removed mode rejection.
3. **unsupported later-policy records and extra summary data are rejected** — checks exact record validation, required identity, excluded fields, and complete new-record requirements.
4. **independent instances reread the latest shared record without reviving a stale generation** — checks cross-instance latest-record visibility and stale update/delete rejection.
5. **a generation replaced during a journal read cannot select another generation record** — checks read-race invalidation and latest generation selection.
6. **a journal replaced between validation and removal is restored instead of deleted** — checks conditional deletion does not remove a concurrently published record.
7. **restoring a raced selection never overwrites a still newer published journal** — checks restore race ordering and preservation of the newest record.
8. **each explicit read validates externally replaced or removed journal data** — checks external replacement, unsupported schema, oversize, symlink, absence, and warning codes.
9. **unsupported schema and malformed content disable memory with one deterministic warning** — checks repeated invalid reads warn only once.
10. **oversized journal is rejected before an unbounded read** — checks size ceiling and corruption warning.
11. **malformed UTF-8 and JSON are rejected as corrupt memory** — checks invalid encoding/content rejection.
12. **symlinked journal paths are rejected without following the link** — checks unsafe path refusal and untouched target data.
13. **stale updates and deletes cannot replace or remove a newer operation** — checks generation safety across restart.
14. **a generation claimed during atomic publication invalidates the in-flight stale write** — checks delayed-write invalidation and latest writer persistence.
15. **write failures report deterministic memory-unavailable warnings** — checks failed atomic write, stable warning, and no leftover temporary files.
16. **missing journal warns once while leaving ordinary operation writes available** — checks absent-record warning and later valid update.
17. **owned execution stops before a later edit when its exact world state changes** — checks fresh-state ownership and no subsequent placement.
18. **owned execution stops on world identity change and never resumes automatically** — checks world identity cancellation after first edit.
19. **clearing obtains fresh per-operation consent and exact-state revalidation after consent** — checks consent-time state replacement prevents dig and placement.
20. **clearing vegetation from an authored-air cell does not place a replacement** — checks obstruction cleanup without replacing an authored-air cell.
21. **overlapping executions cannot authorize one another** — checks per-bot operation exclusivity and cancellation.

### [`ownership.test.mjs`](ownership.test.mjs) → [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs)

1. **simultaneous bots retain their own operation data and placement callbacks** — checks bot-specific callbacks, operation records, and isolated temporary roots.
2. **overlapping executions on one bot cannot borrow or resume the other operation callback** — checks single-bot exclusion, callback isolation, and cancellation.
3. **continuation refuses a world identity changed after the confirmation snapshot** — checks post-confirmation identity validation and zero writes.
4. **explicit continuation refuses legacy records without persisted owner, world, dimension, and fingerprint** — checks rejection before world inspection when identity evidence is incomplete.

**Recorded test identities:** 47 across six suites. **Destination:** one
thematic suite, [`executor-and-recovery.test.mjs`](executor-and-recovery.test.mjs).
**Expectation changes:** none. **Verification:** the migrated destination passed
all 47 cases; `npm run test:schematic` passed (191 tests, 0 failures),
`npm run test:ownership` passed (50 tests, 0 failures), and `git diff --check`
passed after the runner update and source removals.

## Task 1.4 — Chat ingress, user guide, and final suite inventory

The source test identities and behavior are recorded here before their files are
removed. The chat ingress cases move unchanged into the commands destination,
retaining the module-local parser helper and restoration of `serverProxy.agents`
after the dispatch-isolation test. The guide check keeps its file read and
exact-token/API assertions unchanged. Existing command cases and their local
fixtures remain in place.

### [`chat-ingress.test.mjs`](chat-ingress.test.mjs) → [`commands.test.mjs`](commands.test.mjs)

1. **addressed and bang build ingress normalize to the shared named command** — equivalent normalized requests and named command validation.
2. **natural-language defaults keep coordinates omitted and do not manufacture search consent** — defaults, nearby search consent, and incomplete coordinate refusal.
3. **documented continuation bang command is recognized case-insensitively** — canonical command normalization across casing.
4. **prefix selection, coordinates, and cardinal orientation are supported without option selection** — prefix/orientation/coordinate parsing and malformed coordinate or option rejection.
5. **finder, option/tier, grading, and destructive requests are terminal refusals** — original behavior identity retained for migration accounting; its valid-finder refusal assertion is intentionally changed as specified under Task 2.5, while unsupported option/tier, grading, and destructive intent remain terminal refusals.
6. **local addressed ingress dispatches only normalized core requests and rejects before world work** — normalized dispatch, refusal without world access, response routing, and other-bot address isolation.
7. **model command blocks remain on the existing named-parameter validation path** — command-block normalization and rejection of unsupported named parameters.

### [`user-guide.test.mjs`](user-guide.test.mjs) → [`commands.test.mjs`](commands.test.mjs)

1. **user guide has a concise exact-token usage grammar reference** — documented command tokens, placement policies, setting table, safety boundaries, and offline verification reference.

**Recorded test identities:** 8 across two suites. **Destination:**
[`commands.test.mjs`](commands.test.mjs), with existing command cases retained.
**Expectation changes:** none. The npm schematic runner now enumerates exactly
the four final suites; the destination also asserts the on-disk suite inventory
and rejects package runner references to every removed schematic suite.
**Verification:** `npm run test:schematic` passed (192 tests, 0 failures), and
`git diff --check` passed.

## Task 2.5 — Elevation parser grammar and finder refusal change

The parser regressions are added to [`core-formats.test.mjs`](core-formats.test.mjs)
and the existing ingress expectations remain in [`commands.test.mjs`](commands.test.mjs).
They cover every enumerated English and Ukrainian phrase on build and addressed
finder requests, uppercase matching, assignment aliases, inclusive numeric
bounds, conflicts, malformed and missing values, token boundaries, and unchanged
selector/coordinate/raise/unrelated-chat behavior.

**Intentional expectation change:** the former terminal refusal for valid
addressed finder requests is replaced by normalized `!findSchematicSite`
requests. The active core-integration contract explicitly replaces that refusal
and gives finder the same canonical options as build. Task 3.1 now completes the
registration and shared-planner handler; valid finder requests return a
read-only feasibility preview, while unsupported option/tier, grading, and
destructive requests remain refusals. The refusal change does not grant world
edit, inventory-reservation, journal, cleanup, or flight authority to finder.

**Verification:** `npm run test:schematic` passed (247 tests, 0 failures), and
`git diff --check` passed.

## Task 3.2 — User guidance, public-surface agreement, and final migration record

The historical-source inventory above is complete: all 173 original test and
subtest identities are enumerated in their source-suite sections (45 from Task
1.1, 73 from Task 1.2, 47 from Task 1.3, and 8 from Task 1.4). The original
cases move to `core-formats.test.mjs`, `planner-and-site.test.mjs`,
`executor-and-recovery.test.mjs`, or `commands.test.mjs` as recorded above.
Existing assertions were retained except for the single valid-finder refusal
described under Task 2.5; no instrumentation percentage or unmeasured coverage
claim is made. Task 1.4's exact four-suite inventory and stale-runner assertion
remain in `commands.test.mjs`.

### New scenario inventory after the historical migration

These are additions, not replacements for old source cases:

- **Options and journal bounds (Tasks 1.6 and 2.4):** canonical `elevation`/`lift`
  validation and conflict/error bounds; version-2 exact-field, identity,
  duplicate-position, 128-entry and 64 KiB validation; legacy 4 KiB compatibility;
  persistence failure stops edits.
- **Capability and grounded connectivity (Task 2.1):** creative representations,
  active flight, observed zero gravity, trusted evidence, unknown fallback,
  support-only bypass without anchor reads, sparse side anchors, stable
  multi-source BFS, and disconnected, diagonal-only, liquid, or unknown-anchor
  rejection before edits.
- **Elevation and pillar planning (Task 2.2):** one-time origin translation and
  full declared-grid/dimension endpoints; exact grounded pillar geometry and
  independent schematic-material reservations; no pillar/shaft inspection for
  flight; ineligible liquid, gravity, special, reserved, or protected inventory;
  missing anchors, blocked shafts, shortages, height ceiling, final-block
  dependencies, and shared search feasibility.
- **Execution and recovery (Tasks 2.3–2.4):** confirmed bottom-to-top pillar
  placement, connected schematic work, top-to-bottom cleanup, fresh capability,
  inventory and shaft preflight, capability loss, contention, partial writes,
  access-hook limit/journaling, cancel/interrupt cleanup, write-ahead persistence,
  post-edit state changes, stale world/dimension, ambiguous or replaced blocks,
  dependency protection, already-air idempotence, crash during teardown, and
  resume without double elevation. Unresolved obligations remain diagnostic and
  are not reported as clean completion.
- **Parser and public integration (Tasks 2.5 and 3.1):** all eight English and
  six Ukrainian phrases on build and finder; aliases, boundaries, malformed,
  conflicting and out-of-range values; unchanged names, coordinates, raise, and
  unrelated chat; build/finder metadata and handler parity; effective origin;
  read-only finder world/inventory/journal/cleanup effects; live-observation
  capability authority and actionable survival resource diagnostics.
- **Documentation/public-surface contract (Task 3.2):** the guide's two public
  commands, elevation aliases and numeric range, complete phrase list, dimension
  limits, mode differences, anchor/pillar and inventory constraints, connected
  placement, cleanup/recovery warnings, and separate raise policy are checked
  against command metadata and parser acceptance for every phrase on both
  surfaces.

### Offline and live verification boundary

The schematic suite exercises deterministic offline fixtures and mocked bot,
world, inventory, command-dispatch, and journal interfaces; registry-backed tests
use the installed `minecraft-data` package where applicable. These checks do not
connect to a Minecraft server and do not establish real server physics,
movement/pathfinder reachability, placement timing, permissions, or live
inventory/world race behavior. The guide's verification statement preserves
this limitation. No live-server validation is claimed.

**Task 3.2 verification:** `npm run test:schematic` passed (252 tests, 0
failures), and `git diff --check` passed. No product code or task checklist is
changed by this documentation batch.

## Task 3.3 — integration audit

The migration inventory accounts for all **173** original test/subtest
identities: 45 from Task 1.1, 73 from Task 1.2, 47 from Task 1.3, and 8 from
Task 1.4. All destinations are the four canonical suites in `package.json`:
`core-formats.test.mjs`, `planner-and-site.test.mjs`,
`executor-and-recovery.test.mjs`, and `commands.test.mjs`. The single intentional
historical expectation change remains the valid addressed-finder refusal change
documented under Task 2.5. The runner inventory test and repository search found
no stale runner reference to a removed suite. The documented guide behavior was
checked against the active design and integration, execution, ergonomic-search,
documentation, and test-consolidation specs: both command surfaces, all 14
phrases, zero-default/128-limit elevation, dimension bounds, capability modes,
anchoring/pillar safety, cleanup/recovery, read-only finder behavior, and the
separate bounded `raise` policy are represented.

The final verification command is the exact three-command test sequence followed
by strict ESLint for tracked branch changes and untracked additions. `Makefile`
is the sole documented lint exception: there is no established Makefile parser
for ESLint, so path enumeration excludes only `Makefile` and validates the test
target independently with `make -n test`. ESLint's configured JavaScript,
JSON, and Markdown support covers the enumerated supported paths; ignored
OpenSpec Markdown modified by this audit is passed directly to strict ESLint.
The historical preservation record is case-based, not an instrumentation
percentage. Offline tests do not verify live-server physics, movement/pathfinder
reachability, placement timing, permissions, or live inventory/world races; no
live-server validation is claimed.
