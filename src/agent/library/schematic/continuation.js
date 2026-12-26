import { Buffer } from 'node:buffer';
import { constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import { discoverSchematics, selectSchematic } from './catalog.js';
import { parseBoundedNbt, SCHEMATIC_NBT_LIMIT } from './nbt.js';
import { readValidatedSchematicTree } from './readers.js';
import { createActiveRegistryAdapter, requireExactJavaRelease, resolveCanonicalBlockStates } from './registry.js';
import { captureSchematicAttemptIdentity, captureSchematicBlockState, schematicCellSatisfied,
    assertSchematicAttemptCurrent } from './site-validation.js';
import { assertSchematicOperationRecoverySupported, validateSchematicOperationRecord } from './operation-memory.js';
import { executeSchematicContinuation, reconcileSchematicTemporaryBlocks } from './executor.js';
import { transformSchematic } from './transforms.js';
import settings from '../../settings.js';

const POLICIES = new Set(['ask', 'allow', 'deny', 'off']);
const ORIENTATIONS = Object.freeze(['north', 'east', 'south', 'west']);
const MAX_CONTINUATION_READS = 100_000;
const MAX_CONTINUATION_MS = 2_000;

function continuationError(code, message) {
    return Object.assign(new Error(message), { code });
}

function assertContinuationFoundationVerifiable(record) {
    if (record.mode === 'raise') {
        throw continuationError('SCHEMATIC_CONTINUATION_FOUNDATION_UNVERIFIABLE',
            'Raise continuation is refused because the journal does not contain a verifiable foundation plan');
    }
}

function operationsFor(orientation) {
    const turns = ORIENTATIONS.indexOf(orientation);
    if (turns < 0) throw continuationError('SCHEMATIC_CONTINUATION_INVALID', 'Remembered orientation is unsupported');
    return turns === 0 ? [] : [turns === 1 ? 'rotate90' : turns === 2 ? 'rotate180' : 'rotate270'];
}

function sameStateProperties(left, right) {
    const leftKeys = Object.keys(left ?? {}).sort();
    const rightKeys = Object.keys(right ?? {}).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
        key === rightKeys[index] && String(left[key]) === String(right[key]));
}

function canonicalState(registry, state) {
    const definition = registry.getBlockByName(state.name);
    const variant = resolveCanonicalBlockStates(definition)?.find((candidate) =>
        candidate && sameStateProperties(candidate.properties, state.properties));
    if (!variant || !Number.isSafeInteger(variant.stateId)) {
        throw continuationError('SCHEMATIC_CONTINUATION_INVALID',
            `Active canonical state table is unavailable for ${state.name}${JSON.stringify(state.properties)}`);
    }
    return { name: state.name, stateId: variant.stateId, properties: { ...variant.properties } };
}

async function readBoundedFile(filePath) {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const file = await fs.open(filePath, fsConstants.O_RDONLY | noFollow);
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', 'Selected schematic is not a regular file');
        if (stat.size > SCHEMATIC_NBT_LIMIT) throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', 'Selected schematic exceeds the bounded input limit');
        const chunks = [];
        let total = 0;
        while (total <= SCHEMATIC_NBT_LIMIT) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, SCHEMATIC_NBT_LIMIT + 1 - total));
            const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > SCHEMATIC_NBT_LIMIT) {
                throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', 'Selected schematic exceeds the bounded input limit');
            }
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    } finally {
        await file.close();
    }
}

