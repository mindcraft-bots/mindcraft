import { constants as fsConstants } from 'node:fs';
import { Buffer } from 'node:buffer';
import * as fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { TextDecoder } from 'node:util';

export const SCHEMATIC_OPERATION_MEMORY_MAX_BYTES = 4096;
export const SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES = 64 * 1024;
export const SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS = 128;

const RECORD_KEYS = ['schemaVersion', 'pack', 'name', 'release', 'format', 'origin', 'orientation', 'mode'];
const CONTEXT_KEYS = ['owner', 'worldIdentity', 'dimension', 'contentFingerprint'];
const GRADING_OPTION_KEYS = ['gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits'];
const ALL_RECORD_KEYS = [...RECORD_KEYS, ...CONTEXT_KEYS, 'gradingOptions'];
const VERSION_2_BASE_KEYS = [...RECORD_KEYS, ...CONTEXT_KEYS, 'baseOrigin', 'elevation', 'operationId', 'phase', 'temporaryBlocks'];
const ORIGIN_KEYS = ['x', 'y', 'z'];
const TEMPORARY_BLOCK_KEYS = ['position', 'priorState', 'expectedState', 'status'];
const ORIENTATIONS = new Set(['north', 'east', 'south', 'west']);
const MODES = new Set(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
const TEMPORARY_BLOCK_STATUSES = new Set(['planned', 'placement_pending', 'confirmed_placed', 'removal_pending', 'removed']);
const OPERATION_PHASES = new Set(['execution', 'cleanup']);
const runtimeStates = new Map();
const WARNING_DETAILS = Object.freeze({
    absent: Object.freeze({ code: 'SCHEMATIC_MEMORY_ABSENT', message: 'No remembered schematic operation is available.' }),
    corrupt: Object.freeze({ code: 'SCHEMATIC_MEMORY_CORRUPT', message: 'Remembered schematic operation is invalid; continuation is unavailable.' }),
    unsafe: Object.freeze({ code: 'SCHEMATIC_MEMORY_UNSAFE', message: 'Remembered schematic operation path is unsafe; continuation is unavailable.' }),
    unavailable: Object.freeze({ code: 'SCHEMATIC_MEMORY_UNAVAILABLE', message: 'Remembered schematic operation could not be read; continuation is unavailable.' }),
    write: Object.freeze({ code: 'SCHEMATIC_MEMORY_WRITE_FAILED', message: 'Remembered schematic operation could not be saved; memory is unavailable.' }),
});

/** Version 2 records are accepted only by the explicit cleanup/reconciliation path. */
export function assertSchematicOperationRecoverySupported(record, { allowVersion2 = false } = {}) {
    if (record?.schemaVersion === 2 && allowVersion2 !== true) {
        throw Object.assign(new Error('Version 2 schematic recovery is unavailable; retain the journal until temporary blocks can be reconciled.'),
            { code: 'SCHEMATIC_RECOVERY_UNAVAILABLE' });
    }
}

function memoryError(kind) {
    return Object.assign(new Error(kind), { kind });
}

function ownPlainData(value, expectedKeys, kind = 'corrupt') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw memoryError(kind);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw memoryError(kind);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.length !== expectedKeys.length || keys.some((key) => typeof key !== 'string' || !expectedKeys.includes(key))) {
        throw memoryError(kind);
    }
    for (const key of expectedKeys) {
        const descriptor = descriptors[key];
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw memoryError(kind);
    }
    return descriptors;
}

