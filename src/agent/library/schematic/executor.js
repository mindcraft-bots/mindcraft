import { captureSchematicAttemptIdentity, captureSchematicBlockState, isSchematicAttemptIdentityCurrent,
    assertSchematicAttemptCurrent, isClearableSiteObstruction, schematicAirNames, schematicCellMatches,
    schematicCellSatisfied, validateDelicatePlacementSupport, revalidateClearingSchematicSite,
    revalidateDelicateSchematicSite, verifiedSchematicDimensionBounds, resolveSchematicCapabilities,
    isRegisteredSchematicSupportSurface, isSchematicSupportSurface, isSafeDestructiveSiteCell,
    isSafeGradingSiteCell, isSchematicBotSupportPosition,
    isUnsafeSchematicPreparationHazard } from './site-validation.js';
import { revalidateRaiseCompletedSite, revalidateRaiseEdit, revalidateRaiseSchematicSite } from './raise-planner.js';
import { evaluateSchematicSite } from './site-evaluators.js';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS, MAX_SCHEMATIC_ELEVATION, resolveSchematicPlacementOptions } from './placement-options.js';
import { assertSchematicOperationRecoverySupported, validateSchematicOperationRecord,
    SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS } from './operation-memory.js';
import { resolveSchematicPlacementItemName } from './placement-item.js';
import { addCompletedSchematicWork, completeSchematicEdit, consumeSchematicRecovery,
    createSchematicRecovery, describeSchematicRecovery as describeSchematicRecoveryRecord,
    getSchematicRecoveryRecord, invalidateBotSchematicRecoveries, invalidateSchematicRecovery,
    recordSchematicEdit, schematicRecoveryError, setSchematicRecoveryEligible, updateSchematicRecoveryCandidate,
    isSchematicRecoveryCandidateCurrent, snapshotSchematicRecoveryOptions } from './recovery.js';

