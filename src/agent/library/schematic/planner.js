import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS } from './placement-options.js';
import { candidateOffsets, generateCandidateOrigins, generateSurfaceCandidateOrigins } from './candidate-generator.js';
import { captureSchematicAttemptIdentity, assertSchematicAttemptCurrent,
    captureSchematicBlockState, isSafeClearingSiteMismatch, schematicCellMatches,
    selectedSchematicPosition, snapshotSchematicPlan, verifiedSchematicDimensionBounds } from './site-validation.js';
import { createRaiseSiteEvaluator, raisePlannerLimits } from './raise-planner.js';

const MAX_WORLD_READS = 250_000;
const MAX_DURATION_MS = 2_000;
const MAX_THRESHOLD = 4_097;
const MAX_VOLUME = 1_000_000;
const planningError = (code, message) => Object.assign(new Error(message), { code });
const defaultYield = () => yieldToEvents();

/** Deterministic circular offsets for the selected strategy, with stable distance/X/Z ties. */
export function clearingCandidateOffsets({
    radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
} = {}) {
    return candidateOffsets({ radius, step, strategy, bisectDepth });
}

function limits(maxWorldReads, maxDurationMs) {
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_WORLD_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('planning budgets may only be reduced from the runtime maximums');
    }
}

/** One request's read/deadline/cancellation accounting boundary. Every world fetch is charged before it is issued. */
export function createSchematicScanContext(bot, {
    attemptIdentity = null,
    isInterrupted = () => Boolean(bot?.interrupt_code),
    now = () => performance.now(),
    yieldControl = defaultYield,
    maxWorldReads = MAX_WORLD_READS,
    maxDurationMs = MAX_DURATION_MS,
} = {}) {
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    limits(maxWorldReads, maxDurationMs);
    const identity = attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const started = now();
    if (!Number.isFinite(started)) throw new TypeError('monotonic clock must return a finite number');
    let reads = 0;
    let scannedCells = 0;
    let candidatesVisited = 0;
    let readAllowance = maxWorldReads;
    let reuseSnapshots = false;
    const worldReads = new Map();
    const snapshots = new Map();
    const positionKey = (position) => `${position.x},${position.y},${position.z}`;
    const countScannedCell = async () => {
        scannedCells++;
        if (scannedCells % 128 === 0) await yieldBounded();
    };

    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const current = now();
        if (!Number.isFinite(current)) throw new TypeError('monotonic clock must return a finite number');
        if (current - started >= maxDurationMs) {
            throw planningError('SCHEMATIC_SITE_BUDGET', 'Schematic search exceeded its time budget; incomplete sites are not eligible');
        }
    };
    const yieldBounded = async () => {
        await yieldControl();
        check();
    };

    return Object.freeze({
        identity,
        startedAt: started,
        now,
        get maxWorldReads() { return readAllowance; },
        maxDurationMs,
        check,
        enableSnapshotReuse() { reuseSnapshots = true; },
        constrainWorldReads(limit) {
            if (!Number.isSafeInteger(limit) || limit < 1) {
                throw new RangeError('shared world-read allowance must be a positive safe integer');
            }
            readAllowance = Math.min(readAllowance, limit, MAX_WORLD_READS);
            return readAllowance;
        },
        async readBlock(Vec3Class, position, { readCeiling = maxWorldReads } = {}) {
            check();
            const key = positionKey(position);
            if (reuseSnapshots && worldReads.has(key)) {
                await countScannedCell();
                return worldReads.get(key);
            }
            if (reads >= Math.min(readAllowance, readCeiling)) {
                throw planningError('SCHEMATIC_SITE_BUDGET', 'Schematic search exceeded its world-read budget; incomplete sites are not eligible');
            }
            reads++;
            let block;
            try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
            catch { block = null; }
            check();
            if (reuseSnapshots) worldReads.set(key, block);
            await countScannedCell();
            return block;
        },
        async readWorld(Vec3Class, position, options) {
            const key = positionKey(position);
            if (reuseSnapshots && snapshots.has(key)) {
                await this.readBlock(Vec3Class, position, options);
                return Object.freeze({ block: worldReads.get(key), snapshot: snapshots.get(key) });
            }
            const block = await this.readBlock(Vec3Class, position, options);
            const snapshot = captureSchematicBlockState(bot, block, position);
            if (reuseSnapshots) snapshots.set(key, snapshot);
            return Object.freeze({ block, snapshot });
        },
        async readSnapshot(Vec3Class, position, options) {
            return (await this.readWorld(Vec3Class, position, options)).snapshot;
        },
        get remainingReads() { return Math.max(0, readAllowance - reads); },
        async betweenCandidates() { await yieldBounded(); },
        visitCandidate() { candidatesVisited++; },
        get stats() { return Object.freeze({ reads, scannedCells, candidatesVisited, elapsedMs: now() - started }); },
    });
}

