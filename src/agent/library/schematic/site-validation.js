import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { MAX_SCHEMATIC_ELEVATION } from './placement-options.js';
import { SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS } from './operation-memory.js';

const MAX_VOLUME = 1_000_000;
const MAX_READS = 250_000;
const MAX_DURATION_MS = 2_000;
const MAX_RAISE_ENTITIES = 4_096;
const PENDING_PILLAR = Symbol('pendingPillar');
const AIR_NAMES = new Set(['air', 'cave_air', 'void_air']);
const PLACEMENT_SUPPORT_OFFSETS = Object.freeze([
    [-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1],
]);
const CLEARABLE_SITE_OBSTRUCTIONS = new Set([
    'grass', 'short_grass', 'tall_grass', 'fern', 'large_fern', 'dead_bush',
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip',
    'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy', 'cornflower',
    'lily_of_the_valley',
]);
const PROTECTED_NAME = /(?:chest|barrel|shulker_box|furnace|smoker|blast_furnace|hopper|dispenser|dropper|spawner|beacon|ore|ancient_debris|diamond_block|emerald_block|netherite_block|gold_block|iron_block|copper_block|amethyst|structure|command_block|bedrock|obsidian|planks|bricks|stone|deepslate|concrete|terracotta|glass|wool|banner|sign|door|trapdoor|fence|wall|stairs|slab|anvil|enchanting_table|brewing_stand|crafting_table|bookshelf|lectern|bell|jukebox|note_block|redstone|rail|torch|lantern|campfire|candle|pot|decorated_pot|head|skull|bed|button|lever|pressure_plate)/;
const SUPPORT_PROTECTED_NAME = /(?:^|_)(?:chest|trapped_chest|ender_chest|barrel|shulker_box|furnace|smoker|blast_furnace|hopper|dispenser|dropper|spawner|beacon|ore|ancient_debris|diamond_block|emerald_block|netherite_block|gold_block|iron_block|copper_block|amethyst|structure_block|command_block|jigsaw|portal|bed|sign|banner|door|trapdoor|fence_gate|button|lever|pressure_plate|redstone|rail|torch|lantern|campfire|candle|pot|lectern|bell|jukebox|note_block|brewing_stand|anvil|head|skull|piston|observer|repeater|comparator|tripwire|target|crafter|lightning_rod|tnt|cake|crafting_table|enchanting_table|bookshelf|conduit|composter|daylight_detector)(?:_|$)/i;

function siteError(code, message, evidence = null) {
    return Object.assign(new Error(message), { code, ...(evidence ? { evidence } : {}) });
}

function evidencePosition(position) {
    return position && ['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))
        ? Object.freeze({ x: position.x, y: position.y, z: position.z }) : null;
}

/** Retain only bounded diagnostic primitives; world snapshots and arbitrary error data never escape. */
export function createSchematicRejectionEvidence({
    requestedOrigin = null, placementOrigin = null, reason = 'policy_rejection', blocker = null,
    observationPosition = null, missingSupportCount = null, baseOrigin = null, elevation = null,
    resourceShortfall = null, clearing = 'unproven', destructive = 'unproven',
} = {}) {
    const allowedReasons = new Set(['obstruction', 'missing_support', 'unavailable', 'bounds', 'policy_rejection',
        'insufficient_resources']);
    const allowedRemedies = new Set(['could_help_with_consent', 'cannot_help', 'unproven', 'does_not_resolve', 'unavailable']);
    const safeBlocker = blocker && typeof blocker.name === 'string'
        ? Object.freeze({ name: blocker.name.slice(0, 128), position: evidencePosition(blocker.position) }) : null;
    const safeRequestedOrigin = evidencePosition(requestedOrigin);
    const safePlacementOrigin = evidencePosition(placementOrigin);
    const safeBaseOrigin = evidencePosition(baseOrigin);
    const safeElevation = Number.isSafeInteger(elevation) && elevation >= 0 && elevation <= MAX_SCHEMATIC_ELEVATION
        ? elevation : null;
    const validShortfall = resourceShortfall && typeof resourceShortfall === 'object' && !Array.isArray(resourceShortfall)
        ? resourceShortfall : null;
    const required = validShortfall?.required;
    const available = validShortfall?.available;
    const missing = validShortfall?.missing;
    const diagnostic = validShortfall?.diagnostic;
    const validResourceContext = reason === 'insufficient_resources' && safeBaseOrigin && safePlacementOrigin &&
        safeElevation !== null && safeBaseOrigin.x === safePlacementOrigin.x &&
        safeBaseOrigin.z === safePlacementOrigin.z && safeBaseOrigin.y + safeElevation === safePlacementOrigin.y &&
        Number.isSafeInteger(required) && required >= 0 && Number.isSafeInteger(available) && available >= 0 &&
        Number.isSafeInteger(missing) && missing >= 0 && required > available && missing === required - available &&
        typeof diagnostic === 'string' && diagnostic.trim().length > 0;
    const normalizedReason = reason === 'insufficient_resources'
        ? (validResourceContext ? reason : 'unavailable')
        : (allowedReasons.has(reason) ? reason : 'policy_rejection');
    const safeResourceShortfall = validResourceContext ? Object.freeze({ required, available, missing,
        diagnostic: diagnostic.slice(0, 512) }) : null;
    return Object.freeze({
        requestedOrigin: safeRequestedOrigin,
        placementOrigin: safePlacementOrigin,
        reason: normalizedReason,
        baseOrigin: validResourceContext ? safeBaseOrigin : null,
        elevation: validResourceContext ? safeElevation : null,
        resourceShortfall: safeResourceShortfall,
        blocker: safeBlocker,
        observationPosition: evidencePosition(observationPosition),
        missingSupportCount: Number.isSafeInteger(missingSupportCount) && missingSupportCount >= 0 ? missingSupportCount : null,
        remedy: Object.freeze({
            clearing: allowedRemedies.has(clearing) ? clearing : 'unproven',
            destructive: allowedRemedies.has(destructive) ? destructive : 'unproven',
        }),
    });
}

function unavailableEvidence(position) {
    return createSchematicRejectionEvidence({ reason: 'unavailable', observationPosition: position,
        clearing: 'unproven', destructive: 'unavailable' });
}

/** Resolve only positive, runtime-observed or explicitly trusted mid-air capability evidence. */
export function resolveSchematicCapabilities(bot, options = {}) {
    const observations = [];
    const positive = [];
    const negative = [];
    const observe = (source, value, yes, no) => {
        observations.push(Object.freeze({ source, value }));
        (value === yes ? positive : negative).push(source);
    };

    if (bot?.game?.gameMode === 'creative' || bot?.game?.gameMode === 'survival') {
        observe('game.gameMode', bot.game.gameMode, 'creative', 'survival');
    }
    if (bot?.player?.gamemode === 1 || bot?.player?.gamemode === 0) {
        observe('player.gamemode', bot.player.gamemode, 1, 0);
    }
    if (typeof bot?.entity?.isFlying === 'boolean') {
        observe('entity.isFlying', bot.entity.isFlying, true, false);
    }
    if (typeof bot?.physics?.gravity === 'number' && Number.isFinite(bot.physics.gravity)) {
        observe('physics.gravity', bot.physics.gravity === 0, true, false);
    }
    if (Object.hasOwn(options, 'allowMidAir') && typeof options.allowMidAir === 'boolean') {
        observe('allowMidAir', options.allowMidAir, true, false);
    }

    const canPlaceMidAir = positive.length > 0;
    const warnings = positive.length && negative.length
        ? [Object.freeze({ code: 'SCHEMATIC_CAPABILITY_CONFLICT',
            message: 'Conflicting capability observations; positive creative/flight evidence is honored for this plan',
            positive: Object.freeze([...positive]), negative: Object.freeze([...negative]) })]
        : [];
    return Object.freeze({ mode: canPlaceMidAir ? 'mid_air' : 'grounded_survival', canPlaceMidAir,
        observations: Object.freeze(observations), warnings: Object.freeze(warnings) });
}

/** Elevate a resolved base origin once, retaining it so search/evaluation layers cannot add it twice. */
export function applySchematicElevation(schematic, elevation = 0) {
    if (!Number.isSafeInteger(elevation) || elevation < 0 || elevation > MAX_SCHEMATIC_ELEVATION) {
        throw new RangeError(`elevation must be an integer from 0 to ${MAX_SCHEMATIC_ELEVATION}`);
    }
    if (elevation === 0) return schematic;
    const origin = frozenPosition(schematic?.origin, 'schematic origin');
    if (schematic.baseOrigin) {
        const baseOrigin = frozenPosition(schematic.baseOrigin, 'schematic base origin');
        if (baseOrigin.x !== origin.x || baseOrigin.z !== origin.z || baseOrigin.y + elevation !== origin.y) {
            throw new TypeError('elevation was already applied to a different schematic origin');
        }
        return schematic;
    }
    const effectiveY = origin.y + elevation;
    if (!Number.isSafeInteger(effectiveY) || !Array.isArray(schematic.cells) ||
        schematic.cells.some((cell) => !Number.isSafeInteger(cell?.position?.y + elevation))) {
        throw new TypeError('elevated schematic coordinates must be safe integers');
    }
    return Object.freeze({ ...schematic, baseOrigin: origin,
        origin: Object.freeze({ x: origin.x, y: effectiveY, z: origin.z }),
        cells: Object.freeze(schematic.cells.map((cell) => Object.freeze({ ...cell,
            position: Object.freeze({ x: cell.position.x, y: cell.position.y + elevation, z: cell.position.z }) }))) });
}

function obstructionEvidence(placementOrigin, position, snapshot) {
    const clearable = isClearableSiteObstruction(snapshot);
    return createSchematicRejectionEvidence({ placementOrigin, reason: 'obstruction',
        blocker: snapshot?.name ? { name: snapshot.name, position } : null,
        clearing: clearable ? 'could_help_with_consent' : 'cannot_help', destructive: 'unavailable' });
}

function plainProperties(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }
    const copy = {};
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
            throw new TypeError(`${label} must contain data properties only`);
        }
        const item = descriptor.value;
        if (typeof item !== 'string' && typeof item !== 'boolean' &&
            !(typeof item === 'number' && Number.isSafeInteger(item))) {
            throw new TypeError(`${label} contains an invalid property value`);
        }
        Object.defineProperty(copy, key, { value: item, enumerable: true, writable: false, configurable: false });
    }
    return Object.freeze(copy);
}