const activeOperations = new WeakMap();
const REVIEWED_ACCESS_ENVELOPE_MARGIN = 16;
const executableModes = Object.freeze(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
export function assertSchematicExecutableMode(mode) {
    if (!executableModes.includes(mode)) {
        throw new RangeError(`Schematic execution policy must be delicate, raise, clearing, grading, or destructive (received ${mode})`);
    }
}
const sameProperties = (left = {}, right = {}) => {
    const keys = Object.keys(left).sort();
    const other = Object.keys(right).sort();
    return keys.length === other.length && keys.every((key, index) => key === other[index] &&
        typeof left[key] === typeof right[key] && left[key] === right[key]);
};
function neighborUpdatedPropertyKeys(cell, observed, recordedDefault = false) {
    const changed = serverDefaultedPropertyKeys(cell, observed);
    if (cell.name === 'cocoa' && recordedDefault && cell.properties?.facing !== observed.properties?.facing) {
        changed.add('facing');
    }
    if (/stairs$/.test(cell.name)) return new Set([...changed].filter((key) => key === 'shape'));
    if (cell.name === 'cocoa') return new Set([...changed].filter((key) => key === 'age' || key === 'facing'));
    if (cell.name === 'candle' || cell.name.endsWith('_campfire')) {
        return new Set([...changed].filter((key) => key === 'lit' || key === 'waterlogged'));
    }
    return new Set();
}

function executionError(code, message) {
    return Object.assign(new Error(message), { code });
}

function combineCleanupErrors(operationError, cleanupError) {
    const operationMessage = operationError?.message ?? String(operationError);
    const cleanupMessage = cleanupError?.message ?? String(cleanupError);
    const combined = new AggregateError([operationError, cleanupError],
        `${operationMessage}; cleanup failed: ${cleanupMessage}`);
    combined.code = operationError?.code ?? cleanupError?.code;
    const details = {};
    if (operationError?.details) details.operation = operationError.details;
    if (cleanupError?.details) details.cleanup = cleanupError.details;
    if (Object.keys(details).length) combined.details = details;
    return combined;
}

function diagnosticProperties(properties) {
    if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
    return Object.fromEntries(Object.entries(properties).filter(([, value]) => value === null ||
        ['string', 'number', 'boolean'].includes(typeof value)).sort(([left], [right]) => left.localeCompare(right)));
}

function diagnosticPosition(position) {
    return position && [position.x, position.y, position.z].every(Number.isFinite)
        ? { x: position.x, y: position.y, z: position.z } : null;
}

function diagnosticPlacement(placement) {
    if (!placement || typeof placement !== 'object') return null;
    const point = diagnosticPosition;
    const support = placement.support && typeof placement.support === 'object' ? {
        position: point(placement.support.position),
        name: typeof placement.support.name === 'string' ? placement.support.name : null,
    } : null;
    const vector = (value) => point(value);
    const box = placement.bot?.aabb && typeof placement.bot.aabb === 'object' ? {
        min: point(placement.bot.aabb.min), max: point(placement.bot.aabb.max),
    } : null;
    const cursor = placement.hitCursor && typeof placement.hitCursor === 'object' ? {
        cursorPos: vector(placement.hitCursor.cursorPos), delta: vector(placement.hitCursor.delta),
    } : null;
    const botPosition = point(placement.bot?.position);
    const finiteOrNull = (value) => Number.isFinite(value) ? value : null;
    return {
        support,
        face: vector(placement.face),
        yaw: finiteOrNull(placement.yaw),
        hitCursor: cursor,
        bot: {
            position: botPosition,
            width: finiteOrNull(placement.bot?.width),
            height: finiteOrNull(placement.bot?.height),
            aabb: box,
            overlapsTarget: typeof placement.bot?.overlapsTarget === 'boolean' ? placement.bot.overlapsTarget : null,
            creativeMode: typeof placement.bot?.creativeMode === 'boolean' ? placement.bot.creativeMode : null,
            flying: typeof placement.bot?.flying === 'boolean' ? placement.bot.flying : null,
        },
    };
}

function schematicPlacementEvidence(cell, observed, placement) {
    return {
        position: diagnosticPosition(cell.position),
        expected: { name: cell.name, stateId: Number.isFinite(cell.stateId) ? cell.stateId : null,
            properties: diagnosticProperties(cell.properties) },
        observed: observed && typeof observed.name === 'string' ? {
            name: observed.name,
            stateId: Number.isFinite(observed.stateId) ? observed.stateId : null,
            properties: diagnosticProperties(observed.properties),
        } : null,
        placement: diagnosticPlacement(placement),
    };
}

function sameSnapshot(left, right) {
    return Boolean(left && right && left.name === right.name && left.stateId === right.stateId &&
        left.attached === right.attached && left.diggable === right.diggable && left.boundingBox === right.boundingBox &&
        left.hardness === right.hardness && JSON.stringify(left.tags) === JSON.stringify(right.tags) &&
        sameProperties(left.properties, right.properties));
}

function serverDefaultedPropertyKeys(cell, observed) {
    const expectedProperties = cell.properties ?? {};
    const actualProperties = observed.properties ?? {};
    if (cell.name === 'cocoa') {
        return new Set('age' in expectedProperties || 'age' in actualProperties ? ['age'] : []);
    }
    const keys = new Set([...Object.keys(expectedProperties), ...Object.keys(actualProperties)].filter((key) =>
        typeof expectedProperties[key] !== typeof actualProperties[key] || expectedProperties[key] !== actualProperties[key]));
    return keys;
}

function matchesServerDefaultedProperties(snapshot, cell, propertyKeys) {
    if (!snapshot || snapshot.name !== cell.name || !propertyKeys?.size) return false;
    const expectedProperties = cell.properties ?? {};
    const actualProperties = snapshot.properties ?? {};
    const unrelatedKeys = new Set([...Object.keys(expectedProperties), ...Object.keys(actualProperties)]);
    for (const key of propertyKeys) unrelatedKeys.delete(key);
    const sameUnrelatedProperties = [...unrelatedKeys].every((key) =>
        typeof expectedProperties[key] === typeof actualProperties[key] && expectedProperties[key] === actualProperties[key]);
    const defaultedPropertyChanged = [...propertyKeys].some((key) =>
        typeof expectedProperties[key] !== typeof actualProperties[key] || expectedProperties[key] !== actualProperties[key]);
    return sameUnrelatedProperties && (defaultedPropertyChanged || snapshot.stateId === cell.stateId);
}

function schematicCellSatisfiedWithDefaults(snapshot, cell, serverDefaultedProperties) {
    return schematicCellSatisfied(snapshot, cell) ||
        matchesServerDefaultedProperties(snapshot, cell, serverDefaultedProperties.get(cell.index));
}

function sameServerDefaultedSnapshot(previous, live, cell) {
    return Boolean(previous && live && previous.name === cell.name && live.name === cell.name &&
        sameSnapshot(previous, { ...live, stateId: previous.stateId, properties: previous.properties }));
}

function reconcileServerDefaultedCells(plan, snapshots, serverDefaultedCells) {
    if (!serverDefaultedCells.size) return plan;
    return Object.freeze({ ...plan, cells: Object.freeze(plan.cells.map((cell) => {
        if (!serverDefaultedCells.has(cell.index)) return cell;
        const observed = snapshots[cell.index];
        if (!observed || observed.name !== cell.name) {
            throw executionError('SCHEMATIC_EDIT_UNCERTAIN',
                `Server-defaulted placement changed an unrelated state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        return Object.freeze({ ...cell, stateId: observed.stateId, properties: observed.properties });
    })) });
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

function temporaryBlockIsProtected(snapshot) {
    return snapshot.diggable === false || !isSchematicSupportSurface(snapshot);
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

function operationRecordFor(input, candidate, mode, placementOptions = {}) {
    if (!input) return null;
    const gradingOption = (key) => placementOptions?.[key] ?? DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[key];
    return Object.freeze({ ...input, origin: selectedOrigin(candidate), mode,
        ...(['grading', 'destructive'].includes(mode) ? { gradingOptions: Object.freeze({
            gradingMaxCut: gradingOption('gradingMaxCut'), gradingMaxFill: gradingOption('gradingMaxFill'),
            gradingMaxReads: gradingOption('gradingMaxReads'), gradingMaxEdits: gradingOption('gradingMaxEdits'),
        }) } : {}) });
}

function recoveryOptions(options, mode) {
    const entries = Object.entries(options ?? {}).filter(([, value]) => value !== undefined);
    return Object.fromEntries(entries.length ? entries : [['mode', mode]]);
}

function isInsidePlan(position, plan) {
    return position.x >= plan.origin.x && position.x < plan.origin.x + plan.size.x &&
        position.y >= plan.origin.y && position.y < plan.origin.y + plan.size.y &&
        position.z >= plan.origin.z && position.z < plan.origin.z + plan.size.z;
}

function validateRecovery(handle, { bot, sourceIdentity, options }) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record || record.bot !== bot || record.invalidated || !record.eligible || !isSchematicRecoveryCandidateCurrent(handle)) {
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery is missing, cancelled, or no longer eligible');
    }
    let supplied;
    try { supplied = snapshotSchematicRecoveryOptions(options); }
    catch {
        invalidateSchematicRecovery(handle, 'replacement');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery options are invalid');
    }
    if (record.sourceIdentity !== sourceIdentity || JSON.stringify(record.options) !== JSON.stringify(supplied)) {
        invalidateSchematicRecovery(handle, 'replacement');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic source or placement options changed; recovery was invalidated');
    }
    if (record.world !== record.identity.world || !isSchematicAttemptIdentityCurrent(bot, record.identity)) {
        invalidateSchematicRecovery(handle, 'world-transition');
        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery cannot cross a world, dimension, connection, or entity transition');
    }
    return record;
}

const positionKey = ({ x, y, z }) => `${x},${y},${z}`;

function persistedStateName(state) {
    return typeof state === 'string' ? state.replace(/^minecraft:/, '').split(/[#[{]/, 1)[0] : '';
}

function temporaryStateMatches(snapshot, state) {
    return Boolean(snapshot && snapshot.name === persistedStateName(state));
}

function sensitiveFinalCellSupportedByTemporary(bot, position, plan) {
    return plan.cells.find((cell) => {
        if (schematicAirNames.has(cell.name) || Math.abs(cell.position.x - position.x) +
            Math.abs(cell.position.y - position.y) + Math.abs(cell.position.z - position.z) !== 1) return false;
        const definition = bot.registry?.blocksByStateId?.[cell.stateId];
        return definition?.gravity === true || definition?.falling === true || dependentSchematicBlock(cell.name);
    }) ?? null;
}

function temporaryBlockSupportsSensitiveFinalCell(bot, position, plan) {
    return Boolean(sensitiveFinalCellSupportedByTemporary(bot, position, plan));
}

function temporaryBlockIsBotFooting(bot, position) {
    const feet = bot?.entity?.position;
    return Boolean(feet && Math.floor(feet.x) === position.x && Math.floor(feet.y) - 1 === position.y &&
        Math.floor(feet.z) === position.z);
}

const dependentSchematicBlock = (name) => name === 'cocoa' || name === 'ladder' || name === 'lever' ||
    name === 'tripwire_hook' || name === 'torch' || name === 'soul_torch' || name === 'redstone_torch' ||
    name === 'lantern' || name === 'carpet' || name === 'rail' || name === 'pressure_plate' ||
    name === 'redstone_wire' || name === 'repeater' || name === 'comparator' ||
    name.startsWith('wall_') || name.startsWith('potted_') ||
    /(?:_wall_sign|_wall_banner|_button|_carpet|_pressure_plate|_rail|_door|_bed|_torch|_lantern|_vines?(?:_plant)?|_crop|_stem)$/.test(name) ||
    /^(?:vine|wheat|carrots|potatoes|beetroots?|nether_wart|sweet_berry_bush|torchflower_crop|pitcher_crop|sugar_cane|bamboo|cactus|chorus_(?:flower|plant))$/.test(name);

const topHalfPerimeterSchematicBlock = (cell) => {
    const name = cell.name.replace(/^minecraft:/, '');
    return /(?:stairs|slab)$/.test(name) && (cell.properties?.half === 'top' ||
        (/slab$/.test(name) && cell.properties?.type === 'top'));
};

function groupCellsWithinLayers(cells) {
    const layers = new Map();
    for (const cell of cells) {
        if (!layers.has(cell.position.y)) layers.set(cell.position.y, []);
        layers.get(cell.position.y).push(cell);
    }
    return [...layers.entries()].sort(([leftY], [rightY]) => leftY - rightY)
        .map(([y, layer]) => ({ y, cells: layer }));
}

function chooseNextCell(cells, bot, currentMaterial) {
    const position = bot?.entity?.position;
    if (!position || !['x', 'y', 'z'].every((axis) => Number.isFinite(position[axis]))) {
        return [...cells].sort((left, right) => left.index - right.index)[0];
    }
    return [...cells].sort((left, right) => {
        const distance = (cell) => Math.hypot(cell.position.x - position.x, cell.position.y - position.y,
            cell.position.z - position.z) - (cell.name === currentMaterial ? 3.5 : 0);
        return distance(left) - distance(right) || left.index - right.index;
    })[0];
}

function temporaryBlockOccupiesBotBody(bot, position) {
    const feet = bot?.entity?.position;
    if (!feet) return false;
    const halfWidth = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
    const bodyHeight = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
    return feet.x + halfWidth > position.x && feet.x - halfWidth < position.x + 1 &&
        feet.y + bodyHeight > position.y && feet.y < position.y + 1 &&
        feet.z + halfWidth > position.z && feet.z - halfWidth < position.z + 1;
}

function ownedTemporarySupportedByBlock(position, entry, entries, bot, Vec3Class) {
    const entryIndex = entries.indexOf(entry);
    return entries.slice(entryIndex + 1).find((dependent) => {
        if (!['confirmed_placed', 'removal_pending'].includes(dependent.status) ||
            Math.abs(dependent.position.x - position.x) + Math.abs(dependent.position.y - position.y) +
            Math.abs(dependent.position.z - position.z) !== 1) return false;
        return temporaryStateMatches(readExact(bot, Vec3Class, dependent.position), dependent.expectedState);
    }) ?? null;
}

function temporaryBlockSupportsOwnedTemporary(position, entry, entries, bot, Vec3Class) {
    return Boolean(ownedTemporarySupportedByBlock(position, entry, entries, bot, Vec3Class));
}

function temporaryPriorIsAir(state) {
    return schematicAirNames.has(persistedStateName(state));
}

function reviewedSpatialPolicyFor(plan, pillar = null, journaledTemporaryBlocks = [], bot = null, capabilityOptions = {}) {
    if (!plan?.origin || !plan?.size || !Array.isArray(plan.cells)) return undefined;
    const { origin, size, cells } = plan;
    const baseOrigin = plan.baseOrigin ?? origin;
    const groundAnchor = { x: baseOrigin.x, y: baseOrigin.y - 1, z: baseOrigin.z };
    const plannedAnchor = pillar?.anchor;
    const excludedPositions = new Set(cells.filter((cell) => !schematicAirNames.has(cell.name))
        .map((cell) => positionKey(cell.position)));
    excludedPositions.add(positionKey(groundAnchor));
    if (plannedAnchor) excludedPositions.add(positionKey(plannedAnchor));
    const start = bot?.entity?.position;
    const startY = Number.isFinite(start?.y) ? start.y : null;
    const lowerY = Number.isSafeInteger(plan.baseOrigin?.y) ? plan.baseOrigin.y : origin.y;
    const requestedElevation = Number.isSafeInteger(plan.baseOrigin?.y) ? origin.y - lowerY :
        Number.isSafeInteger(plan.elevation) ? plan.elevation : 0;
    const elevation = Math.min(MAX_SCHEMATIC_ELEVATION, Math.max(0, requestedElevation));
    const needsGroundAnchorShaft = resolveSchematicCapabilities(bot, capabilityOptions).canPlaceMidAir ||
        (startY !== null && origin.y > startY);
    const botGroundBaseY = startY === null ? origin.y - 1 : Math.floor(startY) - 1;
    const shaftBaseY = needsGroundAnchorShaft
        ? Math.min(origin.y - MAX_SCHEMATIC_ELEVATION - 1, botGroundBaseY)
        : elevation > 0 ? origin.y - elevation - 1 : origin.y - 1;
    const safeShaftBaseY = Number.isSafeInteger(shaftBaseY) ? shaftBaseY : Number.MIN_SAFE_INTEGER;
    const safeMin = (coordinate, margin) => Math.max(Number.MIN_SAFE_INTEGER, coordinate - margin);
    const safeMaxExclusive = (coordinate, length) => {
        const expanded = coordinate + length + 6;
        return Number.isSafeInteger(expanded) ? Math.min(Number.MAX_SAFE_INTEGER, expanded) : Number.MAX_SAFE_INTEGER;
    };
    const safeGroundMaxExclusive = (coordinate, length) => {
        const expanded = coordinate + length + 2;
        return Number.isSafeInteger(expanded) ? Math.min(Number.MAX_SAFE_INTEGER, expanded) : Number.MAX_SAFE_INTEGER;
    };
    const minY = Math.min(origin.y - 1, lowerY - 1, safeShaftBaseY,
        Number.isSafeInteger(pillar?.anchor?.y) ? pillar.anchor.y : origin.y - 1);
    const min = { x: safeMin(origin.x, 6), y: minY, z: safeMin(origin.z, 6) };
    const maxExclusive = { x: safeMaxExclusive(origin.x, size.x), y: origin.y + size.y + 6,
        z: safeMaxExclusive(origin.z, size.z) };
    const groundMin = { x: safeMin(origin.x, 2), y: minY, z: safeMin(origin.z, 2) };
    const groundMaxExclusive = { x: safeGroundMaxExclusive(origin.x, size.x), y: origin.y + size.y + 1,
        z: safeGroundMaxExclusive(origin.z, size.z) };
    if (start && [start.x, start.y, start.z].every(Number.isFinite)) {
        const halfWidth = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
        const bodyHeight = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
        const distanceOutside = (value, lower, upper) => value < lower ? lower - value : value >= upper ? value - upper : 0;
        const horizontalDistance = Math.max(distanceOutside(start.x - halfWidth, origin.x, origin.x + size.x),
            distanceOutside(start.x + halfWidth, origin.x, origin.x + size.x),
            distanceOutside(start.z - halfWidth, origin.z, origin.z + size.z),
            distanceOutside(start.z + halfWidth, origin.z, origin.z + size.z));
        const verticalDistance = Math.max(distanceOutside(start.y, origin.y, origin.y + size.y),
            distanceOutside(start.y + bodyHeight, origin.y, origin.y + size.y));
        const startMinX = Math.floor(start.x - halfWidth);
        const startMaxX = Math.ceil(start.x + halfWidth);
        const startMinY = Math.floor(start.y);
        const startMaxY = Math.ceil(start.y + bodyHeight);
        const startMinZ = Math.floor(start.z - halfWidth);
        const startMaxZ = Math.ceil(start.z + halfWidth);
        if (horizontalDistance <= REVIEWED_ACCESS_ENVELOPE_MARGIN &&
            verticalDistance <= REVIEWED_ACCESS_ENVELOPE_MARGIN &&
            [startMinX, startMaxX, startMinY, startMaxY, startMinZ, startMaxZ].every(Number.isSafeInteger)) {
            min.x = Math.min(min.x, Math.max(origin.x - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinX));
            min.y = Math.min(min.y, Math.max(origin.y - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinY));
            min.z = Math.min(min.z, Math.max(origin.z - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinZ));
            groundMin.x = Math.min(groundMin.x, Math.max(origin.x - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinX));
            groundMin.y = Math.min(groundMin.y, Math.max(origin.y - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinY));
            groundMin.z = Math.min(groundMin.z, Math.max(origin.z - REVIEWED_ACCESS_ENVELOPE_MARGIN, startMinZ));
            maxExclusive.x = Math.max(maxExclusive.x,
                Math.min(origin.x + size.x + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxX));
            maxExclusive.y = Math.max(maxExclusive.y,
                Math.min(origin.y + size.y + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxY));
            maxExclusive.z = Math.max(maxExclusive.z,
                Math.min(origin.z + size.z + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxZ));
            groundMaxExclusive.x = Math.max(groundMaxExclusive.x,
                Math.min(origin.x + size.x + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxX));
            groundMaxExclusive.y = Math.max(groundMaxExclusive.y,
                Math.min(origin.y + size.y + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxY));
            groundMaxExclusive.z = Math.max(groundMaxExclusive.z,
                Math.min(origin.z + size.z + REVIEWED_ACCESS_ENVELOPE_MARGIN, startMaxZ));
        }
    }
    if (![...Object.values(min), ...Object.values(maxExclusive), ...Object.values(groundMin),
        ...Object.values(groundMaxExclusive)].every(Number.isSafeInteger)) {
        throw executionError('SCHEMATIC_ACCESS_FAILED', 'Reviewed schematic access envelope exceeds safe world coordinates');
    }
    const confirmedTemporaryBlocks = Object.freeze(journaledTemporaryBlocks.filter((entry) => entry.status === 'confirmed_placed')
        .map((entry) => Object.freeze({ position: Object.freeze({ ...entry.position }), expectedState: entry.expectedState })));
    return Object.freeze({ origin, bounds: Object.freeze({ min: Object.freeze(min), maxExclusive: Object.freeze(maxExclusive) }),
        groundBounds: Object.freeze({ min: Object.freeze(groundMin), maxExclusive: Object.freeze(groundMaxExclusive) }),
        footprint: cells, excludedPositions, journaledTemporaryBlocks: confirmedTemporaryBlocks,
        reservedAccessCells: Object.freeze([{ x: baseOrigin.x, y: baseOrigin.y - 1, z: baseOrigin.z },
            ...(pillar?.anchor ? [pillar.anchor] : [])].map((position) => Object.freeze({ ...position }))) });
}

function freezeTemporaryRecord(record, entries, phase = 'cleanup') {
    return Object.freeze({ ...record, phase, temporaryBlocks: Object.freeze(entries.map((entry) => Object.freeze({
        position: Object.freeze({ ...entry.position }), priorState: entry.priorState,
        expectedState: entry.expectedState, status: entry.status,
    }))) });
}

/** Reconcile a durable v2 journal without resuming placement or inferring ownership from state equality. */
export async function reconcileSchematicTemporaryBlocks({ bot, memory, memoryIdentity, record: recordValue,
    Vec3Class, removeTemporaryBlock, settle = async () => {}, cleanup = ({ bot: activeBot }) => defaultCleanup(activeBot),
    validateRecoveryContext, verifyTemporaryOwnership = () => false, finalPlan } = {}) {
    let record = validateSchematicOperationRecord(recordValue);
    if (record.schemaVersion !== 2) return Object.freeze({ status: 'legacy', record, unresolved: Object.freeze([]) });
    if (!bot || typeof memory?.read !== 'function' || typeof memory?.update !== 'function' || typeof memory?.isCurrent !== 'function' ||
        !memoryIdentity || typeof Vec3Class !== 'function' || typeof removeTemporaryBlock !== 'function' ||
        typeof validateRecoveryContext !== 'function' || typeof verifyTemporaryOwnership !== 'function' ||
        typeof cleanup !== 'function' || typeof settle !== 'function') {
        throw new TypeError('v2 cleanup recovery requires current memory, identity, inspection, and removal adapters');
    }
    const latest = await memory.read({ warnIfAbsent: false });
    if (latest?.identity !== memoryIdentity || !memory.isCurrent(memoryIdentity) ||
        latest.record?.schemaVersion !== 2 || latest.record.operationId !== record.operationId) {
        throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Temporary-block recovery no longer owns the selected journal');
    }
    record = validateSchematicOperationRecord(latest.record);
    if (record.worldIdentity === 'unavailable' || record.dimension !== bot.game?.dimension ||
        validateRecoveryContext(record) !== true) {
        throw executionError('SCHEMATIC_CLEANUP_IDENTITY', 'Temporary-block recovery refused because the remembered world or dimension is stale');
    }
    if (!verifiedSchematicDimensionBounds(bot)) {
        throw executionError('SCHEMATIC_CLEANUP_IDENTITY', 'Temporary-block recovery requires verified active-dimension bounds');
    }
    if (!finalPlan?.cells || !Array.isArray(finalPlan.cells)) {
        throw new TypeError('recovery requires the exact reloaded final schematic plan');
    }
    const entries = record.temporaryBlocks.map((entry) => ({ ...entry, position: { ...entry.position } }));
    const unresolved = [];
    const recoveryIdentity = captureSchematicAttemptIdentity(bot);
    let persisted = freezeTemporaryRecord(record, entries);
    const assertCurrent = () => {
        assertSchematicAttemptCurrent(bot, recoveryIdentity, () => false);
        if (!memory.isCurrent(memoryIdentity) || bot.game?.dimension !== record.dimension) {
            throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Temporary-block recovery was interrupted or its world identity changed');
        }
        if (validateRecoveryContext(record) !== true) {
            throw executionError('SCHEMATIC_CLEANUP_IDENTITY', 'Temporary-block recovery refused because the remembered world identity changed');
        }
    };
    if (!await memory.update(memoryIdentity, persisted)) {
        throw executionError('SCHEMATIC_PERSISTENCE_FAILED', 'Temporary-block cleanup phase could not be persisted');
    }
    const bounds = verifiedSchematicDimensionBounds(bot);
    const recoveryPlacementOrder = new Map(entries.map((entry, index) => [entry, index]));
    for (const entry of [...entries].sort((left, right) => right.position.y - left.position.y ||
        recoveryPlacementOrder.get(right) - recoveryPlacementOrder.get(left) || left.position.x - right.position.x ||
        left.position.z - right.position.z)) {
        assertCurrent();
        const key = positionKey(entry.position);
        if (entry.status === 'removed') continue;
        if (entry.position.y < bounds.minY || entry.position.y >= bounds.maxYExclusive) {
            unresolved.push(`${key}: outside active-dimension bounds`);
            continue;
        }
        const anchor = { x: record.baseOrigin.x, y: record.baseOrigin.y - 1, z: record.baseOrigin.z };
        if (entry.position.x === anchor.x && entry.position.y === anchor.y && entry.position.z === anchor.z) {
            unresolved.push(`${key}: protected ground anchor`);
            continue;
        }
        if (finalPlan.cells.some((cell) => !schematicAirNames.has(cell.name) && positionKey(cell.position) === key)) {
            unresolved.push(`${key}: overlaps a final schematic block`);
            continue;
        }
        const observed = readExact(bot, Vec3Class, entry.position);
        if (schematicAirNames.has(observed.name)) {
            entry.status = 'removed';
            persisted = freezeTemporaryRecord(record, entries);
            if (!await memory.update(memoryIdentity, persisted)) {
                throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Already-air cleanup confirmation could not be persisted at ${key}`);
            }
            continue;
        }
        if (entry.status === 'planned') {
            if (temporaryStateMatches(observed, entry.priorState)) {
                entry.status = 'removed';
                persisted = freezeTemporaryRecord(record, entries);
                if (!await memory.update(memoryIdentity, persisted)) {
                    throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Unplaced cleanup intent could not be persisted at ${key}`);
                }
            } else unresolved.push(`${key}: planned block changed before a placement intent`);
            continue;
        }
        if (entry.status === 'placement_pending') {
            unresolved.push(`${key}: placement outcome is ambiguous; manual confirmation required`);
            continue;
        }
        if (!temporaryStateMatches(observed, entry.expectedState)) {
            unresolved.push(`${key}: block changed from the journaled temporary state`);
            continue;
        }
        if (temporaryBlockSupportsSensitiveFinalCell(bot, entry.position, finalPlan)) {
            unresolved.push(`${key}: removal could damage a dependent final block`);
            continue;
        }
        if (temporaryBlockIsBotFooting(bot, entry.position)) {
            unresolved.push(`${key}: removal would remove bot footing`);
            continue;
        }
        if (temporaryBlockSupportsOwnedTemporary(entry.position, entry, entries, bot, Vec3Class)) {
            unresolved.push(`${key}: removal would remove support for an unresolved temporary access block`);
            continue;
        }
        if (!temporaryPriorIsAir(entry.priorState)) {
            unresolved.push(`${key}: journaled prior state is not air; preserving terrain or an anchor`);
            continue;
        }
        if (await verifyTemporaryOwnership(Object.freeze({ bot, record, entry: Object.freeze({ ...entry }), observed })) !== true) {
            unresolved.push(`${key}: temporary-block ownership is unverified`);
            continue;
        }
        entry.status = 'removal_pending';
        persisted = freezeTemporaryRecord(record, entries);
        if (!await memory.update(memoryIdentity, persisted)) {
            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal intent could not be persisted at ${key}`);
        }
        const validateBeforeDig = async () => {
            assertCurrent();
            const current = readExact(bot, Vec3Class, entry.position);
            if (!temporaryStateMatches(current, entry.expectedState) || temporaryBlockIsProtected(current)) {
                throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: temporary block changed after cleanup approach`);
            }
            if (temporaryBlockIsBotFooting(bot, entry.position)) {
                throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal would remove bot footing after cleanup approach`);
            }
            if (temporaryBlockSupportsSensitiveFinalCell(bot, entry.position, finalPlan)) {
                throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal could damage a dependent final block after cleanup approach`);
            }
            if (temporaryBlockSupportsOwnedTemporary(entry.position, entry, entries, bot, Vec3Class)) {
                throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal would remove support for an unresolved temporary access block after cleanup approach`);
            }
            if (!temporaryPriorIsAir(entry.priorState) || await verifyTemporaryOwnership(Object.freeze({
                bot, record, entry: Object.freeze({ ...entry }), observed: current, recovery: true,
            })) !== true) {
                throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: temporary-block ownership or prior state is unsafe after cleanup approach`);
            }
            assertCurrent();
        };
        await validateBeforeDig();
        assertCurrent();
        await removeTemporaryBlock(Object.freeze({ bot, position: Object.freeze({ ...entry.position }),
            expectedState: entry.expectedState, sourceIdentity: record, validateLifecycle: assertCurrent, recovery: true,
            validateBeforeDig,
            reviewedSpatialPolicy: reviewedSpatialPolicyFor({ ...finalPlan, baseOrigin: record.baseOrigin }, null, [], bot) }));
        assertCurrent();
        await settle({ bot, position: entry.position, temporary: true, recovery: true, phase: 'remove' });
        assertCurrent();
        const after = readExact(bot, Vec3Class, entry.position);
        if (!schematicAirNames.has(after.name)) {
            unresolved.push(`${key}: removal was not confirmed`);
            continue;
        }
        entry.status = 'removed';
        persisted = freezeTemporaryRecord(record, entries);
        if (!await memory.update(memoryIdentity, persisted)) {
            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal confirmation could not be persisted at ${key}`);
        }
    }
    if (unresolved.length) {
        throw Object.assign(executionError('SCHEMATIC_CLEANUP_UNRESOLVED',
            `Temporary-block cleanup remains unresolved: ${unresolved.join('; ')}`), { unresolved: Object.freeze(unresolved) });
    }
    await cleanup({ bot, reason: 'recovered-cleanup' });
    return Object.freeze({ status: 'cleaned', record: persisted, unresolved: Object.freeze([]) });
}

function freshInventoryCounts(bot) {
    const creativeInventory = bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function';
    let stacks;
    try { stacks = bot.inventory?.items?.(); } catch { stacks = null; }
    if (!Array.isArray(stacks) && !creativeInventory) return null;
    const counts = new Map();
    if (creativeInventory) {
        for (const [name, item] of Object.entries(bot.registry?.itemsByName ?? {})) {
            if (item?.name === name && Number.isSafeInteger(item.id) && item.id >= 0 &&
                bot.registry?.items?.[item.id] === item) counts.set(name, Number.POSITIVE_INFINITY);
        }
    }
    for (const stack of Array.isArray(stacks) ? stacks : []) {
        const item = Number.isSafeInteger(stack?.type) ? bot.registry?.items?.[stack.type] : null;
        if (!item || item.id !== stack.type || bot.registry?.itemsByName?.[item.name] !== item ||
            !Number.isSafeInteger(stack.count) || stack.count < 0) continue;
        const available = counts.get(item.name);
        if (available !== Number.POSITIVE_INFINITY) counts.set(item.name, (available ?? 0) + stack.count);
    }
    return counts;
}

function schematicMaterialCounts(plan, registry) {
    const counts = new Map();
    for (const cell of plan.cells) {
        if (schematicAirNames.has(cell.name)) continue;
        const itemName = resolveSchematicPlacementItemName(cell.name, registry);
        if (!itemName) {
            throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                `Schematic block ${cell.name} has no verified placement item in the active server registry`);
        }
        counts.set(itemName, (counts.get(itemName) ?? 0) + 1);
    }
    return counts;
}

function operationRecordWithTemporaryBlocks(input, candidate, mode, memoryIdentity, temporaryBlocks, phase = 'execution') {
    if (!input) return null;
    const origin = selectedOrigin(candidate);
    const baseOrigin = candidate.site.plan.baseOrigin ?? origin;
    const elevation = origin.y - baseOrigin.y;
    return Object.freeze({ ...input, schemaVersion: 2, origin, baseOrigin, elevation, mode,
        operationId: `schematic-${memoryIdentity?.generation ?? 'operation'}`, phase,
        temporaryBlocks: Object.freeze(temporaryBlocks.map((entry) => Object.freeze({
            position: Object.freeze({ ...entry.position }), priorState: entry.priorState,
            expectedState: entry.expectedState, status: entry.status,
        }))) });
}

function validatePillarInventory(bot, candidate) {
    const pillar = candidate.site.pillar;
    if (!pillar) return;
    const inventory = freshInventoryCounts(bot);
    const schematicNeeds = schematicMaterialCounts(candidate.site.plan, bot.registry);
    if (!inventory) throw executionError('SCHEMATIC_INVENTORY_CHANGED', 'Current inventory could not be verified for the elevated survival pillar');
    if (bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function') {
        for (const [itemName, count] of schematicNeeds) {
            if (count > 0 && !inventory.has(itemName)) {
                throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                    `Schematic material ${itemName} is not present in the active server item registry`);
            }
        }
    }
    for (const { itemName, count } of pillar.allocations) {
        const definition = bot.registry?.blocksByName?.[itemName];
        const placementItemName = resolveSchematicPlacementItemName(itemName, bot.registry);
        const available = placementItemName ? inventory.get(placementItemName) ?? 0 : 0;
        const required = count + (placementItemName ? schematicNeeds.get(placementItemName) ?? 0 : 0);
        if (!isRegisteredSchematicSupportSurface(bot, definition, { requireStable: true }) ||
            !placementItemName || available < required) {
            throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                `Pillar inventory changed: ${itemName} requires ${required} eligible placement items including schematic reservations; ${available} are available`);
        }
    }
}

