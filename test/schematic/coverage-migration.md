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