/** Reload through the bounded catalogue, exact selector, parser, reader and active bot registry. */
export async function loadRememberedSchematic(recordValue, { bot, catalogOptions } = {}) {
    const record = validateSchematicOperationRecord(recordValue);
    if (!bot || typeof bot !== 'object') throw new TypeError('connected bot required to reload a schematic');
    const release = requireExactJavaRelease(record.release);
    if (bot.version !== release) {
        throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', `Remembered release ${release} does not match active bot release ${bot.version}`);
    }
    const catalog = await discoverSchematics(catalogOptions);
    const entry = selectSchematic(catalog, { pack: record.pack, name: record.name, version: release, format: record.format });
    if (entry.pack !== record.pack || entry.name !== record.name || entry.version !== release || entry.format !== record.format) {
        throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', 'Exact remembered pack, name, release, and format are unavailable');
    }
    const registry = createActiveRegistryAdapter(bot);
    const parsed = await parseBoundedNbt(await readBoundedFile(entry.path), 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, release, record.format, { registry });
    const [x, y, z] = validated.dims;
    const states = validated.states.map((state) => canonicalState(registry, state));
    const vector = (value) => value && ({ x: value[0], y: value[1], z: value[2] });
    const schematic = Object.freeze({ version: validated.version, size: Object.freeze({ x, y, z }),
        offset: Object.freeze(vector(validated.offset ?? [0, 0, 0])),
        ...(validated.anchor ? { anchor: Object.freeze(vector(validated.anchor)) } : {}),
        cells: Object.freeze(validated.indices.map((stateIndex) => states[stateIndex])) });
    return Object.freeze({ schematic, registry, entry,
        sourceIdentity: Object.freeze({ pack: entry.pack, name: entry.name, release: entry.version,
            format: entry.format, path: entry.path }) });
}

/**
 * Transform the source once at the zero minimum, then translate the resulting grid.
 * transformSchematic encodes the anchor/Offset affine term in `origin`; subtracting
 * that transformed minimum yields exactly the translation needed to restore the
 * journaled grid minimum without applying authored-anchor displacement a second time.
 */
export function reconstructSchematicGridMinimum(schematic, recordValue, registry) {
    const record = validateSchematicOperationRecord(recordValue);
    const transformed = transformSchematic(schematic, { operations: operationsFor(record.orientation),
        origin: { x: 0, y: 0, z: 0 }, registry });
    const shift = Object.freeze({ x: record.origin.x - transformed.origin.x,
        y: record.origin.y - transformed.origin.y, z: record.origin.z - transformed.origin.z });
    const cells = transformed.cells.map((cell) => {
        const position = Object.freeze({ x: cell.position.x + shift.x,
            y: cell.position.y + shift.y, z: cell.position.z + shift.z });
        if (![position.x, position.y, position.z].every(Number.isSafeInteger)) {
            throw continuationError('SCHEMATIC_CONTINUATION_INVALID', 'Stored schematic coordinates exceed safe world bounds');
        }
        return Object.freeze({ ...cell, position });
    });
    return Object.freeze({ version: transformed.version, size: transformed.size,
        origin: record.origin, cells: Object.freeze(cells) });
}