function frozenPosition(position, label) {
    if (!position || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis]))) {
        throw new TypeError(`${label} must contain safe integer coordinates`);
    }
    return Object.freeze({ x: position.x, y: position.y, z: position.z });
}

/** Apply a candidate's horizontal displacement to an already-transformed position once. */
export function selectedSchematicPosition(position, candidate) {
    if (!position || !Number.isSafeInteger(candidate?.dx) || !Number.isSafeInteger(candidate?.dz)) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Selected site coordinates are invalid');
    }
    const selected = { x: position.x + candidate.dx, y: position.y, z: position.z + candidate.dz };
    if (![selected.x, selected.y, selected.z].every(Number.isSafeInteger)) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Selected site coordinates exceed safe bounds');
    }
    return Object.freeze(selected);
}

/** Copy and validate the complete transformed-volume plan before reading the world. */
export function snapshotSchematicPlan(schematic) {
    if (!schematic || typeof schematic !== 'object' || Array.isArray(schematic)) {
        throw new TypeError('transformed schematic plan required');
    }
    const size = schematic.size ?? schematic.dimensions;
    const origin = frozenPosition(schematic.origin, 'schematic origin');
    if (!size || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(size[axis]) && size[axis] > 0)) {
        throw new TypeError('schematic dimensions must be positive safe integers');
    }
    const volume = size.x * size.y * size.z;
    if (!Number.isSafeInteger(volume) || volume > MAX_VOLUME || !Array.isArray(schematic.cells) || schematic.cells.length !== volume) {
        throw new TypeError('schematic plan must contain every bounded cell, including air');
    }

    const cells = schematic.cells.map((cell, index) => {
        if (!cell || typeof cell.name !== 'string' || !/^[a-z0-9_]+$/.test(cell.name) ||
            !Number.isSafeInteger(cell.stateId) || cell.stateId < 0) {
            throw new TypeError(`invalid schematic state at cell ${index}`);
        }
        const position = frozenPosition(cell.position, `cell ${index} position`);
        const y = Math.floor(index / (size.x * size.z));
        const withinLayer = index % (size.x * size.z);
        const expected = { x: origin.x + withinLayer % size.x, y: origin.y + y, z: origin.z + Math.floor(withinLayer / size.x) };
        if (position.x !== expected.x || position.y !== expected.y || position.z !== expected.z) {
            throw new TypeError(`schematic cells are not a complete x-fastest volume at cell ${index}`);
        }
        return Object.freeze({ index, position, name: cell.name, stateId: cell.stateId,
            properties: plainProperties(cell.properties ?? {}, `cell ${index} properties`) });
    });
    const baseOrigin = schematic.baseOrigin ? frozenPosition(schematic.baseOrigin, 'schematic base origin') : null;
    return Object.freeze({ size: Object.freeze({ x: size.x, y: size.y, z: size.z }), origin,
        ...(baseOrigin ? { baseOrigin } : {}), cells: Object.freeze(cells) });
}

/** Reject empty placement footprints before any policy can accept a candidate. */
export function assertSchematicHasOccupiedCells(schematic) {
    const plan = snapshotSchematicPlan(schematic);
    if (!plan.cells.some((cell) => !AIR_NAMES.has(cell.name))) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'All-air schematics have no occupied placement footprint');
    }
    return plan;
}

/** Capture only observable identity from the connected runtime bot; no global lifecycle hooks are installed. */
export function captureSchematicAttemptIdentity(bot) {
    const identity = Object.freeze({ world: bot?.world, dimension: bot?.game?.dimension,
        client: bot?._client, entity: bot?.entity, version: bot?.version, registry: bot?.registry });
    if (!identity.world || typeof identity.dimension !== 'string' || !identity.dimension ||
        !identity.client || !identity.entity || typeof identity.version !== 'string' || !identity.registry) {
        throw siteError('SCHEMATIC_CLEAR_CANCELLED', 'Connected world identity is unavailable');
    }
    return identity;
}

export function isSchematicAttemptIdentityCurrent(bot, identity) {
    return Boolean(identity && bot?.world === identity.world && bot?.game?.dimension === identity.dimension &&
        bot?._client === identity.client && bot?.entity === identity.entity && bot?.version === identity.version &&
        bot?.registry === identity.registry && !(typeof bot?.health === 'number' && bot.health <= 0) &&
        !identity.client?.ended && !identity.client?.socket?.destroyed);
}

export function assertSchematicAttemptCurrent(bot, identity, isInterrupted = () => Boolean(bot?.interrupt_code)) {
    if (isInterrupted() || !isSchematicAttemptIdentityCurrent(bot, identity)) {
        throw siteError('SCHEMATIC_CLEAR_CANCELLED', 'Schematic planning or site validation was interrupted or the world identity changed');
    }
}

