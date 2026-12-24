import { captureSchematicAttemptIdentity, captureSchematicBlockState, isSchematicAttemptIdentityCurrent,
    assertSchematicAttemptCurrent, isClearableSiteObstruction, schematicAirNames, schematicCellMatches,
    schematicCellSatisfied, validateDelicatePlacementSupport, revalidateClearingSchematicSite,
    revalidateDelicateSchematicSite, verifiedSchematicDimensionBounds } from './site-validation.js';
import { revalidateRaiseCompletedSite, revalidateRaiseEdit, revalidateRaiseSchematicSite } from './raise-planner.js';
import { evaluateSchematicSite } from './site-evaluators.js';
import { resolveSchematicPlacementOptions } from './placement-options.js';
import { assertSchematicOperationRecoverySupported } from './operation-memory.js';

const activeOperations = new WeakMap();
const sameProperties = (left = {}, right = {}) => {
    const keys = Object.keys(left).sort();
    const other = Object.keys(right).sort();
    return keys.length === other.length && keys.every((key, index) => key === other[index] &&
        typeof left[key] === typeof right[key] && left[key] === right[key]);
};

function executionError(code, message) {
    return Object.assign(new Error(message), { code });
}

function sameSnapshot(left, right) {
    return Boolean(left && right && left.name === right.name && left.stateId === right.stateId &&
        left.attached === right.attached && left.diggable === right.diggable && left.boundingBox === right.boundingBox &&
        left.hardness === right.hardness && JSON.stringify(left.tags) === JSON.stringify(right.tags) &&
        sameProperties(left.properties, right.properties));
}

function readExactBlock(bot, Vec3Class, position) {
    let block;
    try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
    catch { block = null; }
    return Object.freeze({ block, snapshot: captureSchematicBlockState(bot, block, position) });
}

function readExact(bot, Vec3Class, position) {
    return readExactBlock(bot, Vec3Class, position).snapshot;
}

function defaultCleanup(bot) {
    bot.stopDigging?.();
    if (typeof bot.pathfinder?.setGoal === 'function') bot.pathfinder.setGoal(null);
    else bot.pathfinder?.stop?.();
}

function selectedOrigin(candidate) {
    return Object.freeze({ x: candidate.site.plan.origin.x + candidate.dx,
        y: candidate.site.plan.origin.y, z: candidate.site.plan.origin.z + candidate.dz });
}

function operationRecordFor(input, candidate, mode) {
    if (!input) return null;
    return Object.freeze({ ...input, origin: selectedOrigin(candidate), mode });
}