function revalidatePillar(bot, candidate, Vec3Class) {
    const pillar = candidate.site.pillar;
    if (!pillar) return;
    validatePillarInventory(bot, candidate);
    const bounds = verifiedSchematicDimensionBounds(bot);
    if (!bounds) throw executionError('SCHEMATIC_SITE_CHANGED', 'Elevated pillar requires verified active-dimension bounds');
    const anchor = readExact(bot, Vec3Class, pillar.anchor);
    if (anchor.boundingBox !== 'block' || schematicAirNames.has(anchor.name) || /(?:water|lava)/i.test(anchor.name)) {
        throw executionError('SCHEMATIC_SITE_CHANGED', `Pillar ground anchor changed at ${positionKey(pillar.anchor)}`);
    }
    for (const entry of pillar.temporaryBlocks) {
        const { y } = entry.position;
        if (y < bounds.minY || y >= bounds.maxYExclusive) {
            throw executionError('SCHEMATIC_SITE_CHANGED', `Pillar shaft left active-dimension bounds at ${positionKey(entry.position)}`);
        }
        const observed = readExact(bot, Vec3Class, entry.position);
        if (!schematicAirNames.has(observed.name) || observed.attached !== '[null,null,null,null]') {
            throw executionError('SCHEMATIC_SITE_CHANGED', `Pillar shaft changed at ${positionKey(entry.position)}`);
        }
    }
}

