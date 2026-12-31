import { clearingPlannerLimits, createSchematicScanContext, planClearingSchematicSite, planRaiseSchematicSite, planSchematicSite } from './planner.js';
import { raisePlannerLimits } from './raise-planner.js';
import { planDelicateSchematicSite, schematicAirNames, snapshotSchematicPlan,
    assertSchematicHasOccupiedCells, applySchematicElevation, isSafeDestructiveSiteCell,
    isUnsafeSchematicPreparationHazard, resolveSchematicCapabilities, schematicSiteLimits } from './site-validation.js';

const EVALUATORS = Object.freeze(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
const evaluatorError = (code, message) => Object.assign(new Error(message), { code });
const keyOf = ({ x, y, z }) => `${x},${y},${z}`;

/** Read-only full-footprint destructive preflight; authorization and execution belong to later layers. */
export async function planDestructiveSchematicSite(bot, schematic, { Vec3Class, scanContext, attemptIdentity } = {}) {
    if (typeof Vec3Class !== 'function' || typeof scanContext?.readSnapshot !== 'function') {
        throw new TypeError('destructive evaluation requires a vector implementation and shared scan context');
    }
    const plan = snapshotSchematicPlan(schematic);
    const identity = scanContext.identity;
    if (attemptIdentity && identity !== attemptIdentity) {
        throw new TypeError('destructive evaluation identity does not match its scan context');
    }
    const feet = bot?.entity?.position;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'Cannot protect live bot footing for destructive evaluation');
    }
    const footingPosition = Object.freeze({ x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) });
    const snapshots = [];
    for (const cell of plan.cells) {
        scanContext.check();
        snapshots.push(await readSiteEvaluationSnapshot(bot, Vec3Class, cell.position, scanContext));
    }
    for (let z = 0; z < plan.size.z; z++) for (let x = 0; x < plan.size.x; x++) {
        scanContext.check();
        const position = { x: plan.origin.x + x, y: plan.origin.y + plan.size.y, z: plan.origin.z + z };
        const snapshot = await readSiteEvaluationSnapshot(bot, Vec3Class, position, scanContext);
        if (!schematicAirNames.has(snapshot.name)) {
            throw evaluatorError('SCHEMATIC_SITE_UNSAFE',
                `Destructive rebuild refuses an occupied outside top boundary at ${position.x},${position.y},${position.z}`);
        }
    }
    const footing = await readSiteEvaluationSnapshot(bot, Vec3Class, footingPosition, scanContext);
    for (let index = 0; index < plan.cells.length; index++) {
        const cell = plan.cells[index];
        const snapshot = snapshots[index];
        if (!schematicAirNames.has(snapshot.name) && !isSafeDestructiveSiteCell(snapshot, { bot, position: cell.position })) {
            throw evaluatorError('SCHEMATIC_SITE_UNSAFE',
                `Destructive preflight found an unsafe, protected, or bot-support block at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        if (schematicAirNames.has(snapshot.name) && isUnsafeSchematicPreparationHazard(snapshot)) {
            throw evaluatorError('SCHEMATIC_SITE_UNSAFE',
                `Destructive preflight found unsafe attached data or state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
    }
    if (footing.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(footing)) {
        throw evaluatorError('SCHEMATIC_SITE_UNSAFE', 'Live bot footing is not a verified safe solid support');
    }
    scanContext.check();
    const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), footing,
        footingPosition, complete: true });
    const occupied = snapshots.filter((snapshot) => !schematicAirNames.has(snapshot.name)).length;
    return Object.freeze({ dx: 0, dy: 0, dz: 0, obstructions: occupied, complete: true, site,
        search: Object.freeze({ reads: scanContext.stats.reads, candidatesVisited: 1, candidatesTotal: 1,
            strategy: 'fixed', selection: 'first_valid' }) });
}

/** The single policy boundary used for every read-only site evaluation. */
export async function evaluateSchematicSite(bot, schematic, options = {}) {
    const policy = options.policy ?? options.mode;
    if (!EVALUATORS.includes(policy)) throw new RangeError(`unsupported schematic evaluation policy: ${policy}`);
    if (policy !== 'clearing') assertSchematicHasOccupiedCells(schematic);
    const policyReadLimit = policy === 'raise' ? raisePlannerLimits.maxWorldReads :
        policy === 'delicate' ? schematicSiteLimits.maxWorldReads : clearingPlannerLimits.maxWorldReads;
    const maxWorldReads = Math.min(options.maxWorldReads ?? policyReadLimit, policyReadLimit);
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
    if (policy === 'grading') {
        const gradingMaxReads = options.gradingMaxReads ?? 16_384;
        if (!Number.isSafeInteger(gradingMaxReads) || gradingMaxReads < 1) {
            throw new RangeError('grading read budget must be a positive safe integer');
        }
        scanContext.constrainWorldReads?.(gradingMaxReads);
    }
    const evaluation = { ...options, maxWorldReads, attemptIdentity: scanContext.identity, scanContext, policy };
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
            return candidate;
        case 'clearing': {
            candidate = await planClearingSchematicSite(bot,
                applySchematicElevation(candidateSchematic, evaluation.elevation ?? 0), fixed);
            return evaluation.elevation
                ? Object.freeze({ ...candidate, dy: (candidate.dy ?? 0) + evaluation.elevation }) : candidate;
        }
        case 'raise': {
            candidate = normalizeRaisedCandidate(await planRaiseSchematicSite(bot,
                applySchematicElevation(candidateSchematic, evaluation.elevation ?? 0), {
                ...fixed,
                requestedOrigin: schematic.origin,
                maxOriginY: schematic.origin.y + raisePlannerLimits.maxRise,
            }), evaluation.elevation ?? 0);
            return evaluation.elevation
                ? Object.freeze({ ...candidate, dy: (candidate.dy ?? 0) + evaluation.elevation }) : candidate;
        }
        case 'grading': {
            const { planTerrainGradingSite } = await import('./terrain-grading.js');
            candidate = await planTerrainGradingSite(bot,
                applySchematicElevation(candidateSchematic, evaluation.elevation ?? 0), fixed);
            return evaluation.elevation
                ? Object.freeze({ ...candidate, dy: (candidate.dy ?? 0) + evaluation.elevation }) : candidate;
        }
        case 'destructive':
            return planDestructiveSchematicSite(bot,
                applySchematicElevation(candidateSchematic, evaluation.elevation ?? 0), fixed);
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
        result = await evaluateFixedSite(schematic, scanContext);
    }
    scanContext.check();
    const stats = scanContext.stats;
    if (result.site.tracker) result.site.tracker.reads = Math.max(result.site.tracker.reads, stats.reads);
    const capabilities = result.site.capabilities ?? resolveSchematicCapabilities(bot,
        Object.hasOwn(evaluation, 'allowMidAir') ? { allowMidAir: evaluation.allowMidAir } : {});
    const effectiveOrigin = Object.freeze({ ...result.site.plan.origin });
    const elevation = evaluation.elevation ?? 0;
    const baseOrigin = result.site.plan.baseOrigin ?? Object.freeze({ ...effectiveOrigin,
        y: effectiveOrigin.y - elevation });
    return Object.freeze({ ...result, site: Object.freeze({ ...result.site,
        capabilities, snapshots: Object.freeze([...result.site.snapshots]) }),
    baseOrigin, effectiveOrigin, elevation,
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
