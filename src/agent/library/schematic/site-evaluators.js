import { createSchematicScanContext, planClearingSchematicSite, planRaiseSchematicSite } from './planner.js';
import { planDelicateSchematicSite, schematicAirNames, snapshotSchematicPlan,
    validateDelicatePlacementSupport } from './site-validation.js';

const EVALUATORS = Object.freeze(['delicate', 'clearing', 'raise']);
const evaluatorError = (code, message) => Object.assign(new Error(message), { code });
const keyOf = ({ x, y, z }) => `${x},${y},${z}`;

/** The single policy boundary used for every read-only site evaluation. */
export async function evaluateSchematicSite(bot, schematic, options = {}) {
    const policy = options.policy ?? options.mode;
    if (!EVALUATORS.includes(policy)) throw new RangeError(`unsupported schematic evaluation policy: ${policy}`);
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
    let result;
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
        result = await planClearingSchematicSite(bot, schematic, evaluation);
        break;
    case 'raise':
        result = await planRaiseSchematicSite(bot, schematic, evaluation);
        break;
    }
    scanContext.check();
    const stats = scanContext.stats;
    if (result.site.tracker) result.site.tracker.reads = Math.max(result.site.tracker.reads, stats.reads);
    return Object.freeze({ ...result, site: Object.freeze({ ...result.site,
        snapshots: Object.freeze([...result.site.snapshots]) }),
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
