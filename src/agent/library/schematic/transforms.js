import { isActiveRegistryAdapter, requireExactJavaRelease, resolveCanonicalBlockStates } from './registry.js';

const MAX_VOLUME = 1_000_000;
const MAX_INDEXED_STATES = 65_536;
const MAX_SCHEMATIC_BLOCKS = 1_024;
const MAX_OPERATIONS = 8;
const CARDINAL = Object.freeze(['north', 'east', 'south', 'west']);
const OPERATION_SET = new Set(['rotate90', 'rotate180', 'rotate270', 'reflectX', 'reflectZ']);
const STANDARD_INVARIANT_PROPERTIES = new Set([
    'waterlogged', 'lit', 'open', 'powered', 'occupied', 'part', 'half', 'hinge', 'type', 'shape',
    'layers', 'level', 'age', 'stage', 'moisture', 'distance', 'persistent', 'snowy', 'attached',
    'disarmed', 'triggered', 'inverted', 'enabled', 'extended', 'short', 'conditional', 'drag',
    'candles', 'face', 'leaves', 'mode', 'power', 'up', 'delay', 'eggs', 'pickles', 'honey_level',
    'charges', 'hydration', 'notes', 'instrument', 'tilt', 'thickness', 'vertical_direction',
    'bottom', 'hanging', 'has_bottle_0', 'has_bottle_1', 'has_bottle_2', 'has_record', 'locked',
    'eye', 'in_wall', 'unstable', 'signal_fire', 'berries', 'bloom', 'can_summon', 'shrieking',
    'cracked', 'dusted', 'ominous', 'trial_spawner_state', 'vault_state', 'creaking_heart_state',
    'attachment',
]);

function plainDataObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be a plain object`);
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError(`${label} must be a plain object`);
    }
    for (const key of Reflect.ownKeys(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
            throw new TypeError(`${label} must contain readable data fields only`);
        }
    }
    return value;
}

function propertyKey(properties) {
    plainDataObject(properties, 'state properties');
    const entries = Object.keys(properties).sort().map((name) => {
        const value = properties[name];
        if (typeof value !== 'string' && typeof value !== 'boolean' &&
            !(typeof value === 'number' && Number.isSafeInteger(value))) {
            throw new TypeError(`invalid state property value for ${name}`);
        }
        return [name, typeof value, value];
    });
    return JSON.stringify(entries);
}

function exactVector(value, label, positive = false) {
    plainDataObject(value, label);
    for (const key of ['x', 'y', 'z']) {
        if (!Number.isSafeInteger(value[key]) || (positive && value[key] <= 0)) {
            throw new TypeError(`invalid ${label}.${key}`);
        }
    }
    return { x: value.x, y: value.y, z: value.z };
}

function validateOperations(operations) {
    if (operations === undefined) return [];
    if (!Array.isArray(operations) || operations.length > MAX_OPERATIONS) {
        throw new TypeError('operations must be a bounded array');
    }
    for (const operation of operations) {
        if (!OPERATION_SET.has(operation)) throw new TypeError(`unknown schematic transform ${String(operation)}`);
    }
    return operations;
}

function rotateDirection(value, turns) {
    if (value === 'up' || value === 'down') return value;
    const index = CARDINAL.indexOf(value);
    if (index < 0) throw new Error(`unclassified direction ${String(value)}`);
    return CARDINAL[(index + turns) % CARDINAL.length];
}

function transformFacing(value, operation) {
    if (operation === 'reflectX') {
        if (value === 'east') return 'west';
        if (value === 'west') return 'east';
        return rotateDirection(value, 0);
    }
    if (operation === 'reflectZ') {
        if (value === 'north') return 'south';
        if (value === 'south') return 'north';
        return rotateDirection(value, 0);
    }
    const turns = operation === 'rotate90' ? 1 : operation === 'rotate180' ? 2 : 3;
    return rotateDirection(value, turns);
}

function invariantProperties(definition) {
    const values = definition.schematicInvariantProperties ?? [];
    if (!Array.isArray(values) || values.some((value) => typeof value !== 'string') ||
        new Set(values).size !== values.length) {
        throw new TypeError(`invalid invariant-property classifications for ${definition.name}`);
    }
    return new Set([...STANDARD_INVARIANT_PROPERTIES, ...values]);
}

function transformProperties(name, definition, source, operations) {
    const invariant = invariantProperties(definition);
    const coupled = definition.schematicCoupledProperties ?? Object.create(null);
    plainDataObject(coupled, `coupled-property classifications for ${name}`);
    const result = {};
    const mirrored = operations.reduce((count, operation) =>
        count + (operation === 'reflectX' || operation === 'reflectZ' ? 1 : 0), 0) % 2 === 1;

    if (Object.hasOwn(source, 'hinge')) {
        if ((coupled.hinge ?? (invariant.has('hinge') ? 'door' : undefined)) !== 'door' || !Object.hasOwn(source, 'facing') ||
            !Object.hasOwn(source, 'half') || !['upper', 'lower'].includes(source.half) ||
            !['left', 'right'].includes(source.hinge) || !CARDINAL.includes(source.facing)) {
            throw new Error(`unclassified coupled hinge state on ${name}`);
        }
    }

    for (const [key, original] of Object.entries(source)) {
        let outputKey = key;
        let value = original;
        if (CARDINAL.includes(key)) {
            outputKey = key;
            for (const operation of operations) outputKey = transformFacing(outputKey, operation);
        } else if (key === 'facing') {
            for (const operation of operations) value = transformFacing(value, operation);
        } else if (key === 'axis') {
            if (!['x', 'y', 'z'].includes(value)) throw new Error(`unclassified axis on ${name}`);
            for (const operation of operations) {
                if ((operation === 'rotate90' || operation === 'rotate270') && value !== 'y') {
                    value = value === 'x' ? 'z' : 'x';
                }
            }
        } else if (key === 'hinge') {
            if (mirrored) value = value === 'left' ? 'right' : 'left';
        } else if (!invariant.has(key)) {
            throw new Error(`unclassified property ${key} on ${name}`);
        }
        if (Object.hasOwn(result, outputKey)) throw new Error(`directional property collision on ${name}`);
        Object.defineProperty(result, outputKey, { value, enumerable: true, configurable: true, writable: true });
    }
    return result;
}

function createStateIndex(adapter, session, name) {
    const definition = adapter.getBlockByName(name);
    if (!definition || definition.name !== name || adapter.registry.blocksByName?.[name] !== definition) {
        throw new Error(`unknown canonical registry block ${String(name)}`);
    }
    const states = resolveCanonicalBlockStates(definition);
    if (!Array.isArray(states) || states.length < 1 || states.length > MAX_INDEXED_STATES) {
        throw new Error(`canonical state table unavailable or excessive for ${name}`);
    }
    if (session.indexes.size >= MAX_SCHEMATIC_BLOCKS || session.states + states.length > MAX_INDEXED_STATES) {
        throw new RangeError('excessive schematic registry indexing');
    }

    const byId = new Map();
    const byProperties = new Map();
    for (const state of states) {
        plainDataObject(state, `canonical state for ${name}`);
        if (!Number.isSafeInteger(state.stateId) || state.stateId < 0 ||
            adapter.getBlockByStateId(state.stateId) !== definition) {
            throw new Error(`canonical registry state mismatch for ${name}`);
        }
        const key = propertyKey(state.properties);
        if (byId.has(state.stateId) || byProperties.has(key)) {
            throw new Error(`duplicate canonical state for ${name}`);
        }
        byId.set(state.stateId, key);
        byProperties.set(key, state.stateId);
    }
    const index = { definition, states, byId, byProperties };
    session.indexes.set(name, index);
    session.states += states.length;
    return index;
}

function stateIndex(adapter, session, name) {
    const existing = session.indexes.get(name);
    if (existing) {
        if (adapter.getBlockByName(name) !== existing.definition ||
            adapter.registry.blocksByName?.[name] !== existing.definition ||
            resolveCanonicalBlockStates(existing.definition) !== existing.states) {
            throw new Error(`canonical registry changed for ${name}`);
        }
        return existing;
    }
    return createStateIndex(adapter, session, name);
}

function transformState(state, operations, adapter, session) {
    plainDataObject(state, 'schematic cell');
    if (typeof state.name !== 'string' || !state.name || !Number.isSafeInteger(state.stateId) || state.stateId < 0) {
        throw new TypeError('schematic cell requires a canonical name and state ID');
    }
    const key = propertyKey(state.properties);
    const index = stateIndex(adapter, session, state.name);
    if (index.byId.get(state.stateId) !== key || adapter.getBlockByStateId(state.stateId) !== index.definition) {
        throw new Error(`input state ID/properties mismatch for ${state.name}`);
    }
    const properties = transformProperties(state.name, index.definition, state.properties, operations);
    const resultKey = propertyKey(properties);
    const stateId = index.byProperties.get(resultKey);
    if (stateId === undefined || adapter.getBlockByStateId(stateId) !== index.definition) {
        throw new Error(`transformed state absent from canonical registry for ${state.name}`);
    }
    return { name: state.name, stateId, properties };
}

function assertAdapter(adapter, version) {
    if (!isActiveRegistryAdapter(adapter)) throw new Error('canonical active registry adapter required');
    if (requireExactJavaRelease(adapter.release) !== version) throw new Error('schematic/registry release mismatch');
    if (!adapter.registry || adapter.registry.blocksByName == null || adapter.registry.blocksByStateId == null) {
        throw new Error('canonical active registry tables required');
    }
}

function transformVector(vector, operations) {
    let { x, y, z } = vector;
    for (const operation of operations) {
        if (operation === 'rotate90') [x, z] = [-z, x];
        else if (operation === 'rotate180') [x, z] = [-x, -z];
        else if (operation === 'rotate270') [x, z] = [z, -x];
        else if (operation === 'reflectX') x = -x;
        else z = -z;
    }
    return { x, y, z };
}

function transformCoordinate(point, size, operations) {
    let { x, y, z } = point;
    let currentSize = { ...size };
    for (const operation of operations) {
        if (operation === 'rotate90') {
            [x, z] = [currentSize.z - 1 - z, x];
            currentSize = { x: currentSize.z, y: currentSize.y, z: currentSize.x };
        } else if (operation === 'rotate180') {
            x = currentSize.x - 1 - x;
            z = currentSize.z - 1 - z;
        } else if (operation === 'rotate270') {
            [x, z] = [z, currentSize.x - 1 - x];
            currentSize = { x: currentSize.z, y: currentSize.y, z: currentSize.x };
        } else if (operation === 'reflectX') x = currentSize.x - 1 - x;
        else z = currentSize.z - 1 - z;
    }
    return { x, y, z };
}

/** Transform one canonical state using explicit quarter-turn/reflection operations. */
export function transformBlockState(state, { operations, version, registry } = {}) {
    const normalized = validateOperations(operations);
    version = requireExactJavaRelease(version);
    assertAdapter(registry, version);
    const session = { indexes: new Map(), states: 0 };
    return transformState(state, normalized, registry, session);
}

/**
 * Transform every cell, including air, in x-fastest order. Coordinates are minimum-corner
 * relative; origin identifies the destination minimum. The injected adapter must originate
 * from the active bot and each block definition must provide canonical states or state metadata.
 */
export function transformSchematic(schematic, { operations, origin, registry } = {}) {
    const normalized = validateOperations(operations);
    if (!schematic || typeof schematic !== 'object' || Array.isArray(schematic)) {
        throw new TypeError('schematic object required');
    }
    const version = requireExactJavaRelease(schematic.version);
    assertAdapter(registry, version);
    const sourceSize = exactVector(schematic.size, 'size', true);
    const target = exactVector(origin ?? schematic.origin ?? { x: 0, y: 0, z: 0 }, 'origin');
    const offset = exactVector(schematic.offset ?? { x: 0, y: 0, z: 0 }, 'offset');
    const hasAnchor = schematic.anchor !== undefined && schematic.anchor !== null;
    // Without a custom pivot, origin remains the transformed grid minimum. The
    // implicit grid-origin terms T(cell + Offset) - T(Offset) cancel Offset.
    let destinationOrigin = target;
    if (hasAnchor) {
        const anchor = exactVector(schematic.anchor, 'anchor');
        if (anchor.x < 0 || anchor.x >= sourceSize.x || anchor.y < 0 || anchor.y >= sourceSize.y
            || anchor.z < 0 || anchor.z >= sourceSize.z) {
            throw new RangeError('anchor must be within the declared schematic grid');
        }
        // Sponge Offset appears in both affine terms and cancels. Avoid adding it
        // to the anchor: valid safe-integer inputs can produce an inexact sum.
        const pivot = transformVector(anchor, normalized);
        const transformBase = transformCoordinate({ x: 0, y: 0, z: 0 }, sourceSize, normalized);
        const transformedAnchor = { x: pivot.x + transformBase.x,
            y: pivot.y + transformBase.y, z: pivot.z + transformBase.z };
        destinationOrigin = { x: target.x - transformedAnchor.x,
            y: target.y - transformedAnchor.y, z: target.z - transformedAnchor.z };
    }
    const volume = sourceSize.x * sourceSize.y * sourceSize.z;
    if (!Number.isSafeInteger(volume) || volume > MAX_VOLUME) throw new RangeError('unsafe or excessive schematic volume');
    if (!Array.isArray(schematic.cells) || schematic.cells.length !== volume) {
        throw new TypeError('schematic must contain every cell, including air');
    }

    let transformedSize = { ...sourceSize };
    for (const operation of normalized) {
        if (operation === 'rotate90' || operation === 'rotate270') {
            transformedSize = { x: transformedSize.z, y: transformedSize.y, z: transformedSize.x };
        }
    }
    for (const key of ['x', 'y', 'z']) {
        if (!Number.isSafeInteger(destinationOrigin[key] + transformedSize[key] - 1)) {
            throw new RangeError('unsafe transformed coordinate bounds');
        }
    }

    const session = { indexes: new Map(), states: 0 };
    const cells = new Array(volume);
    for (let sourceIndex = 0; sourceIndex < volume; sourceIndex++) {
        if (!Object.hasOwn(schematic.cells, sourceIndex)) throw new TypeError(`missing schematic cell ${sourceIndex}`);
        const y = Math.floor(sourceIndex / (sourceSize.x * sourceSize.z));
        const withinLayer = sourceIndex % (sourceSize.x * sourceSize.z);
        let x = withinLayer % sourceSize.x;
        let z = Math.floor(withinLayer / sourceSize.x);
        let currentSize = { ...sourceSize };
        for (const operation of normalized) {
            if (operation === 'rotate90') {
                [x, z] = [currentSize.z - 1 - z, x];
                currentSize = { x: currentSize.z, y: currentSize.y, z: currentSize.x };
            } else if (operation === 'rotate180') {
                x = currentSize.x - 1 - x;
                z = currentSize.z - 1 - z;
            } else if (operation === 'rotate270') {
                [x, z] = [z, currentSize.x - 1 - x];
                currentSize = { x: currentSize.z, y: currentSize.y, z: currentSize.x };
            } else if (operation === 'reflectX') {
                x = currentSize.x - 1 - x;
            } else {
                z = currentSize.z - 1 - z;
            }
        }
        if (x < 0 || x >= transformedSize.x || z < 0 || z >= transformedSize.z || y >= transformedSize.y) {
            throw new Error('transformed cell out of bounds');
        }
        const index = (y * transformedSize.z + z) * transformedSize.x + x;
        if (!Number.isSafeInteger(index) || index < 0 || index >= volume || cells[index]) {
            throw new Error('non-bijective schematic transform');
        }
        const state = transformState(schematic.cells[sourceIndex], normalized, registry, session);
        cells[index] = {
            index,
            position: { x: destinationOrigin.x + x, y: destinationOrigin.y + y, z: destinationOrigin.z + z },
            ...state,
        };
    }
    if (cells.some((cell) => cell === undefined)) throw new Error('incomplete schematic transform');
    return { version, size: transformedSize, origin: destinationOrigin, cells };
}
