import { selectedSchematicPosition } from './site-validation.js';

const records = new WeakMap();
const pendingByBot = new WeakMap();
const approvedCandidates = new WeakMap();

const MAX_CONTEXT_NODES = 4096;
const MAX_CONTEXT_DEPTH = 32;

function recoveryError(code, message) {
    return Object.assign(new Error(message), { code });
}

function copyData(value, state = { active: new WeakSet(), nodes: 0 }, depth = 0) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (!value || typeof value !== 'object' || depth > MAX_CONTEXT_DEPTH || ++state.nodes > MAX_CONTEXT_NODES) {
        throw new TypeError('schematic recovery options must be bounded plain data');
    }
    if (state.active.has(value)) throw new TypeError('cyclic schematic recovery options are unsupported');
    state.active.add(value);
    try {
        const prototype = Object.getPrototypeOf(value);
        if (Array.isArray(value)) {
            const descriptors = Object.getOwnPropertyDescriptors(value);
            const length = descriptors.length?.value;
            if (!Number.isSafeInteger(length) || length < 0 || length > MAX_CONTEXT_NODES ||
                Reflect.ownKeys(descriptors).length !== length + 1) {
                throw new TypeError('schematic recovery arrays must be bounded dense data');
            }
            const result = [];
            for (let index = 0; index < length; index++) {
                const descriptor = descriptors[index];
                if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
                    throw new TypeError('schematic recovery arrays cannot contain holes or accessors');
                }
                result.push(copyData(descriptor.value, state, depth + 1));
            }
            return Object.freeze(result);
        }
        if (prototype !== Object.prototype && prototype !== null) {
            throw new TypeError('schematic recovery records must be plain data');
        }
        const descriptors = Object.getOwnPropertyDescriptors(value);
        const keys = Reflect.ownKeys(descriptors);
        if (keys.some((key) => typeof key !== 'string')) throw new TypeError('symbol recovery option keys are unsupported');
        const result = Object.create(null);
        for (const key of keys.sort()) {
            const descriptor = descriptors[key];
            if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
                throw new TypeError('schematic recovery records cannot contain accessors or hidden values');
            }
            result[key] = copyData(descriptor.value, state, depth + 1);
        }
        return Object.freeze(result);
    } finally {
        state.active.delete(value);
    }
}

export function snapshotSchematicRecoveryOptions(options) {
    return copyData(options ?? {});
}

function removeListeners(record) {
    for (const { emitter, event, listener } of record.listeners.splice(0)) {
        if (typeof emitter.off === 'function') emitter.off(event, listener);
        else emitter.removeListener?.(event, listener);
    }
}

function removePending(record) {
    const pending = pendingByBot.get(record.bot);
    pending?.delete(record);
    if (pending?.size === 0) pendingByBot.delete(record.bot);
}

function invalidateRecord(record, reason) {
    if (!record || record.invalidated) return;
    record.invalidated = true;
    record.eligible = false;
    record.invalidationReason = reason;
    removeListeners(record);
    removePending(record);
}

function watchLifecycle(record) {
    const add = (emitter, event, reason) => {
        if (typeof emitter?.on !== 'function') return false;
        const listener = () => invalidateRecord(record, reason);
        emitter.on(event, listener);
        record.listeners.push({ emitter, event, listener });
        return true;
    };
    const bot = record.bot;
    const client = record.identity.client;
    const botEvents = [
        ['death', 'death'], ['end', 'disconnect'], ['kicked', 'disconnect'], ['disconnect', 'disconnect'],
    ];
    let tracked = true;
    for (const [event, reason] of botEvents) tracked = add(bot, event, reason) && tracked;
    tracked = add(client, 'respawn', 'world-transition') && tracked;
    record.lifecycleTracked = tracked;
}

/** Create private, bounded in-memory context for one accepted execution attempt. */
export function createSchematicRecovery({ bot, sourceIdentity, candidate, identity, options }) {
    if (!bot || (typeof bot !== 'object' && typeof bot !== 'function') ||
        (typeof sourceIdentity !== 'string' && (!sourceIdentity || typeof sourceIdentity !== 'object' && typeof sourceIdentity !== 'function')) ||
        !candidate?.site?.plan || !identity) {
        throw new TypeError('bot, source identity, complete candidate, and captured world identity are required');
    }
    const handle = Object.freeze(Object.create(null));
    const record = {
        handle, bot, sourceIdentity, candidate, identity,
        origin: selectedSchematicPosition(candidate.site.plan.origin, candidate),
        world: identity.world, dimension: identity.dimension,
        options: snapshotSchematicRecoveryOptions(options), completed: new Set(), journal: [], eligible: false,
        invalidated: false, invalidationReason: null, listeners: [], lifecycleTracked: false,
    };
    records.set(handle, record);
    approvedCandidates.set(handle, candidate);
    let pending = pendingByBot.get(bot);
    if (!pending) pendingByBot.set(bot, pending = new Set());
    pending.add(record);
    watchLifecycle(record);
    return handle;
}

export function getSchematicRecoveryRecord(handle) {
    return handle && (typeof handle === 'object' || typeof handle === 'function') ? records.get(handle) ?? null : null;
}

