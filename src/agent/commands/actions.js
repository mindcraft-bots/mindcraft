import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import process from 'node:process';
import path from 'node:path';
import * as skills from '../library/skills.js';
import { makeItem } from '../../utils/mcdata.js';
import settings from '../settings.js';
import { serverProxy } from '../mindserver_proxy.js';
import { resolveTarget, findTarget, CHEST, FURNACE, BED, ATTACKED, VILLAGER, USED_ON, DESTINATION, LOOKED_AT, FOLLOWED } from './target.js';
import { selectSchematic, selectSchematicByPrefix } from '../library/schematic/catalog.js';
import { parseBoundedNbt, SCHEMATIC_NBT_LIMIT } from '../library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../library/schematic/readers.js';
import { resolveSchematicsDirectory } from '../library/schematic/config.js';
import { validateMcEditStructure, validateSpongeStructure } from '../library/schematic/formats.js';
import { createActiveRegistryAdapter, previewSchematicMaterials, previewSchematicShoppingList,
    requireExactJavaRelease, resolveCanonicalBlockStates } from '../library/schematic/registry.js';
import { resolveSchematicPlacementItemName } from '../library/schematic/placement-item.js';
import { transformSchematic } from '../library/schematic/transforms.js';
import { assertSchematicExecutableMode, cancelSchematicExecution, describeSchematicRecovery, executeSchematic } from '../library/schematic/executor.js';
import { resolveSchematicPlacementOptions } from '../library/schematic/placement-options.js';
import { evaluateSchematicSite } from '../library/schematic/site-evaluators.js';
import { captureSchematicBlockState, isClearableSiteObstruction, isSchematicSupportSurface,
    isRegisteredSchematicSupportSurface, resolveSchematicCapabilities } from '../library/schematic/site-validation.js';
import { continueRememberedSchematic } from '../library/schematic/continuation.js';
import { createSchematicOperationMemory, SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS } from '../library/schematic/operation-memory.js';
import { findSchematicSites } from '../library/schematic/site-finder.js';
import { createSchematicSiteMemory } from '../library/schematic/site-memory.js';
import { captureSchematicAttemptIdentity, captureSchematicBlockState, isSchematicAttemptIdentityCurrent } from '../library/schematic/site-validation.js';
import { getSessionGeneration } from '../../mindcraft/sessions.js';
import { Vec3 } from 'vec3';
import pf from 'mineflayer-pathfinder';

// Preserve immediate side effects and promise rejection for synchronous commands.
const promiseFromSync = fn => new Promise(resolve => resolve(fn()));

function runAsAction (actionFn, resume = false, timeout = -1) {
    let actionLabel = null;  // Will be set on first use
    
    const wrappedAction = async function (agent, ...args) {
        // Set actionLabel only once, when the action is first created
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // Remove the ! prefix
        }

        const actionFnWithAgent = async () => {
            await actionFn(agent, ...args);
        };
        const code_return = await agent.actions.runAction(`action:${actionLabel}`, actionFnWithAgent, { timeout, resume });
        if (code_return.interrupted && !code_return.timedout)
            return;
        return code_return.message;
    };

    return wrappedAction;
}

/** Runs fn for each item of an items-and-counts param, one after another, until interrupted. */
async function forEachItem(agent, items, fn) {
    for (const [item_name, num] of Object.entries(items)) {
        if (agent.bot.interrupt_code) break;
        await fn(item_name, num);
    }
}

const schematicBuilds = new WeakMap();
const schematicAir = new Set(['air', 'cave_air', 'void_air']);
const SCHEMATIC_EDIT_REACH = 4.5;
const CREATIVE_FLIGHT_SEGMENT_WATCHDOG_MS = 2500;
const defaultOperationMemory = createSchematicOperationMemory({ rootDir: process.cwd() });
const schematicIdentityTokens = new WeakMap();
const schematicSiteMemories = new WeakMap();
const schematicSiteContexts = new WeakMap();
const schematicRecoveries = new WeakMap();
const schematicOperationIdentities = new WeakMap();
const schematicContinuations = new WeakMap();

function siteMemory(agent) {
    let memory = schematicSiteMemories.get(agent);
    if (!memory) {
        memory = createSchematicSiteMemory();
        schematicSiteMemories.set(agent, memory);
    }
    return memory;
}

export function invalidateSchematicSiteMemory(agent, reason = 'session-lost') {
    const memory = schematicSiteMemories.get(agent);
    if (memory) memory.invalidate(reason);
    schematicSiteContexts.delete(agent);
    discardSchematicRecovery(agent, reason);
    return Boolean(memory);
}

function operationMemory(agent) {
    return agent?.schematicOperationMemory ?? defaultOperationMemory;
}

export function cancelSchematicBuild(agent, reason = 'replacement') {
    const pending = schematicBuilds.get(agent);
    const continuation = schematicContinuations.get(agent);
    if (pending) pending.cancelled = true;
    if (continuation) {
        continuation.cancelled = true;
        continuation.reason = reason;
        schematicContinuations.delete(agent);
    }
    schematicBuilds.delete(agent);
    const retained = schematicRecoveries.get(agent);
    schematicRecoveries.delete(agent);
    invalidateSchematicSiteMemory(agent, reason === 'explicit-stop' ? 'explicit-stop' : 'cancelled');
    agent?.cancelSchematicConsent?.();
    const cancelled = retained?.recovery
        ? cancelSchematicExecution(agent?.bot, retained.recovery, reason)
        : cancelSchematicExecution(agent?.bot, reason);
    // A replacement/explicit stop advances journal ownership before deletion so an in-flight
    // executor cannot republish an operation that the user has cancelled.
    const operationIdentity = schematicOperationIdentities.get(agent);
    if (operationIdentity) {
        const memory = operationMemory(agent);
        const identity = memory.beginOperation({ invalidate: operationIdentity });
        schematicOperationIdentities.delete(agent);
        void memory.delete(identity);
    }
    return cancelled;
}

function eligibleSchematicInterruption(bot) {
    if (!bot?.interrupt_code) return false;
    if (bot.in_combat) return true;
    const position = bot.entity?.position;
    if (!position || typeof bot.blockAt !== 'function') return false;
    let feet;
    let head;
    try {
        feet = bot.blockAt(position)?.name;
        head = bot.blockAt(position.offset(0, 1, 0))?.name;
    } catch { return false; }
    if ([feet, head].some((name) => name === 'lava' || name === 'fire')) return true;
    if (bot.oxygenLevel !== undefined && bot.oxygenLevel < 8 && [feet, head].includes('water')) return true;
    return Date.now() - (bot.lastDamageTime ?? 0) < 3000 &&
        (bot.health < 5 || (bot.lastDamageTaken ?? 0) >= bot.health);
}

function samePoint(left, right) {
    return Boolean(left && right && ['x', 'y', 'z'].every((axis) => left[axis] === right[axis]));
}

function discardSchematicRecovery(agent, reason) {
    const retained = schematicRecoveries.get(agent);
    if (!retained) return false;
    schematicRecoveries.delete(agent);
    cancelSchematicExecution(retained.bot, retained.recovery, reason);
    return true;
}

function validatedToSchematic(validated, registry, origin, operations = []) {
    const [x, y, z] = validated.dims;
    const states = validated.states.map((state) => {
        const definition = registry.getBlockByName(state.name);
        const variant = resolveCanonicalBlockStates(definition)?.find((candidate) => candidate &&
            JSON.stringify(Object.entries(candidate.properties ?? {}).sort()) === JSON.stringify(Object.entries(state.properties ?? {}).sort()));
        if (!variant || !Number.isSafeInteger(variant.stateId)) {
            throw new Error(`Active canonical state table is unavailable for ${state.name}${JSON.stringify(state.properties)}`);
        }
        return { name: state.name, stateId: variant.stateId, properties: { ...variant.properties } };
    });
    const toVector = (value) => value && ({ x: value[0], y: value[1], z: value[2] });
    return transformSchematic({
        version: validated.version,
        size: { x, y, z },
        offset: toVector(validated.offset ?? [0, 0, 0]),
        ...(validated.anchor ? { anchor: toVector(validated.anchor) } : {}),
        cells: validated.indices.map((stateIndex) => states[stateIndex]),
    }, { operations, origin, registry });
}

async function openCatalogFile(root, filePath, filesystem = fs) {
    const absoluteRoot = path.resolve(root);
    const absoluteFile = path.resolve(filePath);
    const relative = path.relative(absoluteRoot, absoluteFile);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('selected schematic path is outside the configured content directory');
    }
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const directoryFlag = fsConstants.O_DIRECTORY ?? 0;
    let directory = await filesystem.open(path.parse(absoluteRoot).root, fsConstants.O_RDONLY | directoryFlag);
    try {
        const rootParts = absoluteRoot.slice(path.parse(absoluteRoot).root.length).split(path.sep).filter(Boolean);
        const parentParts = path.dirname(relative).split(path.sep).filter((part) => part && part !== '.');
        for (const component of [...rootParts, ...parentParts]) {
            const next = await filesystem.open(`/proc/self/fd/${directory.fd}/${component}`,
                fsConstants.O_RDONLY | directoryFlag | noFollow);
            await directory.close();
            directory = next;
        }
        const file = await filesystem.open(`/proc/self/fd/${directory.fd}/${path.basename(relative)}`,
            fsConstants.O_RDONLY | noFollow);
        try {
            const openedPath = await filesystem.realpath(`/proc/self/fd/${file.fd}`);
            if (openedPath !== absoluteFile) throw new Error('selected schematic path changed during safe open');
            return file;
        } catch (error) {
            await file.close();
            throw error;
        }
    } finally {
        await directory.close();
    }
}

export async function readSchematicFile(root, filePath, filesystem = fs) {
    const file = await openCatalogFile(root, filePath, filesystem);
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('selected schematic path is not a regular file');
        if (stat.size > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
        const chunks = [];
        let total = 0;
        while (total <= SCHEMATIC_NBT_LIMIT) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, SCHEMATIC_NBT_LIMIT + 1 - total));
            const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    } finally {
        await file.close();
    }
}

function containedBy(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function requireSafeCatalogSegment(value, label) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..'
        || /[<>:"/\\|?*]/.test(value)
        || value.split('').some((character) => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f)) {
        throw new TypeError(`safe ${label} required`);
    }
    return value;
}

async function assertNoSymlinkComponents(absolutePath, filesystem) {
    const parsed = path.parse(absolutePath);
    let current = parsed.root;
    let stat;
    const components = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
    if (components.length === 0) components.push('');
    for (const component of components) {
        current = path.join(current, component);
        stat = await filesystem.lstat(current);
        if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${current}`);
    }
    return stat;
}

async function checkedCommandCatalogPath(root, candidate, filesystem) {
    if (!containedBy(root, candidate)) throw new Error('schematic path escapes configured directory');
    const stat = await filesystem.lstat(candidate);
    if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${candidate}`);
    const canonical = await filesystem.realpath(candidate);
    if (!containedBy(root, canonical) || canonical !== candidate) {
        throw new Error(`schematic path is not canonical within configured directory: ${candidate}`);
    }
    return stat;
}

/** Command-side discovery reads dimension metadata only through the fd-pinned safe-open boundary. */
export async function discoverCommandSchematics(options = {}) {
    const { filesystem = fs } = options;
    const configuredDirectory = resolveSchematicsDirectory(options);
    let rootStat;
    try {
        rootStat = await assertNoSymlinkComponents(configuredDirectory, filesystem);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return Object.freeze({ directory: configuredDirectory, entries: Object.freeze([]),
                warnings: Object.freeze([{ code: 'missing-directory',
                    message: 'No local compiled schematics directory is present.', directory: configuredDirectory }]) });
        }
        throw error;
    }
    if (!rootStat.isDirectory()) throw new Error(`schematic directory must be a directory: ${configuredDirectory}`);

    const root = await filesystem.realpath(configuredDirectory);
    if (root !== configuredDirectory) throw new Error(`schematic directory is not canonical: ${configuredDirectory}`);
    const entries = [];
    const formatExtensions = { '.schem': 'sponge', '.schematic': 'mcedit' };

    for (const packName of await filesystem.readdir(root)) {
        const packPath = path.join(root, packName);
        if (!(await checkedCommandCatalogPath(root, packPath, filesystem)).isDirectory()) continue;
        const pack = requireSafeCatalogSegment(packName, 'pack name');
        for (const assetName of await filesystem.readdir(packPath)) {
            const assetPath = path.join(packPath, assetName);
            if (!(await checkedCommandCatalogPath(root, assetPath, filesystem)).isDirectory()) continue;
            const name = requireSafeCatalogSegment(assetName, 'schematic name');
            for (const versionName of await filesystem.readdir(assetPath)) {
                const filePath = path.join(assetPath, versionName);
                if (!(await checkedCommandCatalogPath(root, filePath, filesystem)).isFile()) continue;
                const extension = path.extname(versionName);
                const format = formatExtensions[extension];
                if (!format) continue;
                const version = versionName.slice(0, -extension.length);
                requireExactJavaRelease(version);
                const source = await readSchematicFile(root, filePath, filesystem);
                const parsed = await parseBoundedNbt(source, 'big');
                const structure = format === 'sponge'
                    ? validateSpongeStructure(parsed.parsed)
                    : validateMcEditStructure(parsed.parsed);
                const [width, height, depth] = structure.dims;
                entries.push(Object.freeze({ pack, name, version, format, path: filePath,
                    dimensions: Object.freeze({ width, height, depth }) }));
            }
        }
    }

    entries.sort((left, right) => left.pack.localeCompare(right.pack)
        || left.name.localeCompare(right.name)
        || left.version.localeCompare(right.version)
        || left.format.localeCompare(right.format));
    const warnings = entries.length === 0
        ? [{ code: 'empty-directory', message: 'The compiled schematics directory contains no versioned schematic files.', directory: root }]
        : [];
    return Object.freeze({ directory: root, entries: Object.freeze(entries), warnings: Object.freeze(warnings) });
}

export function assertExactSchematicInterpretation(validated) {
    if (validated.warnings?.some((warning) => warning.code === 'legacy-metadata-zero-fallback')) {
        throw new Error('MCEdit content uses an inexact ID/zero-metadata state fallback');
    }
}

function schematicWorldIdentity(bot) {
    const client = bot?._client;
    const world = bot?.world;
    const objectToken = (value) => {
        if (!value || (typeof value !== 'object' && typeof value !== 'function')) return null;
        let token = schematicIdentityTokens.get(value);
        if (!token) {
            token = randomBytes(32).toString('hex');
            schematicIdentityTokens.set(value, token);
        }
        return token;
    };
    const identityParts = [objectToken(bot), objectToken(client), objectToken(client?.socket ?? client), objectToken(world)];
    if (identityParts.some((part) => part === null)) return null;
    return createHash('sha256').update(identityParts.join(':')).digest('hex');
}

function continuationContextMatches(agent, source, record) {
    return Boolean(record && typeof record.owner === 'string' && record.owner === source &&
        typeof record.worldIdentity === 'string' && record.worldIdentity !== 'unavailable' &&
        typeof record.dimension === 'string' && record.dimension === agent.bot?.game?.dimension &&
        typeof record.contentFingerprint === 'string' && /^[a-f\d]{64}$/.test(record.contentFingerprint) &&
        record.worldIdentity === schematicWorldIdentity(agent.bot));
}

async function loadContinuationSchematic(record, { bot } = {}) {
    if (typeof record.contentFingerprint !== 'string' || !/^[a-f\d]{64}$/.test(record.contentFingerprint)) {
        throw new Error('remembered schematic has no valid content fingerprint');
    }
    const catalog = await discoverCommandSchematics();
    const entry = selectSchematic(catalog, { pack: record.pack, name: record.name,
        version: record.release, format: record.format });
    const source = await readSchematicFile(catalog.directory, entry.path);
    const fingerprint = createHash('sha256').update(source).digest('hex');
    if (fingerprint !== record.contentFingerprint) throw new Error('remembered schematic content fingerprint changed');
    const registry = createActiveRegistryAdapter(bot);
    const parsed = await parseBoundedNbt(source, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, entry.version, entry.format, { registry });
    assertExactSchematicInterpretation(validated);
    const states = validated.states.map((state) => {
        const definition = registry.getBlockByName(state.name);
        const variant = resolveCanonicalBlockStates(definition)?.find((candidate) => candidate &&
            JSON.stringify(Object.entries(candidate.properties ?? {}).sort()) === JSON.stringify(Object.entries(state.properties ?? {}).sort()));
        if (!variant || !Number.isSafeInteger(variant.stateId)) {
            throw new Error(`Active canonical state table is unavailable for ${state.name}${JSON.stringify(state.properties)}`);
        }
        return Object.freeze({ name: state.name, stateId: variant.stateId, properties: Object.freeze({ ...variant.properties }) });
    });
    const [x, y, z] = validated.dims;
    const toVector = (value) => Object.freeze({ x: value[0], y: value[1], z: value[2] });
    return Object.freeze({ schematic: Object.freeze({ version: validated.version, size: Object.freeze({ x, y, z }),
        offset: toVector(validated.offset ?? [0, 0, 0]), ...(validated.anchor ? { anchor: toVector(validated.anchor) } : {}),
        cells: Object.freeze(validated.indices.map((stateIndex) => states[stateIndex])) }), registry, entry,
    sourceIdentity: Object.freeze({ pack: entry.pack, name: entry.name, release: entry.version, format: entry.format,
        path: entry.path, fingerprint }) });
}

async function loadValidatedSchematic(agent, pack, name, format, version, prefix) {
    const catalog = await discoverCommandSchematics();
    const selection = { pack, ...(name ? { name } : { prefix }), version, ...(format ? { format } : {}) };
    const entry = prefix === undefined ? selectSchematic(catalog, selection) : selectSchematicByPrefix(catalog, selection);
    const registry = createActiveRegistryAdapter(agent.bot);
    const source = await readSchematicFile(catalog.directory, entry.path);
    const parsed = await parseBoundedNbt(source, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, entry.version, entry.format, { registry });
    assertExactSchematicInterpretation(validated);
    const sourceFingerprint = createHash('sha256').update(source).digest('hex');
    return { catalog, entry, registry, validated, sourceFingerprint };
}

function samePlacementState(left, right) {
    const properties = (block) => typeof block?.getProperties === 'function' ? block.getProperties() : block?.properties ?? {};
    return Boolean(left && right && left.name === right.name && left.stateId === right.stateId &&
        JSON.stringify(Object.entries(properties(left)).sort()) === JSON.stringify(Object.entries(properties(right)).sort()));
}

function unqualifiedTemporaryState(state) {
    if (typeof state !== 'string') return null;
    const unqualified = state.replace(/^minecraft:/, '');
    return /^[a-z0-9_]+$/.test(unqualified) ? unqualified : null;
}

export function verifyTemporaryOwnership(temporaryOwnership, { entry, recovery = false } = {}) {
    const position = entry?.position;
    if (recovery === true || !(temporaryOwnership instanceof Map) || !position ||
        !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) return false;
    const key = `${position.x},${position.y},${position.z}`;
    const ownedState = unqualifiedTemporaryState(temporaryOwnership.get(key));
    const expectedState = unqualifiedTemporaryState(entry.expectedState);
    return ownedState !== null && expectedState !== null && ownedState === expectedState;
}

function schematicEyePosition(bot) {
    const feet = bot?.entity?.position;
    const eyeHeight = Number.isFinite(bot?.entity?.eyeHeight) && bot.entity.eyeHeight > 0
        ? bot.entity.eyeHeight
        : Number.isFinite(bot?.entity?.height) && bot.entity.height > 0 ? Math.max(0, bot.entity.height - 0.18) : 1.27;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite) || eyeHeight === null) {
        throw new Error('safe schematic access requires a live eye-height pose observation');
    }
    return { x: feet.x, y: feet.y + eyeHeight, z: feet.z };
}

function schematicReachDistance(bot, position) {
    const eye = schematicEyePosition(bot);
    return Math.hypot(eye.x - (position.x + 0.5), eye.y - (position.y + 0.5), eye.z - (position.z + 0.5));
}

function schematicAccessIdentity(bot) {
    return { world: bot?.world, dimension: bot?.game?.dimension, client: bot?._client, entity: bot?.entity,
        version: bot?.version, registry: bot?.registry };
}

function assertSchematicAccessCurrent(bot, identity, validateLifecycle) {
    validateLifecycle?.();
    if (bot?.interrupt_code || bot?.world !== identity.world || bot?.game?.dimension !== identity.dimension ||
        bot?._client !== identity.client || bot?.entity !== identity.entity || bot?.version !== identity.version ||
        bot?.registry !== identity.registry) {
        throw new Error('schematic access cancelled because the bot lifecycle or world changed');
    }
}

function reviewedAccessNodeAllowed(node, reviewedSpatialPolicy, occupied = null, bounds =
    reviewedSpatialPolicy?.groundBounds ?? reviewedSpatialPolicy?.bounds) {
    if (!bounds?.min || !bounds?.maxExclusive || !Array.isArray(reviewedSpatialPolicy.footprint)) return false;
    const withinBounds = (x, y, z) => x >= bounds.min.x && x < bounds.maxExclusive.x &&
        y >= bounds.min.y && y < bounds.maxExclusive.y && z >= bounds.min.z && z < bounds.maxExclusive.z;
    if (!withinBounds(node.x, node.y, node.z) || !withinBounds(node.x, node.y + 1, node.z)) return false;
    const occupiedCells = occupied ?? new Set(reviewedSpatialPolicy.footprint.filter((cell) => cell && !schematicAir.has(cell.name))
        .map((cell) => `${cell.position.x},${cell.position.y},${cell.position.z}`));
    return !occupiedCells.has(`${node.x},${node.y},${node.z}`) && !occupiedCells.has(`${node.x},${node.y + 1},${node.z}`);
}