function blockProperties(block, position) {
    let value;
    try {
        value = typeof block.getProperties === 'function' ? block.getProperties() : (block._properties ?? block.properties);
    } catch {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Block properties are unavailable at ${position.x},${position.y},${position.z}`,
            unavailableEvidence(position));
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Block properties are unavailable at ${position.x},${position.y},${position.z}`,
            unavailableEvidence(position));
    }
    try {
        return plainProperties(value, 'world block properties');
    } catch (error) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Block properties are uncertain at ${position.x},${position.y},${position.z}: ${error.message}`,
            unavailableEvidence(position));
    }
}

function blockDefinition(bot, block) {
    const byName = bot.registry?.blocksByName;
    const byState = bot.registry?.blocksByStateId;
    const named = byName && Object.hasOwn(byName, block.name) ? byName[block.name] : null;
    const indexed = byState && Object.hasOwn(byState, block.stateId) ? byState[block.stateId] : null;
    if (!named || !indexed || indexed.name !== block.name || indexed !== named) return false;
    return true;
}

function tagNames(value) {
    if (Array.isArray(value) || value instanceof Set) {
        return [...value].filter((tag) => typeof tag === 'string' && tag.length > 0);
    }
    if (value && typeof value === 'object') {
        return Object.keys(value).filter((tag) => value[tag] === true);
    }
    return [];
}

export function registeredBlockTags(bot, block) {
    const definition = bot.registry.blocksByName[block.name];
    const tags = new Set([...tagNames(block.tags), ...tagNames(definition.tags)]);
    const memberIds = new Set([block.stateId, definition.id].filter(Number.isSafeInteger));
    for (const table of [bot.registry.tags?.blocks, bot.registry.blockTags]) {
        if (!table || typeof table !== 'object') continue;
        for (const [tag, members] of Object.entries(table)) {
            const values = Array.isArray(members) || members instanceof Set ? [...members] : [];
            if (values.some((member) => member === block.name || memberIds.has(member) ||
                member?.name === block.name || memberIds.has(member?.id))) tags.add(tag);
        }
    }
    return Object.freeze([...tags].sort());
}

export function captureSchematicBlockState(bot, block, position) {
    if (!block || typeof block.name !== 'string' || !/^[a-z0-9_]+$/.test(block.name) ||
        !Number.isSafeInteger(block.stateId) || block.stateId < 0 || !blockDefinition(bot, block)) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Unknown or unloaded block state at ${position.x},${position.y},${position.z}`,
            unavailableEvidence(position));
    }
    let attached;
    try {
        const data = [block.entity ?? null, block.blockEntity ?? null, block._blockEntity ?? null, block.nbt ?? null];
        if (block.attached != null && block.attached !== false && block.attached !== '[null,null,null,null]' &&
            !(Array.isArray(block.attached) && block.attached.every((value) => value == null))) data.push(block.attached);
        attached = JSON.stringify(data);
    } catch {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Attached block data is unreadable at ${position.x},${position.y},${position.z}`,
            unavailableEvidence(position));
    }
    if (typeof attached !== 'string') {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Attached block data is unreadable at ${position.x},${position.y},${position.z}`,
            unavailableEvidence(position));
    }
    const definition = bot.registry.blocksByName[block.name];
    return Object.freeze({ position: frozenPosition(position, 'world block position'), name: block.name,
        stateId: block.stateId, properties: blockProperties(block, position), attached,
        diggable: block.diggable, boundingBox: block.boundingBox,
        hardness: Number.isFinite(block.hardness) ? block.hardness : null,
        tags: registeredBlockTags(bot, block), registryBlockEntity: definition.blockEntity,
        registryBlockEntityType: definition.blockEntityType, registryInteractive: definition.interactive,
        registryGravity: definition.gravity, registryFalling: definition.falling,
        registryReplaceable: definition.replaceable });
}

/** Read a world snapshot only through the request context when one is supplied. */
export async function readSchematicBlockSnapshot(bot, Vec3Class, position, scanContext = null) {
    if (scanContext) {
        if (typeof scanContext.readSnapshot !== 'function' || scanContext.identity == null) {
            throw new TypeError('a valid shared schematic scan context is required');
        }
        return await scanContext.readSnapshot(Vec3Class, position);
    }
    let block;
    try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
    catch { block = null; }
    return captureSchematicBlockState(bot, block, position);
}

/** Use the active login codec entry, never Mineflayer's pre-login fallback height. */
export function verifiedSchematicDimensionBounds(bot) {
    const dimension = bot?.game?.dimension;
    const codec = typeof dimension === 'string' ? bot?.registry?.dimensionsByName?.[dimension] : null;
    const minY = codec?.minY;
    const height = codec?.height;
    if (!codec || codec.name !== dimension || !Number.isSafeInteger(minY) || !Number.isSafeInteger(height) || height <= 0 ||
        !Number.isSafeInteger(minY + height) || bot.game.minY !== minY || bot.game.height !== height) {
        throw siteError('SCHEMATIC_RAISE_NOT_ENABLED',
            'Raise requires matching active dimension bounds from the verified login codec; no site was edited');
    }
    return Object.freeze({ minY, maxYExclusive: minY + height });
}

/** Validate the complete declared grid, including air cells, against verified active-dimension Y bounds. */
export function assertSchematicGridWithinDimensionBounds(bot, schematic) {
    const plan = snapshotSchematicPlan(schematic);
    let bounds;
    try { bounds = verifiedSchematicDimensionBounds(bot); }
    catch { return null; }
    const topExclusive = plan.origin.y + plan.size.y;
    if (!Number.isSafeInteger(topExclusive) || plan.origin.y < bounds.minY || topExclusive > bounds.maxYExclusive) {
        const position = { x: plan.origin.x, y: plan.origin.y < bounds.minY ? plan.origin.y : topExclusive - 1,
            z: plan.origin.z };
        throw siteError('SCHEMATIC_SITE_UNSAFE',
            `Declared schematic grid exceeds verified dimension bounds [${bounds.minY},${bounds.maxYExclusive - 1}] at ${position.x},${position.y},${position.z}`,
            createSchematicRejectionEvidence({ placementOrigin: plan.origin, reason: 'bounds', observationPosition: position,
                clearing: 'cannot_help', destructive: 'unavailable' }));
    }
    return bounds;
}

export function isStableRaiseGround(snapshot) {
    return isSchematicSupportSurface(snapshot, snapshot, { requireStable: true });
}

export function sameSchematicBlockState(left, right) {
    return Boolean(left && right && sameBlockState(left, right));
}

/** Reject uncertain entity snapshots as well as entities intersecting any planned edit box. */
export function assertRaiseEntitiesClear(bot, columns, origin, size) {
    const entities = bot?.entities;
    if (!entities || typeof entities !== 'object' || Array.isArray(entities)) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Raise requires an inspectable active entity set');
    }
    const entries = Object.values(entities);
    if (entries.length > MAX_RAISE_ENTITIES) {
        throw siteError('SCHEMATIC_SITE_BUDGET', 'Raise entity inspection exceeded 4096 entities');
    }
    const columnByKey = new Map(columns.map((column) => [`${column.x},${column.z}`, column]));
    const volume = { minX: origin.x, maxX: origin.x + size.x, minY: origin.y,
        maxY: origin.y + size.y, minZ: origin.z, maxZ: origin.z + size.z };
    for (const entity of entries) {
        if (!entity || entity.isValid === false) continue;
        const position = entity.position;
        const width = entity.width;
        const height = entity.height;
        if (!position || ![position.x, position.y, position.z, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
            throw siteError('SCHEMATIC_SITE_UNSAFE', 'Raise cannot prove clearance for an entity with unknown bounds');
        }
        const half = width / 2;
        const box = { minX: position.x - half, maxX: position.x + half, minY: position.y,
            maxY: position.y + height, minZ: position.z - half, maxZ: position.z + half };
        const overlaps = (bounds) => box.minX < bounds.maxX && box.maxX > bounds.minX &&
            box.minY < bounds.maxY && box.maxY > bounds.minY && box.minZ < bounds.maxZ && box.maxZ > bounds.minZ;
        if (overlaps(volume)) {
            throw siteError('SCHEMATIC_SITE_UNSAFE', 'Raise site intersects an active entity');
        }
        for (const column of columnByKey.values()) {
            const bounds = { minX: column.x, maxX: column.x + 1, minZ: column.z, maxZ: column.z + 1,
                minY: column.groundY + 1, maxY: origin.y };
            if (bounds.minY < bounds.maxY && overlaps(bounds)) {
                throw siteError('SCHEMATIC_SITE_UNSAFE', 'Raise foundation intersects an active entity');
            }
        }
    }
    return entries.length;
}