function boundedLabel(value, maxLength) {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength
        && ![...value].some((character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127);
}

function journalVersion(stat) {
    return Object.freeze({ dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
}

function sameJournalVersion(left, right) {
    return left && right && Object.keys(left).every((key) => left[key] === right[key]);
}

function validateIdentityFields(descriptors, expectedKeys) {
    const field = (key) => descriptors[key].value;
    if (!boundedLabel(field('pack'), 128) || !boundedLabel(field('name'), 128)
        || !boundedLabel(field('release'), 32) || !boundedLabel(field('format'), 24)
        || !ORIENTATIONS.has(field('orientation')) || !MODES.has(field('mode'))) {
        throw memoryError('corrupt');
    }
    if (expectedKeys.includes('owner') && (!boundedLabel(field('owner'), 64)
        || !(field('worldIdentity') === 'unavailable' || /^[a-f\d]{64}$/.test(field('worldIdentity')))
        || !boundedLabel(field('dimension'), 128) || typeof field('contentFingerprint') !== 'string'
        || !/^[a-f\d]{64}$/.test(field('contentFingerprint')))) throw memoryError('corrupt');

    const record = {};
    for (const key of expectedKeys) record[key] = field(key);
    return record;
}

function validateOrigin(value) {
    const descriptors = ownPlainData(value, ORIGIN_KEYS);
    const origin = {};
    for (const axis of ORIGIN_KEYS) {
        const coordinate = descriptors[axis].value;
        if (!Number.isSafeInteger(coordinate)) throw memoryError('corrupt');
        origin[axis] = coordinate;
    }
    return Object.freeze(origin);
}

function validateGradingOptions(value) {
    const descriptors = ownPlainData(value, GRADING_OPTION_KEYS);
    const options = {};
    for (const key of GRADING_OPTION_KEYS) {
        const number = descriptors[key].value;
        const minimum = key === 'gradingMaxCut' || key === 'gradingMaxFill' ? 0 : 1;
        if (!Number.isSafeInteger(number) || number < minimum) throw memoryError('corrupt');
        options[key] = number;
    }
    return Object.freeze(options);
}

function validateLegacyRecord(value, { requireContinuationContext = false } = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw memoryError('corrupt');
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw memoryError('corrupt');
    const allDescriptors = Object.getOwnPropertyDescriptors(value);
    const allKeys = Reflect.ownKeys(allDescriptors);
    const hasContext = CONTEXT_KEYS.some((key) => Object.hasOwn(allDescriptors, key));
    const hasGradingOptions = Object.hasOwn(allDescriptors, 'gradingOptions');
    if (requireContinuationContext && !hasContext) throw memoryError('corrupt');
    if (['grading', 'destructive'].includes(allDescriptors.mode?.value) && !hasGradingOptions) throw memoryError('corrupt');
    const expectedKeys = [...RECORD_KEYS, ...(hasContext ? CONTEXT_KEYS : []), ...(hasGradingOptions ? ['gradingOptions'] : [])];
    if (allKeys.length !== expectedKeys.length || allKeys.some((key) => typeof key !== 'string' || !ALL_RECORD_KEYS.includes(key)) ||
        expectedKeys.some((key) => !allDescriptors[key]?.enumerable || !Object.hasOwn(allDescriptors[key], 'value'))) {
        throw memoryError('corrupt');
    }
    const descriptors = Object.fromEntries(expectedKeys.map((key) => [key, allDescriptors[key]]));
    const field = (key) => descriptors[key].value;
    if (field('schemaVersion') !== 1) throw memoryError('corrupt');
    const record = validateIdentityFields(descriptors, expectedKeys);
    record.origin = validateOrigin(field('origin'));
    if (hasGradingOptions) record.gradingOptions = validateGradingOptions(field('gradingOptions'));
    const encoded = JSON.stringify(record);
    if (Buffer.byteLength(encoded, 'utf8') > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) throw memoryError('corrupt');
    return Object.freeze(record);
}

function validateVersion2Record(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw memoryError('corrupt');
    const hasGradingOptions = Object.hasOwn(value, 'gradingOptions');
    const expectedKeys = [...VERSION_2_BASE_KEYS, ...(hasGradingOptions ? ['gradingOptions'] : [])];
    const descriptors = ownPlainData(value, expectedKeys);
    const field = (key) => descriptors[key].value;
    if (field('schemaVersion') !== 2) throw memoryError('corrupt');
    const record = validateIdentityFields(descriptors, expectedKeys);
    if (['grading', 'destructive'].includes(field('mode')) && !hasGradingOptions) throw memoryError('corrupt');
    if (hasGradingOptions) record.gradingOptions = validateGradingOptions(field('gradingOptions'));
    const effectiveOrigin = validateOrigin(field('origin'));
    const baseOrigin = validateOrigin(field('baseOrigin'));
    const elevation = field('elevation');
    if (!Number.isSafeInteger(elevation) || elevation < 0 || elevation > 128
        || baseOrigin.x !== effectiveOrigin.x || baseOrigin.z !== effectiveOrigin.z
        || !Number.isSafeInteger(baseOrigin.y + elevation) || baseOrigin.y + elevation !== effectiveOrigin.y
        || !boundedLabel(field('operationId'), 128) || !OPERATION_PHASES.has(field('phase'))) {
        throw memoryError('corrupt');
    }

    const entries = field('temporaryBlocks');
    if (!Array.isArray(entries) || Object.getPrototypeOf(entries) !== Array.prototype
        || entries.length > SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) throw memoryError('corrupt');
    const arrayDescriptors = Object.getOwnPropertyDescriptors(entries);
    const arrayKeys = Reflect.ownKeys(arrayDescriptors);
    if (arrayKeys.length !== entries.length + 1 || arrayKeys.some((key) => key !== 'length'
        && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= entries.length))) {
        throw memoryError('corrupt');
    }
    for (let index = 0; index < entries.length; index += 1) {
        if (!arrayDescriptors[index]?.enumerable || !Object.hasOwn(arrayDescriptors[index], 'value')) {
            throw memoryError('corrupt');
        }
    }
    const seenPositions = new Map();
    record.temporaryBlocks = Object.freeze(entries.map((entry) => {
        const entryDescriptors = ownPlainData(entry, TEMPORARY_BLOCK_KEYS);
        const position = validateOrigin(entryDescriptors.position.value);
        const positionKey = `${position.x},${position.y},${position.z}`;
        const priorState = entryDescriptors.priorState.value;
        const expectedState = entryDescriptors.expectedState.value;
        const status = entryDescriptors.status.value;
        if (seenPositions.has(positionKey) && seenPositions.get(positionKey) !== 'removed' ||
            !boundedLabel(priorState, 256)
            || !boundedLabel(expectedState, 256) || !TEMPORARY_BLOCK_STATUSES.has(status)) {
            throw memoryError('corrupt');
        }
        seenPositions.set(positionKey, status);
        return Object.freeze({ position, priorState, expectedState, status });
    }));
    record.origin = effectiveOrigin;
    record.baseOrigin = baseOrigin;
    record.elevation = elevation;
    record.operationId = field('operationId');
    record.phase = field('phase');
    if (Buffer.byteLength(`${JSON.stringify(record)}\n`, 'utf8') > SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES) {
        throw memoryError('corrupt');
    }
    return Object.freeze(record);
}

/** Return a frozen copy of a supported legacy or versioned persisted operation contract. */
export function validateSchematicOperationRecord(value, options = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw memoryError('corrupt');
    const versionDescriptor = Object.getOwnPropertyDescriptor(value, 'schemaVersion');
    if (!versionDescriptor || !Object.hasOwn(versionDescriptor, 'value')) throw memoryError('corrupt');
    if (versionDescriptor.value === 1) return validateLegacyRecord(value, options);
    if (versionDescriptor.value === 2) {
        return validateVersion2Record(value);
    }
    throw memoryError('corrupt');
}

/**
 * Create explicit, process-local IO for the one ignored tmp/ journal. Nothing is read
 * until read() is called; operation identities never enter the persisted record.
 */
export function createSchematicOperationMemory({
    rootDir = process.cwd(),
    warn = (warning) => console.warn(`[${warning.code}] ${warning.message}`),
    filesystem = fs,
} = {}) {
    if (typeof rootDir !== 'string' || typeof warn !== 'function' || !filesystem) {
        throw new TypeError('rootDir, warning callback, and filesystem are required');
    }
    const root = path.resolve(rootDir);
    const directory = path.join(root, 'tmp');
    const journal = path.join(directory, 'last_schematic_op.json');
    let state = runtimeStates.get(journal);
    if (!state) {
        state = { generation: 0, currentIdentity: null, queue: Promise.resolve(), versions: new WeakMap() };
        runtimeStates.set(journal, state);
    }
    const warned = new Set();

    function report(kind) {
        const warning = WARNING_DETAILS[kind] ?? WARNING_DETAILS.unavailable;
        if (warned.has(warning.code)) return;
        warned.add(warning.code);
        try { warn(warning); } catch { /* Logging must not change journal semantics. */ }
    }

    function serialize(action) {
        const result = state.queue.then(action, action);
        state.queue = result.then(() => undefined, () => undefined);
        return result;
    }

    function identity() {
        return state.currentIdentity ??= Object.freeze({ generation: ++state.generation });
    }

    async function safeDirectory(create) {
        const rootStat = await filesystem.lstat(root);
        if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw memoryError('unsafe');
        let directoryStat;
        try {
            directoryStat = await filesystem.lstat(directory);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            if (!create) return null;
            await filesystem.mkdir(directory, { mode: 0o700 });
            directoryStat = await filesystem.lstat(directory);
        }
        if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw memoryError('unsafe');
        const rootReal = await filesystem.realpath(root);
        const directoryReal = await filesystem.realpath(directory);
        if (directoryReal !== path.join(rootReal, 'tmp')) throw memoryError('unsafe');
        return Object.freeze({ dev: directoryStat.dev, ino: directoryStat.ino });
    }

    async function assertSameDirectory(snapshot) {
        const current = await safeDirectory(false);
        if (!current || current.dev !== snapshot.dev || current.ino !== snapshot.ino) throw memoryError('unsafe');
    }

    async function safeJournalStat() {
        let stat;
        try {
            stat = await filesystem.lstat(journal);
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        if (stat.isSymbolicLink() || !stat.isFile()) throw memoryError('unsafe');
        return stat;
    }

    async function readRecord() {
        const dirSnapshot = await safeDirectory(false);
        if (!dirSnapshot) return null;
        const before = await safeJournalStat();
        if (!before) return null;
        if (before.size > SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES) throw memoryError('corrupt');

        let handle;
        try {
            const noFollow = fsConstants.O_NOFOLLOW ?? 0;
            handle = await filesystem.open(journal, fsConstants.O_RDONLY | noFollow);
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) throw memoryError('unsafe');
            if (opened.size > SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES) throw memoryError('corrupt');
            const buffer = Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES + 1);
            let length = 0;
            while (length < buffer.length) {
                const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
                if (bytesRead === 0) break;
                length += bytesRead;
            }
            if (length > SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES) throw memoryError('corrupt');
            await assertSameDirectory(dirSnapshot);
            const after = await safeJournalStat();
            if (!after || !sameJournalVersion(journalVersion(opened), journalVersion(after))) throw memoryError('unsafe');
            let parsed;
            try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))); }
            catch { throw memoryError('corrupt'); }
            if (parsed?.schemaVersion === 1 && length > SCHEMATIC_OPERATION_MEMORY_MAX_BYTES) {
                throw memoryError('corrupt');
            }
            return { record: validateSchematicOperationRecord(parsed), version: journalVersion(after) };
        } finally {
            await handle?.close();
        }
    }

    async function assertReplaceableJournal() {
        await safeJournalStat();
    }

    async function publish(token, record) {
        const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
        const maximumBytes = record.schemaVersion === 1
            ? SCHEMATIC_OPERATION_MEMORY_MAX_BYTES : SCHEMATIC_OPERATION_MEMORY_V2_MAX_BYTES;
        if (bytes.length > maximumBytes) throw memoryError('corrupt');
        const dirSnapshot = await safeDirectory(true);
        await assertReplaceableJournal();
        const temporary = path.join(directory, `.last_schematic_op.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
        let handle;
        let temporaryStat;
        try {
            handle = await filesystem.open(temporary, 'wx', 0o600);
            await handle.writeFile(bytes);
            await handle.sync();
            temporaryStat = await handle.stat();
            await handle.close();
            handle = null;
            if (token !== state.currentIdentity) return false;
            await assertSameDirectory(dirSnapshot);
            await assertReplaceableJournal();
            if (token !== state.currentIdentity) return false;
            await filesystem.rename(temporary, journal);
            const published = await safeJournalStat();
            if (token !== state.currentIdentity) {
                if (published?.dev === temporaryStat.dev && published.ino === temporaryStat.ino) {
                    await removeJournalVersion(dirSnapshot, published, () => true);
                }
                return false;
            }
            if (!published || published.dev !== temporaryStat.dev || published.ino !== temporaryStat.ino) return false;
            state.versions.set(token, journalVersion(published));
            return true;
        } finally {
            await handle?.close().catch(() => {});
            await filesystem.unlink(temporary).catch((error) => {
                if (error.code !== 'ENOENT') throw error;
            });
        }
    }

    async function removeJournalVersion(dirSnapshot, stat, isCurrent) {
        // Pin the selected inode before moving the pathname. A competing publisher can
        // replace that pathname at any await, including immediately before the rename.
        const handle = await filesystem.open(journal, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        const temporary = path.join(directory, `.last_schematic_op.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
        let moved = false;
        try {
            const opened = await handle.stat();
            if (!opened.isFile() || !sameJournalVersion(journalVersion(stat), journalVersion(opened)) ||
                !isCurrent()) return false;
            await assertSameDirectory(dirSnapshot);
            try { await filesystem.rename(journal, temporary); }
            catch (error) { if (error.code === 'ENOENT') return false; throw error; }
            moved = true;
            const candidate = await filesystem.lstat(temporary);
            if (!isCurrent() || !candidate.isFile() || candidate.isSymbolicLink() ||
                candidate.dev !== opened.dev || candidate.ino !== opened.ino ||
                candidate.size !== opened.size || candidate.mtimeMs !== opened.mtimeMs) {
                // Restore without overwriting a journal another publisher has already installed.
                try { await filesystem.link(temporary, journal); }
                catch (error) { if (error.code !== 'EEXIST') throw error; }
                await filesystem.unlink(temporary);
                moved = false;
                return false;
            }
            await filesystem.unlink(temporary);
            moved = false;
            return true;
        } finally {
            await handle.close();
            // On an unexpected restore failure retain the moved file rather than delete it.
            if (moved) report('write');
        }
    }

    async function remove(token) {
        const dirSnapshot = await safeDirectory(false);
        if (!dirSnapshot) return true;
        await assertSameDirectory(dirSnapshot);
        const stat = await safeJournalStat();
        if (token !== state.currentIdentity) return false;
        const expected = state.versions.get(token);
        if (expected === null || (expected && stat && !sameJournalVersion(expected, journalVersion(stat)))) return false;
        if (!stat) return true;
        return removeJournalVersion(dirSnapshot, stat, () => token === state.currentIdentity);
    }

    return Object.freeze({
        /** Claim a generation; invalidation retains the selected journal version. */
        beginOperation({ invalidate } = {}) {
            const expected = invalidate ? (state.versions.get(invalidate) ?? null) : undefined;
            state.currentIdentity = Object.freeze({ generation: ++state.generation });
            if (invalidate) state.versions.set(state.currentIdentity, expected);
            return state.currentIdentity;
        },

        /** Check whether an asynchronous explicit action still owns latest-operation memory. */
        isCurrent(operationIdentity) {
            return operationIdentity === state.currentIdentity;
        },

        /** Read the latest local journal; callers may suppress the absent warning during startup. */
        read({ warnIfAbsent = true } = {}) {
            const token = identity();
            return serialize(async () => {
                let record = null;
                let selectedIdentity = token;
                try {
                    const selected = token === state.currentIdentity ? await readRecord() : null;
                    if (token !== state.currentIdentity) record = null;
                    else if (selected) {
                        const previous = state.versions.get(token);
                        if (previous && !sameJournalVersion(previous, selected.version)) {
                            selectedIdentity = state.currentIdentity = Object.freeze({ generation: ++state.generation });
                        }
                        state.versions.set(selectedIdentity, selected.version);
                        record = selected.record;
                    } else if (!record && warnIfAbsent) report('absent');
                } catch (error) {
                    report(error.kind ?? (error.code === 'ENOENT' ? 'absent' : 'unavailable'));
                }
                return Object.freeze({ record, identity: selectedIdentity });
            });
        },

        /** Atomically publish only if this exact operation still owns latest memory. */
        update(operationIdentity, value) {
            const record = validateSchematicOperationRecord(value, { requireContinuationContext: true });
            return serialize(async () => {
                if (operationIdentity !== state.currentIdentity) return false;
                try { return await publish(operationIdentity, record); }
                catch (error) {
                    report(error.kind === 'unsafe' ? 'unsafe' : 'write');
                    return false;
                }
            });
        },

        /** Remove only the operation record still owned by this generation. */
        delete(operationIdentity) {
            return serialize(async () => {
                if (operationIdentity !== state.currentIdentity) return false;
                try { return await remove(operationIdentity); }
                catch (error) {
                    report(error.kind === 'unsafe' ? 'unsafe' : 'write');
                    return false;
                }
            });
        },
    });
}