function safeSchematicStandoff(bot, position, Vec3Class, reviewedSpatialPolicy) {
    // Creative flight has no ground-support requirement: any clear body-sized node in reach is eligible.
    const bounds = reviewedSpatialPolicy?.bounds;
    if (!bounds?.min || !bounds?.maxExclusive || !Array.isArray(reviewedSpatialPolicy.footprint)) return [];
    const minX = Math.max(bounds.min.x, position.x - 5);
    const maxX = Math.min(bounds.maxExclusive.x, position.x + 6);
    const minY = Math.max(bounds.min.y, position.y - 5);
    const maxY = Math.min(bounds.maxExclusive.y - 1, position.y + 6);
    const minZ = Math.max(bounds.min.z, position.z - 5);
    const maxZ = Math.min(bounds.maxExclusive.z, position.z + 6);
    const eyeOffset = schematicEyePosition(bot).y - bot.entity.position.y;
    const footprintBounds = reviewedSpatialPolicy.footprint.reduce((bounds, cell) => {
        const point = cell?.position;
        if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.z)) return bounds;
        return {
            minX: Math.min(bounds?.minX ?? point.x, point.x),
            maxX: Math.max(bounds?.maxX ?? point.x, point.x),
            minZ: Math.min(bounds?.minZ ?? point.z, point.z),
            maxZ: Math.max(bounds?.maxZ ?? point.z, point.z),
        };
    }, null);
    const choices = [];
    let examined = 0;
    for (let x = minX; x < maxX && examined < 4096; x++) {
        for (let y = minY; y < maxY && examined < 4096; y++) {
            for (let z = minZ; z < maxZ && examined < 4096; z++) {
                examined++;
                const feet = { x, y, z };
                if (feet.x === position.x && feet.y === position.y && feet.z === position.z ||
                    Math.hypot(feet.x - position.x, feet.y + eyeOffset - (position.y + 0.5), feet.z - position.z) > SCHEMATIC_EDIT_REACH ||
                    !reviewedAccessNodeAllowed(feet, reviewedSpatialPolicy, null, bounds)) continue;
                const feetBlock = bot.blockAt(new Vec3Class(feet.x, feet.y, feet.z));
                const headBlock = bot.blockAt(new Vec3Class(feet.x, feet.y + 1, feet.z));
                if (feetBlock && headBlock && schematicAir.has(feetBlock.name) && schematicAir.has(headBlock.name)) choices.push(feet);
            }
        }
    }
    return choices.sort((left, right) => {
        const p = bot.entity.position;
        const isExterior = (feet) => !footprintBounds || feet.x < footprintBounds.minX || feet.x > footprintBounds.maxX ||
            feet.z < footprintBounds.minZ || feet.z > footprintBounds.maxZ;
        return Number(!isExterior(left)) - Number(!isExterior(right)) ||
            Number(left.y < position.y) - Number(right.y < position.y) ||
            Math.hypot(left.x + 0.5 - p.x, left.y - p.y, left.z + 0.5 - p.z) -
            Math.hypot(right.x + 0.5 - p.x, right.y - p.y, right.z + 0.5 - p.z) ||
            left.y - right.y || left.x - right.x || left.z - right.z;
    });
}

function scaffoldFlightPoseClear(bot, feet, position) {
    const halfWidth = Number.isFinite(bot.entity?.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
    const bodyHeight = Number.isFinite(bot.entity?.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) return false;
    const overlapsTemporaryBlock = feet.x + halfWidth > position.x && feet.x - halfWidth < position.x + 1 &&
        feet.y + bodyHeight > position.y && feet.y < position.y + 1 &&
        feet.z + halfWidth > position.z && feet.z - halfWidth < position.z + 1;
    const standsOnTemporaryBlock = Math.floor(feet.x) === position.x && Math.floor(feet.z) === position.z &&
        Math.floor(feet.y) - 1 === position.y;
    return !overlapsTemporaryBlock && !standsOnTemporaryBlock;
}

function safeScaffoldFlightStandoff(bot, position, Vec3Class, reviewedSpatialPolicy) {
    return safeSchematicStandoff(bot, position, Vec3Class, reviewedSpatialPolicy).filter((feet) =>
        scaffoldFlightPoseClear(bot, { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, position));
}

async function safeCreativeFlightCorridor(bot, destination, Vec3Class, reviewedSpatialPolicy, onSearchExpansion, startOverride) {
    const bounds = reviewedSpatialPolicy?.bounds;
    if (!bounds?.min || !bounds?.maxExclusive || !Array.isArray(reviewedSpatialPolicy.footprint)) return false;
    const start = startOverride ?? bot.entity?.position;
    if (!start || ![start.x, start.y, start.z, destination.x, destination.y, destination.z].every(Number.isFinite)) return false;
    const halfWidth = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
    const bodyHeight = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
    // Keep samples no farther apart than either body dimension or the previous quarter-block
    // resolution, so translating the body cannot skip a collision/envelope intersection.
    const sampleStep = Math.min(0.25, halfWidth * 2, bodyHeight);
    const occupied = new Set(reviewedSpatialPolicy.footprint.filter((cell) => cell && !schematicAir.has(cell.name))
        .map((cell) => `${cell.position.x},${cell.position.y},${cell.position.z}`));
    const segmentIsSafe = (from, to, getBlock = (cell) => bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z)), escape = null) => {
        const distance = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
        const samples = Math.ceil(distance / sampleStep);
        if (!Number.isSafeInteger(samples) || samples > 8192) return false;
        const sampleAt = (index) => {
            const ratio = samples === 0 ? 0 : index / samples;
            return { x: from.x + (to.x - from.x) * ratio,
                y: from.y + (to.y - from.y) * ratio,
                z: from.z + (to.z - from.z) * ratio };
        };
        // Check a conservative AABB for the entire swept body between adjacent samples.
        // Point-only samples can miss a brief diagonal corner graze even when the step is
        // smaller than the body width, so include every voxel touched by each segment box.
        for (let index = 0; index < Math.max(1, samples); index++) {
            const segmentStart = sampleAt(index);
            const segmentEnd = sampleAt(index + 1);
            const minBodyX = Math.min(segmentStart.x, segmentEnd.x) - halfWidth;
            const maxBodyX = Math.max(segmentStart.x, segmentEnd.x) + halfWidth;
            const minBodyY = Math.min(segmentStart.y, segmentEnd.y);
            const maxBodyY = Math.max(segmentStart.y, segmentEnd.y) + bodyHeight;
            const minBodyZ = Math.min(segmentStart.z, segmentEnd.z) - halfWidth;
            const maxBodyZ = Math.max(segmentStart.z, segmentEnd.z) + halfWidth;
            // Every swept segment must stay inside the reviewed envelope; entering the
            // envelope from an unreviewed route is not permitted.
            if (minBodyX < bounds.min.x || maxBodyX > bounds.maxExclusive.x ||
                minBodyY < bounds.min.y || maxBodyY > bounds.maxExclusive.y ||
                minBodyZ < bounds.min.z || maxBodyZ > bounds.maxExclusive.z) return false;
            const minX = Math.floor(minBodyX);
            const maxX = Math.ceil(maxBodyX) - 1;
            const minZ = Math.floor(minBodyZ);
            const maxZ = Math.ceil(maxBodyZ) - 1;
            const minY = Math.floor(minBodyY);
            const maxY = Math.ceil(maxBodyY) - 1;
            for (let blockX = minX; blockX <= maxX; blockX++) {
                for (let blockZ = minZ; blockZ <= maxZ; blockZ++) {
                    for (let blockY = minY; blockY <= maxY; blockY++) {
                        const bodyCell = { x: blockX, y: blockY, z: blockZ };
                        if (occupied.has(accessPositionKey(bodyCell))) return false;
                        const bodyBlock = getBlock(bodyCell);
                        if (escape && blockX === escape.position.x && blockY === escape.position.y &&
                            blockZ === escape.position.z && bodyBlock?.name === escape.name &&
                            bodyBlock.stateId === escape.stateId && bodyBlock.boundingBox === 'block') continue;
                        if (!bodyBlock || !schematicAir.has(bodyBlock.name)) return false;
                    }
                }
            }
        }
        return true;
    };
    const compactRoute = (waypoints) => waypoints.reduce((route, point) => {
        const prior = route.at(-1);
        if (!prior || prior.x !== point.x || prior.y !== point.y || prior.z !== point.z) route.push({ ...point });
        return route;
    }, []);
    const routeIsSafe = (waypoints) => waypoints.slice(1).every((waypoint, index) =>
        segmentIsSafe(waypoints[index], waypoint));
    const escape = !startOverride && reviewedSpatialPolicy.occupiedStartEscape;
    if (escape && Number.isSafeInteger(escape.stateId) && start.x === escape.position?.x + 0.5 &&
        start.y === escape.position?.y && start.z === escape.position?.z + 0.5 && halfWidth <= 0.5) {
        const above = { x: start.x, y: start.y + 1, z: start.z };
        if (segmentIsSafe(start, above, undefined, escape)) {
            const remainder = await safeCreativeFlightCorridor(bot, destination, Vec3Class, reviewedSpatialPolicy,
                onSearchExpansion, above);
            if (remainder) return compactRoute([start, ...remainder]);
        }
    }
    if (routeIsSafe([start, destination])) return compactRoute([start, destination]);

    // When the direct diagonal grazes a platform or a schematic corner, climb clear first,
    // traverse in axis-aligned legs, and descend only after reaching the standoff column.
    const clearAltitude = Math.max(start.y, destination.y) + bodyHeight + 0.25;
    const elevatedStart = { x: start.x, y: clearAltitude, z: start.z };
    const xCorner = { x: destination.x, y: clearAltitude, z: start.z };
    const zCorner = { x: start.x, y: clearAltitude, z: destination.z };
    const elevatedDestination = { x: destination.x, y: clearAltitude, z: destination.z };
    const xFirstRoute = [start, elevatedStart, xCorner, elevatedDestination, destination];
    if (routeIsSafe(xFirstRoute)) return compactRoute(xFirstRoute);
    const zFirstRoute = [start, elevatedStart, zCorner, elevatedDestination, destination];
    if (routeIsSafe(zFirstRoute)) return compactRoute(zFirstRoute);

    // A bounded voxel search handles routes that need more than one lateral turn or
    // must change altitude around an overhang. Keep every node inside the reviewed
    // envelope, and apply the same swept-body collision test to every flight segment.
    const nodeDirections = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    const nodeKey = ({ x, y, z }) => `${x},${y},${z}`;
    const nodeWaypoint = ({ x, y, z }) => ({ x: x + 0.5, y, z: z + 0.5 });
    const nodeWithinBounds = ({ x, y, z }) => x >= bounds.min.x && x + 1 <= bounds.maxExclusive.x &&
        y >= bounds.min.y && y + 1 < bounds.maxExclusive.y && z >= bounds.min.z && z + 1 <= bounds.maxExclusive.z;
    const searchBlocks = new Map();
    const getSearchBlock = (cell) => {
        const key = nodeKey(cell);
        if (!searchBlocks.has(key)) searchBlocks.set(key, bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z)));
        return searchBlocks.get(key);
    };
    const safeAirCells = new Map();
    const searchSafeAccessAirCell = (cell) => {
        const key = nodeKey(cell);
        if (!safeAirCells.has(key)) {
            safeAirCells.set(key, safeAccessAirCell(bot, cell, Vec3Class, reviewedSpatialPolicy, getSearchBlock));
        }
        return safeAirCells.get(key);
    };
    const nodeIsSafe = (node) => nodeWithinBounds(node) && searchSafeAccessAirCell(node) &&
        searchSafeAccessAirCell({ ...node, y: node.y + 1 });
    const firstCell = { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) };
    const goalCell = { x: Math.floor(destination.x), y: Math.floor(destination.y), z: Math.floor(destination.z) };
    const heuristic = (node) => Math.abs(node.x - goalCell.x) + Math.abs(node.y - goalCell.y) + Math.abs(node.z - goalCell.z);
    const queue = [];
    let insertionOrder = 0;
    const less = (left, right) => left.f < right.f || left.f === right.f &&
        (left.h < right.h || left.h === right.h && left.order < right.order);
    const push = (entry) => {
        let index = queue.length;
        queue.push(entry);
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (!less(queue[index], queue[parent])) break;
            [queue[index], queue[parent]] = [queue[parent], queue[index]];
            index = parent;
        }
    };
    const pop = () => {
        const first = queue[0];
        const last = queue.pop();
        if (queue.length) {
            queue[0] = last;
            let index = 0;
            while (true) {
                const left = index * 2 + 1;
                const right = left + 1;
                let best = index;
                if (left < queue.length && less(queue[left], queue[best])) best = left;
                if (right < queue.length && less(queue[right], queue[best])) best = right;
                if (best === index) break;
                [queue[index], queue[best]] = [queue[best], queue[index]];
                index = best;
            }
        }
        return first;
    };
    const parents = new Map();
    const costs = new Map();
    for (const [dx, dy, dz] of nodeDirections) {
        const node = { x: firstCell.x + dx, y: firstCell.y + dy, z: firstCell.z + dz };
        const key = nodeKey(node);
        const waypoint = nodeWaypoint(node);
        if (parents.has(key) || !nodeIsSafe(node) || !segmentIsSafe(start, waypoint, getSearchBlock)) continue;
        parents.set(key, null);
        costs.set(key, 1);
        const h = heuristic(node);
        push({ node, key, g: 1, h, f: 1 + h, order: insertionOrder++ });
    }
    let expansions = 0;
    while (queue.length && expansions < 32768) {
        const entry = pop();
        if (costs.get(entry.key) !== entry.g) continue;
        const { node } = entry;
        expansions++;
        onSearchExpansion?.(expansions, node);
        const waypoint = nodeWaypoint(node);
        if (segmentIsSafe(waypoint, destination, getSearchBlock)) {
            const path = [];
            let key = entry.key;
            while (key) {
                const [x, y, z] = key.split(',').map(Number);
                path.push(nodeWaypoint({ x, y, z }));
                key = parents.get(key);
            }
            path.reverse();
            const route = compactRoute([start, ...path, destination]);
            if (route.slice(1).every((point, index) => segmentIsSafe(route[index], point, getSearchBlock))) return route;
        }
        for (const [dx, dy, dz] of nodeDirections) {
            const next = { x: node.x + dx, y: node.y + dy, z: node.z + dz };
            const key = nodeKey(next);
            const g = entry.g + 1;
            if ((costs.has(key) && costs.get(key) <= g) || !nodeIsSafe(next)) continue;
            const nextWaypoint = nodeWaypoint(next);
            if (!segmentIsSafe(waypoint, nextWaypoint, getSearchBlock)) continue;
            parents.set(key, entry.key);
            costs.set(key, g);
            const h = heuristic(next);
            push({ node: next, key, g, h, f: g + h, order: insertionOrder++ });
        }
        if (expansions % 512 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    return null;
}

function resolveTemporaryScaffoldItem(bot, preferredName = null) {
    const stacks = bot.inventory?.items?.();
    const available = new Set((Array.isArray(stacks) ? stacks : []).filter((stack) => Number.isSafeInteger(stack?.count) && stack.count > 0)
        .map((stack) => bot.registry?.items?.[stack.type]?.name)
        .filter(Boolean));
    const creativeInventory = bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function';
    const eligible = Object.values(bot.registry?.blocksByName ?? {}).filter((block) => block &&
        isRegisteredSchematicSupportSurface(bot, block, { requireStable: true }) &&
        (available.has(resolveSchematicPlacementItemName(block.name, bot.registry)) ||
            (creativeInventory && resolveSchematicPlacementItemName(block.name, bot.registry))));
    if (preferredName) return eligible.some((block) => block.name === preferredName) ? preferredName : null;
    if (creativeInventory) {
        const creativeBlock = ['dirt', 'cobblestone'].find((name) => eligible.some((block) => block.name === name));
        return creativeBlock ?? eligible[0]?.name ?? null;
    }
    eligible.sort((left, right) => (left.name === 'cobblestone' ? -1 : right.name === 'cobblestone' ? 1 :
        left.name === 'stone' ? -1 : right.name === 'stone' ? 1 : left.name.localeCompare(right.name)));
    const carried = eligible.find((block) => available.has(resolveSchematicPlacementItemName(block.name, bot.registry)));
    if (carried) return carried.name;
    return eligible[0]?.name ?? null;
}

const CREATIVE_AUTHORED_SLOTS = Object.freeze([36, 37, 38, 39, 40, 41, 42, 43]);
const CREATIVE_TEMPORARY_SLOT = 44;
const CREATIVE_SLOT_UPDATE_TIMEOUT_MS = 250;

async function setCreativeInventorySlot(bot, slot, item) {
    const inventory = bot.inventory;
    if (typeof inventory?.once !== 'function' || typeof inventory?.removeListener !== 'function') {
        throw new Error('creative inventory cannot confirm server slot updates');
    }
    const eventName = `updateSlot:${slot}`;
    let timer;
    let onUpdate;
    const updated = new Promise((resolve, reject) => {
        onUpdate = () => resolve();
        inventory.once(eventName, onUpdate);
        timer = setTimeout(() => reject(new Error(`creative inventory slot ${slot} update timed out`)),
            CREATIVE_SLOT_UPDATE_TIMEOUT_MS);
    });
    updated.catch(() => {});
    try {
        await bot.creative.setInventorySlot(slot, item);
        await updated;
    } finally {
        clearTimeout(timer);
        inventory.removeListener(eventName, onUpdate);
    }
}

async function ensureCreativeHotbarItem(bot, name, creativeSlots, temporary = false) {
    if ((bot.game?.gameMode !== 'creative' && bot.player?.gamemode !== 1) ||
        typeof bot.creative?.setInventorySlot !== 'function' || !creativeSlots) return null;
    if (temporary) {
        let itemSlot = creativeSlots.item;
        if (!itemSlot) {
            itemSlot = { slot: CREATIVE_TEMPORARY_SLOT, previous: bot.inventory?.slots?.[CREATIVE_TEMPORARY_SLOT] ?? null,
                name: null, item: null };
            creativeSlots.item = itemSlot;
        }
        if (itemSlot.name !== name) {
            itemSlot.name = name;
            itemSlot.item = makeItem(name, 64);
            await setCreativeInventorySlot(bot, itemSlot.slot, itemSlot.item);
        }
        return bot.inventory?.slots?.[itemSlot.slot] ?? Object.assign(makeItem(name, 64), { slot: itemSlot.slot });
    }

    creativeSlots.authored ??= new Map();
    creativeSlots.authoredSlots ??= new Map();
    let itemSlot = creativeSlots.authored.get(name);
    if (!itemSlot) {
        const slot = CREATIVE_AUTHORED_SLOTS.find((candidate) => !creativeSlots.authoredSlots.has(candidate) &&
            !bot.inventory?.slots?.[candidate]) ??
            [...creativeSlots.authoredSlots.keys()].sort((left, right) => left - right)[0] ?? CREATIVE_AUTHORED_SLOTS[0];
        itemSlot = creativeSlots.authoredSlots.get(slot);
        if (!itemSlot) {
            itemSlot = { slot, previous: bot.inventory?.slots?.[slot] ?? null, name: null, item: null };
            creativeSlots.authoredSlots.set(slot, itemSlot);
        }
        // A reused slot keeps only its current material mapping, preventing stale item lookups.
        if (itemSlot.name) creativeSlots.authored.delete(itemSlot.name);
        itemSlot.name = name;
        itemSlot.item = makeItem(name, 64);
        creativeSlots.authored.set(name, itemSlot);
        await setCreativeInventorySlot(bot, slot, itemSlot.item);
    }
    return bot.inventory?.slots?.[itemSlot.slot] ?? Object.assign(makeItem(name, 64), { slot: itemSlot.slot });
}

function creativeClientIsClosing(bot) {
    const client = bot?._client;
    const socket = client?.socket;
    return client?.ended === true || client?.closed === true || client?.closing === true ||
        socket?.destroyed === true || socket?.writableEnded === true;
}

function sanitizedCreativeCleanupFailure(slot, error) {
    const message = String(error?.message ?? error ?? 'unknown creative slot restoration failure')
        .split('').map((character) => {
            const code = character.charCodeAt(0);
            return code <= 0x1f || code === 0x7f ? ' ' : character;
        }).join('').slice(0, 240);
    return { slot, message };
}

async function clearCreativeHotbarItem(bot, creativeSlots) {
    const itemSlots = [...new Map([creativeSlots?.item,
        ...[...(creativeSlots?.authoredSlots?.values?.() ?? creativeSlots?.authored?.values?.() ?? [])]]
        .filter(Boolean).map((itemSlot) => [itemSlot.slot, itemSlot])).values()];
    if (creativeClientIsClosing(bot)) {
        if (creativeSlots) {
            creativeSlots.item = null;
            creativeSlots.authored.clear();
            creativeSlots.authoredSlots.clear();
        }
        return [];
    }

    const failures = [];
    const failedSlots = new Set();
    for (const itemSlot of itemSlots) {
        try {
            if (bot.inventory?.slots?.[itemSlot.slot] !== itemSlot.previous) {
                if (itemSlot.previous) await setCreativeInventorySlot(bot, itemSlot.slot, itemSlot.previous);
                else if (typeof bot.creative?.clearSlot === 'function') await bot.creative.clearSlot(itemSlot.slot);
                else if (typeof bot.creative?.setInventorySlot === 'function') {
                    await setCreativeInventorySlot(bot, itemSlot.slot, null);
                }
            }
        } catch (error) {
            failures.push(sanitizedCreativeCleanupFailure(itemSlot.slot, error));
            failedSlots.add(itemSlot.slot);
        }
    }
    if (creativeSlots) {
        if (creativeSlots.item && !failedSlots.has(creativeSlots.item.slot)) creativeSlots.item = null;
        for (const [slot, itemSlot] of creativeSlots.authoredSlots) {
            if (!failedSlots.has(slot)) {
                creativeSlots.authoredSlots.delete(slot);
                if (itemSlot.name) creativeSlots.authored.delete(itemSlot.name);
            }
        }
    }
    return failures;
}

export function createSchematicCreativeItemAllocator(bot) {
    const creativeSlots = { item: null, authored: new Map(), authoredSlots: new Map() };
    let operationQueue = Promise.resolve();
    const serialize = (operation) => {
        const result = operationQueue.then(operation);
        operationQueue = result.catch(() => {});
        return result;
    };
    return {
        ensureCreativeItem: (name, temporary = false) => serialize(() =>
            ensureCreativeHotbarItem(bot, name, creativeSlots, temporary)),
        cleanup: () => serialize(() => clearCreativeHotbarItem(bot, creativeSlots)),
    };
}

function safeAccessAirCell(bot, position, Vec3Class, reviewedSpatialPolicy,
    getBlock = (cell) => bot.blockAt(new Vec3Class(cell.x, cell.y, cell.z))) {
    const bounds = reviewedSpatialPolicy?.groundBounds ?? reviewedSpatialPolicy?.bounds;
    if (!bounds?.min || !bounds?.maxExclusive || !Array.isArray(reviewedSpatialPolicy.footprint)) return false;
    const withinBounds = position.x >= bounds.min.x && position.x < bounds.maxExclusive.x &&
        position.y >= bounds.min.y && position.y < bounds.maxExclusive.y &&
        position.z >= bounds.min.z && position.z < bounds.maxExclusive.z;
    const occupiedCells = new Set(reviewedSpatialPolicy.footprint.filter((cell) => cell && !schematicAir.has(cell.name))
        .map((cell) => accessPositionKey(cell.position)));
    const reservedAccessCells = new Set((reviewedSpatialPolicy.reservedAccessCells ?? []).map(accessPositionKey));
    const key = accessPositionKey(position);
    if (!withinBounds || reviewedSpatialPolicy.excludedPositions?.has(key) || occupiedCells.has(key) ||
        reservedAccessCells.has(key)) return false;
    const feet = bot.entity?.position;
    if (feet && Math.floor(feet.x) === position.x && Math.floor(feet.z) === position.z &&
        (Math.floor(feet.y) === position.y || Math.floor(feet.y + 1) === position.y)) return false;
    const block = getBlock(position);
    return Boolean(block && schematicAir.has(block.name) && block.attached?.every?.((value) => value == null) !== false);
}

function isSafeSupportReference(bot, block) {
    const properties = typeof block?.getProperties === 'function' ? block.getProperties() : block?.properties ?? {};
    const clearable = isClearableSiteObstruction({ name: block?.name, attached: '[null,null,null,null]',
        diggable: block?.diggable, boundingBox: block?.boundingBox, properties });
    return isRegisteredSchematicSupportSurface(bot, block, { requireStable: true }) && !clearable;
}

function solidAccessSupport(bot, position, Vec3Class) {
    const block = bot.blockAt(new Vec3Class(position.x, position.y, position.z));
    return isSafeSupportReference(bot, block) ? block : null;
}

function accessPositionKey(position) { return `${position.x},${position.y},${position.z}`; }

// Stable schematic, temporary, or natural terrain supports may seed bounded access.
function isTerrainAccessMaterial(bot, block) {
    return Boolean(isRegisteredSchematicSupportSurface(bot, block, { requireStable: true }) &&
        !isClearableSiteObstruction({ name: block.name, attached: '[null,null,null,null]', diggable: block.diggable,
            boundingBox: block.boundingBox, properties: typeof block.getProperties === 'function'
                ? block.getProperties() : block.properties ?? {} }));
}

function hasGroundConnectedAccessSupport(bot, position, Vec3Class, reviewedSpatialPolicy, confirmed = new Set()) {
    const current = solidAccessSupport(bot, position, Vec3Class);
    if (!current) return false;
    const key = accessPositionKey(position);
    if (confirmed.has(key)) return true;
    const journaled = reviewedSpatialPolicy?.journaledTemporaryBlocks?.some((entry) =>
        accessPositionKey(entry.position) === key && String(entry.expectedState).replace(/^minecraft:/, '') === current.name);
    if (journaled) return true;
    const schematicCell = reviewedSpatialPolicy?.footprint?.find((cell) => cell && !schematicAir.has(cell.name) &&
        accessPositionKey(cell.position) === key && samePlacementState(cell, current));
    if (schematicCell) return true;

    const dimension = bot.registry?.dimensionsByName?.[bot.game?.dimension];
    if (!dimension || dimension.name !== bot.game?.dimension || !Number.isSafeInteger(dimension.minY) ||
        !Number.isSafeInteger(dimension.height) || dimension.height <= 0 ||
        bot.game?.minY !== dimension.minY || bot.game?.height !== dimension.height) return false;
    if (!isTerrainAccessMaterial(bot, current)) return false;
    return [[0, -1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]]
        .some(([x, y, z]) => {
            const neighbor = solidAccessSupport(bot, { x: position.x + x, y: position.y + y, z: position.z + z }, Vec3Class);
            return isTerrainAccessMaterial(bot, neighbor);
        });
}

function hasGroundConnectedAdjacentSupport(bot, position, Vec3Class, reviewedSpatialPolicy, confirmed = new Set()) {
    return [[0, -1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, 1, 0]]
        .some(([x, y, z]) => hasGroundConnectedAccessSupport(bot,
            { x: position.x + x, y: position.y + y, z: position.z + z }, Vec3Class, reviewedSpatialPolicy, confirmed));
}

function findGroundConnectedAnchorChain(bot, target, Vec3Class, reviewedSpatialPolicy, maxLength, confirmed = new Set()) {
    const directions = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
    const dimension = bot.registry?.dimensionsByName?.[bot.game?.dimension];
    const maxYExclusive = dimension?.minY + dimension?.height;
    if (!dimension || dimension.name !== bot.game?.dimension || !Number.isSafeInteger(dimension.minY) ||
        !Number.isSafeInteger(dimension.height) || dimension.height <= 0 || !Number.isSafeInteger(maxYExclusive) ||
        bot.game?.minY !== dimension.minY || bot.game?.height !== dimension.height) return null;
    const withinDimension = (position) => position.y >= dimension.minY && position.y < maxYExclusive;
    const botPosition = bot.entity?.position;
    const distanceToBot = (position) => botPosition && [botPosition.x, botPosition.y, botPosition.z].every(Number.isFinite)
        ? Math.hypot(position.x + 0.5 - botPosition.x, position.y + 0.5 - botPosition.y,
            position.z + 0.5 - botPosition.z) : 0;
    const distanceToTarget = (position) => Math.abs(position.x - target.x) + Math.abs(position.y - target.y) +
        Math.abs(position.z - target.z);
    const compareNodes = (left, right) => left.path.length - right.path.length ||
        distanceToTarget(left.position) - distanceToTarget(right.position) ||
        distanceToBot(left.position) - distanceToBot(right.position) ||
        left.position.y - right.position.y ||
        left.position.x - right.position.x || left.position.z - right.position.z;
    const queue = [];
    const enqueue = (node) => {
        let index = queue.length;
        queue.push(node);
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (compareNodes(queue[parent], node) <= 0) break;
            queue[index] = queue[parent];
            index = parent;
        }
        queue[index] = node;
    };
    const dequeue = () => {
        const first = queue[0];
        const last = queue.pop();
        if (queue.length) {
            let index = 0;
            while (true) {
                let child = index * 2 + 1;
                if (child >= queue.length) break;
                if (child + 1 < queue.length && compareNodes(queue[child + 1], queue[child]) < 0) child++;
                if (compareNodes(last, queue[child]) <= 0) break;
                queue[index] = queue[child];
                index = child;
            }
            queue[index] = last;
        }
        return first;
    };
    const starts = directions.map(([x, y, z]) => ({ x: target.x + x, y: target.y + y, z: target.z + z }))
        .filter((position) => withinDimension(position) && safeAccessAirCell(bot, position, Vec3Class, reviewedSpatialPolicy))
        .sort((left, right) => distanceToTarget(left) - distanceToTarget(right) ||
            distanceToBot(left) - distanceToBot(right) ||
            left.y - right.y ||
            left.x - right.x || left.z - right.z);
    const visited = new Set();
    for (const position of starts) enqueue({ position, path: [position] });
    while (queue.length && visited.size < 32_768) {
        const current = dequeue();
        const key = accessPositionKey(current.position);
        if (visited.has(key)) continue;
        visited.add(key);
        if (current.path.length > maxLength) continue;
        const supports = directions.map(([x, y, z]) => ({ x: current.position.x + x, y: current.position.y + y,
            z: current.position.z + z })).filter(withinDimension).sort((left, right) => left.y - right.y ||
            distanceToBot(left) - distanceToBot(right) || distanceToTarget(left) - distanceToTarget(right) ||
            left.x - right.x || left.z - right.z);
        if (supports.some((position) => hasGroundConnectedAccessSupport(bot, position, Vec3Class,
            reviewedSpatialPolicy, confirmed))) return [...current.path].reverse();
        for (const [x, y, z] of directions) {
            const next = { x: current.position.x + x, y: current.position.y + y, z: current.position.z + z };
            const nextKey = accessPositionKey(next);
            if (withinDimension(next) && !visited.has(nextKey) && safeAccessAirCell(bot, next, Vec3Class, reviewedSpatialPolicy)) {
                enqueue({ position: next, path: [...current.path, next] });
            }
        }
    }
    return null;
}