async function executeMode(bot, schematic, options, mode, continuationCandidate = null) {
    const { Vec3Class, placeCell, digObstruction, settle = async () => {}, cleanup = defaultCleanup,
        stop = () => {}, isInterrupted = () => Boolean(bot?.interrupt_code), requestClearConsent = () => false,
        isClearSiteCurrent = () => true, validateContinuationSupport, operationMemory, operationRecord,
        sourceIdentity = schematic, planOptions = {}, now, yieldControl, maxWorldReads, maxDurationMs } = options;
    assertSchematicOperationRecoverySupported(operationRecord);
    if (!bot || (typeof bot !== 'object' && typeof bot !== 'function')) throw new TypeError('connected bot required');
    if (typeof Vec3Class !== 'function' || typeof placeCell !== 'function') {
        throw new TypeError('vector implementation and one-cell placement adapter are required');
    }
    if (typeof cleanup !== 'function' || typeof stop !== 'function' || typeof settle !== 'function' ||
        typeof isInterrupted !== 'function' || typeof requestClearConsent !== 'function' ||
        typeof isClearSiteCurrent !== 'function' ||
        (validateContinuationSupport !== undefined && typeof validateContinuationSupport !== 'function')) {
        throw new TypeError('execution lifecycle callbacks must be functions');
    }
    if (activeOperations.has(bot)) {
        const active = activeOperations.get(bot);
        active.cancelled = true;
        active.reason = 'replacement';
        try { active.stop(); } catch { /* The owner check remains authoritative if adapter cleanup fails. */ }
        throw executionError('SCHEMATIC_OPERATION_BUSY', 'A schematic operation is already active for this bot');
    }

    const identity = continuationCandidate?.site?.attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const operation = { identity, cancelled: false, reason: null, stop };
    activeOperations.set(bot, operation);
    let memoryIdentity = null;
    let candidate = continuationCandidate;
    const lifecycleOptions = { Vec3Class, isInterrupted: () => isInterrupted() || operation.cancelled ||
        (operationMemory && memoryIdentity !== null && !operationMemory.isCurrent(memoryIdentity)),
    ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
    ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) };
    const check = () => {
        if (operation.cancelled) throw executionError('SCHEMATIC_CLEAR_CANCELLED', `Schematic operation cancelled: ${operation.reason ?? 'cancelled'}`);
        assertSchematicAttemptCurrent(bot, identity, lifecycleOptions.isInterrupted);
    };
    const cleanupOnce = async () => {
        if (operation.cleaned) return;
        operation.cleaned = true;
        try { stop(); } catch { /* Cleanup still gets a chance to release the other adapter. */ }
        await cleanup({ bot, reason: operation.reason ?? 'finished' });
    };

    try {
        if (operationMemory) {
            if (typeof operationMemory.beginOperation !== 'function' || typeof operationMemory.update !== 'function' ||
                typeof operationMemory.isCurrent !== 'function') throw new TypeError('schematic operation memory API is invalid');
            memoryIdentity = operationMemory.beginOperation();
            if (!operationRecord && !await operationMemory.delete(memoryIdentity)) {
                throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Previous continuation memory could not be invalidated');
            }
        }
        if (!candidate) {
            const evaluationOptions = { ...planOptions, policy: mode, ...lifecycleOptions, attemptIdentity: identity };
            candidate = await evaluateSchematicSite(bot, schematic, evaluationOptions);
        }
        check();
        if (!candidate?.complete || candidate.site?.complete !== true || candidate.site.attemptIdentity !== identity ||
            !candidate.site.plan || !Array.isArray(candidate.site.snapshots) ||
            candidate.site.snapshots.length !== candidate.site.plan.cells.length) {
            throw executionError('SCHEMATIC_SITE_UNSAFE', 'Only a complete, owned schematic candidate can be executed');
        }
        if (operationMemory && operationRecord) {
            const summary = operationRecordFor(operationRecord, candidate, mode);
            if (!await operationMemory.update(memoryIdentity, summary)) {
                throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Schematic operation could not claim continuation memory');
            }
            check();
        }

        const revalidate = mode === 'raise' ? revalidateRaiseSchematicSite :
            mode === 'clearing' ? revalidateClearingSchematicSite : revalidateDelicateSchematicSite;
        const fresh = mode === 'raise' ? await revalidateRaiseSchematicSite(bot, candidate, lifecycleOptions) :
            await revalidate(bot, candidate, lifecycleOptions);
        check();
        const snapshots = [...fresh.snapshots];
        const plan = candidate.site.plan;
        const clearable = [];
        if (mode === 'clearing') {
            for (let index = 0; index < plan.cells.length; index++) {
                const observed = snapshots[index];
                const cell = plan.cells[index];
                if (!schematicCellMatches(observed, cell) && !schematicAirNames.has(observed.name)) {
                    if (!isClearableSiteObstruction(observed)) {
                        throw executionError('SCHEMATIC_SITE_UNSAFE', 'Only reviewed vegetation may be cleared');
                    }
                    clearable.push(Object.freeze({ index, position: observed.position, name: observed.name }));
                }
            }
            if (clearable.length && typeof digObstruction !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Clearing requires the safe one-cell dig adapter');
            }
            if (clearable.length) {
                const accepted = await requestClearConsent(Object.freeze({ bot, obstructions: Object.freeze(clearable),
                    sourceIdentity, identity }));
                check();
                if (accepted !== true || !isClearSiteCurrent()) {
                    throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Fresh clearing consent was declined or invalidated');
                }
                const afterConsent = await revalidateClearingSchematicSite(bot, candidate, lifecycleOptions);
                check();
                if (afterConsent.snapshots.some((snapshot, index) => !sameSnapshot(snapshot, snapshots[index]))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'The selected site changed after clearing consent');
                }
            }
        }

        if (mode === 'raise') {
            for (const foundation of candidate.site.foundation) {
                check();
                const target = await revalidateRaiseEdit(bot, candidate,
                    { kind: 'foundation', cell: foundation, position: foundation.position }, lifecycleOptions);
                check();
                if (schematicAirNames.has(target.name)) {
                    await placeCell(Object.freeze({ bot, cell: foundation, position: foundation.position, Vec3Class,
                        sourceIdentity, validateLifecycle: check }));
                    check();
                    await settle({ bot, cell: foundation, position: foundation.position });
                    check();
                    const placed = readExact(bot, Vec3Class, foundation.position);
                    if (!schematicCellMatches(placed, foundation)) {
                        throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Raise foundation placement was not confirmed at ${foundation.position.x},${foundation.position.y},${foundation.position.z}`);
                    }
                }
            }
        }

        const completed = new Set();
        for (const plannedCell of plan.cells) {
            const cell = candidate.dx === 0 && candidate.dz === 0 ? plannedCell : Object.freeze({ ...plannedCell,
                position: Object.freeze({ x: plannedCell.position.x + candidate.dx, y: plannedCell.position.y,
                    z: plannedCell.position.z + candidate.dz }) });
            check();
            let expected = snapshots[cell.index];
            if (continuationCandidate) {
                if (schematicCellSatisfied(expected, cell)) { completed.add(cell.index); continue; }
                if (schematicAirNames.has(cell.name) || !schematicAirNames.has(expected.name)) {
                    throw executionError('SCHEMATIC_CONTINUATION_CONFLICT', `Continuation found a conflicting cell at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                if (typeof validateContinuationSupport !== 'function') {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', 'Continuation requires a verifier for every missing cell support');
                }
                if (await validateContinuationSupport({ bot, cell, candidate, snapshots, identity, phase: 'before-place' }) !== true) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Continuation support changed before placement at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                check();
            } else if (mode === 'raise') {
                expected = await revalidateRaiseEdit(bot, candidate, { kind: 'schematic', cell, position: cell.position }, lifecycleOptions);
                check();
                if (schematicCellSatisfied(expected, cell)) { completed.add(cell.index); continue; }
            } else {
                expected = readExact(bot, Vec3Class, cell.position);
                check();
                if (!sameSnapshot(expected, snapshots[cell.index])) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Schematic cell changed immediately before edit at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                if (mode === 'delicate' && !schematicCellSatisfied(expected, cell) && !schematicAirNames.has(expected.name)) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', 'Delicate placement cannot replace a non-air state');
                }
                if (mode === 'clearing' && !schematicCellMatches(expected, cell) && !schematicAirNames.has(expected.name) &&
                    !clearable.some(({ index }) => index === cell.index)) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', 'Clearing encountered an unreviewed obstruction');
                }
                if (schematicCellSatisfied(expected, cell)) { completed.add(cell.index); continue; }
            }

            if (mode === 'delicate') {
                const currentSnapshots = [...snapshots];
                currentSnapshots[cell.index] = expected;
                await validateDelicatePlacementSupport(bot, candidate, currentSnapshots, { ...lifecycleOptions, cellIndex: cell.index });
                check();
            }
            if (mode === 'clearing' && !schematicCellMatches(expected, cell) && !schematicAirNames.has(expected.name)) {
                const immediate = readExactBlock(bot, Vec3Class, cell.position);
                check();
                if (!clearable.some(({ index }) => index === cell.index) || !isClearSiteCurrent() ||
                    !isClearableSiteObstruction(immediate.snapshot) || !sameSnapshot(immediate.snapshot, expected)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Reviewed vegetation changed immediately before clearing');
                }
                await digObstruction(Object.freeze({ bot, cell, position: cell.position, block: immediate.block, sourceIdentity }));
                check();
                expected = readExact(bot, Vec3Class, cell.position);
                if (!schematicAirNames.has(expected.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Clearing was not confirmed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                snapshots[cell.index] = expected;
                if (schematicAirNames.has(cell.name)) {
                    completed.add(cell.index);
                    continue;
                }
            }

            // This exact-state read is deliberately the final world observation before each placement.
            const beforePlace = mode === 'raise' ? await revalidateRaiseEdit(bot, candidate,
                { kind: 'schematic', cell, position: cell.position }, lifecycleOptions) : readExact(bot, Vec3Class, cell.position);
            check();
            if (mode === 'raise' ? !schematicAirNames.has(beforePlace.name) : !sameSnapshot(beforePlace, expected)) {
                throw executionError('SCHEMATIC_SITE_CHANGED', `Schematic target changed immediately before placement at ${cell.position.x},${cell.position.y},${cell.position.z}`);
            }
            await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class, sourceIdentity,
                validateLifecycle: check }));
            check();
            await settle({ bot, cell, position: cell.position });
            check();
            const placed = readExact(bot, Vec3Class, cell.position);
            if (!schematicCellMatches(placed, cell)) {
                throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Placement was not confirmed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
            }
            snapshots[cell.index] = placed;
            completed.add(cell.index);
        }

        const finalValidation = mode === 'raise' ? revalidateRaiseCompletedSite(bot, candidate, lifecycleOptions) :
            await (mode === 'clearing' ? revalidateClearingSchematicSite : revalidateDelicateSchematicSite)(bot,
                { ...candidate, site: { ...candidate.site, snapshots: Object.freeze(snapshots) } }, lifecycleOptions);
        check();
        if (finalValidation.snapshots.some((snapshot, index) => !schematicCellSatisfied(snapshot, plan.cells[index]))) {
            throw executionError('SCHEMATIC_SITE_CHANGED', 'Final build-volume validation found an unexpected state');
        }
        await cleanupOnce();
        check();
        const firstMissingIndex = continuationCandidate ? continuationCandidate.site.plan.cells.find((cell) =>
            !schematicCellSatisfied(continuationCandidate.site.snapshots[cell.index], cell))?.index ?? null : null;
        return Object.freeze({ status: continuationCandidate && firstMissingIndex === null ? 'already-complete' : 'completed',
            mode, origin: selectedOrigin(candidate), recovery: null,
            ...(continuationCandidate ? { firstMissingIndex } : {}),
            completedWork: Object.freeze([...completed].sort((a, b) => a - b)) });
    } catch (error) {
        try { await cleanupOnce(); } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Schematic operation and cleanup both failed');
        }
        throw error;
    } finally {
        if (activeOperations.get(bot) === operation) activeOperations.delete(bot);
    }
}

