import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { assertRaiseEntitiesClear, assertSchematicAttemptCurrent, captureSchematicBlockState,
    createSchematicRejectionEvidence, isClearableSiteObstruction, isSchematicSupportSurface, isStableRaiseGround,
    registeredBlockTags, sameSchematicBlockState, schematicAirNames, schematicCellMatches,
    schematicCellSatisfied, snapshotSchematicPlan, verifiedSchematicDimensionBounds } from './site-validation.js';

const MAX_FOOTPRINT = 256;
const MAX_HEIGHT = 64;
const MAX_RISE = 32;
const MAX_GROUND_DEPTH = 32;
const MAX_PLANNED_EDITS = 4_096;
const MAX_WORLD_READS = 100_000;
const MAX_DURATION_MS = 2_000;
const MAX_ENTITIES = 4_096;
const PLACEMENT_REACH = 4.5;
const SUPPORTS = Object.freeze([
    { dx: -1, dy: 0, dz: 0 }, { dx: 1, dy: 0, dz: 0 }, { dx: 0, dy: -1, dz: 0 },
    { dx: 0, dy: 1, dz: 0 }, { dx: 0, dy: 0, dz: -1 }, { dx: 0, dy: 0, dz: 1 },
]);

const raiseError = (code, message) => Object.assign(new Error(message), { code });
const pointKey = ({ x, y, z }) => `${x},${y},${z}`;
const defaultYield = () => yieldToEvents();

function raiseEvidence(placementOrigin, evidence = null) {
    return createSchematicRejectionEvidence({
        placementOrigin,
        reason: evidence?.reason ?? 'policy_rejection',
        blocker: evidence?.blocker,
        observationPosition: evidence?.observationPosition,
        missingSupportCount: evidence?.missingSupportCount,
        clearing: evidence?.remedy?.clearing,
        destructive: evidence?.remedy?.destructive,
    });
}

function createInspection(bot, identity, { Vec3Class, now, yieldControl, maxWorldReads, maxDurationMs,
    startedAt = null, isInterrupted = () => Boolean(bot?.interrupt_code), scanContext = null }) {
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function') {
        throw new TypeError('raise planning requires read-only block inspection and a vector implementation');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function' ||
        !Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_WORLD_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('raise inspection budgets may only be reduced from the design maximums');
    }
    const started = startedAt ?? now();
    if (!Number.isFinite(started)) throw new TypeError('monotonic clock must return a finite number');
    const cache = new Map();
    const tracker = { reads: 0, started, maxWorldReads, maxDurationMs, now, Vec3Class };
    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const current = now();
        if (!Number.isFinite(current)) throw new TypeError('monotonic clock must return a finite number');
        if (current - started >= maxDurationMs) {
            throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise inspection exceeded its two-second budget; no site was selected');
        }
    };
    const read = (position, { fresh = false } = {}) => {
        check();
        const key = pointKey(position);
        if (!fresh && scanContext) {
            return scanContext.readSnapshot(Vec3Class, position, { readCeiling: maxWorldReads });
        }
        if (!fresh && cache.has(key)) return cache.get(key);
        if (tracker.reads >= maxWorldReads) {
            throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise inspection exceeded its 100000-read budget; no site was selected');
        }
        tracker.reads++;
        let block;
        try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
        catch { block = null; }
        check();
        const snapshot = captureSchematicBlockState(bot, block, position);
        if (!fresh) cache.set(key, snapshot);
        return snapshot;
    };
    return { tracker, cache, check, read, yieldControl };
}

function raisedPlan(plan, y) {
    const origin = Object.freeze({ x: plan.origin.x, y, z: plan.origin.z });
    const cells = plan.cells.map((cell) => Object.freeze({ ...cell,
        position: Object.freeze({ x: cell.position.x, y: cell.position.y + (y - plan.origin.y), z: cell.position.z }) }));
    return Object.freeze({ size: plan.size, origin, cells: Object.freeze(cells) });
}

