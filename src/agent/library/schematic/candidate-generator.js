const MAX_RADIUS = 16;

const compareOffsets = (left, right) => left.distanceSquared - right.distanceSquared || left.dx - right.dx || left.dz - right.dz;
const candidateError = (message) => new RangeError(message);

function validateSampling({ radius, step, strategy, bisectDepth }) {
    if (!Number.isSafeInteger(radius) || radius < 0 || radius > MAX_RADIUS) {
        throw candidateError(`candidate radius must be an integer from 0 to ${MAX_RADIUS}`);
    }
    if (!Number.isSafeInteger(step) || step < 1 || step > MAX_RADIUS) {
        throw candidateError(`candidate step must be an integer from 1 to ${MAX_RADIUS}`);
    }
    if (!['all', 'stepped', 'bisect'].includes(strategy)) {
        throw candidateError('candidate strategy must be all, stepped, or bisect');
    }
    if (!Number.isSafeInteger(bisectDepth) || bisectDepth < 0 || bisectDepth > 3) {
        throw candidateError('candidate bisect depth must be an integer from 0 to 3');
    }
}

const offset = (dx, dz) => {
    const normalizedX = dx === 0 ? 0 : dx;
    const normalizedZ = dz === 0 ? 0 : dz;
    return Object.freeze({ dx: normalizedX, dz: normalizedZ,
        distanceSquared: normalizedX * normalizedX + normalizedZ * normalizedZ });
};

function allOffsets(radius) {
    const offsets = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            if (dx * dx + dz * dz <= radius * radius) offsets.push(offset(dx, dz));
        }
    }
    offsets.sort(compareOffsets);
    return offsets;
}

function steppedOffsets(radius, step) {
    return allOffsets(radius).filter(({ dx, dz }) => dx % step === 0 && dz % step === 0);
}

function rectangleIntersectsDisk(rectangle, radiusSquared) {
    const nearestX = Math.max(rectangle.minX, Math.min(0, rectangle.maxX));
    const nearestZ = Math.max(rectangle.minZ, Math.min(0, rectangle.maxZ));
    return nearestX * nearestX + nearestZ * nearestZ <= radiusSquared;
}

function rectangleRepresentative(rectangle, radiusSquared) {
    const midpointX2 = rectangle.minX + rectangle.maxX;
    const midpointZ2 = rectangle.minZ + rectangle.maxZ;
    let best = null;
    for (let dx = rectangle.minX; dx <= rectangle.maxX; dx++) {
        for (let dz = rectangle.minZ; dz <= rectangle.maxZ; dz++) {
            const distanceSquared = dx * dx + dz * dz;
            if (distanceSquared > radiusSquared) continue;
            const midpointDistanceSquared = (2 * dx - midpointX2) ** 2 + (2 * dz - midpointZ2) ** 2;
            if (!best || midpointDistanceSquared < best.midpointDistanceSquared ||
                (midpointDistanceSquared === best.midpointDistanceSquared && (dx < best.dx || (dx === best.dx && dz < best.dz)))) {
                best = { dx, dz, distanceSquared, midpointDistanceSquared };
            }
        }
    }
    return best && offset(best.dx, best.dz);
}

function splitRange(min, max, step) {
    if (max - min + 1 <= step) return [[min, max]];
    const midpoint = Math.floor((min + max) / 2);
    return [[min, midpoint], [midpoint + 1, max]];
}

function bisectOffsets(radius, step, bisectDepth) {
    const radiusSquared = radius * radius;
    let level = [{ minX: -radius, maxX: radius, minZ: -radius, maxZ: radius, depth: 0 }];
    const generated = [];
    const seen = new Set();
    while (level.length > 0) {
        const representatives = [];
        const next = [];
        for (const rectangle of level) {
            if (!rectangleIntersectsDisk(rectangle, radiusSquared)) continue;
            const representative = rectangleRepresentative(rectangle, radiusSquared);
            if (representative) representatives.push(representative);
            const spanX = rectangle.maxX - rectangle.minX + 1;
            const spanZ = rectangle.maxZ - rectangle.minZ + 1;
            if (rectangle.depth >= bisectDepth || (spanX <= step && spanZ <= step)) continue;
            const xRanges = splitRange(rectangle.minX, rectangle.maxX, step);
            const zRanges = splitRange(rectangle.minZ, rectangle.maxZ, step);
            for (const [minX, maxX] of xRanges) {
                for (const [minZ, maxZ] of zRanges) {
                    const child = { minX, maxX, minZ, maxZ, depth: rectangle.depth + 1 };
                    if (rectangleIntersectsDisk(child, radiusSquared)) next.push(child);
                }
            }
        }
        representatives.sort(compareOffsets);
        for (const candidate of representatives) {
            const key = `${candidate.dx},${candidate.dz}`;
            if (!seen.has(key)) {
                seen.add(key);
                generated.push(candidate);
            }
        }
        level = next;
    }
    return generated;
}

/** Return the deterministic circular horizontal sample, ordered by distance then X/Z. */
export function candidateOffsets({ radius = 4, step = 2, strategy = 'stepped', bisectDepth = 2 } = {}) {
    validateSampling({ radius, step, strategy, bisectDepth });
    const offsets = strategy === 'all' ? allOffsets(radius) :
        strategy === 'stepped' ? steppedOffsets(radius, step) : bisectOffsets(radius, step, bisectDepth);
    return Object.freeze(offsets);
}