function sameProperties(left, right) {
    const keys = Object.keys(left).sort();
    const other = Object.keys(right).sort();
    return keys.length === other.length && keys.every((key, index) => key === other[index] &&
        typeof left[key] === typeof right[key] && left[key] === right[key]);
}

export function schematicCellMatches(snapshot, cell) {
    return snapshot.name === cell.name && snapshot.stateId === cell.stateId && sameProperties(snapshot.properties, cell.properties);
}

/** Expected air occupies part of the declared grid, but any registered air state satisfies it. */
export function schematicCellSatisfied(snapshot, cell) {
    return schematicCellMatches(snapshot, cell) ||
        (AIR_NAMES.has(cell.name) && AIR_NAMES.has(snapshot.name));
}

export function isProtectedSiteObstruction(snapshot) {
    if (!snapshot || typeof snapshot.name !== 'string' || !snapshot.properties || typeof snapshot.properties !== 'object' ||
        snapshot.attached !== '[null,null,null,null]' || snapshot.diggable === false ||
        PROTECTED_NAME.test(snapshot.name) || /^(?:water|lava|powder_snow|fire|cactus|magma_block)$/.test(snapshot.name)) return true;
    return Object.entries(snapshot.properties).some(([key, value]) => /(?:water|fluid)/i.test(key) &&
        value !== false && !['false', 'none', 'empty', 'dry'].includes(String(value).toLowerCase()));
}

const PREPARATION_HAZARD_TAG = /(?:hazard|danger|fluid|water|lava|portal|unbreakable|block[_:]?entity|container)/i;
const PREPARATION_HAZARD_NAME = /(?:^|_)(?:water|lava|bubble_column|fire|soul_fire|portal|end_portal|end_gateway|bedrock|barrier|moving_piston)(?:_|$)|(?:chest|barrel|shulker_box|furnace|smoker|blast_furnace|hopper|dispenser|dropper|spawner|command_block|structure_block|jigsaw|ender_chest|beacon|conduit|decorated_pot)/i;
const NATURAL_TERRAIN_TAG = /(?:natural|terrain|base_stone|dirt|sand|gravel|snow)/i;

function hasUnsafeFluidState(snapshot) {
    return Object.entries(snapshot.properties).some(([key, value]) => /(?:water|fluid|lava)/i.test(key) &&
        value !== false && !['false', 'none', 'empty', 'dry'].includes(String(value).toLowerCase()));
}

/** Shared hard safety boundary for grading/destructive/finder; clearing keeps its vegetation-only classifier. */
export function isUnsafeSchematicPreparationHazard(snapshot) {
    if (!snapshot || typeof snapshot.name !== 'string' || !/^[a-z0-9_]+$/.test(snapshot.name) ||
        !Number.isSafeInteger(snapshot.stateId) || snapshot.stateId < 0 || !snapshot.properties ||
        typeof snapshot.properties !== 'object' || Array.isArray(snapshot.properties) ||
        snapshot.attached !== '[null,null,null,null]' || snapshot.diggable !== true ||
        !['block', 'empty'].includes(snapshot.boundingBox) || !Number.isFinite(snapshot.hardness) ||
        snapshot.hardness < 0 || !Array.isArray(snapshot.tags) ||
        snapshot.tags.some((tag) => typeof tag !== 'string')) return true;
    if (PREPARATION_HAZARD_NAME.test(snapshot.name) || hasUnsafeFluidState(snapshot)) return true;
    return snapshot.tags.some((tag) => PREPARATION_HAZARD_TAG.test(tag));
}

/** A target matching the bot's current floor is never an authorized preparation edit. */
export function isSchematicBotSupportPosition(bot, position) {
    const feet = bot?.entity?.position;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite) ||
        !position || ![position.x, position.y, position.z].every(Number.isSafeInteger)) return null;
    return position.x === Math.floor(feet.x) && position.y === Math.floor(feet.y) - 1 &&
        position.z === Math.floor(feet.z);
}

export function assertSchematicEditDoesNotRemoveBotSupport(bot, position) {
    const support = isSchematicBotSupportPosition(bot, position);
    if (support === null) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Cannot verify the bot footing before a site-preparation edit');
    }
    if (support) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', `Site-preparation edit would remove the bot support at ${position.x},${position.y},${position.z}`);
    }
    return true;
}

/** Destructive classification admits only positively classified ordinary blocks outside live bot footing. */
export function isSafeDestructiveSiteCell(snapshot, { bot, position = snapshot?.position } = {}) {
    if (isUnsafeSchematicPreparationHazard(snapshot) || isProtectedSiteObstruction(snapshot)) return false;
    return isSchematicBotSupportPosition(bot, position) === false;
}

/** Grading additionally requires natural-terrain tags and explicit contextual/support evidence. */
export function isSafeGradingSiteCell(snapshot, {
    bot, position = snapshot?.position, naturalContext = false, continuousSupport = false,
} = {}) {
    return isSafeDestructiveSiteCell(snapshot, { bot, position }) && snapshot.boundingBox === 'block' &&
        naturalContext === true && continuousSupport === true &&
        snapshot.tags.some((tag) => NATURAL_TERRAIN_TAG.test(tag));
}

/** True only for the small reviewed plant set; this cannot establish natural provenance. */
export function isClearableSiteObstruction(snapshot) {
    const registryAllowsReplacement = snapshot?.registryReplaceable === true ||
        (snapshot?.registryReplaceable === undefined && snapshot?.boundingBox === 'empty');
    return Boolean(snapshot && CLEARABLE_SITE_OBSTRUCTIONS.has(snapshot.name) &&
        snapshot.attached === '[null,null,null,null]' && snapshot.diggable !== false &&
        registryAllowsReplacement && ['block', 'empty'].includes(snapshot.boundingBox) &&
        Object.keys(snapshot.properties).length === 0 &&
        !isProtectedSiteObstruction(snapshot));
}

/** Admit only empty placement space or the narrow reviewed vegetation class as a mismatch. */
export function isSafeClearingSiteMismatch(snapshot, cell) {
    if (!snapshot || !cell) return false;
    if (schematicCellMatches(snapshot, cell)) return true;
    if (AIR_NAMES.has(snapshot.name)) return true;
    return isClearableSiteObstruction(snapshot);
}

function checkClock(now) {
    const value = now();
    if (!Number.isFinite(value)) throw new TypeError('monotonic clock must return a finite number');
    return value;
}

function sameBlockState(left, right) {
    return left.name === right.name && left.stateId === right.stateId && left.attached === right.attached &&
        left.diggable === right.diggable && left.boundingBox === right.boundingBox && left.hardness === right.hardness &&
        JSON.stringify(left.tags) === JSON.stringify(right.tags) && sameProperties(left.properties, right.properties);
}