function dirtState(bot) {
    const definition = bot.registry?.blocksByName?.dirt;
    const stateId = definition?.defaultState;
    const indexed = Number.isSafeInteger(stateId) ? bot.registry?.blocksByStateId?.[stateId] : null;
    if (!definition || definition.name !== 'dirt' || !Number.isSafeInteger(stateId) || stateId < 0 || indexed !== definition ||
        definition.boundingBox !== 'block') {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', 'Active registry does not prove a canonical full-block dirt foundation state');
    }
    return Object.freeze({ name: 'dirt', stateId, properties: Object.freeze({}), boundingBox: 'block',
        attached: '[null,null,null,null]', diggable: true });
}

function entityList(bot) {
    const entities = bot?.entities;
    if (!entities || typeof entities !== 'object' || Array.isArray(entities)) {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', 'Raise requires an inspectable active entity set');
    }
    const values = Object.values(entities);
    if (values.length > MAX_ENTITIES) throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise entity inspection exceeded 4096 entities');
    return values;
}

function assertReach(bot, supportPosition) {
    const entity = bot?.entity;
    const position = entity?.position;
    const eyeHeight = entity?.eyeHeight ?? 1.62;
    if (!position || ![position.x, position.y, position.z, eyeHeight].every(Number.isFinite) || eyeHeight <= 0) {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', 'Raise cannot prove placement reach from the active bot position');
    }
    const dx = position.x - (supportPosition.x + 0.5);
    const dy = position.y + eyeHeight - (supportPosition.y + 0.5);
    const dz = position.z - (supportPosition.z + 0.5);
    if (Math.hypot(dx, dy, dz) > PLACEMENT_REACH) {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', 'Raise contains an edit whose placement support is outside direct reach');
    }
}

function supportSnapshotFromCell(bot, cell) {
    const definition = bot.registry?.blocksByStateId?.[cell.stateId];
    const named = bot.registry?.blocksByName?.[cell.name];
    if (!definition || definition !== named || definition.name !== cell.name) {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', `Active registry does not support ${cell.name} for raise placement`);
    }
    return Object.freeze({ position: cell.position, name: cell.name, stateId: cell.stateId,
        properties: cell.properties, attached: '[null,null,null,null]', diggable: definition.diggable,
        boundingBox: definition.boundingBox, blockEntity: definition.blockEntity,
        blockEntityType: definition.blockEntityType, interactive: definition.interactive,
        gravity: definition.gravity, falling: definition.falling, replaceable: definition.replaceable,
        tags: registeredBlockTags(bot, { name: cell.name, stateId: cell.stateId }) });
}

async function proveOrderedSupport(bot, plan, snapshots, foundation, dirt, inspection) {
    const simulated = new Map();
    for (let index = 0; index < plan.cells.length; index++) simulated.set(pointKey(plan.cells[index].position), snapshots[index]);
    for (const cell of foundation) simulated.set(pointKey(cell.position), await inspection.read(cell.position));
    const scheduled = [
        ...foundation.map((cell) => ({ kind: 'foundation', cell, supportState: dirt })),
        ...plan.cells.filter((cell, index) => !schematicAirNames.has(cell.name) &&
            !schematicCellMatches(snapshots[index], cell)).map((cell) => ({ kind: 'schematic', cell,
            supportState: supportSnapshotFromCell(bot, cell) })),
    ];
    for (const edit of scheduled) {
        const { position } = edit.cell;
        let support = null;
        for (const direction of SUPPORTS) {
            const neighbor = { x: position.x + direction.dx, y: position.y + direction.dy, z: position.z + direction.dz };
            const key = pointKey(neighbor);
            let snapshot = simulated.get(key);
            if (!snapshot) snapshot = await inspection.read(neighbor);
            if (isSchematicSupportSurface(snapshot, snapshot, { requireStable: true })) {
                support = snapshot;
                break;
            }
        }
        if (!support) throw raiseError('SCHEMATIC_SITE_UNSAFE',
            `Raise cannot prove a full-block placement support at ${position.x},${position.y},${position.z}`);
        assertReach(bot, support.position);
        simulated.set(pointKey(position), Object.freeze({ ...edit.supportState, position }));
    }
    return scheduled;
}