function* verticalOffsets({ minShift, maxShift, step, strategy, bisectDepth, allowNegative }) {
    if (!Number.isSafeInteger(minShift) || !Number.isSafeInteger(maxShift) || minShift < 0 || maxShift < minShift) {
        throw candidateError('vertical candidate bounds must be ordered nonnegative safe integers');
    }
    validateSampling({ radius: 0, step, strategy, bisectDepth });
    if (strategy === 'all') {
        for (let amount = Math.max(1, minShift); amount <= maxShift; amount++) {
            yield amount;
            if (allowNegative) yield -amount;
        }
        return;
    }
    if (strategy === 'stepped') {
        const first = Math.max(step, Math.ceil(Math.max(1, minShift) / step) * step);
        for (let amount = first; amount <= maxShift; amount += step) {
            yield amount;
            if (allowNegative) yield -amount;
        }
        return;
    }

    // Bisect samples deterministic interval representatives, refining at most the configured depth.
    const magnitudes = new Set();
    let level = [[Math.max(1, minShift), maxShift]];
    for (let depth = 0; depth <= bisectDepth && level.length; depth++) {
        const next = [];
        for (const [low, high] of level) {
            const middle = Math.floor((low + high) / 2);
            for (const amount of [middle, low, high]) {
                if (amount >= low && amount <= high) magnitudes.add(amount);
            }
            if (depth < bisectDepth && high - low > step) {
                const split = Math.floor((low + high) / 2);
                next.push([low, split], [split + 1, high]);
            }
        }
        level = next;
    }
    for (const amount of [...magnitudes].sort((a, b) => a - b)) {
        yield amount;
        if (allowNegative) yield -amount;
    }
}

/**
 * Lazily emit anchor origins in requested scope order. The origin is first, horizontal
 * candidates use the sampled disk, and vertical candidates use bounded signed shifts.
 */
export function* generateCandidateOrigins({ origin, scopes = ['origin', 'disk'], radius = 4, step = 2,
    strategy = 'stepped', bisectDepth = 2, minVerticalShift = 1, maxVerticalShift = 0,
    allowNegativeVertical = true, minY, maxY } = {}) {
    if (!origin || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(origin[axis]))) {
        throw new TypeError('candidate origin must contain safe integer coordinates');
    }
    if (!Array.isArray(scopes) || scopes.some((scope) => !['origin', 'disk', 'vertical'].includes(scope))) {
        throw new TypeError('candidate scopes must be origin, disk, or vertical');
    }
    if (scopes.includes('vertical') && maxVerticalShift > 0 &&
        (!Number.isSafeInteger(minY) || !Number.isSafeInteger(maxY) || minY > maxY)) {
        throw candidateError('vertical candidate generation requires conservative Y bounds');
    }
    const lowerY = minY ?? origin.y;
    const upperY = maxY ?? origin.y;
    const seen = new Set();
    const make = (dx, dy, dz, scope, distanceSquared) => {
        const candidate = { x: origin.x + dx, y: origin.y + dy, z: origin.z + dz };
        if (![candidate.x, candidate.y, candidate.z].every(Number.isSafeInteger) || candidate.y < minY || candidate.y > maxY) return null;
        const key = `${candidate.x},${candidate.y},${candidate.z}`;
        if (seen.has(key)) return null;
        seen.add(key);
        return Object.freeze({ ...candidate, dx, dy, dz, scope, distanceSquared });
    };

    for (const scope of scopes) {
        if (scope === 'origin') {
            const candidate = make(0, 0, 0, scope, 0);
            if (candidate) yield candidate;
        } else if (scope === 'disk') {
            for (const { dx, dz, distanceSquared } of candidateOffsets({ radius, step, strategy, bisectDepth })) {
                const candidate = make(dx, 0, dz, scope, distanceSquared);
                if (candidate) yield candidate;
            }
        } else {
            const boundedMaxShift = Math.min(maxVerticalShift, Math.max(origin.y - lowerY, upperY - origin.y));
            const shifts = verticalOffsets({ minShift: minVerticalShift, maxShift: boundedMaxShift,
                step, strategy, bisectDepth, allowNegative: allowNegativeVertical });
            for (const dy of shifts) {
                const candidate = make(0, dy, 0, scope, dy * dy);
                if (candidate) yield candidate;
            }
        }
    }
}

/** Lazily emit search surface anchors by height, horizontal distance, signed height, then X/Z. */
export function* generateSurfaceCandidateOrigins({ origin, radius = 4, step = 2,
    strategy = 'stepped', bisectDepth = 2, minY = Number.MIN_SAFE_INTEGER,
    maxY = Number.MAX_SAFE_INTEGER } = {}) {
    if (!origin || !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(origin[axis]))) {
        throw new TypeError('candidate origin must contain safe integer coordinates');
    }
    if (!Number.isSafeInteger(minY) || !Number.isSafeInteger(maxY) || minY > maxY) {
        throw candidateError('surface candidate generation requires ordered safe Y bounds');
    }

    const candidates = [];
    const seen = new Set();
    for (const { dx, dz, distanceSquared } of candidateOffsets({ radius, step, strategy, bisectDepth })) {
        for (const dy of [0, -1, 1, -2, 2, -3, 3]) {
            const candidate = { x: origin.x + dx, y: origin.y + dy, z: origin.z + dz };
            if (![candidate.x, candidate.y, candidate.z].every(Number.isSafeInteger) ||
                candidate.y < minY || candidate.y > maxY) continue;
            const key = `${candidate.x},${candidate.y},${candidate.z}`;
            if (seen.has(key)) continue;
            seen.add(key);
            candidates.push(Object.freeze({ ...candidate, dx, dy, dz, scope: 'surface', distanceSquared }));
        }
    }
    candidates.sort((left, right) => Math.abs(left.dy) - Math.abs(right.dy) ||
        left.distanceSquared - right.distanceSquared || left.dy - right.dy || left.dx - right.dx || left.dz - right.dz);
    yield* candidates;
}
