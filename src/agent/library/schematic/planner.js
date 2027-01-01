import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS } from './placement-options.js';
import { SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS } from './operation-memory.js';
import { candidateOffsets, generateCandidateOrigins, generateSurfaceCandidateOrigins } from './candidate-generator.js';
import { captureSchematicAttemptIdentity, assertSchematicAttemptCurrent,
    captureSchematicBlockState, isSafeClearingSiteMismatch, schematicCellMatches,
    createSchematicRejectionEvidence, isClearableSiteObstruction, selectedSchematicPosition,
    snapshotSchematicPlan, verifiedSchematicDimensionBounds, applySchematicElevation } from './site-validation.js';
import { createRaiseSiteEvaluator, raisePlannerLimits } from './raise-planner.js';

const MAX_WORLD_READS = 250_000;
const MAX_DURATION_MS = 2_000;
const MAX_THRESHOLD = 4_097;
const MAX_VOLUME = 1_000_000;
const planningError = (code, message) => Object.assign(new Error(message), { code });
const defaultYield = () => yieldToEvents();
const budgetStopReason = (message) => /time budget|timed out|two-second budget/i.test(message) ? 'deadline' :
    /read(?:s| budget| ceiling)|read[- ]budget|read[- ]ceiling/i.test(message) ? 'read_budget' : 'budget';

function rankedRejection(requestedOrigin, placementOrigin, evidence, rank) {
    const evaluatedOrigin = evidence?.placementOrigin ?? placementOrigin;
    const dx = evaluatedOrigin.x - requestedOrigin.x;
    const dy = evaluatedOrigin.y - requestedOrigin.y;
    const dz = evaluatedOrigin.z - requestedOrigin.z;
    return Object.freeze({ ...createSchematicRejectionEvidence({
        requestedOrigin,
        placementOrigin: evaluatedOrigin,
        reason: evidence?.reason,
        baseOrigin: evidence?.baseOrigin,
        elevation: evidence?.elevation,
        resourceShortfall: evidence?.resourceShortfall,
        blocker: evidence?.blocker,
        observationPosition: evidence?.observationPosition,
        missingSupportCount: evidence?.missingSupportCount,
        clearing: evidence?.remedy?.clearing,
        destructive: evidence?.remedy?.destructive,
    }), ...(typeof evidence?.diagnostic === 'string' ? { diagnostic: evidence.diagnostic.slice(0, 512) } : {}),
    candidateDistanceSquared: dx * dx + dy * dy + dz * dz, candidateRank: rank });
}

function closerRejection(candidate, incumbent) {
    return !incumbent || candidate.candidateDistanceSquared < incumbent.candidateDistanceSquared ||
        (candidate.candidateDistanceSquared === incumbent.candidateDistanceSquared && candidate.candidateRank < incumbent.candidateRank);
}

export const rankSchematicRejection = rankedRejection;
export const isCloserSchematicRejection = closerRejection;

function searchStopEvidence(best, requestedOrigin, evaluatedCandidates, truncationReason) {
    const base = best ?? createSchematicRejectionEvidence({ requestedOrigin, reason: 'unavailable',
        clearing: 'unproven', destructive: 'unavailable' });
    return Object.freeze({ ...base, searchStopped: true, evaluatedCandidates,
        truncationReason });
}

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
    const baseOrigin = schematic.baseOrigin
        ? Object.freeze({ x: schematic.baseOrigin.x + dx, y: schematic.baseOrigin.y + dy, z: schematic.baseOrigin.z + dz })
        : undefined;
    return Object.freeze({ ...schematic, ...(baseOrigin ? { baseOrigin } : {}),
        origin: Object.freeze({ x: origin.x, y: origin.y, z: origin.z }),
        cells: Object.freeze(schematic.cells.map((cell) => Object.freeze({ ...cell,
            position: Object.freeze({ x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz }) }))) });
}