async function inspectGround(bot, plan, bounds, inspection, preparationObstructions) {
    const lowestOccupiedY = plan.cells.reduce((lowest, cell) => schematicAirNames.has(cell.name)
        ? lowest : Math.min(lowest, cell.position.y), Infinity);
    if (!Number.isFinite(lowestOccupiedY)) return null;

    const footprint = new Map();
    for (const cell of plan.cells) {
        if (!schematicAirNames.has(cell.name) && cell.position.y === lowestOccupiedY) {
            footprint.set(`${cell.position.x},${cell.position.z}`, { x: cell.position.x, z: cell.position.z });
        }
    }

    const columns = [];
    const foundation = [];
    const missingSupport = [];
    const orderedFootprint = [...footprint.values()].sort((a, b) => a.z - b.z || a.x - b.x);
    for (const { x, z } of orderedFootprint) {
        let ground = null;
        let blocker = null;
        const lowest = Math.max(bounds.minY, lowestOccupiedY - MAX_GROUND_DEPTH);
        for (let y = lowestOccupiedY - 1; y >= lowest; y--) {
            const position = { x, y, z };
            const snapshot = await inspection.read(position);
            if (isStableRaiseGround(snapshot)) { ground = snapshot; break; }
            if (!schematicAirNames.has(snapshot.name)) {
                if (isClearableSiteObstruction(snapshot)) {
                    preparationObstructions.set(pointKey(position), Object.freeze({ position: Object.freeze({ ...position }),
                        snapshot, index: null }));
                } else {
                    blocker = { snapshot, position };
                    break;
                }
            }
        }
        if (blocker) {
            return { columns, foundation, overBudget: false, rejectionEvidence: createSchematicRejectionEvidence({
                placementOrigin: plan.origin, reason: 'obstruction',
                blocker: { name: blocker.snapshot.name, position: blocker.position },
                clearing: isClearableSiteObstruction(blocker.snapshot) ? 'could_help_with_consent' : 'cannot_help',
                destructive: 'unavailable',
            }) };
        }
        if (!ground) {
            missingSupport.push({ x, y: lowestOccupiedY - 1, z });
            continue;
        }
        const depth = lowestOccupiedY - ground.position.y - 1;
        if (depth < 0 || depth > MAX_GROUND_DEPTH) return null;
        const column = Object.freeze({ x, z, groundY: ground.position.y, ground });
        columns.push(column);
        // Leading declared-air cells may become planned foundation, but their initial
        // observations still pass the complete-grid obstruction checks below.
        for (let y = ground.position.y + 1; y < lowestOccupiedY; y++) {
            const position = Object.freeze({ x, y, z });
            const snapshot = await inspection.read(position);
            if (!schematicAirNames.has(snapshot.name)) {
                if (!isClearableSiteObstruction(snapshot)) {
                    return { columns, foundation, overBudget: false, rejectionEvidence: createSchematicRejectionEvidence({
                        placementOrigin: plan.origin, reason: 'obstruction',
                        blocker: { name: snapshot.name, position }, clearing: 'cannot_help', destructive: 'unavailable',
                    }) };
                }
                preparationObstructions.set(pointKey(position), Object.freeze({ position: Object.freeze({ ...position }),
                    snapshot, index: null }));
            }
            foundation.push(Object.freeze({ index: foundation.length, position, name: 'dirt',
                stateId: null, properties: Object.freeze({}), kind: 'foundation' }));
            if (foundation.length > MAX_PLANNED_EDITS) return { columns, foundation, overBudget: true };
        }
    }
    foundation.sort((a, b) => a.position.y - b.position.y || a.position.z - b.position.z || a.position.x - b.position.x);
    const rejectionEvidence = missingSupport.length ? createSchematicRejectionEvidence({
        placementOrigin: plan.origin,
        reason: 'missing_support',
        observationPosition: missingSupport[0],
        missingSupportCount: missingSupport.length,
        clearing: 'does_not_resolve',
        destructive: 'does_not_resolve',
    }) : null;
    return { columns, foundation, overBudget: false, rejectionEvidence };
}