/** Read-only full-grid analysis at the exact journaled site; never searches or mutates. */
export async function analyzeSchematicContinuation({ bot, record: recordValue, loadSchematic = loadRememberedSchematic,
    Vec3Class, isInterrupted = () => Boolean(bot?.interrupt_code), now = () => performance.now(),
    yieldControl = async () => {}, maxWorldReads = MAX_CONTINUATION_READS, maxDurationMs = MAX_CONTINUATION_MS,
    catalogOptions, loadedSchematic } = {}) {
    const record = validateSchematicOperationRecord(recordValue);
    assertSchematicOperationRecoverySupported(record, { allowVersion2: true });
    if (!bot || typeof bot.blockAt !== 'function' || typeof Vec3Class !== 'function' || typeof loadSchematic !== 'function') {
        throw new TypeError('bot inspection, vector class, and validated schematic loader are required');
    }
    assertContinuationFoundationVerifiable(record);
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_CONTINUATION_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_CONTINUATION_MS ||
        typeof now !== 'function' || typeof yieldControl !== 'function' || typeof isInterrupted !== 'function') {
        throw new TypeError('bounded continuation inspection options are invalid');
    }
    const loaded = loadedSchematic ?? await loadSchematic(record, { bot, catalogOptions });
    if (!loaded?.schematic || !loaded.registry) {
        throw continuationError('SCHEMATIC_CONTINUATION_SOURCE', 'Validated loader returned no schematic or active registry');
    }
    const plan = reconstructSchematicGridMinimum(loaded.schematic, record, loaded.registry);
    const identity = captureSchematicAttemptIdentity(bot);
    const started = now();
    let reads = 0;
    const snapshots = [];
    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const elapsed = now() - started;
        if (!Number.isFinite(elapsed) || elapsed >= maxDurationMs) {
            throw continuationError('SCHEMATIC_SITE_BUDGET', 'Continuation full-grid inspection exceeded its time budget');
        }
    };
    const missing = [];
    for (let index = 0; index < plan.cells.length; index++) {
        check();
        if (reads >= maxWorldReads) throw continuationError('SCHEMATIC_SITE_BUDGET', 'Continuation inspection exceeded its world-read budget');
        const cell = plan.cells[index];
        let block;
        reads++;
        try { block = bot.blockAt(new Vec3Class(cell.position.x, cell.position.y, cell.position.z)); }
        catch { block = null; }
        check();
        const snapshot = captureSchematicBlockState(bot, block, cell.position);
        if (snapshot.attached !== '[null,null,null,null]') {
            throw continuationError('SCHEMATIC_CONTINUATION_CONFLICT',
                `Continuation cannot verify attached block data at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        if (schematicCellSatisfied(snapshot, cell)) {
            // Exact cells, including every declared air extent, are retained.
        } else if (!['air', 'cave_air', 'void_air'].includes(cell.name) &&
            ['air', 'cave_air', 'void_air'].includes(snapshot.name)) {
            missing.push(index);
        } else {
            throw continuationError('SCHEMATIC_CONTINUATION_CONFLICT',
                `Continuation conflict at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        snapshots.push(snapshot);
        if ((index + 1) % 128 === 0 && index + 1 < plan.cells.length) {
            await yieldControl();
            check();
        }
    }
    check();
    const candidate = Object.freeze({ dx: 0, dz: 0, complete: true,
        site: Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(snapshots), complete: true }) });
    return Object.freeze({ record, candidate, missingIndices: Object.freeze(missing),
        firstMissingIndex: missing[0] ?? null, reads, sourceIdentity: loaded.sourceIdentity ?? null,
        registry: loaded.registry, report: Object.freeze({ sourceBytesMayHaveChanged: true,
            worldContinuityUnproven: true, ownershipUnproven: true }) });
}

/** Resolve explicit command policy over local config, defaulting to one-shot ask. */
export function resolveSchematicContinuationPolicy({ explicitPolicy, config = settings } = {}) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('continuation config must be an object');
    const configured = config.schematic_continuation_policy ?? config.continuationPolicy;
    const policy = explicitPolicy ?? configured ?? 'ask';
    if (!POLICIES.has(policy)) throw continuationError('SCHEMATIC_INVALID_CONFIG', 'Continuation policy must be ask, allow, deny, or off');
    return policy;
}

/**
 * Explicit-action API for later command wiring. It performs no work until called,
 * and ask uses exactly one transient decision before executor-side fresh validation.
 */
