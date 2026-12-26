import { transformBlockState } from './transforms.js';

const MAX_VOLUME = 1_000_000;
const MAX_REPORTED_DIFFERENCES = 1_000;
const AXIS_TRANSFORM = Object.freeze({ x: 'reflectX', z: 'reflectZ' });

function plainObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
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

function vector(value, label, positive = false) {
    plainObject(value, label);
    const result = {};
    for (const key of ['x', 'y', 'z']) {
        if (!Number.isSafeInteger(value[key]) || (positive && value[key] <= 0)) {
            throw new TypeError(`invalid ${label}.${key}`);
        }
        result[key] = value[key];
    }
    return result;
}

function stateSnapshot(state) {
    plainObject(state, 'schematic cell');
    plainObject(state.properties, 'state properties');
    return {
        name: state.name,
        stateId: state.stateId,
        properties: { ...state.properties },
    };
}

function stateKey(state) {
    return JSON.stringify([
        state.name,
        state.stateId,
        Object.keys(state.properties).sort().map((key) => [key, typeof state.properties[key], state.properties[key]]),
    ]);
}

function worldIndex(position, origin, size) {
    const x = position.x - origin.x;
    const y = position.y - origin.y;
    const z = position.z - origin.z;
    if (x < 0 || x >= size.x || y < 0 || y >= size.y || z < 0 || z >= size.z) {
        throw new RangeError('symmetry region is outside schematic bounds');
    }
    return (y * size.z + z) * size.x + x;
}

function resolveRegion(input, origin, size) {
    const extent = {
        min: { ...origin },
        max: {
            x: origin.x + size.x - 1,
            y: origin.y + size.y - 1,
            z: origin.z + size.z - 1,
        },
    };
    if (input === undefined) return extent;
    plainObject(input, 'region');
    const min = vector(input.min, 'region.min');
    const max = vector(input.max, 'region.max');
    for (const key of ['x', 'y', 'z']) {
        if (min[key] > max[key]) throw new RangeError(`region.min.${key} exceeds region.max.${key}`);
        if (min[key] < extent.min[key] || max[key] > extent.max[key]) {
            throw new RangeError('symmetry region is outside schematic bounds');
        }
    }
    return { min, max };
}

/**
 * Compare stored schematic voxels across a selected X/Z plane. This is deliberately
 * read-only: differences are diagnostic evidence, not proposed edits or build authority.
 */
export function analyzeSymmetry(schematic, {
    axis = 'x',
    plane,
    region,
    registry,
    maxDifferences = 100,
} = {}) {
    plainObject(schematic, 'schematic');
    if (axis !== 'x' && axis !== 'z') throw new TypeError('symmetry axis must be x or z');
    if (!Number.isSafeInteger(maxDifferences) || maxDifferences < 0 || maxDifferences > MAX_REPORTED_DIFFERENCES) {
        throw new RangeError(`maxDifferences must be an integer from 0 to ${MAX_REPORTED_DIFFERENCES}`);
    }

    const version = schematic.version;
    const size = vector(schematic.size, 'size', true);
    const origin = vector(schematic.origin ?? { x: 0, y: 0, z: 0 }, 'origin');
    const volume = size.x * size.y * size.z;
    if (!Number.isSafeInteger(volume) || volume > MAX_VOLUME) {
        throw new RangeError('unsafe or excessive schematic volume');
    }
    if (!Array.isArray(schematic.cells) || schematic.cells.length !== volume) {
        throw new TypeError('schematic must contain every cell, including air');
    }
    for (const key of ['x', 'y', 'z']) {
        if (!Number.isSafeInteger(origin[key] + size[key] - 1)) {
            throw new RangeError('unsafe schematic coordinate bounds');
        }
    }

    const selectedRegion = resolveRegion(region, origin, size);
    const axisMin = selectedRegion.min[axis];
    const axisMax = selectedRegion.max[axis];
    const middle = (axisMin + axisMax) / 2;
    const selectedPlane = plane === undefined ? middle : plane;
    if (typeof selectedPlane !== 'number' || !Number.isSafeInteger(selectedPlane * 2) || selectedPlane !== middle) {
        throw new RangeError('plane must be the exact center of the selected region');
    }

    let comparedPairs = 0;
    let mismatchCount = 0;
    const differences = [];
    const transform = AXIS_TRANSFORM[axis];
    const stateCache = new Map();
    const canonicalState = (state, operations) => {
        const snapshot = stateSnapshot(state);
        const key = (operations[0] ?? 'identity') + ':' + stateKey(snapshot);
        if (!stateCache.has(key)) {
            stateCache.set(key, transformBlockState(snapshot, { operations, version, registry }));
        }
        return stateCache.get(key);
    };

    for (let y = selectedRegion.min.y; y <= selectedRegion.max.y; y++) {
        for (let z = selectedRegion.min.z; z <= selectedRegion.max.z; z++) {
            for (let x = selectedRegion.min.x; x <= selectedRegion.max.x; x++) {
                const position = { x, y, z };
                const coordinate = position[axis];
                const mirrorCoordinate = 2 * selectedPlane - coordinate;
                if (coordinate > mirrorCoordinate) continue;
                const mirroredPosition = { ...position, [axis]: mirrorCoordinate };
                const source = schematic.cells[worldIndex(position, origin, size)];
                const actualMirror = schematic.cells[worldIndex(mirroredPosition, origin, size)];
                const expectedMirror = canonicalState(source, [transform]);
                const actualSnapshot = canonicalState(actualMirror, []);
                comparedPairs++;
                if (stateKey(expectedMirror) !== stateKey(actualSnapshot)) {
                    mismatchCount++;
                    if (differences.length < maxDifferences) {
                        differences.push({
                            sourcePosition: position,
                            mirroredPosition,
                            sourceState: stateSnapshot(source),
                            actualMirroredState: actualSnapshot,
                        });
                    }
                }
            }
        }
    }

    return {
        axis,
        plane: selectedPlane,
        region: selectedRegion,
        comparedPairs,
        matchedPairs: comparedPairs - mismatchCount,
        mismatchCount,
        differences,
        differencesTruncated: mismatchCount > differences.length,
        diagnosticOnly: true,
        intentionalOrNaturalAsymmetryAllowed: true,
        geometryScope: 'stored schematic voxel states; authorship and natural provenance are not inferred',
        vanillaNeighborMechanicsIncluded: false,
        repairProposal: null,
    };
}