function checkVolumeBudget(plan) {
    if (plan.size.x * plan.size.z > MAX_FOOTPRINT || plan.size.y > MAX_HEIGHT) {
        throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise footprint must be at most 256 and height at most 64');
    }
}

function checkRaiseDimensions(schematic) {
    const size = schematic?.size ?? schematic?.dimensions;
    if (!size || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(size[axis]) && size[axis] > 0)) {
        throw new TypeError('raise schematic dimensions must be positive safe integers');
    }
    if (size.x * size.z > MAX_FOOTPRINT || size.y > MAX_HEIGHT) {
        throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise footprint must be at most 256 and height at most 64');
    }
}

/** Prepare a read-only evaluator for one fixed-X/Z raise origin at a time. */
export function createRaiseSiteEvaluator(bot, schematic, {
    Vec3Class, attemptIdentity = null, isInterrupted = () => Boolean(bot?.interrupt_code),
    now = () => performance.now(), yieldControl = yieldToEvents,
    maxWorldReads = MAX_WORLD_READS, maxDurationMs = MAX_DURATION_MS, scanContext = null,
} = {}) {
    if (typeof isInterrupted !== 'function') throw new TypeError('raise interruption check must be a function');
    if (typeof scanContext?.readSnapshot !== 'function' || typeof scanContext?.check !== 'function') {
        throw new TypeError('raise evaluation requires a shared schematic scan context');
    }
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_WORLD_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('raise inspection budgets may only be reduced from the design maximums');
    }
    checkRaiseDimensions(schematic);
    const source = snapshotSchematicPlan(schematic);
    checkVolumeBudget(source);
    const identity = scanContext.identity;
    if (attemptIdentity && attemptIdentity !== identity) throw new TypeError('raise evaluation identity does not match its scan context');
    const bounds = verifiedSchematicDimensionBounds(bot);
    if (source.origin.y < bounds.minY || source.origin.y + source.size.y > bounds.maxYExclusive) {
        throw raiseError('SCHEMATIC_SITE_UNSAFE', 'Requested raise origin is outside the verified active dimension bounds');
    }
    const readCeiling = Math.min(maxWorldReads, scanContext.maxWorldReads ?? maxWorldReads);
    const inspection = createInspection(bot, identity, { Vec3Class, now: scanContext.now ?? now, yieldControl,
        maxWorldReads: readCeiling, maxDurationMs: Math.min(maxDurationMs, scanContext.maxDurationMs ?? maxDurationMs),
        startedAt: scanContext.startedAt, isInterrupted, scanContext });
    const dirt = dirtState(bot);
    entityList(bot);
    const maxY = Math.min(source.origin.y + MAX_RISE, bounds.maxYExclusive - source.size.y);
    const evaluate = async (candidateOrigin) => {
        if (candidateOrigin?.x !== source.origin.x || candidateOrigin?.z !== source.origin.z ||
            !Number.isSafeInteger(candidateOrigin?.y) || candidateOrigin.y < source.origin.y || candidateOrigin.y > maxY) {
            throw new RangeError('raise candidate must be within the bounded fixed-X/Z upward range');
        }
        inspection.check();
        const plan = raisedPlan(source, candidateOrigin.y);
        try {
            const preparationObstructions = new Map();
            const ground = await inspectGround(bot, plan, bounds, inspection, preparationObstructions);
            if (ground?.rejectionEvidence) {
                throw Object.assign(raiseError('SCHEMATIC_SITE_UNSAFE', 'Raise has no complete supported foundation path'),
                    { evidence: ground.rejectionEvidence });
            }
            if (!ground || ground.overBudget) {
                if (ground?.overBudget) throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise foundation exceeds the 4096-edit ceiling');
                throw Object.assign(raiseError('SCHEMATIC_SITE_UNSAFE', 'Raise has no air-only foundation path to verified stable ground'), {
                    evidence: createSchematicRejectionEvidence({ placementOrigin: plan.origin, reason: 'missing_support',
                        observationPosition: plan.origin, missingSupportCount: 1,
                        clearing: 'does_not_resolve', destructive: 'does_not_resolve' }),
                });
            }
            const snapshots = [];
            for (const cell of plan.cells) {
                inspection.check();
                const observed = await inspection.read(cell.position);
                snapshots.push(observed);
                if (!schematicCellSatisfied(observed, cell) &&
                    (schematicAirNames.has(cell.name) || !schematicAirNames.has(observed.name))) {
                    if (!schematicAirNames.has(observed.name) && isClearableSiteObstruction(observed)) {
                        preparationObstructions.set(pointKey(cell.position), Object.freeze({ position: cell.position,
                            snapshot: observed, index: cell.index }));
                        continue;
                    }
                    throw Object.assign(raiseError('SCHEMATIC_SITE_UNSAFE',
                        `Raise volume contains an occupied mismatch at ${cell.position.x},${cell.position.y},${cell.position.z}`), {
                        evidence: createSchematicRejectionEvidence({ placementOrigin: plan.origin, reason: 'obstruction',
                            blocker: { name: observed.name, position: cell.position },
                            clearing: isClearableSiteObstruction(observed) ? 'could_help_with_consent' : 'cannot_help',
                            destructive: 'unavailable' }),
                    });
                }
            }
            const missing = plan.cells.filter((cell, index) => !schematicAirNames.has(cell.name) &&
                !schematicCellMatches(snapshots[index], cell)).length;
            const plannedEdits = ground.foundation.length + missing;
            if (plannedEdits > MAX_PLANNED_EDITS) {
                throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise planned edits exceed the 4096-edit ceiling');
            }
            assertRaiseEntitiesClear(bot, ground.columns, plan.origin, plan.size);
            const foundation = Object.freeze(ground.foundation.map((cell) => Object.freeze({ ...cell,
                stateId: dirt.stateId, properties: dirt.properties })));
            const scheduled = await proveOrderedSupport(bot, plan, snapshots, foundation, dirt, inspection);
            // Reserve enough inspection capacity for a complete fresh preflight, per-edit checks and final audit.
            const reserve = plan.cells.length * 2 + foundation.length * 2 + ground.columns.length + scheduled.length * 14;
            inspection.tracker.reads = scanContext.stats.reads;
            if (inspection.tracker.reads + reserve > readCeiling) {
                throw raiseError('SCHEMATIC_SITE_BUDGET', 'Raise cannot complete fresh checks within the 100000-read ceiling');
            }
            inspection.check();
            scanContext.check();
            const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots),
                complete: true, columns: Object.freeze(ground.columns), foundation,
                preparationObstructions: Object.freeze([...preparationObstructions.values()]),
                dirt, bounds, tracker: inspection.tracker });
            return Object.freeze({ dx: 0, dy: candidateOrigin.y - source.origin.y, dz: 0, obstructions: missing,
                complete: true, site });
        } catch (error) {
            if (error?.code === 'SCHEMATIC_SITE_UNSAFE') error.evidence = raiseEvidence(plan.origin, error.evidence);
            throw error;
        }
    };
    return Object.freeze({ origin: source.origin, maxY, evaluate });
}