/** Update retained snapshots only after the executor verifies the matching world postcondition. */
export function updateSchematicRecoveryCandidate(handle, candidate) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record || record.invalidated || !candidate?.site?.plan || candidate.site.plan !== record.candidate.site.plan ||
        !Array.isArray(candidate.site.snapshots) || candidate.site.snapshots.length !== record.candidate.site.plan.cells.length) {
        throw recoveryError('SCHEMATIC_RECOVERY_INVALID', 'Cannot update snapshots for an invalid schematic operation');
    }
    record.candidate = candidate;
    approvedCandidates.set(handle, candidate);
}

export function isSchematicRecoveryCandidateCurrent(handle) {
    const record = getSchematicRecoveryRecord(handle);
    return Boolean(record && record.candidate === approvedCandidates.get(handle));
}

export function setSchematicRecoveryEligible(handle, eligible) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record || record.invalidated) return false;
    record.eligible = eligible === true && record.lifecycleTracked;
    return record.eligible;
}

export function addCompletedSchematicWork(handle, index) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record || record.invalidated || !Number.isSafeInteger(index) || index < 0 || index >= record.candidate.site.plan.cells.length) {
        throw recoveryError('SCHEMATIC_RECOVERY_INVALID', 'Cannot record work on an invalid schematic operation');
    }
    record.completed.add(index);
}

/** Record a bounded edit as uncertain before adapter dispatch. */
export function recordSchematicEdit(handle, { position, kind, expectedBefore, expectedAfter }) {
    const record = getSchematicRecoveryRecord(handle);
    const plan = record?.candidate?.site?.plan;
    const gradingPositions = record?.candidate?.site?.grading?.preparationPositions ?? [];
    const inSchematic = plan?.cells.some((cell) => cell.position.x === position?.x &&
        cell.position.y === position?.y && cell.position.z === position?.z);
    const inGradingPlan = gradingPositions.some((candidate) => candidate.x === position?.x &&
        candidate.y === position?.y && candidate.z === position?.z);
    if (!record || record.invalidated || !plan || !['dig', 'place'].includes(kind) ||
        !position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis])) ||
        (!inSchematic && !inGradingPlan) || !expectedBefore || typeof expectedBefore !== 'object' ||
        !expectedAfter || typeof expectedAfter !== 'object' ||
        record.journal.length >= plan.cells.length * 2 + gradingPositions.length) {
        throw recoveryError('SCHEMATIC_RECOVERY_INVALID', 'Cannot journal an edit outside the accepted schematic plan');
    }
    const entry = Object.freeze({ position: Object.freeze({ x: position.x, y: position.y, z: position.z }), kind,
        expectedBefore, expectedAfter, outcome: 'uncertain' });
    record.journal.push(entry);
    return record.journal.length - 1;
}

/** Mark a journal entry complete only when its expected world postcondition is observed. */
export function completeSchematicEdit(handle, index, observed) {
    const record = getSchematicRecoveryRecord(handle);
    const entry = record?.journal[index];
    if (!record || record.invalidated || !entry || entry.outcome !== 'uncertain' || !observed ||
        typeof observed.name !== 'string' || !Number.isSafeInteger(observed.stateId) ||
        !observed.properties || typeof observed.properties !== 'object') {
        throw recoveryError('SCHEMATIC_RECOVERY_INVALID', 'Cannot complete an unverified or invalid schematic edit');
    }
    const expected = entry.expectedAfter;
    const sameProperties = expected.properties && observed.properties &&
        Object.keys(expected.properties).length === Object.keys(observed.properties).length &&
        Object.keys(expected.properties).every((key) => Object.hasOwn(observed.properties, key) &&
            typeof expected.properties[key] === typeof observed.properties[key] && expected.properties[key] === observed.properties[key]);
    const matches = expected.kind === 'air' ? ['air', 'cave_air', 'void_air'].includes(observed.name) :
        expected.kind === 'cell' && observed.name === expected.name && expected.stateId === observed.stateId && sameProperties;
    if (!matches) throw recoveryError('SCHEMATIC_EDIT_UNCERTAIN', 'Schematic edit postcondition does not match its journal expectation');
    record.journal[index] = Object.freeze({ ...entry, expectedAfter: observed, outcome: 'completed' });
}

export function invalidateSchematicRecovery(handle, reason = 'cancelled') {
    invalidateRecord(getSchematicRecoveryRecord(handle), reason);
}

export function invalidateBotSchematicRecoveries(bot, reason = 'replaced') {
    for (const record of [...(pendingByBot.get(bot) ?? [])]) invalidateRecord(record, reason);
}

export function consumeSchematicRecovery(handle) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record) return;
    invalidateRecord(record, 'consumed');
    records.delete(handle);
    approvedCandidates.delete(handle);
}

/** Return detached diagnostic context; this does not grant resume authority. */
export function describeSchematicRecovery(handle) {
    const record = getSchematicRecoveryRecord(handle);
    if (!record) return null;
    return Object.freeze({ sourceIdentity: record.sourceIdentity, origin: record.origin,
        world: record.world, dimension: record.dimension, options: record.options,
        completedWork: Object.freeze([...record.completed].sort((a, b) => a - b)),
        journal: Object.freeze(record.journal.map((entry) => Object.freeze({ ...entry }))),
        eligible: record.eligible, invalidated: record.invalidated, invalidationReason: record.invalidationReason });
}

export function schematicRecoveryError(code, message) {
    return recoveryError(code, message);
}