/** Resolve and execute one safe core placement policy. */
export function executeSchematic(bot, schematic, { placementOptions = {}, config, ...executionOptions } = {}) {
    const hasResolutionMetadata = Object.hasOwn(placementOptions, 'modeSource') || Object.hasOwn(placementOptions, 'sources') ||
        Object.hasOwn(placementOptions, 'allowsReviewedVegetationClearing');
    let resolved;
    if (hasResolutionMetadata) {
        const keys = ['mode', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth'];
        const sourceNames = new Set(['argument', 'settings', 'default']);
        if (keys.some((key) => !Object.hasOwn(placementOptions, key)) ||
            !placementOptions.sources || typeof placementOptions.sources !== 'object' || Array.isArray(placementOptions.sources) ||
            Object.keys(placementOptions.sources).length !== keys.length ||
            keys.some((key) => !sourceNames.has(placementOptions.sources[key])) ||
            placementOptions.modeSource !== placementOptions.sources.mode ||
            placementOptions.allowsReviewedVegetationClearing !== (placementOptions.mode === 'clearing')) {
            throw new TypeError('resolved schematic placement options contain invalid provenance metadata');
        }
        const checked = resolveSchematicPlacementOptions(Object.fromEntries(keys.map((key) => [key, placementOptions[key]])), config);
        if (keys.some((key) => checked[key] !== placementOptions[key])) {
            throw new TypeError('resolved schematic placement options failed value validation');
        }
        resolved = Object.freeze({ ...checked, modeSource: placementOptions.modeSource,
            sources: Object.freeze({ ...placementOptions.sources }),
            allowsReviewedVegetationClearing: placementOptions.allowsReviewedVegetationClearing });
    } else {
        resolved = resolveSchematicPlacementOptions(placementOptions, config);
    }
    if (resolved.mode === 'raise') verifiedSchematicDimensionBounds(bot);
    const planOptions = { ...executionOptions.planOptions, radius: resolved.radius, threshold: resolved.threshold, strategy: resolved.strategy,
        step: resolved.step, selection: resolved.selection, bisectDepth: resolved.bisectDepth };
    if (Object.hasOwn(planOptions, 'search') || Object.hasOwn(planOptions, 'horizontalSearch')) {
        const search = planOptions.search === true || planOptions.horizontalSearch === true;
        planOptions.search = search;
        planOptions.horizontalSearch = search;
    }
    return executeMode(bot, schematic, { ...executionOptions, planOptions }, resolved.mode);
}

/** Continue only a fresh, fixed-site analysis produced by continuation.js. */
export async function executeSchematicContinuation(bot, candidate, options = {}) {
    assertSchematicOperationRecoverySupported(options.operationRecord);
    if (!candidate?.site?.plan || candidate.complete !== true || candidate.site.complete !== true) {
        throw executionError('SCHEMATIC_CONTINUATION_INVALID', 'A complete continuation analysis is required');
    }
    return await executeMode(bot, candidate.site.plan, { ...options, operationMemory: null, operationRecord: null }, 'delicate', candidate);
}

/** Stop active work without making it resumable. */
export function cancelSchematicExecution(bot, reason = 'explicit-stop') {
    const operation = activeOperations.get(bot);
    if (!operation) return false;
    operation.cancelled = true;
    operation.reason = reason;
    try { operation.stop(); } catch { /* Cancellation remains effective even when adapters fail. */ }
    return true;
}