function freshSnapshot(position, inspection) {
    return inspection.read(position, { fresh: true });
}

/** Repeat complete site/foundation checks immediately before the first raise edit. */
export async function revalidateRaiseSchematicSite(bot, candidate, options = {}) {
    const site = candidate?.site;
    if (!site?.complete || !site.tracker || candidate.dx !== 0 || candidate.dz !== 0 ||
        !Array.isArray(site.foundation) || !Array.isArray(site.snapshots)) {
        throw new TypeError('complete fixed-X/Z raise candidate required for fresh validation');
    }
    const bounds = verifiedSchematicDimensionBounds(bot);
    if (bounds.minY !== site.bounds.minY || bounds.maxYExclusive !== site.bounds.maxYExclusive) {
        throw raiseError('SCHEMATIC_SITE_CHANGED', 'Active dimension bounds changed after raise selection');
    }
    const inspection = createInspection(bot, site.attemptIdentity, { Vec3Class: options.Vec3Class,
        now: options.now ?? site.tracker.now, yieldControl: options.yieldControl ?? defaultYield,
        maxWorldReads: options.maxWorldReads ?? site.tracker.maxWorldReads,
        maxDurationMs: options.maxDurationMs ?? site.tracker.maxDurationMs, startedAt: site.tracker.started,
        isInterrupted: options.isInterrupted });
    inspection.tracker.reads = site.tracker.reads;
    const preparationByPosition = new Map((site.preparationObstructions ?? [])
        .map((entry) => [pointKey(entry.position), entry]));
    const snapshots = [];
    for (let index = 0; index < site.plan.cells.length; index++) {
        const cell = site.plan.cells[index];
        const observed = await freshSnapshot(cell.position, inspection);
        const plannedObstruction = preparationByPosition.get(pointKey(cell.position));
        if (!sameSchematicBlockState(observed, site.snapshots[index]) ||
            (!schematicCellSatisfied(observed, cell) &&
                (schematicAirNames.has(cell.name) || !schematicAirNames.has(observed.name)) &&
                !(plannedObstruction && isClearableSiteObstruction(observed) &&
                    sameSchematicBlockState(observed, plannedObstruction.snapshot)))) {
            throw raiseError('SCHEMATIC_SITE_CHANGED', `Raise schematic volume changed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        snapshots.push(observed);
    }
    for (const foundation of site.foundation) {
        const observed = await freshSnapshot(foundation.position, inspection);
        const plannedObstruction = preparationByPosition.get(pointKey(foundation.position));
        if (!schematicAirNames.has(observed.name) && !(plannedObstruction &&
            isClearableSiteObstruction(observed) && sameSchematicBlockState(observed, plannedObstruction.snapshot))) {
            throw raiseError('SCHEMATIC_SITE_CHANGED', `Raise foundation position is no longer air at ${foundation.position.x},${foundation.position.y},${foundation.position.z}`);
        }
    }
    for (const column of site.columns) {
        const observed = await freshSnapshot(column.ground.position, inspection);
        if (!isStableRaiseGround(observed) || !sameSchematicBlockState(observed, column.ground)) {
            throw raiseError('SCHEMATIC_SITE_CHANGED', `Raise ground changed at ${column.x},${column.groundY},${column.z}`);
        }
    }
    assertRaiseEntitiesClear(bot, site.columns, site.plan.origin, site.plan.size);
    await proveOrderedSupport(bot, site.plan, snapshots, site.foundation, site.dirt, inspection);
    site.tracker.reads = inspection.tracker.reads;
    return Object.freeze({ snapshots: Object.freeze(snapshots), reads: inspection.tracker.reads });
}

/** Per-edit target and adapter-support revalidation keeps each mutation local and fail-closed. */
export async function revalidateRaiseEdit(bot, candidate, edit, options = {}) {
    const site = candidate?.site;
    if (!site?.complete || !edit?.position || !['foundation', 'schematic'].includes(edit.kind)) {
        throw new TypeError('raise candidate and a planned edit are required');
    }
    const bounds = verifiedSchematicDimensionBounds(bot);
    if (bounds.minY !== site.bounds.minY || bounds.maxYExclusive !== site.bounds.maxYExclusive) {
        throw raiseError('SCHEMATIC_SITE_CHANGED', 'Active dimension bounds changed during raise placement');
    }
    const inspection = createInspection(bot, site.attemptIdentity, { Vec3Class: options.Vec3Class,
        now: options.now ?? site.tracker.now, yieldControl: options.yieldControl ?? defaultYield,
        maxWorldReads: options.maxWorldReads ?? site.tracker.maxWorldReads,
        maxDurationMs: options.maxDurationMs ?? site.tracker.maxDurationMs, startedAt: site.tracker.started,
        isInterrupted: options.isInterrupted });
    inspection.tracker.reads = site.tracker.reads;
    const target = await inspection.read(edit.position, { fresh: true });
    const expected = edit.kind === 'foundation' ? null : edit.cell;
    if (edit.kind === 'foundation') {
        if (!schematicAirNames.has(target.name)) throw raiseError('SCHEMATIC_SITE_CHANGED', 'Raise foundation changed from air before placement');
    } else if (schematicCellSatisfied(target, expected)) {
        site.tracker.reads = inspection.tracker.reads;
        return target;
    } else if (!schematicAirNames.has(target.name)) {
        throw raiseError('SCHEMATIC_SITE_CHANGED', 'Raise schematic target changed from air before placement');
    }
    let support = null;
    for (const direction of SUPPORTS) {
        const position = { x: edit.position.x + direction.dx, y: edit.position.y + direction.dy,
            z: edit.position.z + direction.dz };
        const observed = await inspection.read(position, { fresh: true });
        if (isSchematicSupportSurface(observed, observed, { requireStable: true })) {
            support = observed;
            break;
        }
    }
    if (!support) throw raiseError('SCHEMATIC_SITE_CHANGED', 'Raise placement support disappeared before edit');
    assertReach(bot, support.position);
    assertRaiseEntitiesClear(bot, site.columns, site.plan.origin, site.plan.size);
    site.tracker.reads = inspection.tracker.reads;
    return target;
}

/** Final post-placement verification does not mistake the now-populated foundation for a partial resume. */
export function revalidateRaiseCompletedSite(bot, candidate, options = {}) {
    const site = candidate?.site;
    if (!site?.complete || !site.tracker) throw new TypeError('complete raise candidate required for final validation');
    const bounds = verifiedSchematicDimensionBounds(bot);
    if (bounds.minY !== site.bounds.minY || bounds.maxYExclusive !== site.bounds.maxYExclusive) {
        throw raiseError('SCHEMATIC_SITE_CHANGED', 'Active dimension bounds changed during raise placement');
    }
    const inspection = createInspection(bot, site.attemptIdentity, { Vec3Class: options.Vec3Class,
        now: options.now ?? site.tracker.now, yieldControl: options.yieldControl ?? defaultYield,
        maxWorldReads: options.maxWorldReads ?? site.tracker.maxWorldReads,
        maxDurationMs: options.maxDurationMs ?? site.tracker.maxDurationMs, startedAt: site.tracker.started,
        isInterrupted: options.isInterrupted });
    inspection.tracker.reads = site.tracker.reads;
    const snapshots = [];
    const foundationByPosition = new Map(site.foundation.map((cell) => [pointKey(cell.position), cell]));
    for (const cell of site.plan.cells) {
        const observed = inspection.read(cell.position, { fresh: true });
        const plannedFoundation = foundationByPosition.get(pointKey(cell.position));
        if (!schematicCellSatisfied(observed, cell) &&
            !(plannedFoundation && schematicCellSatisfied(observed, plannedFoundation))) {
            throw raiseError('SCHEMATIC_SITE_CHANGED', `Final raise validation failed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        snapshots.push(observed);
    }
    assertRaiseEntitiesClear(bot, site.columns, site.plan.origin, site.plan.size);
    site.tracker.reads = inspection.tracker.reads;
    return Object.freeze({ snapshots: Object.freeze(snapshots), reads: inspection.tracker.reads });
}

export const raisePlannerLimits = Object.freeze({ maxFootprint: MAX_FOOTPRINT, maxHeight: MAX_HEIGHT,
    maxRise: MAX_RISE, maxGroundDepth: MAX_GROUND_DEPTH, maxPlannedEdits: MAX_PLANNED_EDITS,
    maxWorldReads: MAX_WORLD_READS, maxDurationMs: MAX_DURATION_MS, maxEntities: MAX_ENTITIES });