function findGroundScaffoldBase(bot, target, Vec3Class, reviewedSpatialPolicy, confirmed = new Set()) {
    const bounds = reviewedSpatialPolicy?.groundBounds ?? reviewedSpatialPolicy?.bounds;
    if (!bounds) return null;
    const choices = [];
    const feet = bot.entity.position;
    const minX = Math.max(bounds.min.x, Math.floor(feet.x) - 5);
    const maxX = Math.min(bounds.maxExclusive.x, Math.floor(feet.x) + 6);
    const minZ = Math.max(bounds.min.z, Math.floor(feet.z) - 5);
    const maxZ = Math.min(bounds.maxExclusive.z, Math.floor(feet.z) + 6);
    const minY = Math.max(bounds.min.y + 1, Math.floor(feet.y) - 5);
    const maxY = Math.min(target.y, bounds.maxExclusive.y - 2, Math.floor(feet.y) + 5);
    let examined = 0;
    for (let x = minX; x < maxX; x++) {
        for (let z = minZ; z < maxZ; z++) {
            for (let y = minY; y <= maxY; y++) {
                if (examined++ >= 4096) break;
                const position = { x, y, z };
                const support = solidAccessSupport(bot, { x, y: y - 1, z }, Vec3Class);
                if (support && safeAccessAirCell(bot, position, Vec3Class, reviewedSpatialPolicy) &&
                    safeAccessAirCell(bot, { ...position, y: position.y + 1 }, Vec3Class, reviewedSpatialPolicy) &&
                    schematicReachDistance(bot, position) <= SCHEMATIC_EDIT_REACH) {
                    choices.push({ position, support });
                }
            }
            if (examined >= 4096) break;
        }
        if (examined >= 4096) break;
    }
    const orderedChoices = choices.sort((left, right) => Math.hypot(left.position.x + 0.5 - feet.x, left.position.y - feet.y,
        left.position.z + 0.5 - feet.z) - Math.hypot(right.position.x + 0.5 - feet.x, right.position.y - feet.y,
        right.position.z + 0.5 - feet.z) || left.position.y - right.position.y || left.position.x - right.position.x ||
        left.position.z - right.position.z);
    for (const choice of orderedChoices.slice(0, 32)) {
        if (hasGroundConnectedAccessSupport(bot, { x: choice.position.x, y: choice.position.y - 1,
            z: choice.position.z }, Vec3Class, reviewedSpatialPolicy, confirmed)) return choice;
    }
    return null;
}

function scaffoldSupportReachDistance(bot, support, target) {
    const feet = bot.entity.position;
    const eyeOffset = schematicEyePosition(bot).y - feet.y;
    return Math.hypot(support.x + 0.5 - (target.x + 0.5), support.y + 1 + eyeOffset - (target.y + 0.5),
        support.z + 0.5 - (target.z + 0.5));
}

function safeScaffoldBodyCell(bot, position, Vec3Class, reviewedSpatialPolicy) {
    return safeAccessAirCell(bot, position, Vec3Class,
        { ...reviewedSpatialPolicy, groundBounds: reviewedSpatialPolicy?.bounds });
}

function scaffoldPathSupportStep(bot, position, Vec3Class, reviewedSpatialPolicy, confirmed) {
    const bounds = reviewedSpatialPolicy?.groundBounds ?? reviewedSpatialPolicy?.bounds;
    if (!bounds?.min || !bounds?.maxExclusive || !['x', 'y', 'z'].every((axis) =>
        position[axis] >= bounds.min[axis] && position[axis] < bounds.maxExclusive[axis])) return null;
    if (reviewedSpatialPolicy?.reservedAccessCells?.some((reserved) =>
        accessPositionKey(reserved) === accessPositionKey(position))) return null;
    const head = { ...position, y: position.y + 1 };
    const upperBody = { ...position, y: position.y + 2 };
    const existing = solidAccessSupport(bot, position, Vec3Class);
    if (existing && hasGroundConnectedAccessSupport(bot, position, Vec3Class, reviewedSpatialPolicy, confirmed) &&
        safeScaffoldBodyCell(bot, head, Vec3Class, reviewedSpatialPolicy) &&
        safeScaffoldBodyCell(bot, upperBody, Vec3Class, reviewedSpatialPolicy)) {
        return { position, place: false };
    }
    if (safeAccessAirCell(bot, position, Vec3Class, reviewedSpatialPolicy) &&
        safeScaffoldBodyCell(bot, head, Vec3Class, reviewedSpatialPolicy) &&
        safeScaffoldBodyCell(bot, upperBody, Vec3Class, reviewedSpatialPolicy)) {
        return { position, place: true };
    }
    return null;
}

function findGroundConnectedScaffoldPath(bot, start, target, Vec3Class, reviewedSpatialPolicy, maxLength, confirmed) {
    const horizontal = [{ x: -1, z: 0 }, { x: 1, z: 0 }, { x: 0, z: -1 }, { x: 0, z: 1 }];
    const queue = [{ position: start, path: [], cost: 0 }];
    const visited = new Map([[accessPositionKey(start), 0]]);
    for (let index = 0; index < queue.length && visited.size <= 4096; index++) {
        const current = queue[index];
        if (scaffoldSupportReachDistance(bot, current.position, target) <= SCHEMATIC_EDIT_REACH) return current.path;
        const transitions = horizontal.flatMap(({ x, z }) => {
            const level = { x: current.position.x + x, y: current.position.y, z: current.position.z + z };
            const stepUp = { ...level, y: level.y + 1 };
            const levelStep = scaffoldPathSupportStep(bot, level, Vec3Class, reviewedSpatialPolicy, confirmed);
            const stepUpStep = scaffoldPathSupportStep(bot, stepUp, Vec3Class, reviewedSpatialPolicy, confirmed);
            return [
                ...(levelStep ? [{ position: level, steps: [levelStep] }] : []),
                ...(levelStep && stepUpStep ? [{ position: stepUp, steps: [levelStep, stepUpStep] }] : []),
            ];
        }).sort((left, right) => scaffoldSupportReachDistance(bot, left.position, target) -
            scaffoldSupportReachDistance(bot, right.position, target) || left.position.y - right.position.y ||
            left.position.x - right.position.x || left.position.z - right.position.z);
        for (const transition of transitions) {
            const cost = current.cost + transition.steps.filter((step) => step.place).length;
            if (cost > maxLength) continue;
            const key = accessPositionKey(transition.position);
            if (visited.has(key) && visited.get(key) <= cost) continue;
            visited.set(key, cost);
            queue.push({ position: transition.position, path: [...current.path, transition], cost });
            if (visited.size > 4096) break;
        }
    }
    return null;
}

function findSafeScaffoldRetreat(bot, supportPosition, Vec3Class, reviewedSpatialPolicy, forceMovement = false) {
    const candidates = [
        { x: supportPosition.x - 1, y: supportPosition.y + 1, z: supportPosition.z },
        { x: supportPosition.x + 1, y: supportPosition.y + 1, z: supportPosition.z },
        { x: supportPosition.x, y: supportPosition.y + 1, z: supportPosition.z - 1 },
        { x: supportPosition.x, y: supportPosition.y + 1, z: supportPosition.z + 1 },
        { x: supportPosition.x, y: supportPosition.y + 1, z: supportPosition.z },
    ];
    return candidates.map((feet) => {
        const floorPosition = { x: feet.x, y: feet.y - 1, z: feet.z };
        return { feet, floorPosition, floor: solidAccessSupport(bot, floorPosition, Vec3Class) };
    }).filter(({ feet, floor, floorPosition }) => floor && (!forceMovement ||
        feet.x !== Math.floor(bot.entity.position.x) || feet.y !== Math.floor(bot.entity.position.y) ||
        feet.z !== Math.floor(bot.entity.position.z)) && reviewedAccessNodeAllowed(feet, reviewedSpatialPolicy) &&
        safeAccessAirCell(bot, feet, Vec3Class, reviewedSpatialPolicy) &&
        safeAccessAirCell(bot, { ...feet, y: feet.y + 1 }, Vec3Class, reviewedSpatialPolicy) &&
        samePlacementState(floor, bot.blockAt(new Vec3Class(floorPosition.x, floorPosition.y, floorPosition.z))))
        .sort((left, right) => Math.hypot(left.feet.x + 0.5 - bot.entity.position.x,
            left.feet.y - bot.entity.position.y, left.feet.z + 0.5 - bot.entity.position.z) -
            Math.hypot(right.feet.x + 0.5 - bot.entity.position.x, right.feet.y - bot.entity.position.y,
                right.feet.z + 0.5 - bot.entity.position.z))[0] ?? null;
}