function translateSchematicToOrigin(schematic, origin) {
    const dx = origin.x - schematic.origin.x;
    const dy = origin.y - schematic.origin.y;
    const dz = origin.z - schematic.origin.z;
    return Object.freeze({ ...schematic, origin: Object.freeze({ x: origin.x, y: origin.y, z: origin.z }),
        cells: Object.freeze(schematic.cells.map((cell) => Object.freeze({ ...cell,
            position: Object.freeze({ x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz }) }))) });
}

/** Plan one preparation policy over deterministic surface anchors under one request scan context. */
export async function planSchematicSite(bot, schematic, {
    policy, evaluate, search = false, radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy, step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
    selection = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.selection, scanContext = null,
    attemptIdentity = null, isInterrupted, now, yieldControl, maxWorldReads, maxDurationMs,
} = {}) {
    if (!schematic?.origin || !Array.isArray(schematic.cells) || typeof evaluate !== 'function') {
        throw new TypeError('policy planning requires a schematic and candidate evaluator');
    }
    if (!['first_valid', 'exhaustive'].includes(selection)) throw new RangeError('search selection must be first_valid or exhaustive');
    const context = scanContext ?? createSchematicScanContext(bot, {
        attemptIdentity, isInterrupted, now, yieldControl, maxWorldReads, maxDurationMs,
    });
    if (typeof context.check !== 'function' || typeof context.betweenCandidates !== 'function' ||
        typeof context.visitCandidate !== 'function') throw new TypeError('a shared schematic scan context is required');
    context.enableSnapshotReuse?.();
    let origins;
    if (search) {
        const bounds = verifiedSchematicDimensionBounds(bot);
        const sizeY = (schematic.size ?? schematic.dimensions)?.y;
        if (!Number.isSafeInteger(sizeY) || sizeY < 1) throw new TypeError('schematic height must be a positive safe integer');
        origins = [...generateSurfaceCandidateOrigins({ origin: schematic.origin, radius, strategy, step, bisectDepth,
            minY: bounds.minY, maxY: bounds.maxYExclusive - sizeY })];
    } else {
        origins = [...generateCandidateOrigins({ origin: schematic.origin, scopes: ['origin'], radius, strategy, step, bisectDepth })];
    }
    let incumbent = null;
    let candidatesVisited = 0;
    let truncation = null;
    for (const origin of origins) {
        if (candidatesVisited) await context.betweenCandidates();
        context.check();
        context.visitCandidate();
        candidatesVisited++;
        try {
            const candidate = await evaluate(translateSchematicToOrigin(schematic, origin), context);
            if (!candidate?.complete || candidate.site?.complete !== true || !candidate.site.plan) continue;
            const score = candidate.obstructions ?? candidate.site.grading?.editCount ?? 0;
            const planned = Object.freeze({ ...candidate, dx: origin.dx, dy: origin.dy, dz: origin.dz,
                search: Object.freeze({ ...candidate.search, reads: context.stats.reads, candidatesVisited,
                    candidatesTotal: origins.length, strategy, step, bisectDepth, selection }) });
            if (!incumbent || score < incumbent.score) incumbent = { candidate: planned, score };
            if (selection === 'first_valid') return planned;
        } catch (error) {
            if (error?.code === 'SCHEMATIC_SITE_BUDGET') {
                truncation = Object.freeze({ code: error.code, reason: /time budget|timed out/i.test(error.message)
                    ? 'deadline' : 'read_budget', message: error.message, reads: context.stats.reads });
                break;
            }
            if (error?.code !== 'SCHEMATIC_SITE_UNSAFE' && error?.code !== 'SCHEMATIC_NO_SITE') throw error;
        }
    }
    if (incumbent) return Object.freeze({ ...incumbent.candidate,
        search: Object.freeze({ ...incumbent.candidate.search, reads: context.stats.reads,
            candidatesVisited, candidatesTotal: origins.length, truncation }) });
    if (truncation) throw planningError('SCHEMATIC_SITE_BUDGET', truncation.message);
    throw planningError('SCHEMATIC_NO_SITE', `No valid ${policy ?? 'schematic'} site was found in the requested search scope`);
}

