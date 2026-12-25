import { createSchematicScanContext, planClearingSchematicSite, planRaiseSchematicSite, planSchematicSite } from './planner.js';
import { raisePlannerLimits } from './raise-planner.js';
import { assertSchematicHasOccupiedCells, planDelicateSchematicSite,
    applySchematicElevation, resolveSchematicCapabilities, validateDelicatePlacementSupport } from './site-validation.js';

const EVALUATORS = Object.freeze(['delicate', 'clearing', 'raise']);
const evaluatorError = (code, message) => Object.assign(new Error(message), { code });
const keyOf = ({ x, y, z }) => `${x},${y},${z}`;

/** The single policy boundary used for every read-only site evaluation. */
export async function evaluateSchematicSite(bot, schematic, options = {}) {
    const policy = options.policy ?? options.mode;
    if (!EVALUATORS.includes(policy)) throw new RangeError(`unsupported schematic evaluation policy: ${policy}`);
    assertSchematicHasOccupiedCells(schematic);
    const maxWorldReads = Math.min(options.maxWorldReads ?? 250_000, policy === 'raise' ? 100_000 : 250_000);
    const scanContext = options.scanContext ?? createSchematicScanContext(bot, {
        attemptIdentity: options.attemptIdentity ?? null,
        isInterrupted: options.isInterrupted,
        now: options.now,
        yieldControl: options.yieldControl,
        maxWorldReads,
        maxDurationMs: options.maxDurationMs,
    });
    if (typeof scanContext.enableSnapshotReuse !== 'function') {
        throw new TypeError('a valid shared schematic scan context is required');
    }
    scanContext.enableSnapshotReuse();
    const evaluation = { ...options, attemptIdentity: scanContext.identity, scanContext, policy };
    const normalizeRaisedCandidate = (candidate, elevation) => {
        if (!elevation) return candidate;
        const plan = candidate.site.plan;
        const baseOrigin = Object.freeze({ x: plan.origin.x, y: plan.origin.y - elevation, z: plan.origin.z });
        return Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site,
            plan: Object.freeze({ ...plan, baseOrigin }) }) });
    };
    const evaluateFixedSite = async (candidateSchematic, sharedContext) => {
        const fixed = { ...evaluation, attemptIdentity: sharedContext.identity, scanContext: sharedContext,
            search: false, horizontalSearch: false };
        let candidate;
        switch (policy) {
        case 'delicate':
            candidate = await planDelicateSchematicSite(bot, candidateSchematic, fixed);
            await validateDelicatePlacementSupport(bot, candidate, candidate.site.snapshots, {
                Vec3Class: options.Vec3Class,
                isInterrupted: options.isInterrupted,
                ...(options.now ? { now: options.now } : {}),
                ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
                maxWorldReads: sharedContext.maxWorldReads ?? 250_000,
                maxDurationMs: sharedContext.maxDurationMs ?? 2_000,
                scanContext: sharedContext,
            });
            return candidate;
        case 'clearing':
            return planClearingSchematicSite(bot, candidateSchematic, fixed);
        case 'raise':
            return normalizeRaisedCandidate(await planRaiseSchematicSite(bot, candidateSchematic, {
                ...fixed,
                requestedOrigin: schematic.origin,
                maxOriginY: schematic.origin.y + raisePlannerLimits.maxRise,
            }), evaluation.elevation ?? 0);
        }
    };

    let result;
    if (options.search === true) {
        result = await planSchematicSite(bot, schematic, { ...evaluation, search: true, evaluate: evaluateFixedSite });
        // Candidate policy planners receive the already-shifted anchor. Keep their
        // complete selected plan as the execution origin and avoid applying its X/Z
        // displacement a second time during ownership checks and placement.
        result = Object.freeze({ ...result, dx: 0, dz: 0,
            dy: result.site.plan.origin.y - schematic.origin.y });
    } else {
        switch (policy) {
        case 'delicate':
            result = await planDelicateSchematicSite(bot, schematic, evaluation);
            await validateDelicatePlacementSupport(bot, result, result.site.snapshots, {
                Vec3Class: options.Vec3Class,
                isInterrupted: options.isInterrupted,
                ...(options.now ? { now: options.now } : {}),
                ...(options.yieldControl ? { yieldControl: options.yieldControl } : {}),
                maxWorldReads: scanContext.maxWorldReads ?? 250_000,
                maxDurationMs: scanContext.maxDurationMs ?? 2_000,
                scanContext,
            });
            break;
        case 'clearing':
            result = await planClearingSchematicSite(bot,
                applySchematicElevation(schematic, evaluation.elevation ?? 0), evaluation);
            if (evaluation.elevation) result = Object.freeze({ ...result, dy: (result.dy ?? 0) + evaluation.elevation });
            break;
        case 'raise':
            result = normalizeRaisedCandidate(await planRaiseSchematicSite(bot,
                applySchematicElevation(schematic, evaluation.elevation ?? 0), {
                    ...evaluation,
                    requestedOrigin: schematic.origin,
                    maxOriginY: schematic.origin.y + raisePlannerLimits.maxRise,
                }), evaluation.elevation ?? 0);
            if (evaluation.elevation) result = Object.freeze({ ...result, dy: result.dy + evaluation.elevation });
            break;
        }
    }
    scanContext.check();
    const stats = scanContext.stats;
    if (result.site.tracker) result.site.tracker.reads = Math.max(result.site.tracker.reads, stats.reads);
    const capabilities = result.site.capabilities ?? resolveSchematicCapabilities(bot,
        Object.hasOwn(evaluation, 'allowMidAir') ? { allowMidAir: evaluation.allowMidAir } : {});
    return Object.freeze({ ...result, site: Object.freeze({ ...result.site,
        capabilities, snapshots: Object.freeze([...result.site.snapshots]) }),
    search: Object.freeze({ ...result.search, reads: stats.reads, scannedCells: stats.scannedCells,
        candidatesVisited: Math.max(result.search.candidatesVisited ?? 1, stats.candidatesVisited) }) });
}

/** Context-bound read helper shared by focused evaluator tests and policy implementations. */
export async function readSiteEvaluationSnapshot(bot, Vec3Class, position, scanContext) {
    if (typeof scanContext?.readSnapshot !== 'function') throw new TypeError('shared scan context required');
    const snapshot = await scanContext.readSnapshot(Vec3Class, position);
    if (!snapshot || snapshot.position && keyOf(snapshot.position) !== keyOf(position)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'A site evaluator returned a mismatched world snapshot');
    }
    return snapshot;
}

export const schematicSiteEvaluatorPolicies = EVALUATORS;