/** One bounded, fail-closed adapter shared by production builds and eligible continuations. */
export function createSchematicReachAccessAdapter({ bot, Vec3Class = Vec3, maxAttempts = 1, onFlightSearchExpansion } = {}) {
    if (!bot || !Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 3 ||
        (onFlightSearchExpansion !== undefined && typeof onFlightSearchExpansion !== 'function')) {
        throw new TypeError('schematic access requires a bot and a small positive attempt bound');
    }
    const ensureAccess = async ({ position, reviewedSpatialPolicy, validateLifecycle = () => {}, timeoutMs = 30_000,
        purpose = 'schematic-placement', placeTemporaryBlock, temporaryBlockLimit = 0, signal, forceMovement = false } = {}) => {
        if (!position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) {
            throw new Error('schematic access requires an exact integer target position');
        }
        const identity = schematicAccessIdentity(bot);
        assertSchematicAccessCurrent(bot, identity, validateLifecycle);
        const startPosition = { ...bot.entity.position };
        const hasMoved = () => Math.hypot(bot.entity.position.x - startPosition.x,
            bot.entity.position.y - startPosition.y, bot.entity.position.z - startPosition.z) > 0.01;
        if (!forceMovement && !['placement-reference', 'scaffold-retreat'].includes(purpose) &&
            schematicReachDistance(bot, position) <= SCHEMATIC_EDIT_REACH) return true;
        const canFly = resolveSchematicCapabilities(bot).canPlaceMidAir;
        if (purpose !== 'placement-reference' && canFly &&
            typeof bot.creative?.flyTo === 'function' && typeof bot.creative?.stopFlying === 'function') {
            if (!reviewedSpatialPolicy?.bounds?.min || !reviewedSpatialPolicy?.bounds?.maxExclusive ||
                !Array.isArray(reviewedSpatialPolicy.footprint)) {
                throw new Error('creative flight requires a reviewed access envelope and schematic footprint');
            }
            const standoffs = purpose === 'scaffold-retreat'
                ? safeScaffoldFlightStandoff(bot, position, Vec3Class, reviewedSpatialPolicy)
                : safeSchematicStandoff(bot, position, Vec3Class, reviewedSpatialPolicy);
            if (!standoffs.length) throw new Error('no collision-safe creative flight standoff is available');
            const routeCandidates = [];
            for (const spot of standoffs) {
                if (forceMovement && spot.x === Math.floor(startPosition.x) && spot.y === Math.floor(startPosition.y) &&
                    spot.z === Math.floor(startPosition.z)) continue;
                const routeStart = { ...bot.entity.position };
                const route = await safeCreativeFlightCorridor(bot,
                    { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 }, Vec3Class, reviewedSpatialPolicy,
                    onFlightSearchExpansion);
                if (route) routeCandidates.push({ spot, route, routeStart });
                if (routeCandidates.length >= maxAttempts) break;
            }
            if (!routeCandidates.length) throw new Error('no collision-safe creative flight route is available inside the reviewed access envelope');
            let moved = false;
            const flyToWaypoint = async (waypoint, isFinalSegment) => {
                assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                const destination = new Vec3Class(waypoint.x, waypoint.y, waypoint.z);
                let flight;
                try { flight = Promise.resolve(bot.creative.flyTo(destination)); }
                catch (error) { flight = Promise.reject(error); }
                // Keep a rejection handler attached even if timeout/cancellation wins the race.
                const drainedFlight = flight.then(() => ({ error: null }), (error) => ({ error }));
                let timer;
                let cancellationPoll;
                let watchdogExpired = false;
                try {
                    const interrupted = new Promise((_, reject) => {
                        timer = setTimeout(() => {
                            watchdogExpired = true;
                            reject(new Error('creative flight access timed out'));
                        }, Math.min(timeoutMs, CREATIVE_FLIGHT_SEGMENT_WATCHDOG_MS));
                        if (signal) {
                            const abortFlight = () => reject(signal.reason instanceof Error
                                ? signal.reason : new Error('creative flight access cancelled'));
                            signal.addEventListener('abort', abortFlight, { once: true });
                            if (signal.aborted) abortFlight();
                            cancellationPoll = { abortFlight, signal };
                        }
                        const lifecyclePoll = setInterval(() => {
                            try { assertSchematicAccessCurrent(bot, identity, validateLifecycle); }
                            catch (error) { reject(error); }
                        }, 10);
                        const priorPoll = cancellationPoll;
                        cancellationPoll = { ...(priorPoll ?? {}), lifecyclePoll };
                    });
                    const outcome = await Promise.race([drainedFlight, interrupted]);
                    if (outcome.error) throw outcome.error;
                    assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                } catch (error) {
                    clearTimeout(timer);
                    if (cancellationPoll?.lifecyclePoll) clearInterval(cancellationPoll.lifecyclePoll);
                    else clearInterval(cancellationPoll);
                    cancellationPoll?.signal?.removeEventListener('abort', cancellationPoll.abortFlight);
                    // Mineflayer's flyTo loop reads its mutable destination each step. Stop flight
                    // and retarget it to the current pose, then drain its promise before allowing
                    // the caller's operation cleanup to run. Never let an abandoned flight keep
                    // moving after this adapter has returned.
                    try { bot.creative.stopFlying?.(); } catch (stopError) { void stopError; }
                    const current = bot.entity?.position;
                    if (current && [current.x, current.y, current.z].every(Number.isFinite)) {
                        destination.x = current.x;
                        destination.y = current.y;
                        destination.z = current.z;
                    }
                    await drainedFlight;
                    const settled = bot.entity?.position;
                    const reachedWaypoint = settled && Math.hypot(settled.x - waypoint.x,
                        settled.y - waypoint.y, settled.z - waypoint.z) <= 1.35;
                    const reachedFinalTarget = isFinalSegment && schematicReachDistance(bot, position) <= SCHEMATIC_EDIT_REACH;
                    if (!watchdogExpired || (!reachedWaypoint && !reachedFinalTarget)) throw error;
                    assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                } finally {
                    clearTimeout(timer);
                    if (cancellationPoll?.lifecyclePoll) clearInterval(cancellationPoll.lifecyclePoll);
                    else clearInterval(cancellationPoll);
                    cancellationPoll?.signal?.removeEventListener('abort', cancellationPoll.abortFlight);
                }
                assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                const feet = bot.entity.position;
                const body = bot.blockAt(new Vec3Class(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)));
                const head = bot.blockAt(new Vec3Class(Math.floor(feet.x), Math.floor(feet.y + 1), Math.floor(feet.z)));
                return Boolean(body && head && schematicAir.has(body.name) && schematicAir.has(head.name));
            };
            for (const { spot, route: initialRoute, routeStart } of routeCandidates) {
                assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                const destination = { x: spot.x + 0.5, y: spot.y, z: spot.z + 0.5 };
                const current = bot.entity.position;
                const route = current.x === routeStart.x && current.y === routeStart.y && current.z === routeStart.z
                    ? initialRoute : await safeCreativeFlightCorridor(bot, destination, Vec3Class, reviewedSpatialPolicy,
                        onFlightSearchExpansion);
                if (!route) continue;
                let routeEstablished = true;
                const waypoints = route.slice(1);
                for (let index = 0; index < waypoints.length; index++) {
                    if (!await flyToWaypoint(waypoints[index], index === waypoints.length - 1)) {
                        routeEstablished = false;
                        break;
                    }
                }
                if (routeEstablished && (!forceMovement || hasMoved()) && schematicReachDistance(bot, position) <= SCHEMATIC_EDIT_REACH &&
                    (purpose !== 'scaffold-retreat' || scaffoldFlightPoseClear(bot, bot.entity.position, position))) {
                    moved = true;
                    break;
                }
            }
            if (moved) return true;
            throw new Error(`creative flight did not establish safe reach to ${position.x},${position.y},${position.z}`);
        }

        const pathfinder = bot.pathfinder;
        if (typeof pathfinder?.setMovements !== 'function' || typeof pathfinder?.goto !== 'function' ||
            typeof pf.Movements !== 'function' || typeof pf.goals?.GoalNear !== 'function') {
            if (purpose !== 'placement-reference') {
            throw new Error(`safe schematic movement APIs are unavailable for out-of-reach target ${position.x},${position.y},${position.z}`);
            }
        }
        const priorMovements = pathfinder.movements;
        const priorGoal = pathfinder.goal;
        if (!reviewedSpatialPolicy?.bounds?.min || !reviewedSpatialPolicy?.bounds?.maxExclusive ||
            !Array.isArray(reviewedSpatialPolicy.footprint)) {
            throw new Error('safe schematic pathfinding requires a reviewed access envelope and schematic footprint');
        }
        const movements = purpose === 'placement-reference' ? null : new pf.Movements(bot);
        if (movements) {
            movements.canDig = false;
            movements.allow1by1towers = false;
            movements.scafoldingBlocks = [];
            movements.allowParkour = false;
            movements.canOpenDoors = false;
            movements.maxDropDown = 1;
            const getNeighbors = movements.getNeighbors.bind(movements);
            movements.getNeighbors = (node) => getNeighbors(node).filter((move) => reviewedAccessNodeAllowed(move, reviewedSpatialPolicy));
        }
        assertSchematicAccessCurrent(bot, identity, validateLifecycle);
        let movementFailure = null;
        const pathTo = async (goalPosition, { requireReach = false, supportPosition = null, radius = 1 } = {}) => {
            assertSchematicAccessCurrent(bot, identity, validateLifecycle);
            pathfinder.setMovements(movements);
            let timer;
            try {
                await Promise.race([pathfinder.goto(new pf.goals.GoalNear(goalPosition.x, goalPosition.y, goalPosition.z, radius)),
                    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('safe pathfinding access timed out')), timeoutMs); })]);
            } finally { clearTimeout(timer); }
            assertSchematicAccessCurrent(bot, identity, validateLifecycle);
            const feet = bot.entity.position;
            const floorPosition = { x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) };
            const floor = bot.blockAt(new Vec3Class(floorPosition.x, floorPosition.y, floorPosition.z));
            if (!floor || floor.boundingBox !== 'block' || schematicAir.has(floor.name) || floor.name === 'water' || floor.name === 'lava') {
                throw new Error('safe pathfinding arrived without confirmed solid footing');
            }
            if (supportPosition && (floorPosition.x !== supportPosition.x || floorPosition.y !== supportPosition.y ||
                floorPosition.z !== supportPosition.z || !samePlacementState(supportPosition.block, floor))) {
                throw new Error('safe scaffold step did not arrive on the confirmed support block');
            }
            const body = bot.blockAt(new Vec3Class(Math.floor(feet.x), Math.floor(feet.y), Math.floor(feet.z)));
            const head = bot.blockAt(new Vec3Class(Math.floor(feet.x), Math.floor(feet.y + 1), Math.floor(feet.z)));
            if (!body || !head || !schematicAir.has(body.name) || !schematicAir.has(head.name)) {
                throw new Error('safe pathfinding arrived without confirmed body and head clearance');
            }
            if (requireReach && schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
                throw new Error(`safe pathfinding did not establish reach to ${position.x},${position.y},${position.z}`);
            }
            return floor;
        };
        const stepOnto = async (support) => {
            const goal = { x: support.position.x, y: support.position.y + 1, z: support.position.z };
            await pathTo(goal, { supportPosition: { ...support.position, block: support }, radius: 0 });
        };
        const buildChain = async ({ anchorOnly = false } = {}) => {
            if (typeof placeTemporaryBlock !== 'function' || !Number.isSafeInteger(temporaryBlockLimit) || temporaryBlockLimit < 1) {
                throw new Error(anchorOnly
                    ? 'no safe ground-connected anchor chain is available within the journaled temporary-block budget; provide a ground-connected anchor or explicitly select authorized cheat behavior'
                    : `safe access to ${position.x},${position.y},${position.z} failed and no journaled scaffold capacity is available`);
            }
            const material = resolveTemporaryScaffoldItem(bot);
            if (!material) {
                throw new Error(anchorOnly
                    ? 'no eligible disposable inventory is available for a ground-connected anchor; provide a ground-connected anchor or explicitly select authorized cheat behavior'
                    : `no eligible disposable inventory is available for scaffolding at ${position.x},${position.y},${position.z}`);
            }
            const confirmed = new Set();
            const placeAndConfirm = async (step) => {
                assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                if (!safeAccessAirCell(bot, step, Vec3Class, reviewedSpatialPolicy)) {
                    throw new Error(`scaffold position changed or left the reviewed envelope at ${accessPositionKey(step)}`);
                }
                const validateGroundSupport = () => {
                    if (!hasGroundConnectedAdjacentSupport(bot, step, Vec3Class, reviewedSpatialPolicy, confirmed)) {
                        throw new Error(`ground-connected scaffold support changed or is unavailable at ${accessPositionKey(step)}`);
                    }
                };
                validateGroundSupport();
                await placeTemporaryBlock({ position: step, expectedState: material, validateGroundSupport });
                assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                const placed = solidAccessSupport(bot, step, Vec3Class);
                if (!placed || placed.name !== material) {
                    throw new Error(`journaled scaffold placement was not confirmed at ${accessPositionKey(step)}`);
                }
                confirmed.add(accessPositionKey(step));
                return placed;
            };
            if (anchorOnly) {
                const chain = findGroundConnectedAnchorChain(bot, position, Vec3Class, reviewedSpatialPolicy,
                    Math.min(temporaryBlockLimit, SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS), confirmed);
                if (!chain) {
                    throw new Error('no safe ground-connected anchor chain is available; provide a ground-connected anchor or explicitly select authorized cheat behavior');
                }
                for (const step of chain) {
                    const feet = bot.entity?.position;
                    const overlaps = feet && Math.floor(feet.x) === step.x && Math.floor(feet.z) === step.z &&
                        (Math.floor(feet.y) === step.y || Math.floor(feet.y + 1) === step.y);
                    if (canFly && typeof bot.creative?.flyTo === 'function' &&
                        (overlaps || schematicReachDistance(bot, step) > SCHEMATIC_EDIT_REACH)) {
                        await ensureAccess({ position: step, reviewedSpatialPolicy, validateLifecycle,
                            purpose: 'scaffold-standoff', forceMovement: true });
                    }
                    await placeAndConfirm(step);
                }
                return;
            }

            const base = findGroundScaffoldBase(bot, position, Vec3Class, reviewedSpatialPolicy, confirmed);
            if (!base) {
                throw new Error(`no safe ground-connected scaffold base is reachable for ${position.x},${position.y},${position.z}`);
            }
            let support = await placeAndConfirm(base.position);
            await stepOnto(support);
            let placedCount = 1;
            while (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
                const remaining = Math.min(temporaryBlockLimit, SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) - placedCount;
                if (remaining <= 0) {
                    throw new Error(`ground-connected scaffolding exhausted its bounded temporary-block budget at ${position.x},${position.y},${position.z}`);
                }
                const path = findGroundConnectedScaffoldPath(bot, support.position, position, Vec3Class,
                    reviewedSpatialPolicy, remaining, confirmed);
                const transition = path?.[0];
                if (!transition) {
                    throw new Error(`no safe reviewed horizontal or vertical scaffold path reaches ${position.x},${position.y},${position.z} within the bounded temporary-block budget`);
                }
                const transitionPlacements = transition.steps.filter((step) => step.place).length;
                if (placedCount + transitionPlacements > temporaryBlockLimit ||
                    placedCount + transitionPlacements > SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) {
                    throw new Error(`ground-connected scaffolding exhausted its bounded temporary-block budget at ${position.x},${position.y},${position.z}`);
                }
                for (const step of transition.steps) {
                    const stepPosition = step.position;
                    if (![[0, -1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1], [0, 1, 0]]
                        .some(([x, y, z]) => x === stepPosition.x - support.position.x && y === stepPosition.y - support.position.y &&
                            z === stepPosition.z - support.position.z && solidAccessSupport(bot, support.position, Vec3Class))) {
                        throw new Error(`scaffold route lost its confirmed connected support at ${accessPositionKey(stepPosition)}`);
                    }
                    if (step.place) {
                        support = await placeAndConfirm(stepPosition);
                        placedCount++;
                    } else {
                        assertSchematicAccessCurrent(bot, identity, validateLifecycle);
                        const existing = solidAccessSupport(bot, stepPosition, Vec3Class);
                        if (!existing || !hasGroundConnectedAccessSupport(bot, stepPosition, Vec3Class,
                            reviewedSpatialPolicy, confirmed) ||
                            !safeScaffoldBodyCell(bot, { ...stepPosition, y: stepPosition.y + 1 }, Vec3Class, reviewedSpatialPolicy) ||
                            !safeScaffoldBodyCell(bot, { ...stepPosition, y: stepPosition.y + 2 }, Vec3Class, reviewedSpatialPolicy)) {
                            throw new Error(`reviewed scaffold support changed or is unavailable at ${accessPositionKey(stepPosition)}`);
                        }
                        support = existing;
                        await stepOnto(support);
                    }
                }
                await stepOnto(support);
            }
        };

        try {
            if (purpose === 'placement-reference') {
                await buildChain({ anchorOnly: true });
                return true;
            }
            if (purpose === 'scaffold-retreat') {
                const retreat = findSafeScaffoldRetreat(bot, position, Vec3Class, reviewedSpatialPolicy, forceMovement);
                if (!retreat) throw new Error(`safe scaffold retreat has no confirmed ground support near ${accessPositionKey(position)}`);
                await pathTo(retreat.feet, { supportPosition: { ...retreat.floorPosition, block: retreat.floor }, radius: 0 });
                if (forceMovement && !hasMoved()) throw new Error('safe placement retreat did not move the bot');
                return true;
            }
            try {
                await pathTo(position, { requireReach: true });
                return true;
            } catch (error) {
                movementFailure = error;
            }
            if (typeof placeTemporaryBlock === 'function' && temporaryBlockLimit > 0) {
                await buildChain();
                if (schematicReachDistance(bot, position) <= SCHEMATIC_EDIT_REACH) return true;
            }
            throw movementFailure ?? new Error(`safe pathfinding did not establish reach to ${position.x},${position.y},${position.z}`);
        } finally {
            try { pathfinder?.setGoal?.(null); } finally {
                if (priorMovements !== undefined) pathfinder?.setMovements?.(priorMovements);
                if (priorGoal) pathfinder?.setGoal?.(priorGoal, true);
            }
        }
    };
    return ensureAccess;
}