/** Inspect only the requested transformed origin; delicate mode never searches for another site. */
export async function planDelicateSchematicSite(bot, schematic, {
    Vec3Class, attemptIdentity = null, isInterrupted = () => Boolean(bot?.interrupt_code),
    elevation = 0, allowMidAir, inventoryItems, protectedReservations, schematicReservations,
    now = () => performance.now(), yieldControl = yieldToEvents,
    maxWorldReads = MAX_READS, maxDurationMs = MAX_DURATION_MS, scanContext = null,
} = {}) {
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function') {
        throw new TypeError('delicate planning requires read-only block inspection and a vector implementation');
    }
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('delicate planning budgets may only be reduced from the runtime maximums');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    const elevatedSchematic = applySchematicElevation(schematic, elevation);
    const plan = snapshotSchematicPlan(elevatedSchematic);
    const bounds = assertSchematicGridWithinDimensionBounds(bot, plan);
    if (elevation > 0 && !bounds) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Elevated placement requires verified active-dimension bounds');
    }
    const capabilities = resolveSchematicCapabilities(bot,
        allowMidAir === undefined ? {} : { allowMidAir });
    const pillarInventory = Array.isArray(inventoryItems) ? inventoryCountSnapshot(bot, inventoryItems) : inventoryCounts(bot);
    const pillarOptions = Object.freeze({ inventoryItems: pillarInventory,
        reservationNow: Date.now(),
        reservedBlocks: bot.reserved_blocks instanceof Map ? new Map(bot.reserved_blocks) :
            bot.reserved_blocks && typeof bot.reserved_blocks === 'object' ? { ...bot.reserved_blocks } : null,
        protectedReservations: protectedReservations instanceof Map ? new Map(protectedReservations) :
            protectedReservations && typeof protectedReservations === 'object' ? { ...protectedReservations } : protectedReservations,
        schematicReservations: schematicReservations instanceof Map ? new Map(schematicReservations) :
            schematicReservations && typeof schematicReservations === 'object' ? { ...schematicReservations } : schematicReservations });
    const identity = scanContext?.identity ?? attemptIdentity ?? captureSchematicAttemptIdentity(bot);
    if (scanContext && (typeof scanContext.readSnapshot !== 'function' || identity !== (attemptIdentity ?? identity))) {
        throw new TypeError('a valid shared schematic scan context is required');
    }
    const started = checkClock(now);
    let reads = 0;
    let missing = 0;
    const snapshots = [];
    const check = () => {
        assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        if (checkClock(now) - started >= maxDurationMs) {
            throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate fixed-site inspection exceeded its time budget');
        }
    };
    const effectiveElevation = plan.baseOrigin ? plan.origin.y - plan.baseOrigin.y : 0;
    const pillar = capabilities.canPlaceMidAir || effectiveElevation === 0 ? null : await planElevationPillar(
        bot, plan, effectiveElevation, bounds,
        pillarOptions,
        async (position) => {
            if (!scanContext && reads >= maxWorldReads) {
                throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate fixed-site inspection exceeded its world-read budget');
            }
            const snapshot = await readSchematicBlockSnapshot(bot, Vec3Class, position, scanContext);
            if (!scanContext) reads++;
            return snapshot;
        }, check);

    for (let index = 0; index < plan.cells.length; index++) {
        check();
        if (!scanContext && reads >= maxWorldReads) throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate fixed-site inspection exceeded its world-read budget');
        const cell = plan.cells[index];
        const observed = await readSchematicBlockSnapshot(bot, Vec3Class, cell.position, scanContext);
        reads++;
        check();
        if (!schematicCellSatisfied(observed, cell)) {
            if (AIR_NAMES.has(cell.name) || !AIR_NAMES.has(observed.name)) {
                throw siteError('SCHEMATIC_SITE_UNSAFE',
                    `Delicate placement requires air or the exact target state at ${cell.position.x},${cell.position.y},${cell.position.z}`,
                    obstructionEvidence(plan.origin, cell.position, observed));
            }
            missing++;
        }
        snapshots.push(observed);
        if ((index + 1) % 128 === 0 && index + 1 < plan.cells.length) {
            await yieldControl();
            check();
        }
    }
    check();
    const siteState = { plan, attemptIdentity: identity, capabilities, snapshots: Object.freeze(snapshots), complete: true };
    if (pillar) Object.defineProperty(siteState, PENDING_PILLAR, { value: pillar });
    const site = Object.freeze(siteState);
    let candidate = Object.freeze({ dx: 0, dz: 0, obstructions: missing, complete: true, site,
        search: Object.freeze({ reads, candidatesVisited: 1, candidatesTotal: 1, strategy: 'fixed', selection: 'first_valid' }) });
    const elapsed = checkClock(now) - started;
    if (!scanContext && (reads >= maxWorldReads || elapsed >= maxDurationMs)) {
        throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate fixed-site inspection exceeded its shared validation budget');
    }
    const support = await validateDelicatePlacementSupport(bot, candidate, site.snapshots, {
        Vec3Class, allowMidAir, isInterrupted, now, yieldControl,
        maxWorldReads: scanContext ? maxWorldReads : maxWorldReads - reads,
        maxDurationMs: scanContext ? maxDurationMs : maxDurationMs - elapsed,
        scanContext,
    });
    if (support.site) candidate = Object.freeze({ ...candidate, site: support.site });
    return candidate;
}

/** Freshly revalidate a delicate site's exact snapshots before every edit; it never authorizes clearing. */
export async function revalidateDelicateSchematicSite(bot, candidate, {
    Vec3Class, isInterrupted = () => Boolean(bot?.interrupt_code), now = () => performance.now(),
    yieldControl = yieldToEvents, maxWorldReads = MAX_READS, maxDurationMs = MAX_DURATION_MS, scanContext = null,
    ignorePositions = [],
} = {}) {
    if (typeof Vec3Class !== 'function') throw new TypeError('vector implementation required for site validation');
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('site validation budgets may only be reduced from the runtime maximums');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    if (!Array.isArray(ignorePositions) || ignorePositions.some((position) => !position ||
        !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(position[axis])))) {
        throw new TypeError('ignored site positions must be exact integer coordinates');
    }
    const ignoredPositionKeys = new Set(ignorePositions.map(({ x, y, z }) => `${x},${y},${z}`));
    const site = candidate?.site;
    if (!site?.plan || !site?.attemptIdentity || candidate.dx !== 0 || candidate.dz !== 0 ||
        !Array.isArray(site.snapshots) || site.snapshots.length !== site.plan.cells.length) {
        throw new TypeError('complete fixed-origin delicate candidate required for fresh site validation');
    }
    const started = checkClock(now);
    let reads = 0;
    const current = [];
    const check = () => {
        assertSchematicAttemptCurrent(bot, site.attemptIdentity, isInterrupted);
        if (checkClock(now) - started >= maxDurationMs) throw siteError('SCHEMATIC_SITE_BUDGET', 'Fresh delicate site validation timed out');
    };
    for (let index = 0; index < site.plan.cells.length; index++) {
        check();
        if (!scanContext && reads >= maxWorldReads) throw siteError('SCHEMATIC_SITE_BUDGET', 'Fresh delicate site validation exceeded the world-read budget');
        const cell = site.plan.cells[index];
        const observed = await readSchematicBlockSnapshot(bot, Vec3Class, cell.position, scanContext);
        reads++;
        check();
        const ignored = schematicAirNames.has(cell.name) &&
            ignoredPositionKeys.has(`${cell.position.x},${cell.position.y},${cell.position.z}`);
        if (!ignored && !sameBlockState(observed, site.snapshots[index])) {
            const describeState = (state) => `${state.name}[stateId=${state.stateId},properties=${JSON.stringify(state.properties)}]`;
            throw siteError('SCHEMATIC_SITE_CHANGED',
                `Delicate fixed site changed at ${cell.position.x},${cell.position.y},${cell.position.z}: expected=${describeState(site.snapshots[index])}, observed=${describeState(observed)}`);
        }
        if (!ignored && !schematicCellSatisfied(observed, cell) &&
            (schematicAirNames.has(cell.name) || !schematicAirNames.has(observed.name))) {
            throw siteError('SCHEMATIC_SITE_UNSAFE',
                `Delicate placement requires air or the exact target state at ${cell.position.x},${cell.position.y},${cell.position.z}`);
        }
        current.push(observed);
        if ((index + 1) % 128 === 0 && index + 1 < site.plan.cells.length) {
            await yieldControl();
            check();
        }
    }
    check();
    return Object.freeze({ dx: 0, dz: 0, reads, snapshots: Object.freeze(current) });
}

function isLiquidSnapshot(snapshot) {
    if (!snapshot) return true;
    if (/^(?:flowing_)?(?:water|lava)$/.test(snapshot.name) ||
        (snapshot.tags ?? []).some((tag) => /(?:^|:)(?:water|lava|fluid)$/.test(tag))) return true;
    return Object.entries(snapshot.properties ?? {}).some(([key, value]) => {
        if (!/(?:waterlogged|fluid|water|lava)/i.test(key)) return false;
        return value === true || !['false', 'none', 'empty', 'dry', '0'].includes(String(value).toLowerCase());
    });
}

function isSolidNonLiquid(snapshot) {
    return isSchematicSupportSurface(snapshot, snapshot, { requireStable: true });
}