async function executeMode(bot, schematic, options, mode, continuationCandidate = null) {
    const { Vec3Class, placeCell, digObstruction, settle = async () => {}, cleanup = defaultCleanup,
        stop = () => {}, isInterrupted = () => Boolean(bot?.interrupt_code), requestClearConsent = () => false,
        isClearSiteCurrent = () => true, validateContinuationSupport, operationMemory, operationRecord, operationMemoryIdentity,
        sourceIdentity = schematic, planOptions = {}, now, yieldControl, maxWorldReads, maxDurationMs,
        removeTemporaryBlock, ensureAccess, verifyTemporaryOwnership = () => false,
        recovery = null, isTemporaryInterruption = () => false, destructiveIntent = false,
        requestDestructiveConsent = () => false, isDestructiveConsentCurrent = () => true,
        validateDigTool = null, clearSite = false, onSiteSelected = null, onOperationStarted = null,
        rememberedGuard = null, isRememberedGuardCurrent = () => true } = options;
    assertSchematicOperationRecoverySupported(operationRecord);
    if (!bot || (typeof bot !== 'object' && typeof bot !== 'function')) throw new TypeError('connected bot required');
    if (typeof Vec3Class !== 'function' || typeof placeCell !== 'function') {
        throw new TypeError('vector implementation and one-cell placement adapter are required');
    }
    if (typeof cleanup !== 'function' || typeof stop !== 'function' || typeof settle !== 'function' ||
        typeof isInterrupted !== 'function' || typeof requestClearConsent !== 'function' ||
        typeof isClearSiteCurrent !== 'function' ||
        typeof isTemporaryInterruption !== 'function' || typeof requestDestructiveConsent !== 'function' ||
        typeof isDestructiveConsentCurrent !== 'function' || typeof isRememberedGuardCurrent !== 'function' ||
        typeof destructiveIntent !== 'boolean' ||
        typeof clearSite !== 'boolean' || (onSiteSelected !== null && typeof onSiteSelected !== 'function') ||
        (onOperationStarted !== null && typeof onOperationStarted !== 'function') ||
        (validateDigTool !== null && typeof validateDigTool !== 'function') ||
        (removeTemporaryBlock !== undefined && typeof removeTemporaryBlock !== 'function') ||
        typeof verifyTemporaryOwnership !== 'function' ||
        (ensureAccess !== undefined && typeof ensureAccess !== 'function') ||
        (validateContinuationSupport !== undefined && typeof validateContinuationSupport !== 'function')) {
        throw new TypeError('execution lifecycle callbacks must be functions');
    }
    if (rememberedGuard !== null && (!rememberedGuard.attemptIdentity || !rememberedGuard.snapshots ||
        !Number.isSafeInteger(rememberedGuard.sessionGeneration) || typeof rememberedGuard.worldKey !== 'string')) {
        throw new TypeError('remembered schematic execution guard is invalid');
    }
    if (activeOperations.has(bot)) {
        const active = activeOperations.get(bot);
        active.cancelled = true;
        active.reason = 'replacement';
        const cancellation = executionError('SCHEMATIC_CLEAR_CANCELLED', 'Schematic operation cancelled: replacement');
        try { active.accessController?.abort(cancellation); } catch { /* Cleanup remains authoritative if cancellation fails. */ }
        if (!active.accessController) {
            try { active.stop(); } catch { /* The owner check remains authoritative if adapter cleanup fails. */ }
        }
        throw executionError('SCHEMATIC_OPERATION_BUSY', 'A schematic operation is already active for this bot');
    }

    let recoveryRecord = recovery ? validateRecovery(recovery, { bot, sourceIdentity,
        options: recoveryOptions(options.placementOptions, mode) }) : null;
    if (!recovery) invalidateBotSchematicRecoveries(bot, 'replacement');
    const identity = recoveryRecord?.identity ?? continuationCandidate?.site?.attemptIdentity ??
        rememberedGuard?.attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    const operation = { identity, cancelled: false, reason: null, stop, accessController: null, uncertainEdit: false };
    activeOperations.set(bot, operation);
    let memoryIdentity = null;
    let candidate = recoveryRecord?.candidate ?? continuationCandidate;
    let recoveryHandle = recovery;
    const completed = recoveryRecord?.completed ?? new Set();
    let temporaryBlocks = [];
    const invalidatedTemporaryOwnership = new Set();
    const failedTemporaryRemovals = new Set();
    const confirmedTemporaryStates = new Map();
    const onTemporaryBlockUpdate = (oldBlock, newBlock) => {
        const position = newBlock?.position ?? oldBlock?.position;
        if (!position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) return;
        const key = positionKey(position);
        const entry = temporaryBlocks.find((candidateEntry) => positionKey(candidateEntry.position) === key &&
            ['confirmed_placed', 'removal_pending'].includes(candidateEntry.status));
        const updatedName = typeof newBlock?.name === 'string' ? newBlock.name.replace(/^minecraft:/, '') : '';
        if (!entry || !updatedName || updatedName === 'unknown') return;
        const confirmed = confirmedTemporaryStates.get(key);
        let properties;
        try { properties = typeof newBlock.getProperties === 'function' ? newBlock.getProperties() :
            (newBlock._properties ?? newBlock.properties); } catch { properties = null; }
        if (updatedName !== entry.expectedState.replace(/^minecraft:/, '') ||
            (confirmed && Number.isSafeInteger(newBlock.stateId) && newBlock.stateId !== confirmed.stateId) ||
            (confirmed && properties && typeof properties === 'object' && !Array.isArray(properties) &&
                !sameProperties(properties, confirmed.properties))) {
            invalidatedTemporaryOwnership.add(key);
        }
    };
    if (typeof bot.on === 'function' && typeof bot.removeListener === 'function') {
        bot.on('blockUpdate', onTemporaryBlockUpdate);
    }
    let executionSnapshots = null;
    let temporaryRecord = null;
    let temporaryCleanupComplete = true;
    const cleanupDiagnostics = [];
    const lifecycleOptions = { Vec3Class, isInterrupted: () => isInterrupted() || operation.cancelled ||
        (operationMemory && memoryIdentity !== null && !operationMemory.isCurrent(memoryIdentity)),
    ...(now ? { now } : {}), ...(yieldControl ? { yieldControl } : {}),
    ...(maxWorldReads ? { maxWorldReads } : {}), ...(maxDurationMs ? { maxDurationMs } : {}) };
    const check = () => {
        if (operation.cancelled) throw executionError('SCHEMATIC_CLEAR_CANCELLED', `Schematic operation cancelled: ${operation.reason ?? 'cancelled'}`);
        assertSchematicAttemptCurrent(bot, identity, lifecycleOptions.isInterrupted);
        if (recoveryRecord?.invalidated) throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery was invalidated');
        if (rememberedGuard && !isRememberedGuardCurrent(rememberedGuard)) {
            throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Remembered schematic selection was cancelled or replaced');
        }
    };
    const hasTemporaryOwnership = async (context) => !invalidatedTemporaryOwnership.has(positionKey(context.entry.position)) &&
        await verifyTemporaryOwnership(context);
    const activeTemporaryPositions = () => temporaryBlocks
        .filter((entry) => ['confirmed_placed', 'removal_pending'].includes(entry.status) &&
            !invalidatedTemporaryOwnership.has(positionKey(entry.position)))
        .map((entry) => entry.position);
    const cleanupOnce = async () => {
        if (operation.cleaned) return;
        operation.cleaned = true;
        try { stop(); } catch { /* Cleanup still gets a chance to release the other adapter. */ }
        let cleanupFailure = null;
        try {
            if (temporaryRecord && temporaryBlocks.some((entry) => entry.status !== 'removed')) {
                if (typeof removeTemporaryBlock !== 'function') {
                    throw executionError('SCHEMATIC_CLEANUP_REQUIRED',
                        'Temporary pillar blocks remain recorded; a safe one-block removal adapter is required for cleanup');
                }
                temporaryRecord = Object.freeze({ ...temporaryRecord, phase: 'cleanup',
                    temporaryBlocks: Object.freeze(temporaryBlocks.map((entry) => Object.freeze({ ...entry,
                        position: Object.freeze({ ...entry.position }) }))) });
                if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                    throw executionError('SCHEMATIC_PERSISTENCE_FAILED', 'Temporary-block cleanup phase could not be persisted');
                }
                const cleanupBounds = verifiedSchematicDimensionBounds(bot);
                const checkCleanupIdentity = () => {
                    assertSchematicAttemptCurrent(bot, identity, () => false);
                    if (operationMemory && !operationMemory.isCurrent(memoryIdentity)) {
                        throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Temporary cleanup lost operation memory ownership');
                    }
                };
                const retreatFromTemporaryFooting = async (position) => {
                    if (!temporaryBlockIsBotFooting(bot, position) || typeof ensureAccess !== 'function') return;
                    await ensureAccess(Object.freeze({ bot, position, purpose: 'scaffold-retreat', Vec3Class,
                        timeoutMs: Math.min(options.accessTimeoutMs ?? 30_000, 30_000),
                        reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                            temporaryBlocks, bot, planOptions),
                        validateLifecycle: checkCleanupIdentity }));
                    checkCleanupIdentity();
                };
                if (temporaryBlocks.some((entry) => entry.status !== 'removed' && temporaryBlockIsBotFooting(bot, entry.position)) &&
                    typeof ensureAccess === 'function') {
                    const lowest = [...temporaryBlocks].filter((entry) => entry.status !== 'removed')
                        .sort((left, right) => left.position.y - right.position.y || left.position.x - right.position.x ||
                            left.position.z - right.position.z)[0];
                    const retreatSupport = candidate.site.pillar?.anchor ?? (lowest
                        ? { x: lowest.position.x, y: lowest.position.y - 1, z: lowest.position.z } : null);
                    const support = retreatSupport ? readExact(bot, Vec3Class, retreatSupport) : null;
                    if (support?.boundingBox === 'block' && !schematicAirNames.has(support.name) &&
                        !/(?:water|lava)/i.test(support.name)) {
                        await ensureAccess(Object.freeze({ bot, position: retreatSupport, purpose: 'scaffold-retreat',
                            Vec3Class, timeoutMs: Math.min(options.accessTimeoutMs ?? 30_000, 30_000),
                            reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                                temporaryBlocks, bot, planOptions),
                            validateLifecycle: checkCleanupIdentity }));
                        checkCleanupIdentity();
                    }
                }
                const cleanupPlacementOrder = new Map(temporaryBlocks.map((entry, index) => [entry, index]));
                for (const entry of [...temporaryBlocks].sort((left, right) => right.position.y - left.position.y ||
                    cleanupPlacementOrder.get(right) - cleanupPlacementOrder.get(left) || left.position.x - right.position.x ||
                    left.position.z - right.position.z)) {
                    if (entry.status === 'removed') continue;
                    if (entry.position.y < cleanupBounds.minY || entry.position.y >= cleanupBounds.maxYExclusive) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${positionKey(entry.position)}: outside active-dimension bounds`);
                        continue;
                    }
                    if (entry.status === 'placement_pending') {
                        // The edit was not confirmed in this process; equality alone cannot prove ownership.
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${positionKey(entry.position)}: placement outcome is ambiguous`);
                        continue;
                    }
                    const key = positionKey(entry.position);
                    const anchor = { x: temporaryRecord.baseOrigin.x, y: temporaryRecord.baseOrigin.y - 1,
                        z: temporaryRecord.baseOrigin.z };
                    const finalCells = candidate.site.plan.cells.filter((cell) => !schematicAirNames.has(cell.name));
                    if (entry.position.x === anchor.x && entry.position.y === anchor.y && entry.position.z === anchor.z ||
                        finalCells.some((cell) => positionKey(cell.position) === key) ||
                        temporaryBlockSupportsSensitiveFinalCell(bot, entry.position, candidate.site.plan) ||
                        temporaryBlockSupportsOwnedTemporary(entry.position, entry, temporaryBlocks, bot, Vec3Class)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: protected anchor, final block, dependent final block, bot footing, or unresolved temporary support`);
                        continue;
                    }
                    await retreatFromTemporaryFooting(entry.position);
                    if (temporaryBlockIsBotFooting(bot, entry.position)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: protected anchor, final block, dependent final block, bot footing, or unresolved temporary support`);
                        continue;
                    }
                    const observed = readExact(bot, Vec3Class, entry.position);
                    if (schematicAirNames.has(observed.name)) {
                        if (!temporaryStateMatches(observed, entry.priorState) || !temporaryPriorIsAir(entry.priorState) ||
                            failedTemporaryRemovals.has(key)) {
                            temporaryCleanupComplete = false;
                            cleanupDiagnostics.push(`${key}: removal was not confirmed against the journaled prior state`);
                            continue;
                        }
                        entry.status = 'removed';
                        invalidatedTemporaryOwnership.delete(key);
                        failedTemporaryRemovals.delete(key);
                        temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
                        if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                            temporaryCleanupComplete = false;
                            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Already-air cleanup confirmation could not be persisted at ${key}`);
                        }
                        continue;
                    }
                    if (entry.status === 'planned') {
                        if (temporaryStateMatches(observed, entry.priorState)) {
                            entry.status = 'removed';
                            temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
                            if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                                temporaryCleanupComplete = false;
                                throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Unplaced cleanup intent could not be persisted at ${key}`);
                            }
                        } else {
                            temporaryCleanupComplete = false;
                            cleanupDiagnostics.push(`${key}: planned block changed before a placement intent`);
                        }
                        continue;
                    }
                    if (!temporaryStateMatches(observed, entry.expectedState)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: block changed from the journaled temporary state`);
                        continue;
                    }
                    if (invalidatedTemporaryOwnership.has(key)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: ownership changed; preserving the journaled temporary block`);
                        continue;
                    }
                    if (!temporaryPriorIsAir(entry.priorState)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: prior state is not air; preserving terrain or anchor`);
                        continue;
                    }
                    if (await hasTemporaryOwnership(Object.freeze({ bot, record: temporaryRecord,
                        entry: Object.freeze({ ...entry }), observed, recovery: false })) !== true) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: temporary-block ownership is unverified`);
                        continue;
                    }
                    entry.status = 'removal_pending';
                    temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
                    if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                        temporaryCleanupComplete = false;
                        throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal intent could not be persisted at ${positionKey(entry.position)}`);
                    }
                    checkCleanupIdentity();
                    const validateBeforeDig = async () => {
                        checkCleanupIdentity();
                        await retreatFromTemporaryFooting(entry.position);
                        const current = readExact(bot, Vec3Class, entry.position);
                        if (!temporaryStateMatches(current, entry.expectedState) || temporaryBlockIsProtected(current)) {
                            throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: temporary block changed after cleanup approach`);
                        }
                        if (temporaryBlockIsBotFooting(bot, entry.position)) {
                            throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal would remove bot footing after cleanup approach`);
                        }
                        if (temporaryBlockSupportsSensitiveFinalCell(bot, entry.position, candidate.site.plan)) {
                            throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal could damage a dependent final block after cleanup approach`);
                        }
                        if (temporaryBlockSupportsOwnedTemporary(entry.position, entry, temporaryBlocks, bot, Vec3Class)) {
                            throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: removal would remove support for an unresolved temporary access block after cleanup approach`);
                        }
                        if (!temporaryPriorIsAir(entry.priorState) || await hasTemporaryOwnership(Object.freeze({
                            bot, record: temporaryRecord, entry: Object.freeze({ ...entry }), observed: current, recovery: false,
                        })) !== true) {
                            throw executionError('SCHEMATIC_CLEANUP_UNRESOLVED', `${key}: temporary-block ownership or prior state is unsafe after cleanup approach`);
                        }
                        checkCleanupIdentity();
                    };
                    await validateBeforeDig();
                    await removeTemporaryBlock(Object.freeze({ bot, position: entry.position,
                        expectedState: entry.expectedState, sourceIdentity, validateLifecycle: checkCleanupIdentity,
                        validateBeforeDig,
                        reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                            temporaryBlocks, bot, planOptions) }));
                    checkCleanupIdentity();
                    await settle({ bot, position: entry.position, temporary: true, phase: 'remove' });
                    checkCleanupIdentity();
                    if (!schematicAirNames.has(readExact(bot, Vec3Class, entry.position).name)) {
                        temporaryCleanupComplete = false;
                        cleanupDiagnostics.push(`${key}: removal was not confirmed`);
                        continue;
                    }
                    entry.status = 'removed';
                    temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
                    if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                        temporaryCleanupComplete = false;
                        throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal confirmation could not be persisted at ${positionKey(entry.position)}`);
                    }
                }
                if (!temporaryCleanupComplete) {
                    throw Object.assign(executionError('SCHEMATIC_CLEANUP_UNRESOLVED',
                        `Temporary-block cleanup remains unresolved: ${cleanupDiagnostics.join('; ')}`),
                    { unresolved: Object.freeze([...cleanupDiagnostics]) });
                }
            }
        } catch (error) { cleanupFailure = error; }
        try { await cleanup({ bot, recovery: recoveryHandle, reason: operation.reason ?? 'finished' }); }
        catch (error) { cleanupFailure ??= error; }
        if (cleanupFailure) throw cleanupFailure;
    };
    const persistTemporaryState = async () => {
        if (!operationMemory || !operationRecord || !memoryIdentity || !candidate) {
            throw executionError('SCHEMATIC_PERSISTENCE_REQUIRED',
                'Temporary access scaffolding requires durable operation memory before any world edits');
        }
        temporaryRecord = operationRecordWithTemporaryBlocks(temporaryRecord ?? operationRecord, candidate,
            mode, memoryIdentity, temporaryBlocks);
        if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', 'Temporary access-block state could not be persisted');
        }
        check();
    };
    const placeAccessTemporaryBlock = async ({ position, expectedState, priorState, validateGroundSupport } = {}) => {
        check();
        if (!position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis])) ||
            typeof expectedState !== 'string' || !/^(?:minecraft:)?[a-z0-9_]+$/.test(expectedState)) {
            throw executionError('SCHEMATIC_ACCESS_FAILED', 'Access scaffolding requires an exact integer position and ordinary block state');
        }
        if (temporaryBlocks.length >= SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) {
            throw executionError('SCHEMATIC_ACCESS_LIMIT',
                `Access scaffolding would exceed the ${SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS}-temporary-block limit`);
        }
        const key = positionKey(position);
        const finalPositions = new Set(candidate.site.plan.cells.filter((cell) => !schematicAirNames.has(cell.name))
            .map((cell) => positionKey(cell.position)));
        const baseOrigin = candidate.site.plan.baseOrigin ?? candidate.site.plan.origin;
        const groundAnchor = { x: baseOrigin.x, y: baseOrigin.y - 1, z: baseOrigin.z };
        const plannedAnchor = candidate.site.pillar?.anchor;
        const overlapReason = finalPositions.has(key) ? 'final_cell' :
            temporaryBlocks.some((entry) => entry.status !== 'removed' && positionKey(entry.position) === key) ?
                'active_temporary_block' :
                positionKey(groundAnchor) === key || plannedAnchor && positionKey(plannedAnchor) === key ? 'anchor' :
                    temporaryBlockOccupiesBotBody(bot, position) ? 'bot_body' : null;
        if (overlapReason) {
            throw executionError('SCHEMATIC_ACCESS_FAILED', `Access scaffolding overlaps ${overlapReason} at ${key}`);
        }
        const bounds = verifiedSchematicDimensionBounds(bot);
        if (!bounds || position.y < bounds.minY || position.y >= bounds.maxYExclusive) {
            throw executionError('SCHEMATIC_ACCESS_FAILED', `Access scaffolding is outside verified dimension bounds at ${key}`);
        }
        const spatial = reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar, [], bot, planOptions);
        const withinEnvelope = (node) => node.x >= spatial.bounds.min.x && node.x < spatial.bounds.maxExclusive.x &&
            node.y >= spatial.bounds.min.y && node.y < spatial.bounds.maxExclusive.y &&
            node.z >= spatial.bounds.min.z && node.z < spatial.bounds.maxExclusive.z;
        if (!withinEnvelope(position) || !withinEnvelope({ ...position, y: position.y + 1 })) {
            throw executionError('SCHEMATIC_ACCESS_FAILED', `Access scaffold is outside the validated non-final access envelope at ${key}`);
        }
        const { block: observedBlock, snapshot: observed } = readExactBlock(bot, Vec3Class, position);
        const expectedPrior = priorState ?? `minecraft:${observed.name}`;
        if (!temporaryStateMatches(observed, expectedPrior) || !temporaryPriorIsAir(expectedPrior) ||
            observedBlock?.entity != null || observedBlock?.blockEntity != null || observedBlock?.nbt != null ||
            /(?:water|lava)/i.test(observed.name) || observed.attached !== '[null,null,null,null]') {
            throw executionError('SCHEMATIC_ACCESS_FAILED', `Access scaffolding prior state changed at ${key}`);
        }
        const materialName = persistedStateName(expectedState);
        const material = bot.registry?.blocksByName?.[materialName];
        const materialItemName = resolveSchematicPlacementItemName(materialName, bot.registry);
        const inventory = freshInventoryCounts(bot);
        if (!isRegisteredSchematicSupportSurface(bot, material, { requireStable: true }) || !materialItemName || !inventory) {
            throw executionError('SCHEMATIC_INVENTORY_CHANGED', `Access material ${materialName} is not verified as an eligible disposable inventory block`);
        }
        const finalNeeds = new Map();
        for (const cell of candidate.site.plan.cells) {
            if (schematicAirNames.has(cell.name)) continue;
            const current = executionSnapshots?.[cell.index];
            if (!current || !schematicCellSatisfied(current, cell)) {
                const itemName = resolveSchematicPlacementItemName(cell.name, bot.registry);
                if (!itemName) {
                    throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                        `Schematic block ${cell.name} has no verified placement item in the active server registry`);
                }
                finalNeeds.set(itemName, (finalNeeds.get(itemName) ?? 0) + 1);
            }
        }
        if (bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function') {
            for (const [itemName, count] of finalNeeds) {
                if (count > 0 && !inventory.has(itemName)) {
                    throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                        `Schematic material ${itemName} is not present in the active server item registry`);
                }
            }
        }
        const pendingTemporaryNeeds = new Map();
        for (const entry of temporaryBlocks) {
            if (entry.status === 'planned' || entry.status === 'placement_pending') {
                const blockName = persistedStateName(entry.expectedState);
                const itemName = resolveSchematicPlacementItemName(blockName, bot.registry);
                if (!itemName) {
                    throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                        `Temporary block ${blockName} has no verified placement item in the active server registry`);
                }
                pendingTemporaryNeeds.set(itemName, (pendingTemporaryNeeds.get(itemName) ?? 0) + 1);
            }
        }
        const required = (finalNeeds.get(materialItemName) ?? 0) + (pendingTemporaryNeeds.get(materialItemName) ?? 0) + 1;
        if ((inventory.get(materialItemName) ?? 0) < required) {
            throw executionError('SCHEMATIC_INVENTORY_CHANGED',
                `Combined pillar, scaffold, anchor, and schematic reservations require ${required} ${materialItemName}; ${inventory.get(materialItemName) ?? 0} are available`);
        }
        const entry = { position: { x: position.x, y: position.y, z: position.z },
            priorState: expectedPrior, expectedState: expectedState.startsWith('minecraft:') ? expectedState : `minecraft:${expectedState}`,
            status: 'planned' };
        invalidatedTemporaryOwnership.delete(key);
        failedTemporaryRemovals.delete(key);
        temporaryBlocks.push(entry);
        await persistTemporaryState();
        entry.status = 'placement_pending';
        await persistTemporaryState();
        const name = persistedStateName(entry.expectedState);
        const definition = bot.registry?.blocksByName?.[name];
        if (!definition || !Number.isSafeInteger(definition.defaultState)) {
            throw executionError('SCHEMATIC_ACCESS_FAILED', `Access material ${name} is unavailable in the active registry`);
        }
        const cell = Object.freeze({ index: -1, name, stateId: definition.defaultState,
            properties: Object.freeze({}), position: entry.position });
        await placeCell(Object.freeze({ bot, cell, position: entry.position, Vec3Class, sourceIdentity,
            temporary: true, access: true, reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan,
                candidate.site.pillar, temporaryBlocks, bot, planOptions), validateLifecycle: check, validateGroundSupport }));
        check();
        await settle({ bot, cell, position: entry.position, temporary: true, access: true, phase: 'place' });
        check();
        const confirmedState = readExact(bot, Vec3Class, entry.position);
        if (!temporaryStateMatches(confirmedState, entry.expectedState)) {
            throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Access scaffolding placement was not confirmed at ${key}`);
        }
        confirmedTemporaryStates.set(key, confirmedState);
        entry.status = 'confirmed_placed';
        await persistTemporaryState();
        return Object.freeze({ position: Object.freeze({ ...entry.position }), expectedState: entry.expectedState });
    };
    const removeAccessTemporaryBlock = async ({ position, expectedState, supportedPosition } = {}) => {
        check();
        const entry = temporaryBlocks.find((candidateEntry) => candidateEntry.status !== 'removed' &&
            positionKey(candidateEntry.position) === positionKey(position));
        let dependentCell = null;
        const safeStateName = (state) => {
            const name = persistedStateName(state);
            return /^[a-z0-9_.:-]{1,128}$/i.test(name) ? name : null;
        };
        const formatPosition = (point) => {
            const safePosition = diagnosticPosition(point);
            return safePosition ? `${safePosition.x},${safePosition.y},${safePosition.z}` : 'unavailable';
        };
        const removalFailure = (reason, { observedSupport = null, targetState = null, targetStatus = 'unobserved',
            relatedCell = null, relatedTemporary = null } = {}) => {
            const botPosition = diagnosticPosition(bot?.entity?.position);
            const botFooting = temporaryBlockIsBotFooting(bot, position);
            const botBodyOverlap = temporaryBlockOccupiesBotBody(bot, position);
            const evidence = Object.freeze({
                reason,
                support: Object.freeze({ position: diagnosticPosition(position), entryStatus: entry?.status ?? 'missing',
                    expectedState: safeStateName(expectedState), observedState: safeStateName(observedSupport?.name) }),
                target: Object.freeze({ position: diagnosticPosition(supportedPosition),
                    expectedState: safeStateName(dependentCell?.name), observedState: safeStateName(targetState?.name), status: targetStatus }),
                bot: Object.freeze({ position: botPosition, onSupport: botFooting, bodyOverlapsSupport: botBodyOverlap }),
                ...(relatedCell ? { relatedCell: Object.freeze({ position: diagnosticPosition(relatedCell.position),
                    state: safeStateName(relatedCell.name) }) } : {}),
                ...(relatedTemporary ? { relatedTemporary: Object.freeze({
                    position: diagnosticPosition(relatedTemporary.position), status: relatedTemporary.status }) } : {}),
            });
            const error = executionError('SCHEMATIC_CLEANUP_UNRESOLVED',
                `Temporary support removal blocked: ${reason}; support=${formatPosition(position)}; ` +
                `target=${formatPosition(supportedPosition)}; entryStatus=${entry?.status ?? 'missing'}; ` +
                `botPosition=${formatPosition(botPosition)}; botFooting=${botFooting}; botBodyOverlap=${botBodyOverlap}`);
            error.details = { temporaryRemoval: evidence };
            return error;
        };
        if (temporaryBlockIsBotFooting(bot, position) || temporaryBlockOccupiesBotBody(bot, position)) {
            if (typeof ensureAccess !== 'function') {
                throw removalFailure('safe_retreat_unavailable');
            }
            await ensureAccess(Object.freeze({ bot, position, purpose: 'scaffold-retreat', forceMovement: true,
                Vec3Class, reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                    temporaryBlocks, bot, planOptions), validateLifecycle: check }));
            check();
            if (temporaryBlockIsBotFooting(bot, position) || temporaryBlockOccupiesBotBody(bot, position)) {
                throw removalFailure('bot_still_overlaps_support_after_retreat');
            }
        }
        const observedSupport = readExact(bot, Vec3Class, position);
        if (!entry) throw removalFailure('temporary_entry_missing', { observedSupport });
        if (entry.status !== 'confirmed_placed') {
            throw removalFailure('temporary_entry_not_confirmed_placed', { observedSupport });
        }
        if (!temporaryStateMatches(observedSupport, expectedState)) {
            throw removalFailure('support_state_does_not_match_expected', { observedSupport });
        }
        if (temporaryBlockIsProtected(observedSupport)) {
            throw removalFailure('support_is_protected', { observedSupport });
        }
        dependentCell = candidate.site.plan.cells.find((cell) => positionKey(cell.position) === positionKey(supportedPosition));
        const readDependentCell = () => dependentCell ? readExact(bot, Vec3Class, dependentCell.position) : null;
        const dependentCellIsPresent = () => {
            const current = readDependentCell();
            return Boolean(dependentCell && current?.name === dependentCell.name);
        };
        const directVerticalSupport = dependentCell?.properties?.axis === 'y' && dependentCell.position.x === position.x &&
            dependentCell.position.y === position.y + 1 && dependentCell.position.z === position.z;
        const bottomOfVerticalSupportStack = dependentCell?.properties?.axis === 'y' && dependentCell.position.x === position.x &&
            dependentCell.position.y === position.y + 2 && dependentCell.position.z === position.z &&
            temporaryBlocks.some((support) => support.position.x === position.x && support.position.y === position.y + 1 &&
                support.position.z === position.z && support.status === 'removed');
        const dependentName = dependentCell?.name.replace(/^minecraft:/, '') ?? '';
        const directHorizontalTopPerimeterSupport = /(?:stairs|slab)$/.test(dependentName) &&
            (dependentCell.properties?.half === 'top' ||
                (/slab$/.test(dependentName) && dependentCell.properties?.type === 'top')) &&
            dependentCell.position.y === position.y &&
            Math.abs(dependentCell.position.x - position.x) + Math.abs(dependentCell.position.z - position.z) === 1;
        if (!dependentCell) throw removalFailure('supported_target_missing', { observedSupport, targetStatus: 'missing' });
        if (!directVerticalSupport && !bottomOfVerticalSupportStack && !directHorizontalTopPerimeterSupport) {
            throw removalFailure('support_is_not_an_approved_target_neighbor', { observedSupport, relatedCell: dependentCell });
        }
        const observedTarget = readDependentCell();
        if (observedTarget?.name !== dependentCell.name) {
            throw removalFailure('authored_target_is_not_present', { observedSupport, targetState: observedTarget,
                targetStatus: observedTarget ? 'state_mismatch' : 'unavailable' });
        }
        if (temporaryBlockIsBotFooting(bot, position)) {
            throw removalFailure('support_is_bot_footing', { observedSupport, targetState: observedTarget, targetStatus: 'present' });
        }
        const ownedTemporarySupport = ownedTemporarySupportedByBlock(position, entry, temporaryBlocks, bot, Vec3Class);
        if (ownedTemporarySupport) {
            throw removalFailure('support_has_unresolved_temporary_dependent', { observedSupport, targetState: observedTarget,
                targetStatus: 'present', relatedTemporary: ownedTemporarySupport });
        }
        const sensitiveFinalCell = sensitiveFinalCellSupportedByTemporary(bot, position, candidate.site.plan);
        if (sensitiveFinalCell) {
            throw removalFailure('support_has_sensitive_final_dependent', { observedSupport, targetState: observedTarget,
                targetStatus: 'present', relatedCell: sensitiveFinalCell });
        }
        if (await hasTemporaryOwnership(Object.freeze({ bot, record: temporaryRecord,
            entry: Object.freeze({ ...entry }), observed: readExact(bot, Vec3Class, position), recovery: false })) !== true) {
            throw removalFailure('temporary_ownership_is_unverified', { observedSupport, targetState: observedTarget,
                targetStatus: 'present' });
        }
        entry.status = 'removal_pending';
        temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
        if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal intent could not be persisted at ${positionKey(position)}`);
        }
        check();
        const validateBeforeDig = async () => {
            check();
            const current = readExact(bot, Vec3Class, position);
            if (!temporaryStateMatches(current, entry.expectedState)) {
                throw removalFailure('support_state_changed_before_dig', { observedSupport: current });
            }
            if (temporaryBlockIsProtected(current)) {
                throw removalFailure('support_became_protected_before_dig', { observedSupport: current });
            }
            if (temporaryBlockIsBotFooting(bot, position)) {
                throw removalFailure('support_became_bot_footing_before_dig', { observedSupport: current });
            }
            if (temporaryBlockOccupiesBotBody(bot, position)) {
                throw removalFailure('support_overlaps_bot_body_before_dig', { observedSupport: current });
            }
            const remainingTemporarySupport = ownedTemporarySupportedByBlock(position, entry, temporaryBlocks, bot, Vec3Class);
            if (remainingTemporarySupport) {
                throw removalFailure('support_has_unresolved_temporary_dependent_before_dig', { observedSupport: current,
                    relatedTemporary: remainingTemporarySupport });
            }
            const currentTarget = readDependentCell();
            if (currentTarget?.name !== dependentCell.name) {
                throw removalFailure('authored_target_changed_before_dig', { observedSupport: current, targetState: currentTarget,
                    targetStatus: currentTarget ? 'state_mismatch' : 'unavailable' });
            }
            if (await hasTemporaryOwnership(Object.freeze({ bot, record: temporaryRecord, entry: Object.freeze({ ...entry }),
                observed: current, recovery: false })) !== true) {
                throw removalFailure('temporary_ownership_changed_before_dig', { observedSupport: current, targetState: currentTarget,
                    targetStatus: 'present' });
            }
            check();
        };
        await validateBeforeDig();
        await removeTemporaryBlock(Object.freeze({ bot, position: Object.freeze({ ...position }),
            expectedState: entry.expectedState, sourceIdentity, validateLifecycle: check, validateBeforeDig,
            reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                temporaryBlocks, bot, planOptions) }));
        check();
        await settle({ bot, position, temporary: true, phase: 'remove' });
        check();
        const removedSupport = readExact(bot, Vec3Class, position);
        if (!temporaryStateMatches(removedSupport, entry.priorState) || !temporaryPriorIsAir(entry.priorState)) {
            throw removalFailure('support_removal_was_not_confirmed', { observedSupport: removedSupport, targetState: readDependentCell(),
                targetStatus: 'present' });
        }
        invalidatedTemporaryOwnership.delete(positionKey(position));
        failedTemporaryRemovals.delete(positionKey(position));
        entry.status = 'removed';
        temporaryRecord = freezeTemporaryRecord(temporaryRecord, temporaryBlocks);
        if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
            throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Removal confirmation could not be persisted at ${positionKey(position)}`);
        }
        check();
    };

    const removeOwnedAccessTemporaryBlock = async (request = {}) => {
        check();
        try {
            return await removeAccessTemporaryBlock(request);
        } catch (error) {
            if (request.position) {
                const key = positionKey(request.position);
                invalidatedTemporaryOwnership.add(key);
                failedTemporaryRemovals.add(key);
            }
            throw error;
        }
    };

    try {
        if (operationMemory) {
            if ((!operationMemoryIdentity && typeof operationMemory.beginOperation !== 'function') ||
                typeof operationMemory.update !== 'function' ||
                typeof operationMemory.isCurrent !== 'function') throw new TypeError('schematic operation memory API is invalid');
            memoryIdentity = operationMemoryIdentity ?? operationMemory.beginOperation();
            if (!operationMemory.isCurrent(memoryIdentity)) {
                throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Schematic operation memory identity is no longer current');
            }
            onOperationStarted?.(Object.freeze({ identity: memoryIdentity }));
            if (mode !== 'destructive' && !operationRecord && !await operationMemory.delete(memoryIdentity)) {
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
        if ((mode === 'grading' || mode === 'destructive') && (candidate.dx !== 0 || candidate.dz !== 0)) {
            throw executionError('SCHEMATIC_SITE_UNSAFE', `${mode} requires the fixed selected origin`);
        }
        const plan = candidate.site.plan;
        await onSiteSelected?.(Object.freeze({ bot, candidate, identity }));
        check();
        if (recoveryRecord && (mode === 'grading' || mode === 'destructive')) {
            invalidateSchematicRecovery(recoveryHandle, 'fresh-preflight-required');
            throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID',
                `${mode} continuation requires a new full preflight; repeat the build without a recovery handle`);
        }
        if (!recoveryHandle) {
            recoveryHandle = createSchematicRecovery({ bot, sourceIdentity, candidate, identity,
                options: recoveryOptions(options.placementOptions, mode) });
            recoveryRecord = getSchematicRecoveryRecord(recoveryHandle);
        }
        operation.recoveryHandle = recoveryHandle;
        if (mode !== 'destructive' && operationMemory && operationRecord) {
            const summary = operationRecordFor(operationRecord, candidate, mode, options.placementOptions);
            if (!await operationMemory.update(memoryIdentity, summary)) {
                throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Schematic operation could not claim continuation memory');
            }
            check();
        }

        const completed = recoveryRecord?.completed ?? new Set();
        const serverDefaultedCells = new Set();
        if (recoveryRecord) {
            const resumedSnapshots = [...candidate.site.snapshots];
            for (let index = 0; index < plan.cells.length; index++) {
                const cell = plan.cells[index];
                const position = { x: cell.position.x + candidate.dx, y: cell.position.y, z: cell.position.z + candidate.dz };
                const current = readExact(bot, Vec3Class, position);
                if (completed.has(index)) {
                    if (!schematicCellSatisfied(current, cell)) {
                        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID',
                            `Completed schematic work changed before recovery at ${positionKey(position)}`);
                    }
                    resumedSnapshots[index] = current;
                } else if (!sameSnapshot(current, resumedSnapshots[index])) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Selected site changed at ${positionKey(position)}`);
                }
            }
            candidate = Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site,
                snapshots: Object.freeze(resumedSnapshots) }) });
            updateSchematicRecoveryCandidate(recoveryHandle, candidate);
        }
        const revalidate = mode === 'raise' ? revalidateRaiseSchematicSite :
            mode === 'clearing' ? revalidateClearingSchematicSite : revalidateDelicateSchematicSite;
        const fresh = mode === 'grading' || mode === 'destructive' ? candidate.site :
            mode === 'raise' ? await revalidateRaiseSchematicSite(bot, candidate, lifecycleOptions) :
                await revalidate(bot, candidate, lifecycleOptions);
        check();
        const snapshots = [...fresh.snapshots];
        executionSnapshots = snapshots;
        const capabilityOptions = Object.hasOwn(planOptions, 'allowMidAir') ? { allowMidAir: planOptions.allowMidAir } : {};
        const capabilities = resolveSchematicCapabilities(bot, capabilityOptions);
        const activePillar = candidate.site.pillar && !capabilities.canPlaceMidAir ? candidate.site.pillar : null;
        let placementOrder = null;
        if (mode === 'delicate' && !continuationCandidate) {
            const support = await validateDelicatePlacementSupport(bot, candidate, snapshots,
                { ...lifecycleOptions, ...capabilityOptions });
            check();
            placementOrder = support.placementOrder;
        }
        if (activePillar) {
            if (!operationMemory || !operationRecord || !memoryIdentity) {
                throw executionError('SCHEMATIC_PERSISTENCE_REQUIRED',
                    'Elevated survival placement requires durable operation memory before any world edits');
            }
            revalidatePillar(bot, candidate, Vec3Class);
            check();
            temporaryBlocks = activePillar.temporaryBlocks.map((entry) => ({ ...entry,
                position: { ...entry.position }, status: 'planned' }));
            temporaryRecord = operationRecordWithTemporaryBlocks(operationRecord, candidate, mode,
                memoryIdentity, temporaryBlocks);
            if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                throw executionError('SCHEMATIC_PERSISTENCE_FAILED', 'Pillar placement plan could not be persisted before the first edit');
            }
            check();
            for (const entry of temporaryBlocks) {
                check();
                const current = readExact(bot, Vec3Class, entry.position);
                if (!schematicAirNames.has(current.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Pillar shaft changed immediately before placement at ${positionKey(entry.position)}`);
                }
                entry.status = 'placement_pending';
                temporaryRecord = operationRecordWithTemporaryBlocks(temporaryRecord, candidate, mode,
                    memoryIdentity, temporaryBlocks);
                if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                    throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Pillar placement intent could not be persisted at ${positionKey(entry.position)}`);
                }
                check();
                const name = persistedStateName(entry.expectedState);
                const definition = bot.registry?.blocksByName?.[name];
                if (!definition || !Number.isSafeInteger(definition.defaultState)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Pillar material ${name} is no longer available in the active registry`);
                }
                const cell = Object.freeze({ index: -1, name, stateId: definition.defaultState,
                    properties: Object.freeze({}), position: entry.position });
                await placeCell(Object.freeze({ bot, cell, position: entry.position, Vec3Class, sourceIdentity,
                    temporary: true, reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan,
                        candidate.site.pillar, temporaryBlocks, bot, planOptions), validateLifecycle: check }));
                check();
                await settle({ bot, cell, position: entry.position, temporary: true, phase: 'place' });
                check();
                const confirmedState = readExact(bot, Vec3Class, entry.position);
                if (!temporaryStateMatches(confirmedState, entry.expectedState)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Pillar placement was not confirmed at ${positionKey(entry.position)}`);
                }
                confirmedTemporaryStates.set(positionKey(entry.position), confirmedState);
                entry.status = 'confirmed_placed';
                temporaryRecord = operationRecordWithTemporaryBlocks(temporaryRecord, candidate, mode,
                    memoryIdentity, temporaryBlocks);
                if (!await operationMemory.update(memoryIdentity, temporaryRecord)) {
                    throw executionError('SCHEMATIC_PERSISTENCE_FAILED', `Pillar placement confirmation could not be persisted at ${positionKey(entry.position)}`);
                }
                check();
            }
        }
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
        } else if (mode === 'raise') {
            for (const obstruction of candidate.site.preparationObstructions ?? []) {
                if (!isClearableSiteObstruction(obstruction.snapshot)) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', 'Raise preparation contains an unreviewed obstruction');
                }
                clearable.push(Object.freeze({ ...obstruction, name: obstruction.snapshot.name }));
            }
        }
        if (clearable.length && ['clearing', 'raise'].includes(mode)) {
            if (clearable.length && typeof digObstruction !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', `${mode} vegetation preparation requires the safe one-cell dig adapter`);
            }
            if (mode === 'clearing' && clearSite) {
                const afterAuthorization = await revalidateClearingSchematicSite(bot, candidate, lifecycleOptions);
                check();
                if (!isClearSiteCurrent()) {
                    throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Clearing authorization was invalidated');
                }
                if (afterAuthorization.snapshots.some((snapshot, index) => !sameSnapshot(snapshot, snapshots[index]))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'The selected site changed after clearing authorization');
                }
            } else {
                const accepted = await requestClearConsent(Object.freeze({ bot, obstructions: Object.freeze(clearable),
                    sourceIdentity, identity }));
                check();
                if (accepted !== true || !isClearSiteCurrent()) {
                    throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Fresh clearing consent was declined or invalidated');
                }
                const afterConsent = mode === 'raise'
                    ? await revalidateRaiseSchematicSite(bot, candidate, lifecycleOptions)
                    : await revalidateClearingSchematicSite(bot, candidate, lifecycleOptions);
                check();
                if (afterConsent.snapshots.some((snapshot, index) => !sameSnapshot(snapshot, snapshots[index]))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'The selected site changed after clearing consent');
                }
            }
        }

        if (mode === 'destructive') {
            const occupied = [];
            for (let index = 0; index < plan.cells.length; index++) {
                const cell = plan.cells[index];
                const observed = snapshots[index];
                if (!isInsidePlan(cell.position, plan) || isSchematicBotSupportPosition(bot, cell.position) !== false ||
                    (!schematicAirNames.has(observed.name) && (isUnsafeSchematicPreparationHazard(observed) ||
                        !isSafeDestructiveSiteCell(observed, { bot, position: cell.position })))) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', `Destructive preflight rejected a protected or unsafe cell at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                if (!schematicAirNames.has(observed.name)) occupied.push(Object.freeze({ index, position: cell.position, name: observed.name }));
            }
            if (typeof placeCell !== 'function' || typeof digObstruction !== 'function' || typeof validateDigTool !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Destructive rebuilding requires safe one-cell dig, placement, and tool-validation adapters');
            }
            for (const { index, position } of occupied) {
                const cell = plan.cells[index];
                const observed = snapshots[index];
                {
                    const current = readExactBlock(bot, Vec3Class, cell.position);
                    if (!sameSnapshot(current.snapshot, observed) || !isSafeDestructiveSiteCell(current.snapshot, { bot, position: cell.position })) {
                        throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive target changed during preflight at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                    if (await validateDigTool({ bot, cell, position: cell.position, block: current.block, sourceIdentity,
                        options: recoveryRecord.options }) !== true) {
                        throw executionError('SCHEMATIC_SITE_UNSAFE', `Required destructive digging tool is unavailable at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                }
            }
            if (!destructiveIntent) {
                const consentContext = Object.freeze({ bot, occupied: occupied.length,
                    obstructions: Object.freeze(occupied), origin: selectedOrigin(candidate), sourceIdentity, identity });
                const accepted = await requestDestructiveConsent(consentContext);
                check();
                if (accepted !== true || !isDestructiveConsentCurrent(consentContext)) {
                    throw executionError('SCHEMATIC_CLEAR_CANCELLED', 'Destructive approval was declined, expired, or invalidated');
                }
            }
            // Consent and preflight are not a freshness grant: recheck the entire authorized volume,
            // the non-footprint top boundary, and live footing before the first destructive edit.
            const freshSnapshots = [];
            for (let index = 0; index < plan.cells.length; index++) {
                check();
                const cell = plan.cells[index];
                const current = readExact(bot, Vec3Class, cell.position);
                if (!sameSnapshot(current, snapshots[index]) || (!schematicAirNames.has(current.name) &&
                    (isUnsafeSchematicPreparationHazard(current) || !isSafeDestructiveSiteCell(current, { bot, position: cell.position })))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive footprint changed after preflight at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                freshSnapshots.push(current);
            }
            for (let z = 0; z < plan.size.z; z++) for (let x = 0; x < plan.size.x; x++) {
                const position = { x: plan.origin.x + x, y: plan.origin.y + plan.size.y, z: plan.origin.z + z };
                const current = readExact(bot, Vec3Class, position);
                if (!schematicAirNames.has(current.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive top boundary changed after preflight at ${position.x},${position.y},${position.z}`);
                }
            }
            const footingPosition = candidate.site.footingPosition;
            if (footingPosition) {
                const footing = readExact(bot, Vec3Class, footingPosition);
                if (!sameSnapshot(footing, candidate.site.footing) || footing.boundingBox !== 'block' ||
                    isUnsafeSchematicPreparationHazard(footing)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Live footing changed after destructive preflight');
                }
            }
            snapshots.splice(0, snapshots.length, ...freshSnapshots);
            // Keep the in-memory ownership claim, but do not publish or delete durable
            // operation memory until destructive approval and fresh validation succeed.
            if (operationMemory) {
                if (operationRecord) {
                    const summary = operationRecordFor(operationRecord, candidate, mode, options.placementOptions);
                    if (!await operationMemory.update(memoryIdentity, summary)) {
                        throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Schematic operation could not claim continuation memory');
                    }
                } else if (!await operationMemory.delete(memoryIdentity)) {
                    throw executionError('SCHEMATIC_OPERATION_OWNERSHIP_LOST', 'Previous continuation memory could not be invalidated');
                }
                check();
            }
        }

        const gradingExpected = mode === 'grading' ? new Map(candidate.site.inspection.map((snapshot) =>
            [`${snapshot.position.x},${snapshot.position.y},${snapshot.position.z}`, snapshot])) : null;
        const gradingKey = (position) => `${position.x},${position.y},${position.z}`;
        const checkGradingFooting = () => {
            const position = candidate.site.footingPosition;
            const currentFeet = bot.entity?.position;
            if (!position || !currentFeet || Math.floor(currentFeet.x) !== position.x ||
                Math.floor(currentFeet.y) - 1 !== position.y || Math.floor(currentFeet.z) !== position.z) {
                throw executionError('SCHEMATIC_SITE_CHANGED', 'Bot moved from its validated grading footing');
            }
            const observed = readExact(bot, Vec3Class, position);
            if (!sameSnapshot(observed, candidate.site.footing) || observed.boundingBox !== 'block' ||
                isUnsafeSchematicPreparationHazard(observed)) {
                throw executionError('SCHEMATIC_SITE_CHANGED', 'Live footing changed after grading preflight');
            }
        };
        const readGradingExact = (position, phase) => {
            check();
            checkGradingFooting();
            const expected = gradingExpected.get(gradingKey(position));
            if (!expected) throw executionError('SCHEMATIC_SITE_CHANGED', `Grading ${phase} is outside the preflight snapshot set`);
            const observed = readExact(bot, Vec3Class, position);
            if (!sameSnapshot(observed, expected)) {
                throw executionError('SCHEMATIC_SITE_CHANGED', `Grading ${phase} target or support changed at ${gradingKey(position)}`);
            }
            return observed;
        };
        if (mode === 'grading') {
            const grading = candidate.site.grading;
            if (!grading || !Array.isArray(candidate.site.inspection) || typeof placeCell !== 'function' || typeof digObstruction !== 'function' ||
                typeof validateDigTool !== 'function') {
                throw executionError('SCHEMATIC_SITE_UNSAFE', 'Terrain grading requires its bounded plan and safe dig/tool adapters');
            }
            const allowedPreparation = new Set(grading.preparationPositions.map(gradingKey));
            for (const edit of grading.cuts) {
                const { position } = edit;
                if (!allowedPreparation.has(gradingKey(position)) || isSchematicBotSupportPosition(bot, position) !== false) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', `Grading cut is outside its reviewed bounds at ${gradingKey(position)}`);
                }
                let before = readGradingExact(position, 'cut');
                if (!isSafeGradingSiteCell(before, { bot, position, naturalContext: true, continuousSupport: true })) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', `Grading cut is no longer a verified natural cell at ${gradingKey(position)}`);
                }
                for (const dependency of edit.dependencies ?? []) readGradingExact(dependency, 'gravity dependency');
                let block = readExactBlock(bot, Vec3Class, position).block;
                if (await validateDigTool({ bot, cell: { position }, position, block, sourceIdentity,
                    options: recoveryRecord.options }) !== true) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Grading dig tool became unavailable at ${gradingKey(position)}`);
                }
                before = readGradingExact(position, 'cut');
                for (const dependency of edit.dependencies ?? []) readGradingExact(dependency, 'gravity dependency');
                const immediate = readExactBlock(bot, Vec3Class, position);
                if (!sameSnapshot(immediate.snapshot, before)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Grading cut changed immediately before digging at ${gradingKey(position)}`);
                }
                block = immediate.block;
                const journalIndex = recordSchematicEdit(recoveryHandle, { position, kind: 'dig', expectedBefore: before,
                    expectedAfter: Object.freeze({ kind: 'air' }) });
                operation.uncertainEdit = true;
                await digObstruction(Object.freeze({ bot, cell: { position }, position, block, sourceIdentity,
                    options: recoveryRecord.options, recovery: recoveryHandle, grading: true }));
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Terrain grading cut was interrupted or the world identity changed');
                }
                const after = readExact(bot, Vec3Class, position);
                if (!schematicAirNames.has(after.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Grading cut postcondition was not air at ${gradingKey(position)}`);
                }
                completeSchematicEdit(recoveryHandle, journalIndex, after);
                gradingExpected.set(gradingKey(position), after);
                const targetIndex = plan.cells.findIndex((cell) => gradingKey(cell.position) === gradingKey(position));
                if (targetIndex >= 0) snapshots[targetIndex] = after;
                operation.uncertainEdit = false;
            }
            for (const fill of grading.fills) {
                const { position, cell, support } = fill;
                if (!allowedPreparation.has(gradingKey(position)) || isSchematicBotSupportPosition(bot, position) !== false) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', `Grading fill is outside its reviewed bounds at ${gradingKey(position)}`);
                }
                const before = readGradingExact(position, 'fill');
                if (!schematicAirNames.has(before.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Grading fill target is no longer air at ${gradingKey(position)}`);
                }
                const currentSupport = readGradingExact(support.position, 'fill support');
                if (currentSupport.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(currentSupport)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Grading fill support is unsafe at ${gradingKey(support.position)}`);
                }
                const journalIndex = recordSchematicEdit(recoveryHandle, { position, kind: 'place', expectedBefore: before,
                    expectedAfter: Object.freeze({ kind: 'cell', name: cell.name, stateId: cell.stateId, properties: cell.properties }) });
                operation.uncertainEdit = true;
                await placeCell(Object.freeze({ bot, cell, position, Vec3Class, sourceIdentity,
                    options: recoveryRecord.options, recovery: recoveryHandle, grading: true, validateLifecycle: check }));
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Terrain grading fill was interrupted or the world identity changed');
                }
                await settle({ bot, cell, position, recovery: recoveryHandle });
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Terrain grading fill could not be confirmed after settling');
                }
                const after = readExact(bot, Vec3Class, position);
                if (!schematicCellMatches(after, cell) || after.attached !== '[null,null,null,null]') {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Grading fill postcondition failed at ${gradingKey(position)}`);
                }
                completeSchematicEdit(recoveryHandle, journalIndex, after);
                gradingExpected.set(gradingKey(position), after);
                const targetIndex = plan.cells.findIndex((planned) => gradingKey(planned.position) === gradingKey(position));
                if (targetIndex >= 0) snapshots[targetIndex] = after;
                operation.uncertainEdit = false;
            }
        }

        if (mode === 'destructive') {
            const expected = [...snapshots];
            const demolition = [...plan.cells].sort((left, right) => right.position.y - left.position.y ||
                right.position.z - left.position.z || right.position.x - left.position.x);
            const readDestructive = (cell, phase) => {
                check();
                if (!isInsidePlan(cell.position, plan)) {
                    throw executionError('SCHEMATIC_SITE_UNSAFE', `Destructive ${phase} escaped the validated footprint`);
                }
                const observed = readExact(bot, Vec3Class, cell.position);
                if (!sameSnapshot(observed, expected[cell.index]) || (!schematicAirNames.has(observed.name) &&
                    (isUnsafeSchematicPreparationHazard(observed) || !isSafeDestructiveSiteCell(observed, { bot, position: cell.position })))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive ${phase} target changed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                return observed;
            };
            for (const cell of demolition) {
                const before = readDestructive(cell, 'dig');
                if (schematicAirNames.has(before.name)) continue;
                if (typeof validateDigTool !== 'function' ||
                    await validateDigTool({ bot, cell, position: cell.position,
                        block: readExactBlock(bot, Vec3Class, cell.position).block, sourceIdentity,
                        options: recoveryRecord.options }) !== true) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive dig tool became unavailable at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const finalBefore = readDestructive(cell, 'dig');
                const immediate = readExactBlock(bot, Vec3Class, cell.position);
                if (!sameSnapshot(immediate.snapshot, finalBefore)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive dig target changed immediately before digging at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const journalIndex = recordSchematicEdit(recoveryHandle, { position: cell.position, kind: 'dig',
                    expectedBefore: finalBefore, expectedAfter: Object.freeze({ kind: 'air' }) });
                operation.uncertainEdit = true;
                await digObstruction(Object.freeze({ bot, cell, position: cell.position,
                    block: immediate.block, sourceIdentity,
                    options: recoveryRecord.options, recovery: recoveryHandle, destructive: true }));
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive dig was interrupted or the world identity changed');
                }
                const after = readExact(bot, Vec3Class, cell.position);
                if (!schematicAirNames.has(after.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Destructive dig postcondition was not air at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                completeSchematicEdit(recoveryHandle, journalIndex, after);
                expected[cell.index] = after;
                snapshots[cell.index] = after;
                operation.uncertainEdit = false;
                if (schematicAirNames.has(cell.name)) addCompletedSchematicWork(recoveryHandle, cell.index);
            }
            const placementOrder = [...plan.cells].sort((left, right) => left.position.y - right.position.y ||
                left.position.z - right.position.z || left.position.x - right.position.x);
            for (const cell of placementOrder) {
                if (schematicAirNames.has(cell.name)) continue;
                const before = readDestructive(cell, 'placement');
                if (!schematicAirNames.has(before.name)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Destructive rebuild expected verified air at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const journalIndex = recordSchematicEdit(recoveryHandle, { position: cell.position, kind: 'place',
                    expectedBefore: before,
                    expectedAfter: Object.freeze({ kind: 'cell', name: cell.name, stateId: cell.stateId, properties: cell.properties }) });
                operation.uncertainEdit = true;
                await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class, sourceIdentity,
                    options: recoveryRecord.options, recovery: recoveryHandle, destructive: true, validateLifecycle: check }));
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive placement was interrupted or the world identity changed');
                }
                await settle({ bot, cell, position: cell.position, recovery: recoveryHandle });
                if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', 'Destructive placement could not be confirmed after settling');
                }
                const after = readExact(bot, Vec3Class, cell.position);
                if (!schematicCellMatches(after, cell) || after.attached !== '[null,null,null,null]') {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Destructive placement postcondition failed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                completeSchematicEdit(recoveryHandle, journalIndex, after);
                expected[cell.index] = after;
                snapshots[cell.index] = after;
                addCompletedSchematicWork(recoveryHandle, cell.index);
                operation.uncertainEdit = false;
            }
        }

        if (mode === 'raise') {
            for (const obstruction of clearable) {
                check();
                const immediate = readExactBlock(bot, Vec3Class, obstruction.position);
                check();
                if (!isClearSiteCurrent() || !isClearableSiteObstruction(immediate.snapshot) ||
                    !sameSnapshot(immediate.snapshot, obstruction.snapshot)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', 'Reviewed raise vegetation changed immediately before clearing');
                }
                const cell = obstruction.index == null ? Object.freeze({ index: -1, name: 'air',
                    stateId: null, properties: Object.freeze({}), position: obstruction.position }) : plan.cells[obstruction.index];
                await digObstruction(Object.freeze({ bot, cell, position: obstruction.position, block: immediate.block,
                    sourceIdentity, candidate, policy: mode, validateLifecycle: check,
                    reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                        temporaryBlocks, bot, planOptions) }));
                check();
                const cleared = readExact(bot, Vec3Class, obstruction.position);
                if (!schematicAirNames.has(cleared.name)) {
                    throw executionError('SCHEMATIC_EDIT_UNCERTAIN', `Raise vegetation clearing was not confirmed at ${positionKey(obstruction.position)}`);
                }
            }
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

        const serverDefaultedProperties = new Map();
        const neighborUpdatedGates = new Set();
        const placementCells = placementOrder
            ? placementOrder.map((index) => plan.cells[index])
            : plan.cells;
        const orderedLayers = groupCellsWithinLayers(placementCells);
        const placementRankByIndex = new Map(placementCells.map((cell, index) => [cell.index, index]));
        const placementPositionByIndex = new Map(placementCells.map((cell) => [cell.index, {
            x: cell.position.x + candidate.dx, y: cell.position.y, z: cell.position.z + candidate.dz }]));
        const refreshServerDefaultedSnapshots = () => {
            for (const index of completed) {
                check();
                const position = placementPositionByIndex.get(index) ?? plan.cells[index].position;
                const cell = plan.cells[index];
                const live = readExact(bot, Vec3Class, position);
                if (live.name !== cell.name) continue;
                if (serverDefaultedCells.has(index)) {
                    if (neighborUpdatedGates.has(index) ? !sameSnapshot(snapshots[index], live) :
                        !sameServerDefaultedSnapshot(snapshots[index], live, cell)) {
                        throw executionError('SCHEMATIC_SITE_CHANGED',
                            `A server-defaulted cell changed an unrelated state at ${position.x},${position.y},${position.z}`);
                    }
                    const knownProperties = new Set(serverDefaultedProperties.get(index) ?? []);
                    const neighborUpdated = neighborUpdatedPropertyKeys(cell, live, true);
                    for (const key of new Set([...Object.keys(snapshots[index].properties), ...Object.keys(live.properties)])) {
                        if (typeof snapshots[index].properties[key] !== typeof live.properties[key] ||
                            snapshots[index].properties[key] !== live.properties[key]) {
                            if (!knownProperties.has(key) && !neighborUpdated.has(key)) {
                                throw executionError('SCHEMATIC_SITE_CHANGED',
                                    `A server-defaulted cell changed ${key} at ${position.x},${position.y},${position.z}: expected=${snapshots[index].properties[key]} actual=${live.properties[key]}`);
                            }
                            knownProperties.add(key);
                        }
                    }
                    serverDefaultedProperties.set(index, knownProperties);
                    snapshots[index] = live;
                    executionSnapshots[index] = live;
                    continue;
                }
                if (!sameServerDefaultedSnapshot(snapshots[index], live, cell)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED',
                        `A server-defaulted cell changed an unrelated state at ${position.x},${position.y},${position.z}`);
                }
                let allowedProperties = serverDefaultedProperties.get(index) ?? new Set();
                if (!schematicCellSatisfiedWithDefaults(live, cell, serverDefaultedProperties)) {
                    const neighborUpdated = neighborUpdatedPropertyKeys(cell, live);
                    if (!neighborUpdated.size) continue;
                    allowedProperties = new Set([...allowedProperties, ...neighborUpdated]);
                    serverDefaultedProperties.set(index, allowedProperties);
                    if (!schematicCellSatisfiedWithDefaults(live, cell, serverDefaultedProperties)) continue;
                }
                snapshots[index] = live;
                executionSnapshots[index] = live;
                if (allowedProperties.size) serverDefaultedCells.add(index);
            }
        };
        const indexByPosition = new Map([...placementPositionByIndex].map(([index, position]) =>
            [positionKey(position), index]));
        const adjacentGatesBeforeWallPlacement = (cell) => {
            if (!cell.name.endsWith('_wall')) return [];
            const gates = [];
            for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                const position = { x: cell.position.x + dx, y: cell.position.y, z: cell.position.z + dz };
                const index = indexByPosition.get(positionKey(position));
                if (!completed.has(index)) continue;
                const previous = snapshots[index];
                const facing = previous.properties?.facing;
                if (!previous.name.endsWith('_fence_gate') || previous.properties?.in_wall !== 'false' ||
                    !(dx !== 0 ? ['north', 'south'] : ['east', 'west']).includes(facing)) continue;
                check();
                if (!sameSnapshot(previous, readExact(bot, Vec3Class, position))) {
                    throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Completed gate changed before adjacent wall placement at ${positionKey(position)}`);
                }
                gates.push({ index, position, previous });
            }
            return gates;
        };
        const refreshGatesAfterWallPlacement = (gates) => {
            for (const { index, position, previous } of gates) {
                check();
                const live = readExact(bot, Vec3Class, position);
                if (sameSnapshot(previous, live)) continue;
                if (live.properties?.in_wall !== 'true' || !sameSnapshot(previous, { ...live,
                    stateId: previous.stateId, properties: { ...live.properties, in_wall: previous.properties.in_wall } })) {
                    throw executionError('SCHEMATIC_SITE_CHANGED',
                        `Completed gate changed an unrelated state at ${positionKey(position)}`);
                }
                snapshots[index] = live;
                executionSnapshots[index] = live;
                serverDefaultedCells.add(index);
                neighborUpdatedGates.add(index);
                const knownProperties = serverDefaultedProperties.get(index) ?? new Set();
                knownProperties.add('in_wall');
                serverDefaultedProperties.set(index, knownProperties);
            }
        };
        let accessCalls = 0;
        let currentMaterial = null;
        for (const layer of orderedLayers) {
            const pendingCells = [...layer.cells];
            while (pendingCells.length) {
                const structuralCells = pendingCells.filter((cell) => !dependentSchematicBlock(cell.name));
                const priorityCells = structuralCells.length ? structuralCells : pendingCells;
                const eligibleCells = [];
                for (const possibleCell of priorityCells) {
                    if (mode !== 'delicate' || schematicCellSatisfied(snapshots[possibleCell.index], possibleCell)) {
                        eligibleCells.push(possibleCell);
                        continue;
                    }
                    try {
                        await validateDelicatePlacementSupport(bot, candidate, snapshots,
                            { ...lifecycleOptions, cellIndex: possibleCell.index });
                        check();
                        eligibleCells.push(possibleCell);
                    } catch (error) {
                        if (error.evidence?.reason !== 'missing_support') throw error;
                    }
                }
                if (!eligibleCells.length) {
                    eligibleCells.push([...priorityCells].sort((left, right) =>
                        placementRankByIndex.get(left.index) - placementRankByIndex.get(right.index))[0]);
                }
                const preferredSolids = eligibleCells.filter((cell) => !topHalfPerimeterSchematicBlock(cell));
                const plannedCell = chooseNextCell(preferredSolids.length ? preferredSolids : eligibleCells,
                    bot, currentMaterial);
                pendingCells.splice(pendingCells.indexOf(plannedCell), 1);
                const cell = candidate.dx === 0 && candidate.dz === 0 ? plannedCell : Object.freeze({ ...plannedCell,
                    position: Object.freeze({ x: plannedCell.position.x + candidate.dx, y: plannedCell.position.y,
                        z: plannedCell.position.z + candidate.dz }) });
                check();
                refreshServerDefaultedSnapshots();
                if (mode === 'grading') {
                    for (const [dx, dy, dz] of [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]]) {
                        const support = { x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz };
                        if (gradingExpected.has(gradingKey(support))) readGradingExact(support, 'placement support');
                    }
                }
                let expected = snapshots[cell.index];
                if (recoveryRecord?.completed.has(cell.index)) {
                    expected = readExact(bot, Vec3Class, cell.position);
                    if (!schematicCellSatisfied(expected, cell)) {
                        throw executionError('SCHEMATIC_RECOVERY_INVALID', `Previously completed work changed at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                    completed.add(cell.index);
                    continue;
                }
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
                } else if (mode === 'grading') {
                    expected = readGradingExact(cell.position, 'schematic placement');
                    if (schematicCellSatisfied(expected, cell)) {
                        completed.add(cell.index);
                        addCompletedSchematicWork(recoveryHandle, cell.index);
                        continue;
                    }
                    if (!schematicAirNames.has(expected.name)) {
                        throw executionError('SCHEMATIC_SITE_UNSAFE', `Grading cannot place into an unplanned obstruction at ${gradingKey(cell.position)}`);
                    }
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
                    const reconciledPlan = reconcileServerDefaultedCells(plan, currentSnapshots, serverDefaultedCells);
                    const supportCandidate = reconciledPlan === plan ? candidate : Object.freeze({ ...candidate,
                        site: Object.freeze({ ...candidate.site, plan: reconciledPlan }) });
                    await validateDelicatePlacementSupport(bot, supportCandidate, currentSnapshots,
                        { ...lifecycleOptions, cellIndex: cell.index });
                    check();
                }
                if (mode === 'clearing' && !schematicCellMatches(expected, cell) && !schematicAirNames.has(expected.name)) {
                    const immediate = readExactBlock(bot, Vec3Class, cell.position);
                    check();
                    if (!clearable.some(({ index }) => index === cell.index) || !isClearSiteCurrent() ||
                        !isClearableSiteObstruction(immediate.snapshot) || !sameSnapshot(immediate.snapshot, expected)) {
                        throw executionError('SCHEMATIC_SITE_CHANGED', 'Reviewed vegetation changed immediately before clearing');
                    }
                    await digObstruction(Object.freeze({ bot, cell, position: cell.position, block: immediate.block, sourceIdentity,
                        candidate, policy: mode, validateLifecycle: check,
                        reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                            temporaryBlocks, bot, planOptions) }));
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

                if (typeof ensureAccess === 'function') {
                    if (++accessCalls > plan.cells.length) {
                        throw executionError('SCHEMATIC_ACCESS_LIMIT', 'Physical-access hook exceeded the bounded cell-attempt limit');
                    }
                    const timeoutMs = Math.min(options.accessTimeoutMs ?? 30_000, 30_000);
                    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
                        throw new RangeError('accessTimeoutMs must be an integer from 1 through 30000');
                    }
                    const accessController = new AbortController();
                    operation.accessController = accessController;
                    const accessPromise = Promise.resolve().then(() => ensureAccess(Object.freeze({ bot, cell,
                        position: cell.position, Vec3Class, timeoutMs,
                        purpose: 'schematic-placement', policy: mode, candidate,
                        reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                            temporaryBlocks, bot, planOptions),
                        temporaryBlockLimit: SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS - temporaryBlocks.length,
                        placeTemporaryBlock: placeAccessTemporaryBlock, validateLifecycle: check,
                        signal: accessController.signal })));
                    const drainedAccess = accessPromise.then((value) => ({ value }), (error) => ({ error }));
                    let timer;
                    let access;
                    try {
                        const outcome = await Promise.race([drainedAccess,
                            new Promise((_, reject) => { timer = setTimeout(() => {
                                const timeoutError = executionError('SCHEMATIC_ACCESS_FAILED',
                                    `Physical access timed out at ${positionKey(cell.position)}`);
                                accessController.abort(timeoutError);
                                reject(timeoutError);
                            }, timeoutMs); })]);
                        if (outcome.error) throw outcome.error;
                        access = outcome.value;
                    } catch (error) {
                        accessController.abort(error);
                        await drainedAccess;
                        throw error;
                    } finally {
                        clearTimeout(timer);
                        if (operation.accessController === accessController) operation.accessController = null;
                    }
                    check();
                    if (access === false) throw executionError('SCHEMATIC_ACCESS_FAILED',
                        `Physical access failed at ${positionKey(cell.position)}`);
                }

                // This exact-state read is deliberately the final world observation before each placement.
                const beforePlace = mode === 'raise' ? await revalidateRaiseEdit(bot, candidate,
                    { kind: 'schematic', cell, position: cell.position }, lifecycleOptions) :
                    mode === 'grading' ? readGradingExact(cell.position, 'schematic placement') :
                        readExact(bot, Vec3Class, cell.position);
                check();
                if (mode === 'raise' ? !schematicAirNames.has(beforePlace.name) : !sameSnapshot(beforePlace, expected)) {
                    throw executionError('SCHEMATIC_SITE_CHANGED', `Schematic target changed immediately before placement at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                }
                const adjacentGates = adjacentGatesBeforeWallPlacement(cell);
                const editJournalIndex = mode === 'grading' ? recordSchematicEdit(recoveryHandle, { position: cell.position,
                    kind: 'place', expectedBefore: beforePlace,
                    expectedAfter: Object.freeze({ kind: 'cell', name: cell.name, stateId: cell.stateId, properties: cell.properties }) }) : null;
                if (editJournalIndex !== null) operation.uncertainEdit = true;
                const placementResult = await placeCell(Object.freeze({ bot, cell, position: cell.position, Vec3Class, sourceIdentity,
                    validateLifecycle: check,
                    ...(typeof ensureAccess === 'function' ? { placeTemporaryBlock: placeAccessTemporaryBlock,
                        temporaryBlockLimit: SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS - temporaryBlocks.length,
                        ...(mode === 'grading' ? { options: recoveryRecord.options, recovery: recoveryHandle, grading: true } : {}),
                        reviewedSpatialPolicy: reviewedSpatialPolicyFor(candidate.site.plan, candidate.site.pillar,
                            temporaryBlocks, bot, planOptions) } : {}),
                    ...(typeof removeTemporaryBlock === 'function' ? { removeAccessTemporaryBlock: removeOwnedAccessTemporaryBlock } : {}),
                    confirmAuthoredTarget: async ({ supports = [] } = {}) => {
                        check();
                        await settle({ bot, cell, position: cell.position });
                        check();
                        const settledTarget = readExact(bot, Vec3Class, cell.position);
                        const acceptedServerState = settledTarget.name === cell.name;
                        const acceptedCocoaDefault = cell.name === 'cocoa' && acceptedServerState &&
                            matchesServerDefaultedProperties(settledTarget, cell, serverDefaultedPropertyKeys(cell, settledTarget));
                        if (!schematicCellMatches(settledTarget, cell) && !acceptedServerState ||
                            cell.name === 'cocoa' && !schematicCellMatches(settledTarget, cell) && !acceptedCocoaDefault) {
                            for (const supportPosition of supports) {
                                invalidatedTemporaryOwnership.add(positionKey(supportPosition));
                            }
                            throw executionError('SCHEMATIC_EDIT_UNCERTAIN',
                                `Placement was not confirmed before temporary support removal at ${cell.position.x},${cell.position.y},${cell.position.z}; observed=${settledTarget.name}`);
                        }
                        return settledTarget;
                    } }));
                if ((operation.cancelled || isInterrupted() || recoveryRecord?.invalidated) && !operation.uncertainEdit) {
                    const observed = readExact(bot, Vec3Class, cell.position);
                    if (schematicCellMatches(observed, cell) && observed.attached === '[null,null,null,null]') {
                        snapshots[cell.index] = observed;
                        completed.add(cell.index);
                        addCompletedSchematicWork(recoveryHandle, cell.index);
                    }
                }
                check();
                if (placementResult?.targetSettled !== true) await settle({ bot, cell, position: cell.position });
                check();
                const placed = readExact(bot, Vec3Class, cell.position);
                const acceptedServerState = placementResult?.serverDeterminesState === true && placed.name === cell.name;
                if (!schematicCellMatches(placed, cell) && !acceptedServerState) {
                    const evidence = schematicPlacementEvidence(cell, placed, placementResult?.placement);
                    const error = executionError('SCHEMATIC_EDIT_UNCERTAIN',
                        `Placement was not confirmed at ${cell.position.x},${cell.position.y},${cell.position.z}; evidence=${JSON.stringify(evidence)}`);
                    error.evidence = evidence;
                    throw error;
                }
                if (acceptedServerState) {
                    const defaultedProperties = serverDefaultedPropertyKeys(cell, placed);
                    if (cell.name === 'cocoa' && !schematicCellMatches(placed, cell) &&
                        !matchesServerDefaultedProperties(placed, cell, defaultedProperties)) {
                        throw executionError('SCHEMATIC_SITE_CHANGED',
                            `A server-defaulted cell changed an unrelated state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
                    }
                    if (!schematicCellMatches(placed, cell) || defaultedProperties.size) {
                        serverDefaultedCells.add(cell.index);
                        serverDefaultedProperties.set(cell.index, defaultedProperties);
                    }
                }
                if (mode === 'grading') gradingExpected.set(gradingKey(cell.position), placed);
                snapshots[cell.index] = placed;
                executionSnapshots[cell.index] = placed;
                completed.add(cell.index);
                refreshGatesAfterWallPlacement(adjacentGates);
                if (editJournalIndex !== null) {
                    completeSchematicEdit(recoveryHandle, editJournalIndex, placed);
                    operation.uncertainEdit = false;
                }
                addCompletedSchematicWork(recoveryHandle, cell.index);
                candidate = Object.freeze({ ...candidate, site: Object.freeze({ ...candidate.site,
                    snapshots: Object.freeze([...snapshots]) }) });
                updateSchematicRecoveryCandidate(recoveryHandle, candidate);
                currentMaterial = cell.name;
            }
        }
        refreshServerDefaultedSnapshots();
        const finalPlan = reconcileServerDefaultedCells(plan, snapshots, serverDefaultedCells);
        const finalCandidate = { ...candidate,
            site: { ...candidate.site, plan: finalPlan, snapshots: Object.freeze(snapshots) } };
        if (mode === 'grading') {
            for (const snapshot of gradingExpected.values()) readGradingExact(snapshot.position, 'completion validation');
        }
        const authoredAirPositionKeys = new Set(finalPlan.cells.filter((cell) => schematicAirNames.has(cell.name))
            .map((cell) => positionKey(cell.position)));
        const ignoredTemporaryPositions = mode === 'delicate' ? activeTemporaryPositions()
            .filter((position) => authoredAirPositionKeys.has(positionKey(position))) : [];
        const ignoredTemporaryPositionKeys = new Set(ignoredTemporaryPositions.map(positionKey));
        const finalValidation = mode === 'raise' ? revalidateRaiseCompletedSite(bot, finalCandidate, lifecycleOptions) :
            await (mode === 'clearing' ? revalidateClearingSchematicSite : revalidateDelicateSchematicSite)(bot,
                finalCandidate, mode === 'delicate' ? { ...lifecycleOptions, ignorePositions: ignoredTemporaryPositions } : lifecycleOptions);
        check();
        if (finalValidation.snapshots.some((snapshot, index) => !ignoredTemporaryPositionKeys.has(positionKey(finalPlan.cells[index].position)) &&
            !schematicCellSatisfiedWithDefaults(snapshot, finalPlan.cells[index], serverDefaultedProperties))) {
            throw executionError('SCHEMATIC_SITE_CHANGED', 'Final build-volume validation found an unexpected state');
        }
        operation.reason = 'completed';
        await cleanupOnce();
        check();
        const editJournal = describeSchematicRecoveryRecord(recoveryHandle)?.journal ?? [];
        const editSummary = Object.freeze({ completed: editJournal.filter((entry) => entry.outcome === 'completed').length,
            uncertain: editJournal.filter((entry) => entry.outcome === 'uncertain').length });
        consumeSchematicRecovery(recoveryHandle);
        const firstMissingIndex = continuationCandidate ? continuationCandidate.site.plan.cells.find((cell) =>
            !schematicCellSatisfied(continuationCandidate.site.snapshots[cell.index], cell))?.index ?? null : null;
        return Object.freeze({ status: continuationCandidate && firstMissingIndex === null ? 'already-complete' : 'completed',
            mode, origin: selectedOrigin(candidate), recovery: null,
            ...(continuationCandidate ? { firstMissingIndex } : {}),
            completedWork: Object.freeze([...completed].sort((a, b) => a - b)),
            ...(mode === 'grading' || mode === 'destructive' ? { editSummary } : {}) });
    } catch (error) {
        if (operation.cleaned) throw error;
        operation.reason ??= error?.code ?? 'failed';
        let primary = error;
        try { await cleanupOnce(); } catch (cleanupError) {
            primary = combineCleanupErrors(error, cleanupError);
        }
        const journal = describeSchematicRecoveryRecord(recoveryHandle)?.journal ?? [];
        const editSummary = Object.freeze({ completed: journal.filter((entry) => entry.outcome === 'completed').length,
            uncertain: journal.filter((entry) => entry.outcome === 'uncertain').length });
        if ((mode === 'grading' || mode === 'destructive') && journal.length && error instanceof Error) {
            error.editSummary = editSummary;
            if (!String(error.message).includes('edit journal')) {
                error.message = `${error.message} (${mode} edit journal: ${editSummary.completed} verified, ${editSummary.uncertain} uncertain)`;
            }
        }
        const interrupted = mode !== 'raise' && !operation.cancelled && !operation.uncertainEdit &&
            !recoveryRecord?.invalidated && error?.code === 'SCHEMATIC_CLEAR_CANCELLED' &&
            isSchematicAttemptIdentityCurrent(bot, identity);
        if (interrupted) {
            let temporary = false;
            try {
                temporary = isTemporaryInterruption({ bot, error, recovery: recoveryHandle,
                    completedWork: recoveryRecord?.completed.size ?? 0 }) === true;
            } catch (classificationError) {
                primary = new AggregateError([error, classificationError], 'Interruption classification failed');
            }
            if (temporary && primary === error) {
                try {
                    await cleanupOnce();
                    if (operation.cancelled || recoveryRecord.invalidated || !isSchematicAttemptIdentityCurrent(bot, identity)) {
                        throw schematicRecoveryError('SCHEMATIC_RECOVERY_INVALID', 'Schematic recovery was invalidated during cleanup');
                    }
                    if (mode === 'grading' || mode === 'destructive') {
                        invalidateSchematicRecovery(recoveryHandle, 'fresh-preflight-required');
                        return Object.freeze({ status: 'interrupted', mode, origin: selectedOrigin(candidate), recovery: null,
                            completedWork: Object.freeze([...recoveryRecord.completed].sort((a, b) => a - b)), editSummary });
                    }
                    if (!setSchematicRecoveryEligible(recoveryHandle, true)) {
                        throw new Error('World lifecycle events are not sufficiently observable for safe recovery');
                    }
                    return Object.freeze({ status: 'interrupted', mode, origin: selectedOrigin(candidate),
                        recovery: recoveryHandle,
                        completedWork: Object.freeze([...recoveryRecord.completed].sort((a, b) => a - b)) });
                } catch (cleanupError) {
                    primary = combineCleanupErrors(error, cleanupError);
                }
            }
        }
        if (recoveryHandle) invalidateSchematicRecovery(recoveryHandle,
            operation.cancelled ? operation.reason ?? 'cancelled' : 'failed');
        try { await cleanupOnce(); } catch (cleanupError) {
            primary = combineCleanupErrors(primary, cleanupError);
        }
        throw primary;
    } finally {
        if (typeof bot.removeListener === 'function') bot.removeListener('blockUpdate', onTemporaryBlockUpdate);
        if (activeOperations.get(bot) === operation) activeOperations.delete(bot);
    }
}

