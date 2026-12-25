import { generateCandidateOrigins } from './candidate-generator.js';
import { resolveSchematicPlacementOptions } from './placement-options.js';
import { createSchematicScanContext } from './planner.js';
import { evaluateSchematicSite } from './site-evaluators.js';
import { createSchematicRejectionEvidence } from './site-validation.js';

const MAX_TIER_BY_MODE = Object.freeze({
    delicate: 1,
    clearing: 3,
    raise: 4,
    grading: 5,
    destructive: 6,
});
const PLACEMENT_ARGUMENTS = Object.freeze(['mode', 'continuationPolicy', 'radius', 'threshold', 'strategy', 'step',
    'selection', 'bisectDepth', 'options', 'maxTier', 'minSpacing', 'gradingMaxCut', 'gradingMaxFill',
    'gradingMaxReads', 'gradingMaxEdits', 'elevation', 'lift']);

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;

function translateSchematic(schematic, origin) {
    const dx = origin.x - schematic.origin.x;
    const dy = origin.y - schematic.origin.y;
    const dz = origin.z - schematic.origin.z;
    return Object.freeze({ ...schematic, origin: Object.freeze({ ...origin }),
        cells: Object.freeze(schematic.cells.map((cell) => Object.freeze({ ...cell,
            position: Object.freeze({ x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz }) }))) });
}

function horizontalOrigins(origin, options, { includeOrigin = false } = {}) {
    const scopes = includeOrigin ? ['origin', 'disk'] : ['disk'];
    return generateCandidateOrigins({ origin, scopes, radius: options.radius, step: options.step,
        strategy: options.strategy, bisectDepth: options.bisectDepth });
}

function summaryFor(mode, evaluation) {
    if (mode === 'clearing') {
        const count = evaluation.obstructions ?? 0;
        return count ? `Clear ${count} vegetation block${count === 1 ? '' : 's'}` : 'No preparation edits';
    }
    if (mode === 'raise') {
        const count = evaluation.site.foundation?.length ?? 0;
        return count ? `Build a ${count}-block dirt foundation` : 'No foundation edits';
    }
    if (mode === 'grading') {
        const grading = evaluation.site.grading;
        const cuts = grading?.cuts.length ?? 0;
        const fills = grading?.fills.length ?? 0;
        return `Grade terrain (${cuts} cut, ${fills} fill block${cuts + fills === 1 ? '' : 's'})`;
    }
    if (mode === 'destructive') {
        const count = evaluation.obstructions ?? 0;
        return `Demolish ${count} existing block${count === 1 ? '' : 's'}; explicit confirmation required`;
    }
    return 'No preparation edits';
}

const isBudgetError = (error) => error?.code === 'SCHEMATIC_SITE_BUDGET';