function blockIsFalling(definition, tags) {
    return definition?.gravity === true || definition?.falling === true ||
        tags.some((tag) => /(?:^|:)(?:falling|gravity)(?:_|$)/i.test(tag));
}

/** Validate support surfaces from registry capabilities while retaining semantic world protections. */
export function isSchematicSupportSurface(block, definition = block, { requireStable = false, registryTags = [] } = {}) {
    const name = typeof block?.name === 'string' ? block.name.replace(/^minecraft:/, '') : '';
    const blockEntity = definition?.registryBlockEntity ?? definition?.blockEntity;
    const blockEntityType = definition?.registryBlockEntityType ?? definition?.blockEntityType;
    const interactive = definition?.registryInteractive ?? definition?.interactive;
    const gravity = definition?.registryGravity ?? definition?.gravity;
    const falling = definition?.registryFalling ?? definition?.falling;
    const replaceable = definition?.registryReplaceable ?? definition?.replaceable;
    const tags = [...tagNames(block?.tags), ...tagNames(definition?.tags), ...tagNames(registryTags)];
    const properties = typeof block?.getProperties === 'function' ? block.getProperties() : block?.properties ?? {};
    const attached = block?.attached;
    const hasAttachedData = attached !== undefined && attached !== null && attached !== '[null,null,null,null]' &&
        !(Array.isArray(attached) && attached.every((value) => value == null));
    return Boolean(name && definition && definition.name?.replace(/^minecraft:/, '') === name &&
        block.boundingBox === 'block' && definition.boundingBox === 'block' && !AIR_NAMES.has(name) &&
        !isLiquidSnapshot({ ...block, name, tags, properties }) && !hasAttachedData && block.entity == null &&
        block.blockEntity == null && block.blockEntityType == null && block.nbt == null && blockEntity == null && blockEntityType == null &&
        interactive !== true && replaceable !== true && !SUPPORT_PROTECTED_NAME.test(name) &&
        !tags.some((tag) => /(?:interactive|block.?entity|portal|container|mechanism|protected)/i.test(tag)) &&
        (!requireStable || (gravity !== true && falling !== true && !blockIsFalling({ gravity, falling }, tags))));
}

export function isRegisteredSchematicSupportSurface(bot, block, options = {}) {
    const name = typeof block?.name === 'string' ? block.name.replace(/^minecraft:/, '') : '';
    const definition = bot?.registry?.blocksByName?.[name];
    if (!name || !definition || definition.name !== name) return false;
    const tags = registeredBlockTags(bot, { ...block, name });
    return isSchematicSupportSurface(block, definition, { ...options, registryTags: tags });
}

function isEligiblePillarMaterial(bot, definition) {
    const name = definition?.name;
    const tags = typeof name === 'string' ? registeredBlockTags(bot, { name, stateId: definition.defaultState, tags: definition.tags }) : [];
    const item = typeof name === 'string' ? bot.registry?.itemsByName?.[name] : null;
    const itemId = item?.id;
    const states = definition?.states;
    return typeof name === 'string' && /^[a-z0-9_]+$/.test(name) &&
        bot.registry?.blocksByName?.[name] === definition && definition.boundingBox === 'block' &&
        typeof definition.material === 'string' && /^mineable\/(?:axe|pickaxe|shovel|hoe|shears)$/.test(definition.material) &&
        Array.isArray(states) && states.length === 0 && Number.isSafeInteger(definition.defaultState) &&
        bot.registry?.blocksByStateId?.[definition.defaultState] === definition &&
        Number.isSafeInteger(itemId) && item.id === itemId && bot.registry?.items?.[itemId] === item &&
        isSchematicSupportSurface(definition, definition, { requireStable: true, registryTags: tags }) &&
        !tags.some((tag) => /(?:interactive|block.?entity|falling)/i.test(tag));
}

function inventoryCounts(bot) {
    let stacks;
    try { stacks = bot.inventory?.items?.(); } catch { stacks = null; }
    if (!Array.isArray(stacks)) return null;
    return inventoryCountSnapshot(bot, stacks);
}

function inventoryCountSnapshot(bot, stacks) {
    const counts = new Map();
    for (const stack of stacks) {
        const item = Number.isSafeInteger(stack?.type) ? bot.registry?.items?.[stack.type] : null;
        if (!item || item.id !== stack.type || bot.registry?.itemsByName?.[item.name] !== item ||
            !Number.isSafeInteger(stack.count) || stack.count < 0) continue;
        counts.set(item.name, (counts.get(item.name) ?? 0) + stack.count);
    }
    return counts;
}

function reservationCount(reservations, name) {
    if (reservations instanceof Map) return reservations.get(name) ?? 0;
    return reservations && typeof reservations === 'object' ? reservations[name] ?? 0 : 0;
}

function isProtectedInventoryReservation(bot, name, reservations, reservedBlocks = bot.reserved_blocks, now = Date.now()) {
    const until = reservations instanceof Map ? reservations.get(name) : reservations?.[name];
    const protectedUntil = until ?? (reservedBlocks instanceof Map ? reservedBlocks.get(name) : reservedBlocks?.[name]);
    return Number.isFinite(protectedUntil) && protectedUntil > now;
}

function planPillarAllocations(bot, plan, elevation, { inventoryItems: inventory, protectedReservations, schematicReservations,
    reservedBlocks, reservationNow } = {}) {
    const schematicRequired = new Map();
    for (const cell of plan.cells) {
        if (!AIR_NAMES.has(cell.name)) schematicRequired.set(cell.name, (schematicRequired.get(cell.name) ?? 0) + 1);
    }
    const eligible = Object.values(bot.registry?.blocksByName ?? {}).filter((definition) =>
        isEligiblePillarMaterial(bot, definition)).map(({ name }) => ({ name,
        available: inventory === null ? 0 : inventory.get(name) ?? 0,
        reserved: Math.max(schematicRequired.get(name) ?? 0, reservationCount(schematicReservations, name)),
    })).filter(({ name }) => !isProtectedInventoryReservation(bot, name, protectedReservations,
        reservedBlocks, reservationNow) && !name.startsWith('suspicious_'))
        .map((entry) => ({ ...entry, available: Math.max(0, entry.available - entry.reserved) }));
    const eligibleAvailable = eligible.reduce((sum, { available }) => sum + available, 0);
    const candidates = eligible.filter(({ available }) => available > 0)
        .sort((left, right) => left.name.localeCompare(right.name));

    let remaining = elevation;
    const allocations = [];
    for (const candidate of candidates) {
        if (remaining === 0) break;
        const count = Math.min(remaining, candidate.available);
        if (count > 0) allocations.push(Object.freeze({ itemName: candidate.name, count }));
        remaining -= count;
    }
    if (remaining > 0) {
        const diagnostic = `Elevated survival pillar requires ${elevation} eligible disposable blocks after schematic reservations; ${eligibleAvailable} are available. Carry ordinary full solid, non-liquid, non-gravity, non-interactive blocks not reserved for the schematic.`;
        const baseOrigin = plan.baseOrigin;
        throw siteError('SCHEMATIC_SITE_UNSAFE', diagnostic, createSchematicRejectionEvidence({
            requestedOrigin: baseOrigin,
            baseOrigin,
            placementOrigin: plan.origin,
            elevation,
            reason: 'insufficient_resources',
            resourceShortfall: { required: elevation, available: eligibleAvailable,
                missing: elevation - eligibleAvailable, diagnostic },
        }));
    }
    return Object.freeze(allocations);
}