export async function placeSchematicCell({ bot, cell, position, Vec3Class, validateLifecycle = () => {}, onTemporaryPlaced,
    ensureAccess, placeTemporaryBlock, temporaryBlockLimit = 0, reviewedSpatialPolicy, temporary = false,
    pendingTemporaryConfirmations, validateGroundSupport,
    ensureCreativeScaffoldItem, removeAccessTemporaryBlock, confirmAuthoredTarget }) {
    if (bot.interrupt_code) throw new Error('schematic placement interrupted before cell edit');
    if (!bot.modes?.isOn?.('cheat')) {
        await ensureAccess?.({ bot, cell, position, validateLifecycle,
            purpose: temporary ? 'temporary-placement' : 'schematic-placement', reviewedSpatialPolicy });
        validateLifecycle();
        if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
            throw new Error(`schematic placement target is outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
        }
    }
    const targetPosition = new Vec3Class(position.x, position.y, position.z);
    const target = bot.blockAt(targetPosition);
    if (!target || !schematicAir.has(target.name)) {
        throw new Error(`refusing to replace changed or non-air target at ${position.x},${position.y},${position.z}`);
    }
    const expectedStateName = `minecraft:${cell.name}`;
    const temporaryKey = `${position.x},${position.y},${position.z}`;
    const registerTemporaryConfirmation = () => {
        if (!temporary) return;
        if (!(pendingTemporaryConfirmations instanceof Map)) {
            throw new Error('temporary placement requires an operation-scoped block-update confirmation map');
        }
        pendingTemporaryConfirmations.set(temporaryKey, expectedStateName);
    };
    if (bot.modes?.isOn?.('cheat')) {
        const properties = Object.entries(cell.properties).map(([key, value]) => `${key}=${value}`).join(',');
        registerTemporaryConfirmation();
        bot.chat(`/setblock ${position.x} ${position.y} ${position.z} minecraft:${cell.name}${properties ? `[${properties}]` : ''} keep`);
        if (onTemporaryPlaced) onTemporaryPlaced({ position, expectedState: expectedStateName });
        return;
    }
    const creativeMode = bot.game?.gameMode === 'creative' || bot.player?.gamemode === 1;
    const itemName = resolveSchematicPlacementItemName(cell.name, bot.registry);
    if (!itemName) throw new Error(`required placement item unavailable in active registry: ${cell.name}`);
    let item;
    if (temporary && creativeMode && typeof ensureCreativeScaffoldItem === 'function') {
        item = await ensureCreativeScaffoldItem(itemName, true);
        if (!item) item = bot.inventory?.findInventoryItem?.(itemName);
    } else {
        item = bot.inventory?.findInventoryItem?.(itemName);
        if (item?.slot === CREATIVE_TEMPORARY_SLOT) item = null;
        if (!item && typeof ensureCreativeScaffoldItem === 'function') {
            item = await ensureCreativeScaffoldItem(itemName, false);
        }
        if (!item && creativeMode && typeof bot.creative?.setInventorySlot === 'function') {
            throw new Error('authored creative placement requires a reserved hotbar slot and server confirmation');
        }
    }
    if (!item) throw new Error(`required inventory item unavailable: ${itemName}`);
    const findAvailablePlacementItem = () => {
        let currentItem = bot.inventory?.findInventoryItem?.(itemName);
        if (currentItem?.slot === CREATIVE_TEMPORARY_SLOT && !temporary) currentItem = null;
        return currentItem;
    };
    const refreshPlacementItem = async () => {
        let currentItem = findAvailablePlacementItem();
        if (!currentItem && typeof ensureCreativeScaffoldItem === 'function') {
            currentItem = await ensureCreativeScaffoldItem(itemName, temporary && creativeMode);
        }
        if (!currentItem) throw new Error(`required inventory item unavailable: ${itemName}`);
        item = currentItem;
    };
    if (typeof bot.equip !== 'function' || (typeof bot.placeBlock !== 'function' && typeof bot._genericPlace !== 'function')) {
        throw new Error('connected bot does not expose safe single-cell placement APIs');
    }
    const supports = [
        { offset: [-1, 0, 0], face: [1, 0, 0] }, { offset: [1, 0, 0], face: [-1, 0, 0] },
        { offset: [0, -1, 0], face: [0, 1, 0] }, { offset: [0, 1, 0], face: [0, -1, 0] },
        { offset: [0, 0, -1], face: [0, 0, 1] }, { offset: [0, 0, 1], face: [0, 0, -1] },
    ];
    const axisSupportOffsets = { x: [[-1, 0, 0], [1, 0, 0]], y: [[0, -1, 0], [0, 1, 0]],
        z: [[0, 0, -1], [0, 0, 1]] };
    const preferredAxisOffsets = axisSupportOffsets[cell.properties?.axis] ?? [];
    const facingSupport = {
        north: { offset: [0, 0, 1], face: [0, 0, -1] },
        south: { offset: [0, 0, -1], face: [0, 0, 1] },
        east: { offset: [-1, 0, 0], face: [1, 0, 0] },
        west: { offset: [1, 0, 0], face: [-1, 0, 0] },
    }[cell.properties?.facing];
    const preferredSupports = [
        ...preferredAxisOffsets.map((offset) => supports.find((support) => support.offset.every((value, index) => value === offset[index]))),
        ...(facingSupport ? [supports.find((support) => support.offset.every((value, index) => value === facingSupport.offset[index]))] : []),
    ].filter((support, index, entries) => support && entries.findIndex((candidate) =>
        candidate.offset.every((value, axis) => value === support.offset[axis])) === index);
    const orderedSupports = preferredSupports.length
        ? [...preferredSupports, ...supports.filter(({ offset }) => !preferredSupports.some((support) =>
            support.offset.every((value, axis) => value === offset[axis])))]
        : supports;
    const normalizedCellName = cell.name.replace(/^minecraft:/, '');
    const topHalfCell = cell.properties?.half === 'top' ||
        (/slab$/.test(normalizedCellName) && cell.properties?.type === 'top');
    const topHalfPlacement = topHalfCell && /(?:stairs|slab|trapdoor)$/.test(normalizedCellName);
    const topHalfStairOrSlabPlacement = topHalfPlacement && /(?:stairs|slab)$/.test(normalizedCellName);
    const topHalfSlabPlacement = topHalfStairOrSlabPlacement && /slab$/.test(normalizedCellName);
    const placementSupports = topHalfStairOrSlabPlacement
        ? orderedSupports.filter(({ face }) => face[1] === 0)
        : topHalfPlacement
        ? [...orderedSupports.filter(({ face }) => face[1] === -1),
            ...orderedSupports.filter(({ face }) => face[1] === 0),
            ...orderedSupports.filter(({ face }) => face[1] === 1)]
        : orderedSupports;
    const findSafeSupport = (supportsToCheck) => supportsToCheck.map(({ offset, face }) => ({
        offset, block: bot.blockAt(targetPosition.offset(...offset)), face: new Vec3Class(...face),
    })).find(({ offset, block }) => block && solidAccessSupport(bot,
        { x: position.x + offset[0], y: position.y + offset[1], z: position.z + offset[2] }, Vec3Class) &&
        !schematicAir.has(block.name));
    let support;
    if (cell.properties?.axis === 'y' && !temporary) {
        const belowPosition = { x: position.x, y: position.y - 1, z: position.z };
        const below = solidAccessSupport(bot, belowPosition, Vec3Class);
        const belowProperties = typeof below?.getProperties === 'function' ? below.getProperties() : below?.properties ?? {};
        if (below && belowProperties.axis === 'y') {
            support = { offset: [0, -1, 0], block: below, face: new Vec3Class(0, 1, 0) };
        }
    }
    if (cell.properties?.axis === 'y' && !temporary && !support &&
        !findSafeSupport(orderedSupports.filter(({ offset }) => offset[0] === 0 && offset[2] === 0)) &&
        typeof placeTemporaryBlock === 'function' && typeof removeAccessTemporaryBlock === 'function' && temporaryBlockLimit > 0) {
        const below = { x: position.x, y: position.y - 1, z: position.z };
        const bottom = { x: position.x, y: position.y - 2, z: position.z };
        const bounds = reviewedSpatialPolicy?.bounds;
        const inReviewedBounds = (candidate) => Boolean(bounds?.min && bounds?.maxExclusive &&
            candidate.x >= bounds.min.x && candidate.x < bounds.maxExclusive.x &&
            candidate.y >= bounds.min.y && candidate.y < bounds.maxExclusive.y &&
            candidate.z >= bounds.min.z && candidate.z < bounds.maxExclusive.z);
        const hasPlacementReference = (candidate, excluded = []) => supports.some(({ offset }) => {
            const referencePosition = { x: candidate.x + offset[0], y: candidate.y + offset[1], z: candidate.z + offset[2] };
            if (excluded.some((excludedPosition) => accessPositionKey(excludedPosition) === accessPositionKey(referencePosition))) return false;
            return Boolean(solidAccessSupport(bot, referencePosition, Vec3Class));
        });
        const belowHasReference = hasPlacementReference(below, [position]);
        const bottomHasReference = hasPlacementReference(bottom, [position, below]);
        const useStack = !belowHasReference && bottomHasReference;
        const supportPositions = useStack ? [bottom, below] : [below];
        const positionsAreSafe = supportPositions.every((candidate) => inReviewedBounds(candidate) &&
            safeAccessAirCell(bot, candidate, Vec3Class, reviewedSpatialPolicy));
        if (positionsAreSafe && (belowHasReference || useStack)) {
            const material = resolveTemporaryScaffoldItem(bot);
            if (material) {
                if (useStack) {
                    if (!inReviewedBounds(bottom) || !safeAccessAirCell(bot, bottom, Vec3Class, reviewedSpatialPolicy)) {
                        throw new Error(`temporary vertical support is no longer safe at ${bottom.x},${bottom.y},${bottom.z}`);
                    }
                    await placeTemporaryBlock({ position: bottom, expectedState: material });
                    validateLifecycle();
                    const confirmedBottom = solidAccessSupport(bot, bottom, Vec3Class);
                    if (!confirmedBottom || confirmedBottom.name !== material) {
                        throw new Error(`temporary vertical support was not confirmed at ${bottom.x},${bottom.y},${bottom.z}`);
                    }
                }
                if (!inReviewedBounds(below) || !safeAccessAirCell(bot, below, Vec3Class, reviewedSpatialPolicy)) {
                    throw new Error(`temporary vertical support is no longer safe at ${below.x},${below.y},${below.z}`);
                }
                await placeTemporaryBlock({ position: below, expectedState: material });
                validateLifecycle();
                const temporarySupport = solidAccessSupport(bot, below, Vec3Class);
                if (!temporarySupport || temporarySupport.name !== material) {
                    throw new Error(`temporary vertical support was not confirmed at ${below.x},${below.y},${below.z}`);
                }
                support = { offset: [0, -1, 0], block: temporarySupport, face: new Vec3Class(0, 1, 0),
                    temporarySupport: true, position: below, temporarySupportStack: useStack ? [bottom, below] : null };
            }
        }
    }
    if (topHalfStairOrSlabPlacement && !temporary && !support &&
        !findSafeSupport(placementSupports) &&
        typeof placeTemporaryBlock === 'function' && typeof removeAccessTemporaryBlock === 'function' && temporaryBlockLimit > 0) {
        const material = resolveTemporaryScaffoldItem(bot, 'dirt');
        const bounds = reviewedSpatialPolicy?.bounds;
        const withinReviewedBounds = (candidate) => Boolean(bounds?.min && bounds?.maxExclusive &&
            candidate.x >= bounds.min.x && candidate.x < bounds.maxExclusive.x &&
            candidate.y >= bounds.min.y && candidate.y < bounds.maxExclusive.y &&
            candidate.z >= bounds.min.z && candidate.z < bounds.maxExclusive.z);
        if (material) {
            for (const { offset, face } of placementSupports.filter(({ face: supportFace }) => supportFace[1] === 0)) {
                const sidePosition = { x: position.x + offset[0], y: position.y, z: position.z + offset[2] };
                if (!withinReviewedBounds(sidePosition) ||
                    !safeAccessAirCell(bot, sidePosition, Vec3Class, reviewedSpatialPolicy) ||
                    !hasGroundConnectedAdjacentSupport(bot, sidePosition, Vec3Class, reviewedSpatialPolicy)) continue;
                const validateSupport = () => {
                    if (!hasGroundConnectedAdjacentSupport(bot, sidePosition, Vec3Class, reviewedSpatialPolicy)) {
                        throw new Error(`ground-connected temporary stair support changed at ${accessPositionKey(sidePosition)}`);
                    }
                };
                await placeTemporaryBlock({ position: sidePosition, expectedState: material,
                    validateGroundSupport: validateSupport });
                validateLifecycle();
                const temporarySupport = solidAccessSupport(bot, sidePosition, Vec3Class);
                if (!temporarySupport || temporarySupport.name !== material) {
                    throw new Error(`temporary horizontal ${topHalfSlabPlacement ? 'slab' : 'stair'} support was not confirmed at ${accessPositionKey(sidePosition)}`);
                }
                support = { offset, block: temporarySupport, face: new Vec3Class(...face),
                    temporarySupport: true, position: sidePosition };
                break;
            }
        }
    }
    support ??= findSafeSupport(placementSupports);
    if (!support) {
        if (temporary || typeof placeTemporaryBlock !== 'function' || temporaryBlockLimit < 1) {
            throw new Error(`no solid adjacent placement reference at ${position.x},${position.y},${position.z}; provide a ground-connected anchor or explicitly select authorized cheat behavior`);
        }
        await ensureAccess?.({ bot, cell, position, validateLifecycle, purpose: 'placement-reference',
            reviewedSpatialPolicy, placeTemporaryBlock, temporaryBlockLimit });
        validateLifecycle();
        support = findSafeSupport(placementSupports);
        if (!support) {
            throw new Error(`no solid ground-connected placement anchor became available at ${position.x},${position.y},${position.z}; provide a ground-connected anchor or explicitly select authorized cheat behavior`);
        }
        if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
            await ensureAccess?.({ bot, cell, position, validateLifecycle, purpose: 'schematic-placement', reviewedSpatialPolicy });
            validateLifecycle();
        }
    }
    const reference = support;
    const facingYaw = schematicPlacementYaw(cell);
    const preparePlacement = async ({ refreshItem = false } = {}) => {
        if (refreshItem) await refreshPlacementItem();
        await bot.equip(item, 'hand');
        validateLifecycle();
        if (bot.interrupt_code) throw new Error('schematic placement interrupted while equipping');
        if (facingYaw !== undefined) {
            if (typeof bot.look !== 'function') throw new Error('cardinal schematic placement requires the bot look API');
            await bot.look(facingYaw, 0, true);
            await new Promise((resolve) => setTimeout(resolve, 50));
        } else {
            await bot.lookAt?.(targetPosition.offset(0.5, 0.5, 0.5), true);
        }
        validateLifecycle();
        if (bot.interrupt_code) throw new Error('schematic placement interrupted while aiming');
        const currentTarget = bot.blockAt(targetPosition);
        const currentSupport = bot.blockAt(targetPosition.offset(...reference.offset));
        if (!samePlacementState(target, currentTarget) || !schematicAir.has(currentTarget?.name)) {
            throw new Error(`refusing to place into a changed target at ${position.x},${position.y},${position.z}`);
        }
        if (!samePlacementState(reference.block, currentSupport) || !isSafeSupportReference(bot, currentSupport)) {
            throw new Error(`refusing to place against changed support at ${position.x},${position.y},${position.z}`);
        }
        validateLifecycle();
        if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
            throw new Error(`schematic placement target moved outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
        }
        validateGroundSupport?.();
        return { currentTarget, currentSupport };
    };
    const retreatToStandoff = async () => {
        if (typeof ensureAccess !== 'function') throw new Error('safe placement retreat is unavailable');
        validateLifecycle();
        const accepted = await ensureAccess({ bot, cell, position, validateLifecycle, purpose: 'scaffold-retreat',
            reviewedSpatialPolicy, forceMovement: true });
        validateLifecycle();
        if (accepted === false || schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH || bodyNearTarget()) {
            throw new Error(`safe placement retreat did not establish a standoff at ${position.x},${position.y},${position.z}`);
        }
    };
    const bodyOverlapsTarget = () => {
        const feet = bot.entity?.position;
        if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) return false;
        const halfWidth = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
        const bodyHeight = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
        return feet.x + halfWidth > position.x && feet.x - halfWidth < position.x + 1 &&
            feet.y + bodyHeight > position.y && feet.y < position.y + 1 &&
            feet.z + halfWidth > position.z && feet.z - halfWidth < position.z + 1;
    };
    const bodyNearTarget = () => {
        const feet = bot.entity?.position;
        if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) return false;
        const halfWidth = Number.isFinite(bot.entity.width) && bot.entity.width > 0 ? bot.entity.width / 2 : 0.3;
        const bodyHeight = Number.isFinite(bot.entity.height) && bot.entity.height > 0 ? bot.entity.height : 1.8;
        const gapX = Math.max(position.x - (feet.x + halfWidth), feet.x - halfWidth - (position.x + 1), 0);
        const gapY = Math.max(position.y - (feet.y + bodyHeight), feet.y - (position.y + 1), 0);
        const gapZ = Math.max(position.z - (feet.z + halfWidth), feet.z - halfWidth - (position.z + 1), 0);
        return gapX ** 2 + gapY ** 2 + gapZ ** 2 < (0.2 - 1e-6) ** 2;
    };
    const placementEvidence = (currentSupport) => {
        const feet = bot.entity?.position;
        const hasPosition = feet && [feet.x, feet.y, feet.z].every(Number.isFinite);
        const width = Number.isFinite(bot.entity?.width) && bot.entity.width > 0 ? bot.entity.width : null;
        const height = Number.isFinite(bot.entity?.height) && bot.entity.height > 0 ? bot.entity.height : null;
        const halfWidth = width === null ? 0.3 : width / 2;
        const bodyHeight = height === null ? 1.8 : height;
        const aabb = hasPosition ? {
            min: { x: feet.x - halfWidth, y: feet.y, z: feet.z - halfWidth },
            max: { x: feet.x + halfWidth, y: feet.y + bodyHeight, z: feet.z + halfWidth },
        } : null;
        const vector = (value) => value && [value.x, value.y, value.z].every(Number.isFinite)
            ? { x: value.x, y: value.y, z: value.z } : null;
        const cursorPos = vector(placementOptions.cursorPos);
        const delta = vector(placementOptions.delta);
        const face = vector(reference.face);
        return Object.freeze({
            support: Object.freeze({
                position: Object.freeze({ x: position.x + reference.offset[0],
                    y: position.y + reference.offset[1], z: position.z + reference.offset[2] }),
                name: typeof currentSupport?.name === 'string' ? currentSupport.name : null,
            }),
            face,
            yaw: Number.isFinite(facingYaw) ? facingYaw :
                Number.isFinite(bot.entity?.yaw) ? bot.entity.yaw : null,
            hitCursor: cursorPos || delta ? Object.freeze({ cursorPos, delta }) : null,
            bot: Object.freeze({
                position: hasPosition ? { x: feet.x, y: feet.y, z: feet.z } : null,
                width,
                height,
                aabb,
                overlapsTarget: hasPosition ? bodyOverlapsTarget() : null,
                creativeMode: bot.game?.gameMode === 'creative' || bot.player?.gamemode === 1,
                flying: bot.entity?.isFlying === true,
            }),
        });
    };
    // Mineflayer reads delta for the protocol cursor; an upper hit selects the vanilla top half.
    const placementOptions = topHalfPlacement && reference.face.y === 0
        ? { cursorPos: new Vec3Class(0.5, 0.85, 0.5), delta: new Vec3Class(0.5, 0.85, 0.5) }
        : {};
    let retried = false;
    let placement = null;
    try {
        let prepared = await preparePlacement();
        if (!bot.modes?.isOn?.('cheat') && (bodyOverlapsTarget() || bodyNearTarget())) {
            retried = true;
            await retreatToStandoff();
            prepared = await preparePlacement();
        }
        registerTemporaryConfirmation();
        let usedVanillaPlaceBlock = false;
        const placeOnce = async ({ currentSupport }) => {
            usedVanillaPlaceBlock = false;
            if (facingYaw !== undefined && typeof bot._genericPlace === 'function') {
                await bot._genericPlace(currentSupport, reference.face, { ...placementOptions, forceLook: 'ignore' });
            } else if (Object.keys(placementOptions).length > 0 && typeof bot._genericPlace === 'function') {
                await bot._genericPlace(currentSupport, reference.face, placementOptions);
            } else {
                usedVanillaPlaceBlock = true;
                await bot.placeBlock(currentSupport, reference.face);
            }
        };
        const isStillAirRefusal = (error) => {
            const message = String(error?.message ?? error);
            const prefix = 'Server refused to place ';
            const suffix = ` at ${targetPosition}: the block is still air`;
            return message.startsWith(prefix) && message.endsWith(suffix) &&
                /^[a-z0-9_]+$/.test(message.slice(prefix.length, -suffix.length));
        };
        try {
            await placeOnce(prepared);
            placement = placementEvidence(prepared.currentSupport);
        } catch (error) {
            const eventPrefix = `Event blockUpdate:${targetPosition} did not fire within timeout of `;
            const message = String(error?.message ?? error);
            if (usedVanillaPlaceBlock && isStillAirRefusal(error) && !bot.modes?.isOn?.('cheat')) {
                let retryError = error;
                let recovered = false;
                for (let retries = 0; retries < 2; retries++) {
                    validateLifecycle();
                    if (bot.interrupt_code) throw retryError;
                    const currentTarget = bot.blockAt(targetPosition);
                    const currentSupport = bot.blockAt(targetPosition.offset(...reference.offset));
                    if (!samePlacementState(target, currentTarget) || !schematicAir.has(currentTarget?.name) ||
                        !samePlacementState(reference.block, currentSupport) || !isSafeSupportReference(bot, currentSupport) ||
                        !findAvailablePlacementItem()) throw retryError;
                    validateGroundSupport?.();
                    if (temporary) pendingTemporaryConfirmations.delete(temporaryKey);
                    await retreatToStandoff();
                    await new Promise((resolve) => setImmediate(resolve));
                    prepared = await preparePlacement({ refreshItem: true });
                    registerTemporaryConfirmation();
                    try {
                        await placeOnce(prepared);
                        placement = placementEvidence(prepared.currentSupport);
                        recovered = true;
                        break;
                    } catch (nextError) {
                        retryError = nextError;
                        if (!usedVanillaPlaceBlock || !isStillAirRefusal(nextError) || retries === 1) {
                            throw nextError;
                        }
                    }
                }
                if (!recovered) throw retryError;
            } else {
                const unwrapped = message.startsWith(`Server did not answer the placement at ${targetPosition}: `)
                    ? message.slice(`Server did not answer the placement at ${targetPosition}: `.length) : message;
                const targetTimedOut = unwrapped.startsWith(eventPrefix) && /^\d+ms$/.test(unwrapped.slice(eventPrefix.length));
                if (temporary && targetTimedOut) {
                    const latePlacement = bot.blockAt(targetPosition);
                    if (latePlacement?.name?.replace(/^minecraft:/, '') === cell.name.replace(/^minecraft:/, '')) {
                        pendingTemporaryConfirmations.delete(temporaryKey);
                        onTemporaryPlaced?.({ position, expectedState: expectedStateName });
                        return;
                    }
                }
                if (bot.modes?.isOn?.('cheat') || retried || !targetTimedOut) throw error;
                if (temporary) pendingTemporaryConfirmations.delete(temporaryKey);
                retried = true;
                await retreatToStandoff();
                prepared = await preparePlacement();
                registerTemporaryConfirmation();
                await placeOnce(prepared);
                placement = placementEvidence(prepared.currentSupport);
            }
        }
    } catch (error) {
        if (temporary) pendingTemporaryConfirmations.delete(temporaryKey);
        throw error;
    }
    if (/^(?:.*_)?(?:trapdoor|fence_gate)$/.test(cell.name) &&
        (cell.properties?.open === true || cell.properties?.open === 'true')) {
        const actual = bot.blockAt(targetPosition);
        const isOpen = (value) => value === true || value === 'true';
        const actualIsOpen = actual && (isOpen(actual._properties?.open) || isOpen(actual.properties?.open) ||
            (typeof actual.getProperties === 'function' && isOpen(actual.getProperties()?.open)));
        if (actual && !actualIsOpen && typeof bot.activateBlock === 'function') {
            await bot.activateBlock(actual);
        }
    }
    if (onTemporaryPlaced) onTemporaryPlaced({ position, expectedState: expectedStateName });
    if (reference.temporarySupport) {
        validateLifecycle();
        if (typeof confirmAuthoredTarget !== 'function') {
            throw new Error(`authored target confirmation is unavailable before temporary support removal at ${position.x},${position.y},${position.z}`);
        }
        await confirmAuthoredTarget({ position: reference.position,
            supports: reference.temporarySupportStack ?? [reference.position] });
        validateLifecycle();
        const supportStack = reference.temporarySupportStack;
        if (supportStack) {
            for (const supportPosition of [...supportStack].reverse()) {
                const overlapsRemainingSupport = supportStack.some((candidate) =>
                    !scaffoldFlightPoseClear(bot, bot.entity?.position, candidate));
                if (overlapsRemainingSupport) {
                    if (typeof ensureAccess !== 'function') {
                        throw new Error(`safe scaffold retreat is unavailable before removing ${accessPositionKey(supportPosition)}`);
                    }
                    const accepted = await ensureAccess({ bot, position: supportPosition, validateLifecycle,
                        purpose: 'scaffold-retreat', reviewedSpatialPolicy });
                    validateLifecycle();
                    if (accepted === false || supportStack.some((candidate) =>
                        !scaffoldFlightPoseClear(bot, bot.entity?.position, candidate))) {
                        throw new Error(`safe scaffold retreat did not clear the bot from ${accessPositionKey(supportPosition)}`);
                    }
                }
                await removeAccessTemporaryBlock({ position: supportPosition, expectedState: reference.block.name,
                    supportedPosition: position });
                validateLifecycle();
            }
        } else {
            await removeAccessTemporaryBlock({ position: reference.position, expectedState: reference.block.name,
                supportedPosition: position });
        }
        validateLifecycle();
    }
    if (!temporary) return Object.freeze({ serverDeterminesState: true, placement,
        ...(reference.temporarySupport ? { targetSettled: true } : {}) });
}

function assertTemporaryRemovalUnprotected(bot, block, position) {
    const snapshot = captureSchematicBlockState(bot, block, position);
    if (snapshot.diggable === false || !isSchematicSupportSurface(snapshot)) {
        throw new Error(`refusing to remove a protected temporary block at ${position.x},${position.y},${position.z}`);
    }
}