/** Search bounded upward origins using the same context and one-origin raise evaluator. */
export async function planRaiseSchematicSite(bot, schematic, options = {}) {
    const context = options.scanContext ?? createSchematicScanContext(bot, {
        ...options, maxWorldReads: Math.min(options.maxWorldReads ?? raisePlannerLimits.maxWorldReads,
            raisePlannerLimits.maxWorldReads),
    });
    context.enableSnapshotReuse();
    const evaluator = createRaiseSiteEvaluator(bot, schematic, { ...options, scanContext: context });
    const { origin, maxY } = evaluator;
    const candidatesTotal = maxY - origin.y + 1;
    const candidates = generateCandidateOrigins({ origin, scopes: ['origin', 'vertical'],
        minVerticalShift: 1, maxVerticalShift: maxY - origin.y, allowNegativeVertical: false,
        minY: origin.y, maxY, strategy: 'all', step: 1, bisectDepth: 0 });
    let candidatesVisited = 0;
    let failure = 'No fully safe raise elevation was found within 32 blocks';
    for (const candidateOrigin of candidates) {
        if (candidatesVisited) await context.betweenCandidates();
        context.check();
        context.visitCandidate();
        candidatesVisited++;
        try {
            const candidate = await evaluator.evaluate(candidateOrigin);
            return Object.freeze({ ...candidate, search: Object.freeze({ reads: context.stats.reads,
                candidatesVisited, candidatesTotal, strategy: 'raise', selection: 'lowest_safe_y' }) });
        } catch (error) {
            if (error?.code !== 'SCHEMATIC_SITE_UNSAFE') throw error;
            failure = error.message;
        }
    }
    throw planningError('SCHEMATIC_NO_SITE', failure);
}