/** Resolve and execute one safe core placement policy. */
export function executeSchematic(bot, schematic, { placementOptions = {}, config, ...executionOptions } = {}) {
    const hasResolutionMetadata = Object.hasOwn(placementOptions, 'modeSource') || Object.hasOwn(placementOptions, 'sources') ||
        Object.hasOwn(placementOptions, 'allowsReviewedVegetationClearing');
    let resolved;
    if (hasResolutionMetadata) {
        const keys = Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS);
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
    assertSchematicExecutableMode(resolved.mode);
    if (resolved.mode === 'raise') verifiedSchematicDimensionBounds(bot);
    const planOptions = { ...executionOptions.planOptions, radius: resolved.radius, threshold: resolved.threshold, strategy: resolved.strategy,
        step: resolved.step, selection: resolved.selection, bisectDepth: resolved.bisectDepth,
        elevation: resolved.elevation };
    if (Object.hasOwn(planOptions, 'search') || Object.hasOwn(planOptions, 'horizontalSearch')) {
        const search = planOptions.search === true || planOptions.horizontalSearch === true;
        planOptions.search = search;
        planOptions.horizontalSearch = search;
    }
    return executeMode(bot, schematic, { ...executionOptions, planOptions, placementOptions }, resolved.mode);
}

/** Continue only a fresh, fixed-site analysis produced by continuation.js. */
export async function executeSchematicContinuation(bot, candidate, options = {}) {
    assertSchematicOperationRecoverySupported(options.operationRecord);
    if (!candidate?.site?.plan || candidate.complete !== true || candidate.site.complete !== true) {
        throw executionError('SCHEMATIC_CONTINUATION_INVALID', 'A complete continuation analysis is required');
    }
    return await executeMode(bot, candidate.site.plan, options, 'delicate', candidate);
}