export async function removeTemporarySchematicBlock({ bot, position, expectedState, Vec3Class,
    validateLifecycle = () => {}, validateBeforeDig, ensureAccess, reviewedSpatialPolicy }) {
    validateLifecycle();
    Vec3Class ??= Vec3;
    await ensureAccess?.({ bot, position, validateLifecycle, purpose: 'temporary-removal', reviewedSpatialPolicy });
    validateLifecycle();
    if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
        throw new Error(`temporary removal target is outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
    }
    const expectedName = typeof expectedState === 'string' ? expectedState.replace(/^minecraft:/, '') : null;
    const targetPosition = new Vec3Class(position.x, position.y, position.z);
    let target = bot.blockAt(targetPosition);
    if (!target || target.name?.replace(/^minecraft:/, '') !== expectedName) {
        throw new Error(`refusing to remove a changed temporary block at ${position.x},${position.y},${position.z}`);
    }
    if (!scaffoldFlightPoseClear(bot, bot.entity?.position, position)) {
        if (typeof ensureAccess !== 'function') {
            throw new Error(`safe scaffold retreat is unavailable before removing ${accessPositionKey(position)}`);
        }
        const accepted = await ensureAccess({ bot, position, validateLifecycle, purpose: 'scaffold-retreat',
            reviewedSpatialPolicy, forceMovement: true });
        validateLifecycle();
        if (accepted === false || !scaffoldFlightPoseClear(bot, bot.entity?.position, position)) {
            throw new Error(`safe scaffold retreat did not clear the bot from ${accessPositionKey(position)}`);
        }
        if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
            throw new Error(`temporary removal target moved outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
        }
        target = bot.blockAt(targetPosition);
        if (!target || target.name?.replace(/^minecraft:/, '') !== expectedName) {
            throw new Error(`refusing to remove a changed temporary block after retreat at ${position.x},${position.y},${position.z}`);
        }
    }
    validateLifecycle();
    if (bot.modes?.isOn?.('cheat')) {
        await validateBeforeDig?.();
        validateLifecycle();
        if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
            throw new Error(`temporary removal target moved outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
        }
        const finalTarget = bot.blockAt(targetPosition);
        if (!samePlacementState(target, finalTarget) || finalTarget?.name?.replace(/^minecraft:/, '') !== expectedName) {
            throw new Error(`temporary block changed immediately before removal at ${position.x},${position.y},${position.z}`);
        }
        assertTemporaryRemovalUnprotected(bot, finalTarget, position);
        bot.chat(`/setblock ${position.x} ${position.y} ${position.z} minecraft:air replace`);
        return;
    }
    if (target.diggable !== true || typeof bot.dig !== 'function') {
        throw new Error(`refusing to remove a non-diggable temporary block at ${position.x},${position.y},${position.z}`);
    }
    const current = bot.blockAt(targetPosition);
    if (!samePlacementState(target, current) || current?.name?.replace(/^minecraft:/, '') !== expectedName || current?.diggable !== true) {
        throw new Error(`temporary block changed before removal at ${position.x},${position.y},${position.z}`);
    }
    await validateBeforeDig?.();
    validateLifecycle();
    if (schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
        throw new Error(`temporary removal target moved outside the 4.5-block eye reach at ${position.x},${position.y},${position.z}`);
    }
    const finalTarget = bot.blockAt(targetPosition);
    if (!samePlacementState(current, finalTarget) || finalTarget?.name?.replace(/^minecraft:/, '') !== expectedName || finalTarget?.diggable !== true) {
        throw new Error(`temporary block changed immediately before removal at ${position.x},${position.y},${position.z}`);
    }
    assertTemporaryRemovalUnprotected(bot, finalTarget, position);
    await bot.dig(finalTarget, true);
}

async function settleSchematicCell({ bot }) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (bot.interrupt_code) return;
}

function consumePendingTemporaryConfirmation(pendingTemporaryConfirmations, oldBlock, newBlock) {
    const position = newBlock?.position ?? oldBlock?.position;
    if (!position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) return null;
    const key = `${position.x},${position.y},${position.z}`;
    const expected = pendingTemporaryConfirmations.get(key);
    if (!expected) return null;
    const expectedName = expected.replace(/^minecraft:/, '');
    const oldName = oldBlock?.name?.replace(/^minecraft:/, '');
    const newName = newBlock?.name?.replace(/^minecraft:/, '');
    if (!schematicAir.has(oldName) || newName !== expectedName) {
        if (newName !== expectedName) pendingTemporaryConfirmations.delete(key);
        return null;
    }
    pendingTemporaryConfirmations.delete(key);
    return { key, expected };
}

function minecraftYawForFacing(facing) {
    return { north: 0, east: -Math.PI / 2, south: Math.PI, west: Math.PI / 2 }[facing];
}

function schematicPlacementYaw(cell) {
    const facing = cell.properties?.facing;
    const yaw = minecraftYawForFacing(facing);
    if (yaw === undefined) return undefined;
    const towardPlayerFamily = /(?:_trapdoor|_glazed_terracotta|stairs|(?:furnace|smoker|observer|repeater|comparator))$/.test(cell.name);
    return towardPlayerFamily ? minecraftYawForFacing({ north: 'south', east: 'west', south: 'north', west: 'east' }[facing]) : yaw;
}

function normalizeOrientation(value) {
    const orientation = value === undefined || value === null ? 'north' : String(value).trim().toLowerCase();
    if (!['north', 'east', 'south', 'west'].includes(orientation)) {
        throw new TypeError('orientation must be north, east, south, or west');
    }
    return orientation;
}

function resolveTargetOrigin(bot, coordinates) {
    const provided = coordinates.map((coordinate) => coordinate !== undefined && coordinate !== null);
    if (provided.some(Boolean) && !provided.every(Boolean)) throw new TypeError('coordinates x, y, and z must be supplied together');
    const target = provided.every(Boolean) ? coordinates : [bot.entity?.position?.x, bot.entity?.position?.y, bot.entity?.position?.z];
    if (!target.every(Number.isFinite)) throw new TypeError('target coordinates must all be finite');
    return Object.freeze({ x: Math.floor(target[0]), y: Math.floor(target[1]), z: Math.floor(target[2]) });
}

function validatedResourceEvidence(error) {
    const evidence = error?.evidence;
    const shortfall = evidence?.resourceShortfall;
    const validPoint = (point) => point && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(point[axis]));
    if (evidence?.reason !== 'insufficient_resources' || !validPoint(evidence.baseOrigin) ||
        !validPoint(evidence.placementOrigin) || !Number.isSafeInteger(evidence.elevation) || evidence.elevation < 0 ||
        evidence.baseOrigin.x !== evidence.placementOrigin.x || evidence.baseOrigin.z !== evidence.placementOrigin.z ||
        evidence.baseOrigin.y + evidence.elevation !== evidence.placementOrigin.y ||
        !shortfall || !Number.isSafeInteger(shortfall.required) || !Number.isSafeInteger(shortfall.available) ||
        !Number.isSafeInteger(shortfall.missing) || shortfall.required <= shortfall.available ||
        shortfall.missing !== shortfall.required - shortfall.available ||
        typeof shortfall.diagnostic !== 'string' || !shortfall.diagnostic.trim()) return null;
    return { evidence, shortfall };
}

function formatMissingResourceDiagnostic(shortfall) {
    const diagnostic = shortfall.diagnostic.trim();
    const withMissing = diagnostic.replace(/(\b\d+\s+are available)\./,
        `$1; ${shortfall.missing} more are needed.`);
    return withMissing === diagnostic ? `${diagnostic} ${shortfall.missing} more are needed.` : withMissing;
}

function formatSchematicSearchEvidence(error) {
    const evidence = error?.evidence;
    if (!evidence || typeof evidence !== 'object') return '';
    const coordinate = (point) => point && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(point[axis]))
        ? `${point.x},${point.y},${point.z}` : null;
    const requested = coordinate(evidence.requestedOrigin);
    const placement = coordinate(evidence.placementOrigin);
    const lines = [];
    const resource = validatedResourceEvidence(error);
    if (resource) {
        const { shortfall } = resource;
        const base = coordinate(evidence.baseOrigin);
        const effective = coordinate(evidence.placementOrigin);
        lines.push(`Site geometry at ${effective} (base ${base}, elevation ${evidence.elevation}) is suitable: the anchor, elevation shaft, build volume, and required support checks are clear.`);
        lines.push(`Missing survival resources: ${formatMissingResourceDiagnostic(shortfall)}`);
    } else if (placement) lines.push(`Nearest evaluated candidate placement: ${placement}.`);
    else if (requested) lines.push(`Requested placement: ${requested}.`);
    if (!resource && evidence.reason === 'obstruction' && typeof evidence.blocker?.name === 'string') {
        const blockerPosition = coordinate(evidence.blocker.position);
        lines.push(`Blocker: ${evidence.blocker.name}${blockerPosition ? ` at ${blockerPosition}` : ''}.`);
        if (evidence.remedy?.clearing === 'could_help_with_consent') {
            lines.push('Clearing could address this obstruction only with explicit consent and complete revalidation; it does not guarantee the whole site will pass.');
        } else if (evidence.remedy?.clearing === 'cannot_help') {
            lines.push('Clearing cannot resolve this protected or non-allowlisted obstruction; a destructive mode is unavailable through this command.');
        } else {
            lines.push('A remedy is unproven; no destructive mode is available through this command.');
        }
    } else if (!resource && evidence.reason === 'missing_support' && Number.isSafeInteger(evidence.missingSupportCount)) {
        lines.push(`Completed support inspection found ${evidence.missingSupportCount} unsupported placement${evidence.missingSupportCount === 1 ? '' : 's'}; clearing or destructive removal cannot supply support.`);
    } else if (!resource && evidence.reason === 'bounds') {
        lines.push('No candidate could be evaluated within the verified dimension bounds.');
    } else if (!resource && evidence.reason === 'unavailable') {
        const observation = coordinate(evidence.observationPosition);
        if (observation || evidence.searchStopped !== true || placement) {
            lines.push(`Required world observations were unavailable${observation ? ` at ${observation}` : ''}; no blocker or support count is inferred.`);
        }
    }
    if (evidence.searchStopped === true) {
        const count = Number.isSafeInteger(evidence.evaluatedCandidates) ? evidence.evaluatedCandidates : 0;
        lines.push(`Search stopped before completion; evidence covers only ${count} fully evaluated candidate${count === 1 ? '' : 's'}.`);
    }
    return lines.length ? `\n${lines.join('\n')}` : '';
}

function describeSchematicFailure(error) {
    const messages = [error?.message, ...(Array.isArray(error?.errors) ? error.errors.map((nested) => nested?.message) : [])]
        .filter((message) => typeof message === 'string' && message.length > 0);
    return [...new Set(messages)].join('; ') || 'unknown schematic failure';
}

function readInventorySnapshot(agent) {
    const items = typeof agent.bot.inventory?.items === 'function' ? agent.bot.inventory.items() : null;
    if (items !== null && !Array.isArray(items)) throw new Error('connected bot inventory stack API returned an invalid snapshot');
    return items;
}

function renderSurvivalMaterialPreview(agent, build, preview, inventoryItems) {
    if (preview === undefined) {
        inventoryItems ??= readInventorySnapshot(agent);
        preview = previewSchematicMaterials(build.schematic, build.registry, inventoryItems);
    }
    const lines = [`Survival material preview for ${build.pack}/${build.name}@${build.version} (non-destructive; not a guarantee of obtainability or placement):`];
    if (preview.items.length === 0) lines.push('- No fully verified gatherable item requirements.');
    for (const item of preview.items) {
        const inventory = item.available === null ? 'available/shortfall unknown (inventory snapshot unavailable)' :
            `available ${item.available}, shortfall ${item.shortfall}`;
        lines.push(`- ${item.itemName} (registry item ${item.itemId}): required ${item.required}, ${inventory}`);
    }
    if (preview.unresolved.length > 0) {
        lines.push('Unresolved states (no quantity claimed):');
        for (const entry of preview.unresolved) lines.push(`- ${entry.state}: ${entry.reason}`);
    }
    return lines.join('\n');
}

async function prepareSchematicBuild(agent, pack, name, format, { placementOptions = {}, orientation: requestedOrientation,
    coordinates = [undefined, undefined, undefined], prefix, search = false, effectiveOrigin: requestedEffectiveOrigin } = {}) {
    if (!pack || Boolean(name) === Boolean(prefix)) throw new Error('A schematic build requires an exact pack and exactly one of name or numeric prefix.');
    const resolvedPlacement = resolveSchematicPlacementOptions(placementOptions, settings, { search: search === true });
    assertSchematicExecutableMode(resolvedPlacement.mode);
    const bot = agent.bot;
    const version = bot.version;
    const effectiveOrigin = requestedEffectiveOrigin && Object.freeze({ ...requestedEffectiveOrigin });
    const origin = effectiveOrigin ? Object.freeze({ ...effectiveOrigin,
        y: effectiveOrigin.y - resolvedPlacement.elevation }) : resolveTargetOrigin(bot, coordinates);
    const orientation = normalizeOrientation(requestedOrientation);
    const operations = orientation === 'east' ? ['rotate90'] : orientation === 'south' ? ['rotate180'] :
        orientation === 'west' ? ['rotate270'] : [];
    const { catalog, entry, registry, validated, sourceFingerprint } = await loadValidatedSchematic(agent, pack, name, format, version, prefix);
    const placementGrid = effectiveOrigin ? { ...validated, anchor: undefined, offset: [0, 0, 0] } : validated;
    const schematic = validatedToSchematic(placementGrid, registry, origin, operations);
    return { pack: entry.pack, name: entry.name, version, entry, registry, schematic, origin, orientation,
        resolvedPlacement, sourceFingerprint, catalogWarnings: catalog.warnings, readerWarnings: validated.warnings };
}

function validateContinuationSupport({ bot, cell }) {
    const offsets = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
    return offsets.some(([x, y, z]) => {
        const block = bot.blockAt(new Vec3(cell.position.x + x, cell.position.y + y, cell.position.z + z));
        return block?.boundingBox === 'block' && !schematicAir.has(block.name);
    });
}

async function findSchematicSite(agent, { pack, name, prefix, format, orientation, x, y, z, options,
    maxTier, search = false, radius, strategy, step, bisectDepth, minSpacing,
    gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift }) {
    const memory = siteMemory(agent);
    agent.bot.output ??= '';
    memory.invalidate('replacement-discovery');
    schematicSiteContexts.delete(agent);
    try {
        const base = await prepareSchematicBuild(agent, pack, name, format, {
            placementOptions: { elevation, lift, gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits },
            orientation, coordinates: [x, y, z], prefix,
        });
        const effectiveElevation = base.resolvedPlacement.elevation;
        const identity = Object.freeze({
            pack: base.pack,
            name: base.name,
            release: base.entry.version,
            format: base.entry.format,
            orientation: base.orientation,
            worldKey: `${schematicWorldIdentity(agent.bot)}:${agent.bot.game.dimension}`,
            sourceIdentity: base.sourceFingerprint,
            attemptIdentity: captureSchematicAttemptIdentity(agent.bot),
            sessionGeneration: getSessionGeneration(),
        });
        const attempt = memory.beginDiscovery(identity);
        const result = await findSchematicSites(agent.bot, base.schematic, {
            options, maxTier, search, horizontalSearch: search,
            radius, strategy, step, bisectDepth, minSpacing,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits,
            elevation: effectiveElevation,
            config: settings,
            attemptIdentity: identity.attemptIdentity,
            isInterrupted: () => agent.bot?.interrupt_code === true ||
                schematicWorldIdentity(agent.bot) !== identity.worldKey.split(':')[0] ||
                getSessionGeneration() !== identity.sessionGeneration,
            Vec3Class: Vec3,
        });
        if (result.cancelled || result.invalidated || !isSchematicAttemptIdentityCurrent(agent.bot, identity.attemptIdentity) ||
            getSessionGeneration() !== identity.sessionGeneration) {
            memory.invalidateForCancellation();
            throw new Error('Site discovery was cancelled or its world/session identity changed; find sites again.');
        }
        const publishedCandidates = result.candidates.map((candidate) => {
            const evaluatedOrigin = candidate.evaluation?.site?.plan?.origin ?? candidate.effectiveOrigin ?? candidate.origin;
            const candidateElevation = candidate.evaluation?.elevation ?? candidate.elevation ?? effectiveElevation;
            const exactOrigin = Object.freeze({ ...evaluatedOrigin });
            const candidateWithPlacement = { ...candidate,
                origin: exactOrigin,
                effectiveOrigin: exactOrigin,
                baseOrigin: Object.freeze({ ...exactOrigin, y: exactOrigin.y - candidateElevation }),
                elevation: candidateElevation };
            return candidate.recommendedMode === 'grading'
                ? { ...candidateWithPlacement, gradingOptions: {
                    gradingMaxCut: base.resolvedPlacement.gradingMaxCut,
                    gradingMaxFill: base.resolvedPlacement.gradingMaxFill,
                    gradingMaxReads: base.resolvedPlacement.gradingMaxReads,
                    gradingMaxEdits: base.resolvedPlacement.gradingMaxEdits,
                } } : candidateWithPlacement;
        });
        const published = memory.publishDiscovery(attempt, { ...result, candidates: publishedCandidates },
            { placementContext: { elevation: effectiveElevation } });
        if (!published) throw new Error('Site discovery could not be remembered; find sites again.');
        schematicSiteContexts.set(agent, { identity, pack: base.pack, name: base.name, release: base.entry.version,
            format: base.entry.format, orientation: base.orientation, elevation: effectiveElevation });
        const lines = [`Schematic sites for ${base.pack}/${base.name}@${base.entry.version} (${base.orientation}):`];
        if (!published.candidates.length) {
            const selected = result.closestRejection;
            const resource = selected ? validatedResourceEvidence({ evidence: selected }) : null;
            if (resource) {
                const coordinate = (point) => `${point.x}, ${point.y}, ${point.z}`;
                lines.push(`Suitable site geometry found at ${coordinate(selected.placementOrigin)} (base ${coordinate(selected.baseOrigin)}; elevation ${selected.elevation}); anchor and build volume are clear.`);
                lines.push(`Missing survival resources: ${formatMissingResourceDiagnostic(resource.shortfall)}`);
            } else {
                lines.push('- No complete safe site was found.');
            }
            if (selected && !resource) {
                const rejection = result.closestRejection;
                const effective = rejection.effectiveOrigin;
                const baseOrigin = rejection.baseOrigin;
                const validPoint = (point) => point && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(point[axis]));
                const placement = validPoint(effective) ? `${effective.x}, ${effective.y}, ${effective.z}` : 'unknown placement';
                const baseContext = validPoint(baseOrigin) && Number.isSafeInteger(rejection.elevation)
                    ? ` (base ${baseOrigin.x}, ${baseOrigin.y}, ${baseOrigin.z}; elevation ${rejection.elevation})` : '';
                const location = `${placement}${baseContext}`;
                const reason = rejection.diagnostic ?? `rejected for ${rejection.reason.replaceAll('_', ' ')}`;
                let guidance = 'Try a different location or adjust elevation.';
                if (rejection.reason === 'missing_support' || /solid ground anchor/i.test(rejection.diagnostic ?? '')) guidance = 'Choose a location with a safe solid ground anchor, or adjust location/elevation.';
                else if (rejection.reason === 'obstruction') guidance = 'Choose another location or request an appropriate preparation policy; destructive work still requires separate consent.';
                else if (rejection.reason === 'bounds') guidance = 'Choose a location within the verified dimension height or reduce elevation.';
                lines.push(`- Closest complete rejection (${rejection.mode}) at ${location}: ${reason}`);
                lines.push(`  ${guidance}`);
                if (result.truncation) lines.push('  This is the closest complete rejection evaluated so far, not a global closest result because discovery was incomplete.');
            } else if (!selected) {
                const limit = result.truncation ? ` before the ${result.truncation.reason} limit` : '';
                lines.push(`- No complete rejection diagnostic is available${limit}.`);
            }
        }
        for (const candidate of published.candidates) {
            lines.push(`- Option ${candidate.index}: ${candidate.origin.x}, ${candidate.origin.y}, ${candidate.origin.z}; ${candidate.recommendedMode}; ${candidate.summary}`);
            if (candidate.recommendedMode === 'destructive') lines.push('  Demolition requires separate explicit confirmation; this result grants no consent.');
        }
        if (result.status === 'fewer_than_requested') lines.push(`Only ${published.candidates.length} of ${result.requested} requested complete sites were found.`);
        if (result.truncation) lines.push(`Discovery stopped at its ${result.truncation.reason} limit: ${result.truncation.message}`);
        if (published.candidates.length) {
            lines.push('Choose a current site with “build option N”; remembered sites are revalidated before any build.');
        }
        const message = lines.join('\n');
        skills.log(agent.bot, message);
        return message;
    } catch (error) {
        memory.invalidate('discovery-failed');
        schematicSiteContexts.delete(agent);
        const message = `Schematic site discovery failed: ${error.message}`;
        skills.log(agent.bot, message);
        return message;
    }
}

async function buildSchematic(agent, { pack, name, prefix, format, mode, orientation, x, y, z,
    radius, threshold, strategy, step, selection, bisectDepth, search, option,
    gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift }) {
    const build = { cancelled: false };
    schematicBuilds.set(agent, build);
    let operationBot;
    let restoreUnstuck = false;
    let rememberedSelection = null;
    let stopWatchingTemporaryBlocks = null;
    let creativeItemAllocator = null;
    const temporaryOwnership = new Map();
    const pendingTemporaryConfirmations = new Map();
    agent.bot.output ??= '';
    try {
        const memory = siteMemory(agent);
        if (option !== undefined && schematicRecoveries.has(agent)) discardSchematicRecovery(agent, 'replacement-build');
        if (option !== undefined) {
            if (pack !== undefined || name !== undefined || prefix !== undefined || format !== undefined || mode !== undefined ||
                orientation !== undefined || x !== undefined || y !== undefined || z !== undefined || radius !== undefined ||
                threshold !== undefined || strategy !== undefined || step !== undefined || selection !== undefined ||
                bisectDepth !== undefined || search === true || gradingMaxCut !== undefined || gradingMaxFill !== undefined ||
                gradingMaxReads !== undefined || gradingMaxEdits !== undefined || elevation !== undefined || lift !== undefined) {
                throw new Error('A remembered option cannot be combined with selector, coordinate, orientation, policy, or search overrides.');
            }
            const context = schematicSiteContexts.get(agent);
            const bot = agent.bot;
            if (!context || context.identity.sessionGeneration !== getSessionGeneration() ||
                context.identity.worldKey !== `${schematicWorldIdentity(bot)}:${bot?.game?.dimension}` ||
                !isSchematicAttemptIdentityCurrent(bot, context.identity.attemptIdentity)) {
                memory.invalidateForWorldChange();
                schematicSiteContexts.delete(agent);
                throw new Error('Remembered site options are stale; find sites again.');
            }
            const latest = await loadValidatedSchematic(agent, context.pack, context.name, context.format,
                bot.version, undefined);
            if (latest.sourceFingerprint !== context.identity.sourceIdentity || latest.entry.version !== context.release) {
                memory.invalidateForSourceReload();
                schematicSiteContexts.delete(agent);
                throw new Error('Remembered schematic source changed; find sites again.');
            }
            const validateSnapshot = (_candidate, snapshot, identity) => {
                if (!isSchematicAttemptIdentityCurrent(bot, identity.attemptIdentity) ||
                    identity.sessionGeneration !== getSessionGeneration() ||
                    identity.worldKey !== `${schematicWorldIdentity(bot)}:${bot?.game?.dimension}` ||
                    !Array.isArray(snapshot?.snapshots) || snapshot.snapshots.length === 0) return false;
                try {
                    return snapshot.snapshots.every((expected) => {
                        const position = expected.position;
                        const current = bot.blockAt(new Vec3(position.x, position.y, position.z));
                        const actual = captureSchematicBlockState(bot, current, position);
                        return JSON.stringify(actual) === JSON.stringify(expected);
                    });
                } catch { return false; }
            };
            const selected = memory.selectOption(option, context.identity, { validateSnapshot });
            rememberedSelection = selected;
            const candidate = selected.candidate;
            const candidateElevation = candidate.elevation ?? context.elevation ?? 0;
            const prepared = await prepareSchematicBuild(agent, context.pack, context.name, context.format, {
                orientation: context.orientation,
                effectiveOrigin: candidate.effectiveOrigin,
                placementOptions: { mode: candidate.recommendedMode, elevation: candidateElevation,
                    gradingMaxCut: candidate.gradingMaxCut, gradingMaxFill: candidate.gradingMaxFill,
                    gradingMaxReads: candidate.gradingMaxReads, gradingMaxEdits: candidate.gradingMaxEdits },
            });
            if (build.cancelled || schematicBuilds.get(agent) !== build || !memory.isSelectionCurrent(selected) ||
                !isSchematicAttemptIdentityCurrent(bot, selected.guard.attemptIdentity) ||
                selected.guard.sessionGeneration !== getSessionGeneration() ||
                selected.guard.worldKey !== `${schematicWorldIdentity(bot)}:${bot?.game?.dimension}`) {
                throw new Error('Remembered site selection was cancelled or its world/session identity changed; find sites again.');
            }
            const consumed = memory.consumeSelection(selected);
            schematicSiteContexts.delete(agent);
            Object.assign(build, prepared, { rememberedSite: consumed.candidate, rememberedGuard: consumed.guard });
        } else {
            memory.invalidateForBuild();
            schematicSiteContexts.delete(agent);
            const recovery = schematicRecoveries.get(agent);
            const coordinates = recovery && x === undefined && y === undefined && z === undefined
                ? [recovery.requestOrigin.x, recovery.requestOrigin.y, recovery.requestOrigin.z] : [x, y, z];
            const prepared = await prepareSchematicBuild(agent, pack, name, format, {
                placementOptions: { mode, radius, threshold, strategy, step, selection, bisectDepth,
                    gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift },
                orientation, coordinates, prefix,
            });
            if (build.cancelled || schematicBuilds.get(agent) !== build) {
                throw new Error('Schematic build was cancelled or replaced during preparation.');
            }
            Object.assign(build, prepared);
        }
        for (const warning of [...build.catalogWarnings, ...build.readerWarnings]) {
            skills.log(agent.bot, `Warning [${warning.code}]: ${warning.message}`);
        }
        const operation = operationMemory(agent);
        build.requestSource = agent._schematicCommandSource;
        const sourceIdentity = Object.freeze({ path: build.entry.path, format: build.entry.format,
            version: build.entry.version, fingerprint: build.sourceFingerprint });
        const retained = schematicRecoveries.get(agent);
        if (retained) {
            const recoveryState = describeSchematicRecovery(retained.recovery);
            const matches = retained.requestSource === build.requestSource && retained.pack === build.pack &&
                retained.name === build.name && retained.release === build.entry.version && retained.format === build.entry.format &&
                retained.fingerprint === build.sourceFingerprint && samePoint(retained.requestOrigin, build.origin) &&
                retained.world === agent.bot?.world && retained.client === agent.bot?._client &&
                retained.entity === agent.bot?.entity && retained.dimension === agent.bot?.game?.dimension &&
                retained.version === agent.bot?.version && retained.orientation === build.orientation &&
                retained.mode === build.resolvedPlacement.mode &&
                retained.search === (search === true) &&
                retained.placementOptions === JSON.stringify(build.resolvedPlacement) &&
                recoveryState?.eligible === true && recoveryState.invalidated === false &&
                recoveryState.sourceIdentity === retained.sourceIdentity && samePoint(recoveryState.origin, retained.origin) &&
                recoveryState.world === retained.world && recoveryState.dimension === retained.dimension;
            if (!matches) {
                discardSchematicRecovery(agent, 'replacement');
                throw new Error('Interrupted build ownership, source, origin, dimension, or options changed; recovery was invalidated. Start a fresh build.');
            }
            build.sourceIdentity = retained.sourceIdentity;
            build.recovery = retained.recovery;
        } else {
            build.sourceIdentity = sourceIdentity;
            build.recovery = null;
        }
        schematicBuilds.set(agent, build);
        const bot = agent.bot;
        operationBot = bot;
        creativeItemAllocator = createSchematicCreativeItemAllocator(bot);
        if (bot.modes?.isOn?.('unstuck') === true) {
            bot.modes.setOn('unstuck', false);
            restoreUnstuck = true;
        }
        if (bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function') {
            const material = resolveTemporaryScaffoldItem(bot);
            const itemName = material && resolveSchematicPlacementItemName(material, bot.registry);
            if (itemName && !bot.inventory?.findInventoryItem?.(itemName)) {
                await creativeItemAllocator.ensureCreativeItem(itemName, true);
            }
        }
        const reachAccess = createSchematicReachAccessAdapter({ bot, Vec3Class: Vec3 });
        const ensureAccess = (access) => reachAccess({ ...access, validateLifecycle: () => {
            access.validateLifecycle?.();
            if (schematicBuilds.get(agent) !== build || agent.bot !== bot || bot.interrupt_code) {
                throw new Error('schematic build lifecycle changed during physical access');
            }
        } });
        if (typeof bot.on === 'function' && typeof bot.removeListener === 'function') {
            const onBlockUpdate = (oldBlock, newBlock) => {
                if (!newBlock?.name || newBlock.name === 'unknown') return;
                const position = newBlock?.position ?? oldBlock?.position;
                if (position && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) {
                    const key = `${position.x},${position.y},${position.z}`;
                    const pendingExpected = pendingTemporaryConfirmations.get(key);
                    const confirmation = consumePendingTemporaryConfirmation(pendingTemporaryConfirmations, oldBlock, newBlock);
                    const newName = newBlock?.name?.replace(/^minecraft:/, '');
                    const expected = confirmation?.expected ?? pendingExpected;
                    const owned = temporaryOwnership.get(key);
                    const matchesMaterial = (state) => typeof state === 'string' &&
                        state.replace(/^minecraft:/, '') === newName;
                    if (matchesMaterial(expected)) temporaryOwnership.set(key, expected);
                    else if (owned !== undefined && !matchesMaterial(owned)) temporaryOwnership.delete(key);
                }
            };
            bot.on('blockUpdate', onBlockUpdate);
            stopWatchingTemporaryBlocks = () => bot.removeListener('blockUpdate', onBlockUpdate);
        }
        const requestSource = build.requestSource;
        const result = await executeSchematic(bot, build.schematic, {
            placementOptions: { mode: build.resolvedPlacement.mode, radius: build.resolvedPlacement.radius,
                threshold: build.resolvedPlacement.threshold, strategy: build.resolvedPlacement.strategy,
                step: build.resolvedPlacement.step, selection: build.resolvedPlacement.selection,
                bisectDepth: build.resolvedPlacement.bisectDepth, elevation: build.resolvedPlacement.elevation },
            planOptions: { search: search === true, horizontalSearch: search === true,
                inventoryItems: readInventorySnapshot(agent) },
            operationMemory: operation,
            operationRecord: { schemaVersion: 1, pack: build.pack, name: build.name, release: build.entry.version,
                format: build.entry.format, origin: build.origin, orientation: build.orientation, mode: build.resolvedPlacement.mode,
                owner: typeof requestSource === 'string' && requestSource ? requestSource : 'unavailable',
                worldIdentity: schematicWorldIdentity(bot) ?? 'unavailable',
                dimension: typeof bot.game?.dimension === 'string' ? bot.game.dimension : 'unavailable',
                contentFingerprint: build.sourceFingerprint },
            sourceIdentity: build.sourceIdentity,
            recovery: build.recovery,
            ...(build.rememberedGuard ? {
                rememberedGuard: build.rememberedGuard,
                isRememberedGuardCurrent: () => !build.cancelled && schematicBuilds.get(agent) === build &&
                    memory.isSelectionCurrent(rememberedSelection) &&
                    isSchematicAttemptIdentityCurrent(agent.bot, build.rememberedGuard.attemptIdentity) &&
                    build.rememberedGuard.sessionGeneration === getSessionGeneration() &&
                    build.rememberedGuard.worldKey === `${schematicWorldIdentity(agent.bot)}:${agent.bot?.game?.dimension}`,
            } : {}),
            isTemporaryInterruption: ({ bot: interruptedBot }) => eligibleSchematicInterruption(interruptedBot),
            onOperationStarted: ({ identity }) => schematicOperationIdentities.set(agent, identity),
            Vec3Class: Vec3,
            placeCell: async (options) => {
                const result = await placeSchematicCell({ ...options, ensureAccess,
                    pendingTemporaryConfirmations,
                    ensureCreativeScaffoldItem: (materialName, temporary) =>
                        creativeItemAllocator.ensureCreativeItem(materialName, temporary),
                    onTemporaryPlaced: options.temporary
                        ? ({ position, expectedState }) => temporaryOwnership.set(`${position.x},${position.y},${position.z}`, expectedState)
                        : undefined,
                });
                if (bot.game?.gameMode === 'creative') await new Promise((resolve) => setTimeout(resolve, 10));
                return result;
            },
            settle: settleSchematicCell,
            removeTemporaryBlock: (options) => removeTemporarySchematicBlock({ ...options, ensureAccess }),
            ensureAccess,
            verifyTemporaryOwnership: (context) => verifyTemporaryOwnership(temporaryOwnership, context),
            requestClearConsent: ({ identity }) => agent.requestSchematicClearConsent?.({
                source: build.requestSource,
                isCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true &&
                    agent.bot?.world === identity.world && agent.bot?.game?.dimension === identity.dimension &&
                    agent.bot?._client === identity.client && agent.bot?.entity === identity.entity &&
                    agent.bot?.version === identity.version && agent.bot?.registry === identity.registry,
            }) ?? false,
            isClearSiteCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true,
            requestDestructiveConsent: ({ occupied, origin, identity }) => agent.requestSchematicConsent?.({
                source: build.requestSource,
                isCurrent: () => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true &&
                    isSchematicAttemptIdentityCurrent(agent.bot, identity),
                message: `This build would demolish ${occupied} occupied blocks in the ${build.schematic.size.x}x${build.schematic.size.y}x${build.schematic.size.z} footprint at ${origin.x},${origin.y},${origin.z}. Approve this build only? Reply yes or no within 30 seconds.`,
            }) ?? false,
            isDestructiveConsentCurrent: ({ identity }) => schematicBuilds.get(agent) === build && agent.bot?.interrupt_code !== true &&
                isSchematicAttemptIdentityCurrent(agent.bot, identity),
            validateDigTool: ({ bot, block }) => typeof bot.dig === 'function' && block?.diggable === true &&
                (typeof bot.canDigBlock !== 'function' || bot.canDigBlock(block) === true),
            validateContinuationSupport,
            digObstruction: async ({ bot, block, position, validateLifecycle, reviewedSpatialPolicy }) => {
                if (bot.interrupt_code || !block?.diggable || typeof bot.dig !== 'function') {
                    throw new Error('validated schematic obstruction is no longer safely diggable');
                }
                await ensureAccess({ bot, position, validateLifecycle, purpose: 'reviewed-obstruction-dig', reviewedSpatialPolicy });
                validateLifecycle?.();
                const current = bot.blockAt(new Vec3(position.x, position.y, position.z));
                if (!samePlacementState(block, current) || current?.diggable !== true ||
                    schematicReachDistance(bot, position) > SCHEMATIC_EDIT_REACH) {
                    throw new Error(`reviewed obstruction changed or moved outside reach before digging at ${position.x},${position.y},${position.z}`);
                }
                await bot.dig(current, true);
            },
            cleanup: ({ bot }) => {
                bot.stopDigging?.();
                if (typeof bot.pathfinder?.setGoal === 'function') bot.pathfinder.setGoal(null);
                else bot.pathfinder?.stop?.();
            },
        });
        if (result.status === 'interrupted' && result.recovery) {
            const recoveryState = describeSchematicRecovery(result.recovery);
            schematicRecoveries.set(agent, { recovery: result.recovery, sourceIdentity: build.sourceIdentity,
                requestSource: build.requestSource, pack: build.pack, name: build.name, release: build.entry.version,
                format: build.entry.format, fingerprint: build.sourceFingerprint, requestOrigin: build.origin,
                origin: recoveryState?.origin ?? result.origin,
                search: search === true,
                bot, world: bot.world, client: bot._client, entity: bot.entity, dimension: bot.game?.dimension,
                version: bot.version, orientation: build.orientation, mode: build.resolvedPlacement.mode,
                placementOptions: JSON.stringify(build.resolvedPlacement) });
            const progress = describeSchematicRecovery(result.recovery)?.completedWork.length ?? result.completedWork.length;
            const message = `Schematic build paused after ${progress} confirmed cells due to an eligible temporary safety interruption. ` +
                'Repeat the same build request from the same player to continue at the remembered site after fresh validation.';
            skills.log(agent.bot, message);
            return message;
        }
        if (result.status === 'completed') schematicRecoveries.delete(agent);
        if (result.status === 'completed') {
            skills.log(agent.bot, `Schematic ${build.pack}/${build.name}@${build.version} completed (${result.completedWork.length} confirmed cells) at ${result.origin.x},${result.origin.y},${result.origin.z} (${build.orientation}, ${result.mode}).`);
        }
    } catch (error) {
        if (rememberedSelection && !build.rememberedGuard) {
            siteMemory(agent).invalidate('selection-preparation-failed');
            schematicSiteContexts.delete(agent);
        }
        if (schematicRecoveries.has(agent)) discardSchematicRecovery(agent, 'failed');
        const message = validatedResourceEvidence(error)
            ? `Schematic build blocked by missing survival resources.${formatSchematicSearchEvidence(error)}`
            : `Schematic build failed: ${describeSchematicFailure(error)}${formatSchematicSearchEvidence(error)}`;
        skills.log(agent.bot, message);
        return message;
    } finally {
        try {
            stopWatchingTemporaryBlocks?.();
        } finally {
            temporaryOwnership.clear();
            try {
                await creativeItemAllocator?.cleanup();
            } finally {
                try {
                    if (restoreUnstuck) operationBot?.modes?.setOn('unstuck', true);
                } finally {
                    if (schematicBuilds.get(agent) === build) schematicBuilds.delete(agent);
                }
            }
        }
    }
}

async function continueSchematic(agent) {
    let stopWatchingTemporaryBlocks = null;
    let operationOwnedTemporary = null;
    let operationBot;
    let restoreUnstuck = false;
    let creativeItemAllocator = null;
    const pendingTemporaryConfirmations = new Map();
    const memory = operationMemory(agent);
    const continuation = { memory, identity: null, cancelled: false, reason: null };
    schematicContinuations.set(agent, continuation);
    try {
        const source = agent._schematicCommandSource;
        if (typeof source !== 'string' || !source || source === agent.name || serverProxy.isOtherAgent(source)) {
            throw new Error('Schematic continuation requires an explicit player-issued request.');
        }
        const bot = agent.bot;
        operationBot = bot;
        creativeItemAllocator = createSchematicCreativeItemAllocator(bot);
        if (bot.modes?.isOn?.('unstuck') === true) {
            bot.modes.setOn('unstuck', false);
            restoreUnstuck = true;
        }
        const reachAccess = createSchematicReachAccessAdapter({ bot, Vec3Class: Vec3 });
        operationOwnedTemporary = new Set();
        const pendingTemporaryConfirmations = new Map();
        const temporaryPositionKey = ({ x, y, z }) => `${x},${y},${z}`;
        if (typeof bot.on === 'function' && typeof bot.removeListener === 'function') {
            const onBlockUpdate = (oldBlock, newBlock) => {
                const position = newBlock?.position ?? oldBlock?.position;
                if (position && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) {
                    const key = temporaryPositionKey(position);
                    const confirmation = consumePendingTemporaryConfirmation(pendingTemporaryConfirmations, oldBlock, newBlock);
                    if (confirmation) operationOwnedTemporary.add(confirmation.key);
                    else operationOwnedTemporary.delete(key);
                }
            };
            bot.on('blockUpdate', onBlockUpdate);
            stopWatchingTemporaryBlocks = () => bot.removeListener('blockUpdate', onBlockUpdate);
        }
        let selectedRecord = null;
        let contextValidated = false;
        const currentContext = () => continuationContextMatches(agent, source, selectedRecord);
        const result = await continueRememberedSchematic({
            bot: agent.bot, memory, explicitRequest: true, config: settings,
            onSelection: ({ record, identity }) => {
                selectedRecord = record;
                continuation.identity = identity;
                if (identity && memory.isCurrent(identity) && continuationContextMatches(agent, source, record)) {
                    schematicOperationIdentities.set(agent, identity);
                }
            },
            onExecutionClaim: ({ identity }) => {
                continuation.identity = identity;
                schematicOperationIdentities.set(agent, identity);
            },
            loadSchematic: async (record, options) => {
                if (!continuationContextMatches(agent, source, record)) {
                    throw new Error('remembered operation owner, world, or dimension no longer matches');
                }
                const loaded = await loadContinuationSchematic(record, options);
                contextValidated = true;
                return loaded;
            },
            isInterrupted: () => continuation.cancelled || agent.bot?.interrupt_code === true ||
                (continuation.identity !== null && !memory.isCurrent(continuation.identity)) ||
                (contextValidated && !currentContext()),
            requestConfirmation: async ({ record, firstMissingIndex, cellCount }) => {
                if (!continuationContextMatches(agent, source, record)) return false;
                const accepted = await (agent.requestSchematicContinuationConsent?.({
                    source, record, firstMissingIndex, cellCount, isCurrent: currentContext,
                }) ?? false);
                if (accepted !== true || !currentContext()) return false;
                const reloaded = await loadContinuationSchematic(record, { bot: agent.bot });
                return currentContext() && reloaded.sourceIdentity.fingerprint === record.contentFingerprint;
            },
            Vec3Class: Vec3,
            placeCell: async (options) => {
                const result = await placeSchematicCell({ ...options, ensureCreativeScaffoldItem: (materialName) =>
                    creativeItemAllocator.ensureCreativeItem(materialName), pendingTemporaryConfirmations,
                    ensureAccess: (access) => reachAccess({ ...access,
                    validateLifecycle: () => { access.validateLifecycle?.(); if (!currentContext() || agent.bot !== bot) {
                        throw new Error('schematic continuation lifecycle changed during physical access');
                    } } }) });
                if (options.temporary === true) operationOwnedTemporary.add(temporaryPositionKey(options.position ?? options.cell.position));
                if (bot.game?.gameMode === 'creative') await new Promise((resolve) => setTimeout(resolve, 10));
                return result;
            },
            removeTemporaryBlock: (options) => removeTemporarySchematicBlock({ ...options, ensureAccess: (access) =>
                reachAccess({ ...access, validateLifecycle: () => { access.validateLifecycle?.();
                    if (!currentContext() || agent.bot !== bot) throw new Error('schematic continuation lifecycle changed during cleanup access');
                } }) }),
            ensureAccess: (access) => reachAccess({ ...access, validateLifecycle: () => {
                access.validateLifecycle?.();
                if (!currentContext() || agent.bot !== bot) throw new Error('schematic continuation lifecycle changed during physical access');
            } }),
            // Only blocks confirmed by this continuation have process-local ownership proof.
            verifyTemporaryOwnership: ({ entry, recovery }) => recovery !== true &&
                operationOwnedTemporary.has(temporaryPositionKey(entry.position)),
            validateRecoveryContext: (record) => continuationContextMatches(agent, source, record),
            validateContinuationSupport,
            settle: settleSchematicCell,
            cleanup: ({ bot }) => bot.stopDigging?.(),
        });
        const message = result.status === 'refused' ? `Schematic continuation refused by ${result.policy} policy.` :
            result.status === 'unavailable' ? 'Schematic continuation is unavailable because no valid latest operation is remembered.' :
                result.status === 'declined' ? 'Schematic continuation was declined; no blocks were placed.' :
                    result.status === 'already-complete' ? 'The remembered schematic is already complete; no blocks were placed.' :
                        `Schematic continuation completed from the remembered selected site (first missing cell ${result.firstMissingIndex ?? 'none'}).`;
        skills.log(agent.bot, message);
        return message;
    } catch (error) {
        const message = `Schematic continuation failed: ${describeSchematicFailure(error)}`;
        skills.log(agent.bot, message);
        return message;
    } finally {
        try {
            stopWatchingTemporaryBlocks?.();
        } finally {
            operationOwnedTemporary?.clear();
            try {
                await creativeItemAllocator?.cleanup();
            } finally {
                try {
                    if (restoreUnstuck) operationBot?.modes?.setOn('unstuck', true);
                } finally {
                    if (schematicContinuations.get(agent) === continuation) schematicContinuations.delete(agent);
                }
            }
        }
    }
}

export const actionsList = [
    {
        name: '!newAction',
        description: 'Perform new and unknown custom behaviors that are not available as a command.', 
        params: {
            'prompt': { type: 'string', description: 'A short, simple description for the desired action. ' }
        },
        perform: async function(agent, prompt) {
            // just ignore prompt - it is now in context in chat history
            if (!settings.allow_insecure_coding) { 
                agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
                return "newAction not allowed! Code writing is disabled in settings. Notify the user.";
            }
            let result = "";
            const actionFn = async () => {
                try {
                    result = await agent.coder.generateCode(agent.history);
                } catch (e) {
                    result = 'Error generating code: ' + e.toString();
                }
            };
            await agent.actions.runAction('action:newAction', actionFn, {timeout: settings.code_timeout_mins});
            return result;
        }
    },
    {
        name: '!stop',
        description: 'Force stop all actions and commands that are currently executing.',
        perform: async function (agent) {
            await agent.actions.stop();
            agent.clearBotLogs();
            agent.actions.cancelResume();
            agent.bot.emit('idle');
            let msg = 'Agent stopped.';
            if (agent.self_prompter.isActive())
                msg += ' Self-prompting still active.';
            return msg;
        }
    },
    {
        name: '!stfu',
        operatorOnly: true,
        description: 'Stop all chatting and self prompting, but continue current action.',
        perform: function (agent) {
            return promiseFromSync(() => {
                agent.openChat('Shutting up.');
                agent.shutUp();
                return;
            });
        }
    },
    {
        name: '!restart',
        operatorOnly: true,
        description: 'Restart the agent process.',
        perform: function (agent) {
            return promiseFromSync(() => {
                agent.cleanKill();
            });
        }
    },
    {
        name: '!clearChat',
        operatorOnly: true,
        description: 'Clear the chat history.',
        perform: function (agent) {
            return promiseFromSync(() => {
                agent.history.clear();
                return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
            });
        }
    },
    {
        name: '!goTo',
        description: 'Go to a target: a player, the nearest entity or block of a type, one entity by its id, or the block at a position.',
        params: {
            'target': DESTINATION,
            'closeness': {type: 'float', description: 'How close to get to it.', domain: [0, Infinity], optional: true, default: 3},
            'search_range': { type: 'float', description: 'How far to look for the nearest entity or block of a type.', domain: [10, 512, '[]'], optional: true, default: 64 }
        },
        perform: runAsAction(async (agent, target, closeness, range) => {
            const bot = agent.bot;
            if (target.player) return await skills.goToPlayer(bot, target.player, closeness);
            if (target.block_type) return await skills.goToNearestBlock(bot, target.block_type, closeness, range);
            if (target.entity_type) return await skills.goToNearestEntity(bot, target.entity_type, closeness, range);
            // a position is gone to as it is: the block there may be too far away to see yet
            if (target.block_loc) {
                const [x, y, z] = target.block_loc;
                return await skills.goToPosition(bot, x + 0.5, y, z + 0.5, closeness); // the middle of the block
            }
            const found = findTarget(agent, target, DESTINATION);
            if (!found) return;
            const { x, y, z } = found.entity.position;
            skills.log(bot, `Going to ${found.entity.name} (entity ${found.entity.id}) at (${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)}).`);
            await skills.goToPosition(bot, x, y, z, closeness);
        })
    },
    {
        name: '!follow',
        description: 'Follow a player or an entity for a number of seconds. Being interrupted ends it, when you defend yourself for one: give the command again to go on following.',
        params: {
            'target': FOLLOWED,
            'seconds': { type: 'int', description: 'The number of seconds to follow for. -1 for until interrupted.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'follow_dist': {type: 'float', description: 'The distance to follow from.', domain: [0, Infinity], optional: true, default: 4}
        },
        perform: runAsAction(async (agent, target, seconds, follow_dist) => {
            const bot = agent.bot;
            if (target.player) return await skills.followPlayer(bot, target.player, follow_dist, seconds);
            const first = findTarget(agent, target, FOLLOWED);
            if (!first) return;
            // one entity by its id is followed until it is gone. The nearest of a type: when that one is lost, the nearest again
            let entity = first.entity;
            const find = () => {
                if (bot.entities[entity.id] === entity) return entity;
                if (!target.entity_type) return null;
                const again = resolveTarget(bot, target, FOLLOWED);
                if (again.error) return null;
                entity = again.entity;
                return entity;
            };
            await skills.followEntity(bot, find, follow_dist, seconds);
        })
    },
    {
        name: '!moveAway',
        description: 'Move away from the current location in any direction by a given distance.',
        params: {'distance': { type: 'float', description: 'The distance to move away.', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!givePlayer',
        description: 'Give items to the given player.',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to give the items to.' },
            'items': { type: 'ItemCounts', description: 'The items to give and how many of each, like {"stone": 10, "stick": 2}.' }
        },
        perform: runAsAction(async (agent, player_name, items) => {
            await forEachItem(agent, items, (item_name, num) => skills.giveToPlayer(agent.bot, item_name, player_name, num));
        })
    },
    {
        name: '!consume',
        description: 'Eat/drink the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to consume.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: 'Equip the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to equip.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: 'Put items in a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to put in the chest and how many of each, like {"cobblestone": 64, "coal": 12}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.putInChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!takeFromChest',
        description: 'Take items from a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to take and how many of each, like {"iron_ingot": 3, "bread": 5}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.takeFromChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!viewChest',
        description: 'View the items/counts of a chest: the nearest, or the one given.',
        params: { 'chest': CHEST },
        perform: runAsAction(async (agent, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await skills.viewChest(agent.bot, found.block);
        })
    },
    {
        name: '!discard',
        description: 'Discard items from the inventory.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to discard and how many of each, like {"dirt": 64, "rotten_flesh": 3}.' }
        },
        perform: runAsAction(async (agent, items) => {
            const start_loc = agent.bot.entity.position;
            await skills.moveAway(agent.bot, 5);
            await forEachItem(agent, items, (item_name, num) => skills.discard(agent.bot, item_name, num));
            await skills.goToPosition(agent.bot, start_loc.x, start_loc.y, start_loc.z, 0);
        })
    },
    {
        name: '!collectBlocks',
        description: 'Collect the nearest blocks of a given type.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to collect.' },
            'num': { type: 'int', description: 'The number of blocks to collect.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, type, num) => {
            await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 minute timeout
    },
    {
        name: '!craftRecipe',
        description: 'Craft the given recipe a given number of times.',
        params: {
            'recipe_name': { type: 'ItemName', description: 'The name of the output item to craft.' },
            'num': { type: 'int', description: 'The number of times to craft the recipe. This is NOT the number of output items, as it may craft many more items depending on the recipe.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: 'Smelt the given item the given number of times, in the nearest furnace or the one given. Places a furnace you carry if there is none near.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the input item to smelt.' },
            'num': { type: 'int', description: 'The number of times to smelt the item.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
            'furnace': FURNACE
        },
        perform: runAsAction(async (agent, item_name, num, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.smeltItem(agent.bot, item_name, num, found.block);
        })
    },
    {
        name: '!clearFurnace',
        description: 'Take all items out of a furnace: the nearest, or the one given.',
        params: { 'furnace': FURNACE },
        perform: runAsAction(async (agent, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.clearNearestFurnace(agent.bot, found.block);
        })
    },
        {
        name: '!placeHere',
        description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
        params: {'type': { type: 'BlockOrItemName', description: 'The block type to place.' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!fillBlocks',
        description: 'Fill a box between two corners with one block type, or clear it with "air". Much faster than newAction for simple shapes like floors, walls and pillars.',
        params: {
            'type': { type: 'string', description: 'The block type to fill with.' },
            'x1': { type: 'int', description: 'x coordinate of the first corner' },
            'y1': { type: 'int', description: 'y coordinate of the first corner' },
            'z1': { type: 'int', description: 'z coordinate of the first corner' },
            'x2': { type: 'int', description: 'x coordinate of the opposite corner' },
            'y2': { type: 'int', description: 'y coordinate of the opposite corner' },
            'z2': { type: 'int', description: 'z coordinate of the opposite corner' }
        },
        perform: runAsAction(async (agent, type, x1, y1, z1, x2, y2, z2) => {
            await skills.fillBlocks(agent.bot, type, x1, y1, z1, x2, y2, z2);
        })
    },
    {
        name: '!attack',
        description: 'Attack and kill an entity or a player: the nearest entity of a given type, one by its id, or a player by name, until they die or get away. Remember this is just a game and does not cause real life harm.',
        params: {
            'target': ATTACKED,
            // (y2b) a hunt in one call: without it a herd takes a call, and a turn of the model, for each animal
            'num': { type: 'int', description: 'With an entity_type: how many of that type to kill, one after another, picking up what each drops.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, target, num) => {
            if (target.entity_type) {
                let killed = 0;
                for (let i = 0; i < (num ?? 1) && !agent.bot.interrupt_code; i++) {
                    if (!await skills.attackNearest(agent.bot, target.entity_type, true)) break;
                    killed++;
                }
                if ((num ?? 1) > 1) skills.log(agent.bot, `Killed ${killed} of the ${num} ${target.entity_type} asked for.`);
                return;
            }
            const found = findTarget(agent, target, ATTACKED);
            if (!found) return;
            if (found.entity.type === 'player') await skills.attackEntity(agent.bot, found.entity, true);
            else await skills.attackNearest(agent.bot, found.entity.name, true, found.entity);
        })
    },
    {
        name: '!goToBed',
        description: 'Go to a bed and sleep: the nearest, or the one given.',
        params: { 'bed': BED },
        perform: runAsAction(async (agent, bed) => {
            const found = bed ? findTarget(agent, bed, BED) : {};
            if (!found) return;
            await skills.goToBed(agent.bot, found.block);
        })
    },
    {
        name: '!stay',
        description: 'Stay in the current location. You still defend yourself and avoid danger, which ends the stay, and you pick up items dropped near you. It is not a way to rest or heal.',
        params: {
            'seconds': { type: 'int', description: 'The number of seconds to stay. -1 for forever.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'strict': { type: 'boolean', description: 'Stay no matter what: pauses all modes, so you will not defend yourself, avoid danger or pick anything up. Only somewhere safe.', optional: true, default: false },
        },
        perform: runAsAction(async (agent, seconds, strict) => {
            await skills.stay(agent.bot, seconds, strict);
        })
    },
    {
        name: '!setMode',
        description: 'Set a mode to on or off. A mode is an automatic behavior that constantly checks and responds to the environment.',
        params: {
            'mode_name': { type: 'string', description: 'The name of the mode to enable.' },
            'on': { type: 'boolean', description: 'Whether to enable or disable the mode.' }
        },
        perform: function (agent, mode_name, on) {
            return promiseFromSync(() => {
                const modes = agent.bot.modes;
                if (!modes.exists(mode_name))
                return `Mode ${mode_name} does not exist.` + modes.getDocs();
                if (modes.isOn(mode_name) === on)
                return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
                modes.setOn(mode_name, on);
                serverProxy.reportModes(modes.getList()); // kept by the MindServer: a restart starts from it
                return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
            });
        }
    },
    {
        name: '!goal',
        description: 'Set a goal prompt to endlessly work towards with continuous self-prompting.',
        params: {
            'prompt': { type: 'string', description: 'The goal prompt.' },
        },
        perform: function (agent, prompt) {
            return promiseFromSync(() => {
                agent.self_prompter.start(prompt);
            });
        }
    },
    {
        name: '!endGoal',
        description: 'Call when you have accomplished your goal. It will stop self-prompting and the current action. ',
        perform: function (agent) {
            return promiseFromSync(() => {
                agent.self_prompter.stop();
                return 'Self-prompting stopped.';
            });
        }
    },
    {
        name: '!showVillagerTrades',
        description: 'Show trades of a specified villager.',
        params: {'villager': VILLAGER},
        perform: runAsAction(async (agent, villager) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.showVillagerTrades(agent.bot, found.entity.id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: 'Trade with a specified villager.',
        params: {
            'villager': VILLAGER,
            'index': { type: 'int', description: 'The index of the trade you want executed (1-indexed).', domain: [1, Number.MAX_SAFE_INTEGER] },
            'num': { type: 'int', description: 'How many times that trade should be executed.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
        },
        perform: runAsAction(async (agent, villager, index, count) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.tradeWithVillager(agent.bot, found.entity.id, index, count);
        })
    },
    {
        name: '!messageBot',
        description: 'Send a message to another bot, or to all bots. This is the only way to talk to a bot: they do not hear what you say in chat. The message is shown to them with their next prompt, and no reply is owed.',
        params: {
            'recipient': { type: 'string', description: 'The name of the bot, or * for all bots.' },
            'message': { type: 'string', description: 'The message to send.' },
            'interrupt': { type: 'boolean', description: 'Wake the bot to read the message now, whatever it is doing. Use sparingly, when the message cannot wait.', optional: true, default: false },
        },
        perform: async function (agent, target, message, interrupt) {
            target = target.trim();
            if (target !== '*' && !serverProxy.isOtherAgent(target)) {
                const bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
                return `${target} is not a bot. ` + (bots.length ? `Bots in the game: ${bots.join(', ')}.` : 'There are no other bots in the game.');
            }
            const res = await serverProxy.sendBotMessage(target, message, interrupt);
            if (res.error) return `Message not sent: ${res.error}`;
            if (res.recipients.length === 0) return 'Message not sent: there are no other bots in the game.';
            if (res.recipients.length > 1) {
                // to several bots: one short line for each state they are in, not a sentence for each bot
                const groups = new Map();
                for (const { name, status, action, refused } of res.recipients) {
                    let state;
                    if (status === 'offline' || status === 'no answer') state = 'Not in the game, did not get it';
                    else if (interrupt && !refused) state = 'Reading it now';
                    else if (refused === 'quiet') state = 'Not interrupted (told to be quiet)';
                    else if (refused === 'turn') state = 'Not interrupted (no turn taken since your last interrupt)';
                    else if (refused === 'cooldown') state = 'Not interrupted (you interrupted them a moment ago)';
                    else if (status === 'acting' && action !== 'its goal') state = 'Busy, will see it when done';
                    else if (status === 'idle') state = "Idle, won't see it until woken";
                    else state = 'Will see it with their next prompt';
                    groups.set(state, [...(groups.get(state) ?? []), name]);
                }
                const names = (list) => list.length > 6 ? `${list.slice(0, 6).join(', ')} and ${list.length - 6} more` : list.join(', ');
                return `Message sent to ${res.recipients.length} bots${interrupt ? ' with interrupt' : ''}. `
                    + [...groups].map(([state, list]) => `${state}: ${names(list)}.`).join(' ');
            }
            const told = res.recipients.map(({ name, status, action, refused, wait }) => {
                if (status === 'offline' || status === 'no answer') return `${name} is not in the game and did not get it`;
                const doing = status === 'acting' ? `busy (${action})` : status;
                if (interrupt && !refused) return `${name} was ${doing} and is reading it now`;
                // an interrupt the bot refused is delivered like a message without one, and the sender is told why
                let not_woken = '';
                if (refused === 'quiet') not_woken = `${name} was not interrupted: they have been told to be quiet and take no interrupts. `;
                else if (refused === 'turn') not_woken = `${name} was not interrupted, since they have not taken a turn since your last interrupt. `;
                else if (refused === 'cooldown') not_woken = `${name} was not interrupted, since you interrupted them a moment ago (${wait} s until you can again). `;
                if (status === 'acting' && action === 'its goal') return `${not_woken}${name} is working on a goal, they will see your message with their next prompt`;
                if (status === 'acting') return `${not_woken}${name} is ${doing}, they will see your message when done`;
                if (status === 'thinking') return `${not_woken}${name} is mid-turn, they will see your message with their next prompt, if they take one`;
                return `${not_woken}${name} is idle, they won't see your message until woken`;
            });
            return `Message sent${interrupt ? ' with interrupt' : ''}. ${told.join('. ')}.`;
        }
    },
    {
        name: '!setTimer',
        description: 'Start a timer. When it runs out you are prompted with your message, whatever you are doing then. Use it to come back to something later: to check on a furnace or a crop, to wait for another bot, to do something at a set time. Up to 3 timers can run at once.',
        params: {
            'seconds': { type: 'int', description: 'How many seconds until the timer runs out.', domain: [1, 86400, '[]'] },
            'message': { type: 'string', description: 'What to be reminded of when it runs out.' },
        },
        perform: function (agent, seconds, message) {
            return promiseFromSync(() => {
                const res = agent.setTimer(seconds, message);
                const list = res.running.map(t => `"${t.message}" in ${t.left} s`).join(', ');
                if (res.error) return `Timer not set. ${res.error} Running: ${list}.`;
                return `Timer set for ${seconds} seconds. Running (${res.running.length} of 3): ${list}.`;
            });
        }
    },
    {
        name: '!lookAt',
        description: 'Look at a target and get a description of what you see.',
        params: { 'target': LOOKED_AT },
        perform: async function(agent, target) {
            let result = "";
            const actionFn = async () => {
                const found = resolveTarget(agent.bot, target, LOOKED_AT);
                result = found.error ?? await agent.vision_interpreter.lookAt(found);
            };
            await agent.actions.runAction('action:lookAt', actionFn);
            return result;
        }
    },
    {
        name: '!digDown',
        description: 'Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.',
        params: {'distance': { type: 'int', description: 'Distance to dig down', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.digDown(agent.bot, distance);
        })
    },
    {
        name: '!goToSurface',
        description: 'Moves the bot to the highest block above it (usually the surface).',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.goToSurface(agent.bot);
        })
    },
    {
        name: '!previewSchematicMaterials',
        description: 'Show a non-destructive material preview for one exact compiled schematic, using the connected bot registry.',
        params: {
            'pack': { type: 'string', description: 'Exact pack directory name shown by listSchematics.' },
            'name': { type: 'string', description: 'Exact schematic directory name shown by listSchematics.' },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit) when the catalogue has an ambiguous variant.', optional: true },
        },
        perform: runAsAction(async (agent, pack, name, format) => {
            try {
                const { catalog, entry, registry, validated } = await loadValidatedSchematic(agent, pack, name,
                    format, agent.bot.version);
                const inventory = readInventorySnapshot(agent);
                let schematic;
                let preview = validated.shoppingList
                    ? previewSchematicShoppingList(validated.shoppingList, registry, inventory)
                    : null;
                if (preview == null) {
                    const origin = resolveTargetOrigin(agent.bot, [undefined, undefined, undefined]);
                    schematic = validatedToSchematic(validated, registry, origin);
                    preview = previewSchematicMaterials(schematic, registry, inventory);
                }
                const message = renderSurvivalMaterialPreview(agent, { pack: entry.pack, name: entry.name,
                    version: entry.version, schematic, registry }, preview, inventory);
                for (const warning of [...catalog.warnings, ...validated.warnings]) {
                    if (warning.code === 'shopping-list-invalid') {
                        console.warn('Schematic material preview fallback:', warning);
                        continue;
                    }
                    skills.log(agent.bot, `Warning [${warning.code}]: ${warning.message}`);
                }
                skills.log(agent.bot, message);
                return message;
            } catch (error) {
                const message = `Schematic material preview failed: ${error.message}`;
                skills.log(agent.bot, message);
                return message;
            }
        }),
    },
    {
        name: '!buildSchematic',
        description: 'Build one exact compiled schematic with delicate, clearing, raise, grading, or explicitly authorized destructive policy; select a freshly revalidated remembered site with option. Elevation/lift offsets the resolved base by 0–128 blocks.',
        params: {
            'pack': { type: 'string', description: 'Exact pack directory name shown by listSchematics; omitted only for a remembered option.', optional: true },
            'name': { type: 'string', description: 'Exact schematic name; provide name or numeric prefix, but not both.', optional: true },
            'prefix': { type: 'string', description: 'Numeric filename prefix inside the exact pack; provide name or prefix, but not both.', optional: true },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit).', optional: true },
            'mode': { type: 'string', description: 'Optional placement policy: delicate, clearing, raise, grading, or destructive.', optional: true },
            'orientation': { type: 'string', description: 'Optional cardinal orientation: north, east, south, or west.', optional: true },
            'x': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target X; supply x, y, and z together.', optional: true },
            'y': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Y; supply x, y, and z together.', optional: true },
            'z': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Z; supply x, y, and z together.', optional: true },
            'radius': { type: 'int', domain: [0, 16, '[]'], description: 'Horizontal candidate search radius, 0–16.', optional: true },
            'threshold': { type: 'int', domain: [1, 4097, '[]'], description: 'Maximum candidate mismatch threshold, 1–4097.', optional: true },
            'strategy': { type: 'string', description: 'Candidate sampling strategy: all, stepped, or bisect.', optional: true },
            'step': { type: 'int', domain: [1, 16, '[]'], description: 'Stepped candidate sampling interval, 1–16.', optional: true },
            'selection': { type: 'string', description: 'Candidate selection policy: first_valid or exhaustive.', optional: true },
            'bisectDepth': { type: 'int', domain: [0, 3, '[]'], description: 'Candidate bisection sampling depth, 0–3.', optional: true },
            'search': { type: 'boolean', description: 'Enable bounded horizontal candidate search.', optional: true, default: false },
            'option': { type: 'int', domain: [1, 5, '[]'], description: 'One-based remembered site option; cannot be combined with other overrides.', optional: true },
            'gradingMaxCut': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Maximum grading cut depth; zero disables cutting.', optional: true },
            'gradingMaxFill': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Maximum grading fill depth; zero disables filling.', optional: true },
            'gradingMaxReads': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Positive grading world-read limit.', optional: true },
            'gradingMaxEdits': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Positive grading edit limit.', optional: true },
            'elevation': { type: 'int', description: 'Optional canonical vertical offset, 0–128 blocks (default 0).', optional: true },
            'lift': { type: 'int', description: 'Alias for elevation; if both are supplied they must match.', optional: true },
        },
        perform: runAsAction((agent, pack, name, prefix, format, mode, orientation, x, y, z,
            radius, threshold, strategy, step, selection, bisectDepth, search = false, option,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift) =>
            buildSchematic(agent, { pack, name, prefix, format, mode, orientation, x, y, z,
                radius, threshold, strategy, step, selection, bisectDepth, search, option,
                gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift }), false, -1, { returnOnInterrupt: true }),
    },
    {
        name: '!findSchematicSite',
        description: 'Read-only discovery of one to five complete schematic sites through delicate, clearing, raise, grading, and optionally destructive tiers. Destructive results are advisory and never grant demolition consent.',
        params: {
            'pack': { type: 'string', description: 'Exact compiled pack directory.' },
            'name': { type: 'string', description: 'Exact schematic name; provide name or numeric prefix, but not both.', optional: true },
            'prefix': { type: 'string', description: 'Numeric filename prefix inside the exact pack; provide name or prefix, but not both.', optional: true },
            'format': { type: 'string', description: 'Optional exact format (sponge or mcedit).', optional: true },
            'orientation': { type: 'string', description: 'Optional cardinal orientation: north, east, south, or west.', optional: true },
            'x': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target X; supply x, y, and z together.', optional: true },
            'y': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Y; supply x, y, and z together.', optional: true },
            'z': { type: 'float', finite: true, allOrNoneGroup: 'coordinate', description: 'Optional finite target Z; supply x, y, and z together.', optional: true },
            'options': { type: 'int', domain: [1, 5, '[]'], description: 'Number of one-based alternatives to find, 1–5.', optional: true },
            'maxTier': { type: 'string', description: 'Maximum discovery tier: delicate, clearing, raise, grading, or destructive.', optional: true },
            'search': { type: 'boolean', description: 'Enable bounded horizontal candidate search.', optional: true, default: false },
            'radius': { type: 'int', domain: [0, 16, '[]'], description: 'Horizontal candidate search radius, 0–16.', optional: true },
            'strategy': { type: 'string', description: 'Candidate sampling strategy: all, stepped, or bisect.', optional: true },
            'step': { type: 'int', domain: [1, 16, '[]'], description: 'Stepped candidate sampling interval, 1–16.', optional: true },
            'bisectDepth': { type: 'int', domain: [0, 3, '[]'], description: 'Candidate bisection sampling depth, 0–3.', optional: true },
            'minSpacing': { type: 'int', domain: [2, 32, '[]'], description: 'Minimum horizontal spacing between alternatives, 2–32.', optional: true },
            'gradingMaxCut': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Maximum grading cut depth; zero disables cutting.', optional: true },
            'gradingMaxFill': { type: 'int', domain: [0, Number.MAX_SAFE_INTEGER, '[]'], description: 'Maximum grading fill depth; zero disables filling.', optional: true },
            'gradingMaxReads': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Positive grading world-read limit.', optional: true },
            'gradingMaxEdits': { type: 'int', domain: [1, Number.MAX_SAFE_INTEGER, '[]'], description: 'Positive grading edit limit.', optional: true },
            'elevation': { type: 'int', description: 'Optional canonical vertical offset, 0–128 blocks (default 0).', optional: true },
            'lift': { type: 'int', description: 'Alias for elevation; if both are supplied they must match.', optional: true },
        },
        perform: runAsAction((agent, pack, name, prefix, format, orientation, x, y, z, options, maxTier,
            search = false, radius, strategy, step, bisectDepth, minSpacing, gradingMaxCut, gradingMaxFill,
            gradingMaxReads, gradingMaxEdits, elevation, lift) => findSchematicSite(agent, { pack, name, prefix, format, orientation,
            x, y, z, options, maxTier, search, radius, strategy, step, bisectDepth, minSpacing,
            gradingMaxCut, gradingMaxFill, gradingMaxReads, gradingMaxEdits, elevation, lift }), false, -1, { returnOnInterrupt: true }),
    },
    {
        name: '!continueSchematic',
        description: 'Explicitly analyze and continue the latest remembered core schematic at its saved site after fresh validation.',
        params: {},
        perform: runAsAction((agent) => continueSchematic(agent), false, -1, { returnOnInterrupt: true }),
    },
    {
        name: '!useOn',
        description: 'Use (right click) the given tool on a target, or on nothing.',
        params: {
            'tool_name': { type: 'string', description: 'Name of the tool to use, or "hand" for no tool.' },
            'target': USED_ON,
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            // the nearest of a type is found by the skill, which knows to take a liquid from its source
            const type = target?.entity_type ?? target?.block_type;
            if (!target || type) return await skills.useToolOn(agent.bot, tool_name, type ?? 'nothing');
            const found = findTarget(agent, target, USED_ON);
            if (!found) return;
            await skills.useToolOn(agent.bot, tool_name, '', found);
        })
    },
];