/** Read-only clearing site search. No block edits are exposed or performed here. */
export async function planClearingSchematicSite(bot, schematic, {
    Vec3Class,
    radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    threshold = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.threshold,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy,
    step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
    selection = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.selection,
    search = true, horizontalSearch = search,
    attemptIdentity = null, isInterrupted = () => Boolean(bot?.interrupt_code),
    now = () => performance.now(), yieldControl = defaultYield,
    maxWorldReads = MAX_WORLD_READS, maxDurationMs = MAX_DURATION_MS,
    scanContext = null,
} = {}) {
    if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > MAX_THRESHOLD) {
        throw new RangeError(`clearing threshold must be an integer from 1 to ${MAX_THRESHOLD}`);
    }
    if (!['first_valid', 'exhaustive'].includes(selection)) {
        throw new RangeError('clearing selection must be first_valid or exhaustive');
    }
    const effectiveSelection = selection;
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function') {
        throw new TypeError('clearing planning requires read-only block inspection and a vector implementation');
    }
    if (scanContext && (typeof scanContext.readBlock !== 'function' || typeof scanContext.check !== 'function' ||
        typeof scanContext.betweenCandidates !== 'function' || !scanContext.identity)) {
        throw new TypeError('a valid shared schematic scan context is required');
    }
    const plan = snapshotSchematicPlan(schematic);
    if (plan.cells.length > MAX_VOLUME) throw new RangeError('clearing plan volume exceeds runtime maximum');
    const context = scanContext ?? createSchematicScanContext(bot, {
        attemptIdentity, isInterrupted, now, yieldControl, maxWorldReads, maxDurationMs,
    });
    const identity = context.identity;
    const effectiveRadius = horizontalSearch ? radius : 0;
    const candidatesTotal = clearingCandidateOffsets({ radius: effectiveRadius, step, strategy, bisectDepth }).length;
    const candidates = generateCandidateOrigins({ origin: plan.origin,
        scopes: horizontalSearch ? ['origin', 'disk'] : ['origin'], radius: effectiveRadius, step, strategy, bisectDepth });
    let firstUnsafe;
    let incumbent = null;
    let candidatesVisited = 0;

    for (const candidateOrigin of candidates) {
        context.check();
        context.visitCandidate();
        candidatesVisited++;
        const snapshots = [];
        let obstructions = 0;
        let rejected = false;

        for (let index = 0; index < plan.cells.length; index++) {
            context.check();
            const cell = plan.cells[index];
            const position = selectedSchematicPosition(cell.position, candidateOrigin);
            let observed;
            try { observed = await context.readSnapshot(Vec3Class, position); }
            catch (error) {
                if (error?.code !== 'SCHEMATIC_SITE_UNSAFE') throw error;
                firstUnsafe ??= error.message;
                rejected = true;
                break;
            }
            snapshots.push(observed);
            if (!schematicCellMatches(observed, cell)) {
                obstructions++;
                if (!isSafeClearingSiteMismatch(observed, cell)) {
                    firstUnsafe ??= `Unclassified, protected, or non-clearable obstruction at ${position.x},${position.y},${position.z}`;
                    rejected = true;
                    break;
                }
                // A partial score can only be pruned if the strict threshold or incumbent is unreachable.
                if (obstructions >= threshold || (effectiveSelection === 'exhaustive' && incumbent &&
                    obstructions >= incumbent.obstructions)) {
                    rejected = true;
                    break;
                }
            }
        }

        // Partial, rejected or otherwise incomplete evidence is never returned as a site.
        if (!rejected && snapshots.length === plan.cells.length && obstructions < threshold) {
            context.check();
            const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), complete: true });
            const candidate = { dx: candidateOrigin.dx, dz: candidateOrigin.dz, obstructions, complete: true, site };
            if (!incumbent || candidate.obstructions < incumbent.obstructions) incumbent = candidate;
            if (effectiveSelection === 'first_valid' || candidate.obstructions === 0) {
                const stats = context.stats;
                return Object.freeze({ ...candidate, search: Object.freeze({ reads: stats.reads,
                    candidatesVisited, candidatesTotal, strategy, step, bisectDepth,
                    selection: effectiveSelection }) });
            }
        }
        if (candidatesVisited < candidatesTotal) await context.betweenCandidates();
    }

    const stats = context.stats;
    if (incumbent) return Object.freeze({ ...incumbent, search: Object.freeze({ reads: stats.reads,
        candidatesVisited, candidatesTotal, strategy, step, bisectDepth, selection: effectiveSelection }) });
    if (firstUnsafe) throw planningError('SCHEMATIC_SITE_UNSAFE', `No threshold-eligible clearing candidate passed site inspection: ${firstUnsafe}`);
    throw planningError('SCHEMATIC_NO_SITE', 'No fully inspected clearing candidate met the strict obstruction threshold');
}

export const clearingPlannerLimits = Object.freeze({ maxWorldReads: MAX_WORLD_READS, maxDurationMs: MAX_DURATION_MS });