/** Expose detached recovery diagnostics, never a mutable execution record. */
export function describeSchematicRecovery(handle) {
    return describeSchematicRecoveryRecord(handle);
}

/** Stop active work or invalidate a paused recovery; explicit cancellation is terminal. */
export function cancelSchematicExecution(bot, recoveryOrReason = 'explicit-stop', reason = 'explicit-stop') {
    const handle = recoveryOrReason && typeof recoveryOrReason === 'object' ? recoveryOrReason : null;
    const cancellationReason = handle ? reason : recoveryOrReason;
    if (handle) {
        const record = getSchematicRecoveryRecord(handle);
        if (!record || record.bot !== bot) return false;
        invalidateSchematicRecovery(handle, cancellationReason);
    }
    const operation = activeOperations.get(bot);
    if (!operation) return Boolean(handle);
    if (handle && operation.recoveryHandle !== handle) return true;
    operation.cancelled = true;
    operation.reason = cancellationReason;
    const cancellation = executionError('SCHEMATIC_CLEAR_CANCELLED', `Schematic operation cancelled: ${cancellationReason}`);
    try { operation.accessController?.abort(cancellation); } catch { /* Cleanup remains authoritative if cancellation fails. */ }
    if (!operation.accessController) {
        try { operation.stop(); } catch { /* Cancellation remains effective even when adapters fail. */ }
    }
    return true;
}