async function planElevationPillar(bot, plan, elevation, bounds, options, readSnapshot, check) {
    if (!elevation) return null;
    if (!Number.isSafeInteger(elevation) || elevation < 1 || elevation > SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) {
        throw siteError('SCHEMATIC_SITE_UNSAFE',
            `Elevation pillar would exceed the ${SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS}-temporary-block limit`);
    }
    const baseOrigin = plan.baseOrigin;
    if (!baseOrigin || baseOrigin.y + elevation !== plan.origin.y) {
        throw siteError('SCHEMATIC_SITE_UNSAFE', 'Elevated survival planning requires a verified unlifted base origin');
    }
    if (!bounds) throw siteError('SCHEMATIC_SITE_UNSAFE', 'Elevated placement requires verified active-dimension bounds');

    const occupied = plan.cells.filter((cell) => !AIR_NAMES.has(cell.name));
    const lowestY = Math.min(...occupied.map((cell) => cell.position.y));
    const contacts = occupied.filter((cell) => cell.position.y === lowestY).sort((left, right) => left.index - right.index);
    let chosen = null;
    let firstObstruction = null;
    for (const contact of contacts) {
        check();
        const baseContact = Object.freeze({ x: contact.position.x, y: contact.position.y - elevation, z: contact.position.z });
        const anchor = Object.freeze({ x: baseContact.x, y: baseContact.y - 1, z: baseContact.z });
        if (anchor.y < bounds.minY || anchor.y >= bounds.maxYExclusive) continue;
        const anchorSnapshot = await readSnapshot(anchor);
        if (!isSolidNonLiquid(anchorSnapshot)) continue;

        const positions = Array.from({ length: elevation }, (_, index) => Object.freeze({
            x: baseContact.x, y: baseContact.y + index, z: baseContact.z,
        }));
        if (positions.some(({ y }) => y < bounds.minY || y >= bounds.maxYExclusive)) continue;
        const overlap = new Set(occupied.map((cell) => `${cell.position.x},${cell.position.y},${cell.position.z}`));
        if (positions.some((position) => overlap.has(`${position.x},${position.y},${position.z}`))) {
            throw siteError('SCHEMATIC_SITE_UNSAFE', 'Elevation pillar would overlap a final occupied schematic block');
        }
        const shaft = [];
        let blocked = null;
        for (const position of positions) {
            check();
            const snapshot = await readSnapshot(position);
            shaft.push(snapshot);
            if (!AIR_NAMES.has(snapshot.name) || snapshot.attached !== '[null,null,null,null]') {
                blocked ??= position;
            }
        }
        if (blocked) {
            firstObstruction ??= blocked;
            continue;
        }
        chosen = { contact: baseContact, anchor, positions, shaft };
        break;
    }
    if (!chosen) {
        if (firstObstruction) {
            throw siteError('SCHEMATIC_SITE_UNSAFE',
                `Elevation pillar shaft is blocked at ${firstObstruction.x},${firstObstruction.y},${firstObstruction.z}; choose a clear anchored column.`);
        }
        throw siteError('SCHEMATIC_SITE_UNSAFE',
            'Elevated survival placement requires a solid ground anchor directly below a lowest occupied contact column within dimension bounds. Add an anchor or choose another site.');
    }

    return Object.freeze({ elevation, contact: chosen.contact, anchor: chosen.anchor,
        positions: Object.freeze(chosen.positions), options });
}

function completePillarPlan(bot, plan, pending) {
    if (!pending) return null;
    const allocations = planPillarAllocations(bot, plan, pending.elevation, pending.options);
    const materialQueue = allocations.flatMap(({ itemName, count }) => Array(count).fill(itemName));
    const temporaryBlocks = Object.freeze(pending.positions.map((position, index) => Object.freeze({
        position,
        priorState: 'minecraft:air',
        expectedState: `minecraft:${materialQueue[index]}`,
        status: 'planned',
    })));
    if (temporaryBlocks.length > SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS) {
        throw siteError('SCHEMATIC_SITE_UNSAFE',
            `Elevation pillar exceeds the ${SCHEMATIC_OPERATION_MEMORY_MAX_TEMPORARY_BLOCKS}-temporary-block limit`);
    }
    return Object.freeze({ elevation: pending.elevation, contact: pending.contact, anchor: pending.anchor,
        top: temporaryBlocks.at(-1).position, allocations, positions: pending.positions, temporaryBlocks });
}