/** Plan one preparation policy over deterministic surface anchors under one request scan context. */
export async function planSchematicSite(bot, schematic, {
    policy, evaluate, search = false, radius = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.radius,
    strategy = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.strategy, step = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.step,
    bisectDepth = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.bisectDepth,
    selection = DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS.selection, elevation = 0, scanContext = null,
    attemptIdentity = null, isInterrupted, now, yieldControl, maxWorldReads, maxDurationMs,
} = {}) {
    if (!schematic?.origin || !Array.isArray(schematic.cells) || typeof evaluate !== 'function') {
        throw new TypeError('policy planning requires a schematic and candidate evaluator');
    }
    if (!Number.isSafeInteger(elevation) || elevation < 0 ||
        elevation > SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) {
        throw new RangeError(`elevation must be an integer from 0 to ${SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS}`);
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
        const gradingOnlyY = policy === 'grading' ? schematic.origin.y : null;
        origins = [...generateSurfaceCandidateOrigins({ origin: schematic.origin, radius, strategy, step, bisectDepth,
            minY: gradingOnlyY ?? bounds.minY - elevation,
            maxY: gradingOnlyY ?? bounds.maxYExclusive - sizeY - elevation })];
    } else {
        origins = [...generateCandidateOrigins({ origin: schematic.origin, scopes: ['origin'], radius, strategy, step, bisectDepth })];
    }
    let incumbent = null;
    let candidatesVisited = 0;
    let evaluatedCandidates = 0;
    let truncation = null;
    let nearestRejection = null;
    if (search && origins.length === 0) {
        const error = planningError('SCHEMATIC_NO_SITE', `No valid ${policy ?? 'schematic'} site fits within the verified dimension bounds`);
        error.evidence = createSchematicRejectionEvidence({ requestedOrigin: schematic.origin, reason: 'bounds',
            clearing: 'unproven', destructive: 'unavailable' });
        throw error;
    }
    for (let rank = 0; rank < origins.length; rank++) {
        const origin = origins[rank];
        let evaluationStarted = false;
        try {
            if (candidatesVisited) await context.betweenCandidates();
            context.check();
            context.visitCandidate();
            candidatesVisited++;
            evaluationStarted = true;
            const elevatedCandidate = applySchematicElevation(translateSchematicToOrigin(schematic, origin), elevation);
            const candidate = await evaluate(elevatedCandidate, context);
            evaluatedCandidates++;
            if (!candidate?.complete || candidate.site?.complete !== true || !candidate.site.plan) {
                if (candidate?.evidence) {
                    const rejection = rankedRejection(schematic.origin, origin, candidate.evidence, rank);
                    if (closerRejection(rejection, nearestRejection)) nearestRejection = rejection;
                }
                continue;
            }
            const score = candidate.obstructions ?? candidate.site.grading?.editCount ?? 0;
            const planned = Object.freeze({ ...candidate, dx: origin.dx, dy: origin.dy + elevation, dz: origin.dz,
                search: Object.freeze({ ...candidate.search, reads: context.stats.reads, candidatesVisited,
                    candidatesTotal: origins.length, strategy, step, bisectDepth, selection }) });
            if (!incumbent || score < incumbent.score) incumbent = { candidate: planned, score };
            if (selection === 'first_valid') return planned;
        } catch (error) {
            if (error?.code === 'SCHEMATIC_SITE_BUDGET') {
                if (error.evidence?.placementOrigin) {
                    const rejection = rankedRejection(schematic.origin, origin, error.evidence, rank);
                    if (closerRejection(rejection, nearestRejection)) nearestRejection = rejection;
                }
                evaluatedCandidates += Number.isSafeInteger(error.evidence?.evaluatedCandidates)
                    ? error.evidence.evaluatedCandidates : 0;
                truncation = Object.freeze({ code: error.code,
                    reason: error.evidence?.truncationReason ?? budgetStopReason(error.message),
                    message: error.message, reads: context.stats.reads });
            } else if (error?.code === 'SCHEMATIC_SITE_UNSAFE' || error?.code === 'SCHEMATIC_NO_SITE') {
                if (evaluationStarted) evaluatedCandidates++;
                const evidence = error.evidence ?? { reason: 'policy_rejection', diagnostic: error.message };
                const rejection = rankedRejection(schematic.origin, origin, evidence, rank);
                if (closerRejection(rejection, nearestRejection)) nearestRejection = rejection;
            } else {
                throw error;
            }
        }
        if (truncation) break;
    }
    if (truncation) {
        const error = planningError('SCHEMATIC_SITE_BUDGET', truncation.message);
        error.evidence = searchStopEvidence(nearestRejection, schematic.origin, evaluatedCandidates, truncation.reason);
        throw error;
    }
    if (incumbent) return Object.freeze({ ...incumbent.candidate,
        search: Object.freeze({ ...incumbent.candidate.search, reads: context.stats.reads,
            candidatesVisited, candidatesTotal: origins.length, truncation }) });
    const diagnostic = nearestRejection?.diagnostic ? `: ${nearestRejection.diagnostic}` : '';
    const error = planningError('SCHEMATIC_NO_SITE',
        `No valid ${policy ?? 'schematic'} site was found in the requested search scope${diagnostic}`);
    error.evidence = nearestRejection ?? createSchematicRejectionEvidence({ requestedOrigin: schematic.origin,
        reason: 'unavailable', clearing: 'unproven', destructive: 'unavailable' });
    throw error;
}