export async function continueRememberedSchematic({ bot, memory, explicitRequest = false, explicitPolicy, config = settings,
    requestConfirmation, onSelection = () => {}, onExecutionClaim = () => {}, loadSchematic = loadRememberedSchematic, Vec3Class, placeCell,
    validateContinuationSupport, ...executionOptions } = {}) {
    if (explicitRequest !== true) {
        throw continuationError('SCHEMATIC_CONTINUATION_REQUEST_REQUIRED', 'Continuation requires an explicit user-issued request');
    }
    if (!memory || typeof memory.read !== 'function' || typeof memory.delete !== 'function') {
        throw new TypeError('schematic operation memory API required');
    }
    if (typeof memory.isCurrent !== 'function') {
        throw new TypeError('schematic operation memory generation check required');
    }
    const policy = resolveSchematicContinuationPolicy({ explicitPolicy, config });
    if (policy === 'off' || policy === 'deny') {
        return Object.freeze({ status: 'refused', policy, reason: policy });
    }
    if (policy === 'ask' && typeof requestConfirmation !== 'function') {
        throw continuationError('SCHEMATIC_CONTINUATION_CONFIRMATION_REQUIRED', 'Ask policy requires a transient yes/no callback');
    }
    const { record, identity: selectedIdentity } = await memory.read();
    let identity = selectedIdentity;
    let claimedForExecution = false;
    if (record?.schemaVersion === 1) assertSchematicOperationRecoverySupported(record);
    onSelection({ record, identity });
    if (!record) return Object.freeze({ status: 'unavailable', policy, reason: 'missing-or-invalid-journal' });
    const baseInterrupted = executionOptions.isInterrupted ?? (() => Boolean(bot?.interrupt_code));
    const isInterrupted = () => !memory.isCurrent(identity) || baseInterrupted();
    if (isInterrupted()) throw continuationError('SCHEMATIC_CLEAR_CANCELLED', 'Continuation request was cancelled or replaced before analysis');
    assertContinuationFoundationVerifiable(record);
    let loadedSchematic = null;
    if (record.schemaVersion === 2) {
        loadedSchematic = await loadSchematic(record, { bot, catalogOptions: executionOptions.catalogOptions });
        const finalPlan = reconstructSchematicGridMinimum(loadedSchematic.schematic, record, loadedSchematic.registry);
        const recovery = await reconcileSchematicTemporaryBlocks({ bot, memory, memoryIdentity: identity, record,
            Vec3Class, finalPlan, isInterrupted, ...executionOptions });
        if (record.phase === 'cleanup') {
            return Object.freeze({ status: 'cleaned', policy, recovery, firstMissingIndex: null });
        }
    }
    const analysis = await analyzeSchematicContinuation({ bot, record, loadSchematic, Vec3Class,
        loadedSchematic, ...executionOptions, isInterrupted });
    if (policy === 'ask') {
        const accepted = await requestConfirmation(Object.freeze({ record, firstMissingIndex: analysis.firstMissingIndex,
            cellCount: analysis.candidate.site.plan.cells.length, report: analysis.report }));
        if (accepted !== true) return Object.freeze({ status: 'declined', policy, firstMissingIndex: analysis.firstMissingIndex });
    }
    if (!memory.isCurrent(identity) || baseInterrupted()) {
        await memory.delete(identity);
        throw continuationError('SCHEMATIC_CLEAR_CANCELLED', 'Continuation request was cancelled or replaced before editing');
    }
    const operationRecord = record.owner && record.worldIdentity && record.dimension && record.contentFingerprint
        ? Object.freeze({ schemaVersion: 1, pack: record.pack, name: record.name, release: record.release,
            format: record.format, origin: record.origin, orientation: record.orientation, mode: record.mode,
            owner: record.owner, worldIdentity: record.worldIdentity, dimension: record.dimension,
            contentFingerprint: record.contentFingerprint }) : null;
    const operationMemory = operationRecord && typeof memory.beginOperation === 'function' &&
        typeof memory.update === 'function' ? memory : null;
    const operationMemoryIdentity = operationMemory ? memory.beginOperation({ invalidate: identity }) : null;
    if (operationMemoryIdentity) {
        identity = operationMemoryIdentity;
        claimedForExecution = true;
        onExecutionClaim({ record, identity });
    }
    try {
        const result = await executeSchematicContinuation(bot, analysis.candidate, {
            ...executionOptions, isInterrupted, Vec3Class, placeCell,
            ...(operationMemory ? { operationMemory, operationRecord, operationMemoryIdentity } : {}),
            sourceIdentity: analysis.sourceIdentity ?? analysis.candidate.site.plan,
            options: Object.freeze({ pack: record.pack, name: record.name, release: record.release,
                format: record.format, orientation: record.orientation, mode: record.mode }),
            validateContinuationSupport,
        });
        return Object.freeze({ ...result, policy, firstMissingIndex: analysis.firstMissingIndex, report: analysis.report });
    } catch (error) {
        if (error?.code === 'SCHEMATIC_CLEAR_CANCELLED' && !claimedForExecution) await memory.delete(identity);
        throw error;
    }
}