/** Prove anchored connectivity without editing; return a stable multi-source BFS placement order. */
export async function validateDelicatePlacementSupport(bot, candidate, snapshots, {
    Vec3Class, allowMidAir, isInterrupted = () => Boolean(bot?.interrupt_code), now = () => performance.now(),
    yieldControl = yieldToEvents, maxWorldReads = MAX_READS, maxDurationMs = MAX_DURATION_MS, cellIndex = null,
    scanContext = null,
} = {}) {
    const site = candidate?.site;
    const plan = site?.plan;
    if (typeof Vec3Class !== 'function' || typeof bot?.blockAt !== 'function' || !plan ||
        !Array.isArray(snapshots) || snapshots.length !== plan.cells.length || !site.attemptIdentity ||
        (cellIndex !== null && (!Number.isSafeInteger(cellIndex) || cellIndex < 0 || cellIndex >= plan.cells.length))) {
        throw new TypeError('complete delicate site and vector implementation required for support validation');
    }
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('support validation budgets may only be reduced from the runtime maximums');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    const trustedCapability = site.capabilities?.observations?.some((entry) =>
        entry.source === 'allowMidAir' && entry.value === true) === true;
    const capabilities = resolveSchematicCapabilities(bot, allowMidAir === undefined
        ? (trustedCapability ? { allowMidAir: true } : {}) : { allowMidAir });
    if (capabilities.canPlaceMidAir) {
        return Object.freeze({ placementOrder: Object.freeze(plan.cells.filter((cell, index) =>
            !AIR_NAMES.has(cell.name) && !schematicCellSatisfied(snapshots[index], cell)).map((cell) => cell.index)),
        capabilities, reads: 0 });
    }

    const started = checkClock(now);
    let reads = 0;
    const outside = new Map();
    const key = ({ x, y, z }) => `${x},${y},${z}`;
    const check = () => {
        scanContext?.check?.();
        assertSchematicAttemptCurrent(bot, site.attemptIdentity, isInterrupted);
        if (checkClock(now) - started >= maxDurationMs) throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate support validation timed out');
    };
    const cellAt = (position) => {
        const x = position.x - plan.origin.x, y = position.y - plan.origin.y, z = position.z - plan.origin.z;
        if (x < 0 || x >= plan.size.x || y < 0 || y >= plan.size.y || z < 0 || z >= plan.size.z) return null;
        return plan.cells[(y * plan.size.z + z) * plan.size.x + x];
    };
    const snapshotAt = async (position) => {
        const cell = cellAt(position);
        if (cell) return snapshots[cell.index];
        const positionKey = key(position);
        if (!outside.has(positionKey)) {
            check();
            if (!scanContext && reads >= maxWorldReads) throw siteError('SCHEMATIC_SITE_BUDGET', 'Delicate support validation exceeded its world-read budget');
            outside.set(positionKey, await readSchematicBlockSnapshot(bot, Vec3Class, position, scanContext));
            reads++;
        }
        return outside.get(positionKey);
    };
    const occupied = plan.cells.filter((cell) => !AIR_NAMES.has(cell.name));
    const missing = occupied.filter((cell) => !schematicCellSatisfied(snapshots[cell.index], cell));
    const missingByKey = new Map(missing.map((cell) => [key(cell.position), cell]));
    const pendingPillar = site[PENDING_PILLAR] ?? null;
    const pillarTopKey = site.pillar ? key(site.pillar.top) :
        pendingPillar ? key(pendingPillar.positions.at(-1)) : null;
    const traversable = new Map();
    for (const cell of missing) {
        const definition = bot.registry?.blocksByStateId?.[cell.stateId];
        if (!definition || definition !== bot.registry?.blocksByName?.[cell.name] || definition.name !== cell.name) {
            throw siteError('SCHEMATIC_SITE_UNSAFE', `Active registry does not support ${cell.name} for delicate placement`);
        }
        traversable.set(cell.index, isSchematicSupportSurface({ ...definition, name: cell.name,
            stateId: cell.stateId, properties: cell.properties, tags: definition.tags }, definition,
        { requireStable: true, registryTags: registeredBlockTags(bot, { name: cell.name, stateId: cell.stateId }) }));
    }

    const isAnchored = async (cell) => {
        let hasPillarSupport = false;
        for (const [dx, dy, dz] of PLACEMENT_SUPPORT_OFFSETS) {
            check();
            const position = { x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz };
            if (pillarTopKey && key(position) === pillarTopKey) {
                hasPillarSupport = true;
                continue;
            }
            const neighborCell = cellAt(position);
            if (neighborCell) {
                const neighborSnapshot = snapshots[neighborCell.index];
                if (!missingByKey.has(key(position)) && isSolidNonLiquid(neighborSnapshot)) return true;
            } else if (isSolidNonLiquid(await snapshotAt(position))) {
                return true;
            }
        }
        return hasPillarSupport;
    };

    const queue = [];
    const queued = new Set();
    if (cellIndex !== null) {
        const cell = plan.cells[cellIndex];
        if (!schematicCellSatisfied(snapshots[cellIndex], cell)) {
            if (await isAnchored(cell)) queue.push(cell.index);
            else throw siteError('SCHEMATIC_SITE_CHANGED',
                `Delicate placement cannot verify six-neighbor solid, non-liquid support at ${key(cell.position)}`,
                createSchematicRejectionEvidence({ placementOrigin: plan.origin, reason: 'missing_support',
                    observationPosition: cell.position, missingSupportCount: 1,
                    clearing: 'does_not_resolve', destructive: 'does_not_resolve' }));
        }
        check();
        return Object.freeze({ placementOrder: Object.freeze(queue), capabilities, reads });
    }

    for (const cell of missing) {
        check();
        if (await isAnchored(cell)) {
            if (pillarTopKey && PLACEMENT_SUPPORT_OFFSETS.some(([dx, dy, dz]) =>
                key({ x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz }) === pillarTopKey)) {
                const definition = bot.registry?.blocksByStateId?.[cell.stateId];
                const supportSensitive = definition?.boundingBox !== 'block' || blockIsFalling(definition,
                    registeredBlockTags(bot, { name: cell.name, stateId: cell.stateId }));
                if (supportSensitive) {
                    const independentlyAnchored = await (async () => {
                        for (const [dx, dy, dz] of PLACEMENT_SUPPORT_OFFSETS) {
                            const position = { x: cell.position.x + dx, y: cell.position.y + dy, z: cell.position.z + dz };
                            if (key(position) === pillarTopKey) continue;
                            const neighborCell = cellAt(position);
                            if (neighborCell) {
                                if (!missingByKey.has(key(position)) && isSolidNonLiquid(snapshots[neighborCell.index])) return true;
                            } else if (isSolidNonLiquid(await snapshotAt(position))) return true;
                        }
                        return false;
                    })();
                    if (!independentlyAnchored) {
                        throw siteError('SCHEMATIC_SITE_UNSAFE',
                            `Temporary pillar would be the only support for final attachment or gravity block ${cell.name} at ${key(cell.position)}; choose an independently anchored contact column.`);
                    }
                }
            }
            queue.push(cell.index);
            queued.add(cell.index);
        }
    }
    let frontier = queue;
    let processed = 0;
    while (frontier.length) {
        const nextFrontier = [];
        for (const index of frontier) {
            check();
            const current = plan.cells[index];
            if (traversable.get(current.index)) {
                for (const [dx, dy, dz] of PLACEMENT_SUPPORT_OFFSETS) {
                    const neighbor = missingByKey.get(key({ x: current.position.x + dx, y: current.position.y + dy,
                        z: current.position.z + dz }));
                    if (neighbor && !queued.has(neighbor.index)) {
                        queued.add(neighbor.index);
                        nextFrontier.push(neighbor.index);
                    }
                }
            }
            processed++;
            if (processed % 128 === 0 && processed < missing.length) {
                await yieldControl();
                check();
            }
        }
        nextFrontier.sort((a, b) => plan.cells[a].position.y - plan.cells[b].position.y || a - b);
        queue.push(...nextFrontier);
        frontier = nextFrontier;
    }
    const disconnected = missing.filter((cell) => !queued.has(cell.index));
    check();
    if (disconnected.length) {
        const first = disconnected[0];
        throw siteError('SCHEMATIC_SITE_UNSAFE',
            `Grounded schematic has ${disconnected.length} disconnected unsupported cell${disconnected.length === 1 ? '' : 's'}; first at ${key(first.position)}. Add a solid anchor or choose another site.`,
            createSchematicRejectionEvidence({ placementOrigin: plan.origin, reason: 'missing_support',
                observationPosition: first.position, missingSupportCount: disconnected.length,
                clearing: 'does_not_resolve', destructive: 'does_not_resolve' }));
    }
    check();
    const pillar = completePillarPlan(bot, plan, pendingPillar);
    const completedSite = pillar ? Object.freeze({ ...site, pillar }) : site;
    return Object.freeze({ placementOrder: Object.freeze(queue), capabilities, reads, ...(pillar ? { site: completedSite } : {}) });
}

/** Re-read the selected cells immediately before any later edit; this function never mutates the world. */
export async function revalidateClearingSchematicSite(bot, candidate, {
    Vec3Class, isInterrupted = () => Boolean(bot?.interrupt_code), now = () => performance.now(),
    yieldControl = yieldToEvents,
    maxWorldReads = MAX_READS, maxDurationMs = MAX_DURATION_MS, scanContext = null,
} = {}) {
    if (typeof Vec3Class !== 'function') throw new TypeError('vector implementation required for site validation');
    if (!Number.isSafeInteger(maxWorldReads) || maxWorldReads < 1 || maxWorldReads > MAX_READS ||
        !Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > MAX_DURATION_MS) {
        throw new RangeError('site validation budgets may only be reduced from the runtime maximums');
    }
    if (typeof now !== 'function' || typeof yieldControl !== 'function') throw new TypeError('clock and yield functions required');
    const site = candidate?.site;
    if (!site?.plan || !site?.attemptIdentity || !Number.isSafeInteger(candidate.dx) || !Number.isSafeInteger(candidate.dz) ||
        !Array.isArray(site.snapshots) || site.snapshots.length !== site.plan.cells.length) {
        throw new TypeError('complete clearing candidate required for fresh site validation');
    }
    const started = checkClock(now);
    let reads = 0;
    const check = () => {
        assertSchematicAttemptCurrent(bot, site.attemptIdentity, isInterrupted);
        if (checkClock(now) - started >= maxDurationMs) throw siteError('SCHEMATIC_SITE_BUDGET', 'Fresh site validation timed out');
    };
    const current = [];
    for (let index = 0; index < site.plan.cells.length; index++) {
        check();
        if (!scanContext && reads >= maxWorldReads) throw siteError('SCHEMATIC_SITE_BUDGET', 'Fresh site validation exceeded the world-read budget');
        const cell = site.plan.cells[index];
        const position = selectedSchematicPosition(cell.position, candidate);
        const snapshot = await readSchematicBlockSnapshot(bot, Vec3Class, position, scanContext);
        reads++;
        check();
        const planned = site.snapshots[index];
        if (!sameBlockState(snapshot, planned)) {
            throw siteError('SCHEMATIC_SITE_CHANGED', `Selected site changed at ${position.x},${position.y},${position.z}`);
        }
        if (!isSafeClearingSiteMismatch(snapshot, cell)) {
            throw siteError('SCHEMATIC_SITE_UNSAFE', `Unclassified, protected, or non-clearable obstruction at ${position.x},${position.y},${position.z}`,
                obstructionEvidence(site.plan.origin, position, snapshot));
        }
        current.push(snapshot);
        if ((index + 1) % 128 === 0 && index + 1 < site.plan.cells.length) {
            await yieldControl();
            check();
        }
    }
    check();
    return Object.freeze({ dx: candidate.dx, dz: candidate.dz, reads, snapshots: Object.freeze(current) });
}

export const schematicSiteLimits = Object.freeze({ maxWorldReads: MAX_READS, maxDurationMs: MAX_DURATION_MS });
export const schematicAirNames = AIR_NAMES;