/** Search bounded upward origins using the same context and one-origin raise evaluator. */
export async function planRaiseSchematicSite(bot, schematic, options = {}) {
    const requestedOrigin = options.requestedOrigin ?? schematic.origin;
    const context = options.scanContext ?? createSchematicScanContext(bot, {
        ...options, maxWorldReads: Math.min(options.maxWorldReads ?? raisePlannerLimits.maxWorldReads,
            raisePlannerLimits.maxWorldReads),
    });
    context.enableSnapshotReuse();
    let evaluator;
    try {
        evaluator = createRaiseSiteEvaluator(bot, schematic, { ...options, scanContext: context });
    } catch (error) {
        if (error?.code === 'SCHEMATIC_SITE_BUDGET') {
            error.evidence = searchStopEvidence(null, requestedOrigin, 0, budgetStopReason(error.message));
        }
        throw error;
    }
    const { origin } = evaluator;
    const maxY = Math.min(evaluator.maxY, options.maxOriginY ?? evaluator.maxY);
    if (!Number.isSafeInteger(maxY) || maxY < origin.y) {
        throw planningError('SCHEMATIC_NO_SITE', 'No raise elevation fits within the original request displacement and verified dimension bounds');
    }
    const candidatesTotal = maxY - origin.y + 1;
    const candidates = generateCandidateOrigins({ origin, scopes: ['origin', 'vertical'],
        minVerticalShift: 1, maxVerticalShift: maxY - origin.y, allowNegativeVertical: false,
        minY: origin.y, maxY, strategy: 'all', step: 1, bisectDepth: 0 });
    let candidatesVisited = 0;
    let evaluatedCandidates = 0;
    let nearestRejection = null;
    const retainRejection = (evidence, rank) => {
        const placementOrigin = evidence?.placementOrigin ?? origin;
        const dx = placementOrigin.x - requestedOrigin.x;
        const dy = placementOrigin.y - requestedOrigin.y;
        const dz = placementOrigin.z - requestedOrigin.z;
        const rejection = Object.freeze({ ...createSchematicRejectionEvidence({
            requestedOrigin,
            placementOrigin,
            reason: evidence?.reason,
            blocker: evidence?.blocker,
            observationPosition: evidence?.observationPosition,
            missingSupportCount: evidence?.missingSupportCount,
            clearing: evidence?.remedy?.clearing,
            destructive: evidence?.remedy?.destructive,
        }), candidateDistanceSquared: dx * dx + dy * dy + dz * dz, candidateRank: rank });
        if (closerRejection(rejection, nearestRejection)) nearestRejection = rejection;
    };
    for (const candidateOrigin of candidates) {
        const rank = candidatesVisited;
        try {
            if (candidatesVisited) await context.betweenCandidates();
            context.check();
            context.visitCandidate();
            candidatesVisited++;
            const candidate = await evaluator.evaluate(candidateOrigin);
            return Object.freeze({ ...candidate, search: Object.freeze({ reads: context.stats.reads,
                candidatesVisited, candidatesTotal, strategy: 'raise', selection: 'lowest_safe_y' }) });
        } catch (error) {
            if (error?.code === 'SCHEMATIC_SITE_UNSAFE') {
                retainRejection(error.evidence, rank);
                evaluatedCandidates++;
                continue;
            }
            if (error?.code === 'SCHEMATIC_SITE_BUDGET') {
                error.evidence = searchStopEvidence(nearestRejection, requestedOrigin, evaluatedCandidates,
                    budgetStopReason(error.message));
                throw error;
            }
            throw error;
        }
    }
    const error = planningError('SCHEMATIC_NO_SITE', 'No fully safe raise elevation was found within 32 blocks');
    error.evidence = Object.freeze({ ...(nearestRejection ?? createSchematicRejectionEvidence({
        requestedOrigin, reason: 'unavailable', clearing: 'unproven', destructive: 'unavailable',
    })), evaluatedCandidates: candidatesVisited });
    throw error;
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
    let evaluatedCandidates = 0;
    let nearestRejection = null;
    let truncation = null;

    let candidateRank = 0;
    for (const candidateOrigin of candidates) {
        const currentRank = candidateRank++;
        const placementOrigin = { x: plan.origin.x + candidateOrigin.dx, y: plan.origin.y,
            z: plan.origin.z + candidateOrigin.dz };
        try { context.check(); }
        catch (error) {
            if (error?.code !== 'SCHEMATIC_SITE_BUDGET') throw error;
            truncation = error;
            break;
        }
        context.visitCandidate();
        candidatesVisited++;
        const snapshots = [];
        let obstructions = 0;
        let rejected = false;
        let rejectionEvidence = null;

        for (let index = 0; index < plan.cells.length; index++) {
            try { context.check(); }
            catch (error) {
                if (error?.code !== 'SCHEMATIC_SITE_BUDGET') throw error;
                truncation = error;
                rejected = true;
                break;
            }
            const cell = plan.cells[index];
            const position = selectedSchematicPosition(cell.position, candidateOrigin);
            let observed;
            try { observed = await context.readSnapshot(Vec3Class, position); }
            catch (error) {
                if (error?.code === 'SCHEMATIC_SITE_BUDGET') {
                    truncation = error;
                    rejected = true;
                    break;
                }
                if (error?.code !== 'SCHEMATIC_SITE_UNSAFE') throw error;
                firstUnsafe ??= error.message;
                rejectionEvidence = rankedRejection(plan.origin, placementOrigin, error.evidence, currentRank);
                rejected = true;
                break;
            }
            snapshots.push(observed);
            if (!schematicCellMatches(observed, cell)) {
                obstructions++;
                if (!isSafeClearingSiteMismatch(observed, cell)) {
                    firstUnsafe ??= `Unclassified, protected, or non-clearable obstruction at ${position.x},${position.y},${position.z}`;
                    rejectionEvidence = rankedRejection(plan.origin, placementOrigin,
                        createSchematicRejectionEvidence({ reason: 'obstruction', blocker: { name: observed.name, position },
                            clearing: 'cannot_help', destructive: 'unavailable' }), currentRank);
                    rejected = true;
                    break;
                }
                // A partial score can only be pruned if the strict threshold or incumbent is unreachable.
                if (obstructions >= threshold || (effectiveSelection === 'exhaustive' && incumbent &&
                    obstructions >= incumbent.obstructions)) {
                    rejectionEvidence = rankedRejection(plan.origin, placementOrigin,
                        createSchematicRejectionEvidence({ reason: 'obstruction', blocker: { name: observed.name, position },
                            clearing: isClearableSiteObstruction(observed) ? 'could_help_with_consent' : 'unproven',
                            destructive: 'unavailable' }), currentRank);
                    rejected = true;
                    break;
                }
            }
        }

        if (!truncation) evaluatedCandidates++;
        if (rejectionEvidence && closerRejection(rejectionEvidence, nearestRejection)) nearestRejection = rejectionEvidence;
        // Partial, rejected or otherwise incomplete evidence is never returned as a site.
        if (!rejected && snapshots.length === plan.cells.length && obstructions < threshold) {
            try { context.check(); }
            catch (error) {
                if (error?.code !== 'SCHEMATIC_SITE_BUDGET') throw error;
                truncation = error;
                break;
            }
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
        if (truncation) break;
        if (candidatesVisited < candidatesTotal) {
            try { await context.betweenCandidates(); }
            catch (error) {
                if (error?.code !== 'SCHEMATIC_SITE_BUDGET') throw error;
                truncation = error;
                break;
            }
        }
    }

    const stats = context.stats;
    if (truncation) {
        const error = planningError('SCHEMATIC_SITE_BUDGET', truncation.message);
        error.evidence = searchStopEvidence(nearestRejection, plan.origin, evaluatedCandidates,
            /time budget|timed out/i.test(truncation.message) ? 'deadline' : 'read_budget');
        throw error;
    }
    if (incumbent) return Object.freeze({ ...incumbent, search: Object.freeze({ reads: stats.reads,
        candidatesVisited, candidatesTotal, strategy, step, bisectDepth, selection: effectiveSelection }) });
    if (firstUnsafe) {
        const error = planningError('SCHEMATIC_SITE_UNSAFE', `No threshold-eligible clearing candidate passed site inspection: ${firstUnsafe}`);
        error.evidence = nearestRejection ?? createSchematicRejectionEvidence({ requestedOrigin: plan.origin,
            reason: 'unavailable', clearing: 'unproven', destructive: 'unavailable' });
        throw error;
    }
    const error = planningError('SCHEMATIC_NO_SITE', 'No fully inspected clearing candidate met the strict obstruction threshold');
    error.evidence = nearestRejection ?? createSchematicRejectionEvidence({ requestedOrigin: plan.origin,
        reason: 'unavailable', clearing: 'unproven', destructive: 'unavailable' });
    throw error;
}

export const clearingPlannerLimits = Object.freeze({ maxWorldReads: MAX_WORLD_READS, maxDurationMs: MAX_DURATION_MS });