function rankSiteRejection(requestedOrigin, placementOrigin, evidence, rank) {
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

function isCloserSiteRejection(candidate, incumbent) {
    return !incumbent || candidate.candidateDistanceSquared < incumbent.candidateDistanceSquared ||
        (candidate.candidateDistanceSquared === incumbent.candidateDistanceSquared && candidate.candidateRank < incumbent.candidateRank);
}

/** Find complete, read-only site alternatives through the canonical shared safety tiers. */
export async function findSchematicSites(bot, schematic, options = {}) {
    if (!schematic?.origin || !Array.isArray(schematic.cells)) {
        throw new TypeError('site discovery requires a compiled schematic with an origin and cells');
    }
    const placementArguments = Object.fromEntries(PLACEMENT_ARGUMENTS
        .filter((key) => Object.hasOwn(options, key)).map((key) => [key, options[key]]));
    const resolved = resolveSchematicPlacementOptions(placementArguments, options.config);
    const maximumTier = MAX_TIER_BY_MODE[resolved.maxTier];
    const requestedCount = resolved.options;
    const horizontalSearch = options.search === true || options.horizontalSearch === true;
    const scanContext = options.scanContext ?? createSchematicScanContext(bot, {
        attemptIdentity: options.attemptIdentity,
        isInterrupted: options.isInterrupted,
        now: options.now,
        yieldControl: options.yieldControl,
        maxWorldReads: options.maxWorldReads,
        maxDurationMs: options.maxDurationMs,
    });
    if (typeof scanContext.check !== 'function' || typeof scanContext.betweenCandidates !== 'function' ||
        typeof scanContext.readSnapshot !== 'function') {
        throw new TypeError('site discovery requires a shared schematic scan context');
    }
    scanContext.enableSnapshotReuse?.();
    if (maximumTier >= 5) scanContext.constrainWorldReads?.(resolved.gradingMaxReads);

    const candidates = [];
    const acceptedOrigins = new Set();
    let truncation = null;
    let stoppedAtTier = null;
    let closestRejection = null;
    let rejectionRank = 0;

    const hasSpacing = (origin) => candidates.every(({ origin: other }) =>
        Math.hypot(origin.x - other.x, origin.z - other.z) >= resolved.minSpacing);

    const attempt = async (tier, mode, origin) => {
        scanContext.check();
        const key = pointKey(origin);
        if (acceptedOrigins.has(key) || !hasSpacing(origin)) return false;
        const candidateRank = rejectionRank++;
        try {
            const evaluation = await evaluateSchematicSite(bot, translateSchematic(schematic, origin), {
                ...resolved,
                elevation: resolved.elevation,
                policy: mode,
                Vec3Class: options.Vec3Class,
                scanContext,
                attemptIdentity: scanContext.identity,
                isInterrupted: options.isInterrupted,
                now: options.now,
                yieldControl: options.yieldControl,
                maxWorldReads: Math.min(scanContext.maxWorldReads ?? 250_000,
                    mode === 'raise' ? 100_000 : 250_000),
                maxDurationMs: scanContext.maxDurationMs,
                // Candidate scopes belong to the finder, so each evaluator inspects one fixed origin.
                radius: 0,
                selection: 'first_valid',
            });
            if (!evaluation.complete || !evaluation.site?.complete) return false;
            const actualOrigin = evaluation.site.plan.origin;
            const actualKey = pointKey(actualOrigin);
            if (acceptedOrigins.has(actualKey) || !hasSpacing(actualOrigin)) return false;
            acceptedOrigins.add(actualKey);
            const destructive = mode === 'destructive';
            candidates.push(Object.freeze({
                index: candidates.length + 1,
                origin: Object.freeze({ ...actualOrigin }),
                baseOrigin: Object.freeze({ ...evaluation.baseOrigin }),
                effectiveOrigin: Object.freeze({ ...evaluation.effectiveOrigin }),
                elevation: evaluation.elevation,
                recommendedMode: mode,
                summary: summaryFor(mode, evaluation),
                stats: Object.freeze({ tier, reads: scanContext.stats.reads,
                    candidatesVisited: evaluation.search?.candidatesVisited ?? 1,
                    elapsedMs: scanContext.stats.elapsedMs }),
                requiresDemolitionConfirmation: destructive,
                warnings: Object.freeze(destructive ? ['Demolition requires separate explicit confirmation'] : []),
                evaluation,
            }));
            return true;
        } catch (error) {
            if (error?.code === 'SCHEMATIC_CLEAR_CANCELLED') throw error;
            if (isBudgetError(error)) {
                retainRejection(error.evidence, error.message, mode, origin, candidateRank,
                    Number.isSafeInteger(error.evidence?.evaluatedCandidates) && error.evidence.evaluatedCandidates > 0);
                truncation = Object.freeze({ code: error.code,
                    reason: /time budget|timed out/i.test(error.message) ? 'deadline' : 'read_budget',
                    message: error.message, reads: scanContext.stats.reads,
                    elapsedMs: scanContext.stats.elapsedMs });
                return false;
            }
            if (error?.code === 'SCHEMATIC_SITE_UNSAFE' || error?.code === 'SCHEMATIC_NO_SITE') {
                const evidence = error.evidence ?? (error.code === 'SCHEMATIC_SITE_UNSAFE'
                    ? createSchematicRejectionEvidence({
                        placementOrigin: { x: origin.x, y: origin.y + resolved.elevation, z: origin.z },
                        reason: 'policy_rejection',
                    }) : null);
                retainRejection(evidence, error.message, mode, origin, candidateRank, true);
                return false;
            }
            throw error;
        }
    };

    const acceptOrStop = async (tier, mode, origin) => {
        const accepted = await attempt(tier, mode, origin);
        const reachedCount = accepted && candidates.length >= requestedCount;
        if (reachedCount) stoppedAtTier = tier;
        return reachedCount;
    };

    try {
        const origin = { ...schematic.origin };
        if (maximumTier >= 1 && await acceptOrStop(1, 'delicate', origin)) return result();
        if (truncation || requestedCount === 1 && candidates.length) return result();

        if (maximumTier >= 2 && await acceptOrStop(2, 'clearing', origin)) return result();
        if (truncation || requestedCount === 1 && candidates.length) return result();

        if (maximumTier >= 3) {
            for (const candidateOrigin of horizontalOrigins(origin, resolved)) {
                if (candidateOrigin.dx === 0 && candidateOrigin.dz === 0) continue;
                if (await acceptOrStop(3, 'clearing', candidateOrigin)) return result();
                if (truncation) break;
                await scanContext.betweenCandidates();
            }
        }
        if (truncation || requestedCount === 1 && candidates.length) return result();

        if (maximumTier >= 4 && await acceptOrStop(4, 'raise', origin)) return result();
        if (truncation || requestedCount === 1 && candidates.length) return result();

        if (maximumTier >= 5) {
            for (const candidateOrigin of horizontalOrigins(origin, resolved, { includeOrigin: true })) {
                if (!horizontalSearch && (candidateOrigin.dx !== 0 || candidateOrigin.dz !== 0)) continue;
                if (await acceptOrStop(5, 'grading', candidateOrigin)) return result();
                if (truncation) break;
                await scanContext.betweenCandidates();
            }
        }
        if (truncation || requestedCount === 1 && candidates.length) return result();

        if (maximumTier >= 6) {
            const scope = horizontalSearch ? horizontalOrigins(origin, resolved, { includeOrigin: true }) : [origin];
            for (const candidateOrigin of scope) {
                if (await acceptOrStop(6, 'destructive', candidateOrigin)) return result();
                if (truncation) break;
                await scanContext.betweenCandidates();
            }
        }
        return result();
    } catch (error) {
        // Cancellation and identity invalidation never publish a selectable partial result.
        if (error?.code === 'SCHEMATIC_CLEAR_CANCELLED') throw error;
        if (!isBudgetError(error)) throw error;
        truncation ??= Object.freeze({ code: error.code,
            reason: /time budget|timed out/i.test(error.message) ? 'deadline' : 'read_budget',
            message: error.message, reads: scanContext.stats.reads, elapsedMs: scanContext.stats.elapsedMs });
        return result();
    }

    function result() {
        try { scanContext.check(); }
        catch (error) {
            // A known budget exhaustion may publish only previously completed candidates.
            if (!isBudgetError(error)) throw error;
            truncation ??= Object.freeze({ code: error.code,
                reason: /time budget|timed out/i.test(error.message) ? 'deadline' : 'read_budget',
                message: error.message, reads: scanContext.stats.reads, elapsedMs: scanContext.stats.elapsedMs });
        }
        const complete = truncation === null;
        const status = candidates.length === 0 ? 'no_safe_sites' :
            candidates.length < requestedCount ? 'fewer_than_requested' : 'found';
        return Object.freeze({ status, requested: requestedCount, maxTier: resolved.maxTier,
            candidates: Object.freeze([...candidates]), closestRejection, truncation, complete, stoppedAtTier,
            stats: scanContext.stats });
    }

    function retainRejection(evidence, message, mode, origin, rank, completeEvaluation) {
        if (!completeEvaluation || !evidence || evidence.reason === 'unavailable') return;
        const evaluatedOrigin = evidence.placementOrigin ?? { x: origin.x, y: origin.y + resolved.elevation, z: origin.z };
        if (!evaluatedOrigin || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(evaluatedOrigin[axis]))) return;
        const ranked = rankSiteRejection(schematic.origin, evaluatedOrigin, {
            ...evidence,
            ...(typeof message === 'string' ? { diagnostic: evidence.diagnostic ?? message.slice(0, 512) } : {}),
        }, rank);
        const suppliedResourceEvidence = evidence.reason === 'insufficient_resources';
        const rejection = Object.freeze({ ...ranked,
            mode,
            effectiveOrigin: Object.freeze({ ...evaluatedOrigin }),
            baseOrigin: suppliedResourceEvidence ? ranked.baseOrigin :
                Object.freeze({ x: evaluatedOrigin.x, y: evaluatedOrigin.y - resolved.elevation, z: evaluatedOrigin.z }),
            elevation: suppliedResourceEvidence ? ranked.elevation : resolved.elevation,
        });
        if (isCloserSiteRejection(rejection, closestRejection)) closestRejection = rejection;
    }
}

export const schematicFinderMaximumTier = MAX_TIER_BY_MODE;
