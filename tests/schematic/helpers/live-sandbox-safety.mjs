export const LIVE_SANDBOX_BOUNDS = Object.freeze({
    min: Object.freeze({ x: -114, y: 156, z: 40 }),
    max: Object.freeze({ x: -14, y: 256, z: 140 }),
});
export const LIVE_SANDBOX_MAX_FILL_VOLUME = 32768;
export const LIVE_SANDBOX_IDENTITY = 'ProbeBuilder';

export class LiveSandboxSafetyError extends Error {
    constructor(code, message, options) {
        super(message, options);
        this.name = 'LiveSandboxSafetyError';
        this.code = code;
    }
}

function fail(code, message) {
    throw new LiveSandboxSafetyError(code, message);
}

function validatePoint(point, label) {
    if (!point || typeof point !== 'object' ||
        !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(point[axis]))) {
        fail('LIVE_SANDBOX_INVALID_COORDINATE', `${label} must have integer x, y, and z coordinates`);
    }
    for (const axis of ['x', 'y', 'z']) {
        if (point[axis] < LIVE_SANDBOX_BOUNDS.min[axis] || point[axis] > LIVE_SANDBOX_BOUNDS.max[axis]) {
            fail('LIVE_SANDBOX_OUT_OF_BOUNDS', `${label} coordinate ${axis}=${point[axis]} is outside the authorized sandbox`);
        }
    }
    return Object.freeze({ x: point.x, y: point.y, z: point.z });
}

function validateBox(box, label) {
    if (!box || typeof box !== 'object') fail('LIVE_SANDBOX_INVALID_EXTENT', `${label} must be a box`);
    const from = validatePoint(box.from ?? box.min, `${label}.from`);
    const to = validatePoint(box.to ?? box.max, `${label}.to`);
    for (const axis of ['x', 'y', 'z']) {
        if (from[axis] > to[axis]) fail('LIVE_SANDBOX_INVALID_EXTENT', `${label} has reversed ${axis} endpoints`);
    }
    return Object.freeze({ from, to });
}

function validatePointList(points, label) {
    if (!Array.isArray(points)) fail('LIVE_SANDBOX_INVALID_PLAN', `${label} must be an array`);
    return Object.freeze(points.map((point, index) => validatePoint(point, `${label}[${index}]`)));
}

/** Validate every planned build, access, support, and cleanup mutation before execution. */
export function validateSandboxMutationPlan({
    buildCells = [], accessLocations = [], supportLocations = [], cleanupBoxes = [],
} = {}) {
    if (!Array.isArray(cleanupBoxes)) fail('LIVE_SANDBOX_INVALID_PLAN', 'cleanupBoxes must be an array');
    return Object.freeze({
        buildCells: validatePointList(buildCells, 'buildCells'),
        accessLocations: validatePointList(accessLocations, 'accessLocations'),
        supportLocations: validatePointList(supportLocations, 'supportLocations'),
        cleanupBoxes: Object.freeze(cleanupBoxes.map((box, index) => validateBox(box, `cleanupBoxes[${index}]`))),
    });
}

export function validateSandboxRuntimeAccess(bot, position) {
    const accessLocations = [position];
    const botPosition = bot?.entity?.position;
    if (botPosition) {
        accessLocations.push({
            x: Math.round(botPosition.x),
            y: Math.round(botPosition.y),
            z: Math.round(botPosition.z),
        });
    }
    return validateSandboxMutationPlan({ accessLocations });
}

export function validateSandboxRuntimePlacement(position, temporary = false) {
    return validateSandboxMutationPlan(temporary ? { supportLocations: [position] } : { buildCells: [position] });
}

export function isBlockedCalibrationError(error) {
    return error?.blocked === true || ['LIVE_SANDBOX_FORBIDDEN_IDENTITY', 'LIVE_SANDBOX_OPERATOR_OR_UNKNOWN']
        .includes(error?.code);
}

/** Compare executor journal ownership with fresh world reads before blanket cleanup. */
export async function verifyTemporaryBlockOutcomes({ buildResult, journalRecord, readBlock } = {}) {
    if (typeof readBlock !== 'function') fail('LIVE_SANDBOX_TEMPORARY_STATE_UNAVAILABLE', 'fresh temporary-block reader is required');
    if (!journalRecord || typeof journalRecord !== 'object' || Array.isArray(journalRecord)) {
        fail('LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL', 'temporary-block journal record is required');
    }
    if (!Array.isArray(journalRecord.temporaryBlocks)) {
        fail('LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL', 'temporary-block journal entries must be an array');
    }
    const temporaryBlocks = journalRecord.temporaryBlocks;
    for (const entry of temporaryBlocks) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            fail('LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL', 'temporary-block journal entries must be objects');
        }
        if (!entry.position || typeof entry.position !== 'object' || Array.isArray(entry.position) ||
            !['x', 'y', 'z'].every((axis) => Number.isSafeInteger(entry.position[axis]))) {
            fail('LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL', 'temporary-block journal entry position is required');
        }
        if (typeof entry.expectedState !== 'string' || !entry.expectedState ||
            typeof entry.status !== 'string' || !entry.status) {
            fail('LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL', 'temporary-block journal state and status are required');
        }
    }
    validateSandboxMutationPlan({ supportLocations: temporaryBlocks.map((entry) => entry.position) });

    let unresolvedTemporaryCount = 0;
    let remainingOwnedTemporaryCount = 0;
    for (const entry of temporaryBlocks) {
        if (entry.status !== 'removed') unresolvedTemporaryCount++;
        const observed = await readBlock(entry.position);
        if (!observed || typeof observed.name !== 'string') {
            fail('LIVE_SANDBOX_TEMPORARY_STATE_UNAVAILABLE',
                `fresh temporary-block state is unavailable at ${entry.position.x},${entry.position.y},${entry.position.z}`);
        }
        const actualName = observed.name.replace(/^minecraft:/, '');
        const expectedName = entry.expectedState.replace(/^minecraft:/, '');
        if (actualName === expectedName) {
            remainingOwnedTemporaryCount++;
        } else if (!['air', 'cave_air', 'void_air'].includes(actualName)) {
            fail('LIVE_SANDBOX_TEMPORARY_STATE_MISMATCH',
                `temporary block expected=${expectedName} or air actual=${actualName} at ${entry.position.x},${entry.position.y},${entry.position.z}`);
        }
    }
    const executorUnresolved = buildResult?.unresolvedTemporaryCount ?? 0;
    const executorRemainingOwned = buildResult?.remainingOwnedTemporaryCount ?? 0;
    if (executorUnresolved !== unresolvedTemporaryCount) {
        fail('LIVE_SANDBOX_TEMPORARY_COUNT_MISMATCH',
            `executor unresolved temporary count expected=${unresolvedTemporaryCount} actual=${executorUnresolved}`);
    }
    if (executorRemainingOwned !== remainingOwnedTemporaryCount) {
        fail('LIVE_SANDBOX_TEMPORARY_COUNT_MISMATCH',
            `executor remaining owned temporary count expected=${remainingOwnedTemporaryCount} actual=${executorRemainingOwned}`);
    }
    return Object.freeze({ unresolvedTemporaryCount, remainingOwnedTemporaryCount });
}

export function sanitizeSandboxCleanupOutcomes(outcomes, sanitize) {
    if (!Array.isArray(outcomes) || typeof sanitize !== 'function') {
        fail('LIVE_SANDBOX_CLEANUP_UNAVAILABLE', 'cleanup outcomes and a sanitizer are required');
    }
    return Object.freeze(outcomes.map(({ command, status, error }) => Object.freeze({
        command, status, ...(error ? { error: sanitize(error.message) } : {}),
    })));
}

function span(from, to, axis) {
    return to[axis] - from[axis] + 1;
}

/** Partition the full authorized airspace into deterministic, volume-limited /fill boxes. */
export function createAirCleanupBoxes({ bounds = LIVE_SANDBOX_BOUNDS, maxVolume = LIVE_SANDBOX_MAX_FILL_VOLUME } = {}) {
    if (!Number.isSafeInteger(maxVolume) || maxVolume < 1 || maxVolume > LIVE_SANDBOX_MAX_FILL_VOLUME) {
        fail('LIVE_SANDBOX_INVALID_FILL_LIMIT', `maxVolume must be between 1 and ${LIVE_SANDBOX_MAX_FILL_VOLUME}`);
    }
    const area = validateBox({ from: bounds?.min, to: bounds?.max }, 'cleanup bounds');
    const xSize = span(area.from, area.to, 'x');
    const zSize = span(area.from, area.to, 'z');
    const ySize = span(area.from, area.to, 'y');
    const xChunk = Math.min(xSize, maxVolume);
    const zChunk = Math.min(zSize, Math.floor(maxVolume / xChunk));
    const yChunk = Math.min(ySize, Math.floor(maxVolume / (xChunk * zChunk)));
    const boxes = [];
    for (let y = area.from.y; y <= area.to.y; y += yChunk) {
        for (let z = area.from.z; z <= area.to.z; z += zChunk) {
            for (let x = area.from.x; x <= area.to.x; x += xChunk) {
                boxes.push(Object.freeze({
                    from: Object.freeze({ x, y, z }),
                    to: Object.freeze({
                        x: Math.min(x + xChunk - 1, area.to.x),
                        y: Math.min(y + yChunk - 1, area.to.y),
                        z: Math.min(z + zChunk - 1, area.to.z),
                    }),
                }));
            }
        }
    }
    return Object.freeze(boxes);
}

function boxVolume(box) {
    return span(box.from, box.to, 'x') * span(box.from, box.to, 'y') * span(box.from, box.to, 'z');
}

function formatFill(box) {
    const { from, to } = box;
    return `fill ${from.x} ${from.y} ${from.z} ${to.x} ${to.y} ${to.z} air`;
}

/** Return a normalized command only when it is within the disposable sandbox allowlist. */
export function validateSandboxRconCommand(command) {
    if (typeof command !== 'string') fail('LIVE_SANDBOX_FORBIDDEN_COMMAND', 'RCON command must be a string');
    const normalized = command.trim().replace(/^\//, '').replace(/\s+/g, ' ');
    if (normalized === `gamemode creative ${LIVE_SANDBOX_IDENTITY}` ||
        normalized === `tp ${LIVE_SANDBOX_IDENTITY} -64 156 90`) return normalized;

    const parts = normalized.split(' ');
    if (parts.length === 8 && parts[0] === 'fill' && parts[7] === 'air' &&
        parts.slice(1, 7).every((value) => /^-?\d+$/.test(value))) {
        const values = parts.slice(1, 7).map(Number);
        if (values.some((value) => !Number.isSafeInteger(value))) {
            fail('LIVE_SANDBOX_FORBIDDEN_COMMAND', 'fill coordinates must be safe integers');
        }
        const box = validateBox({
            from: { x: values[0], y: values[1], z: values[2] },
            to: { x: values[3], y: values[4], z: values[5] },
        }, 'fill extent');
        if (boxVolume(box) > LIVE_SANDBOX_MAX_FILL_VOLUME) {
            fail('LIVE_SANDBOX_FILL_TOO_LARGE', `fill volume ${boxVolume(box)} exceeds ${LIVE_SANDBOX_MAX_FILL_VOLUME}`);
        }
        return formatFill(box);
    }
    fail('LIVE_SANDBOX_FORBIDDEN_COMMAND', 'RCON command is outside the authorized ProbeBuilder allowlist');
}

/** Bind RCON dispatch to the validated command allowlist instead of exposing the raw client. */
export function createSandboxRconExecutor({ sendCommand } = {}) {
    if (typeof sendCommand !== 'function') fail('LIVE_SANDBOX_RCON_UNAVAILABLE', 'authenticated RCON command callback is required');
    return async (command) => await sendCommand(validateSandboxRconCommand(command));
}

const HORIZONTAL_DIRECTIONS = Object.freeze([
    { facing: 'north', dx: 0, dz: -1 }, { facing: 'east', dx: 1, dz: 0 },
    { facing: 'south', dx: 0, dz: 1 }, { facing: 'west', dx: -1, dz: 0 },
]);

/** Derive bottom-perimeter outward stair expectations from transformed footprint geometry. */
export function deriveBottomPerimeterStairMap(schematic) {
    if (!schematic || !Array.isArray(schematic.cells) || schematic.cells.length === 0) {
        fail('LIVE_SANDBOX_INVALID_SCHEMATIC', 'transformed schematic cells are required');
    }
    const cells = schematic.cells.filter((cell) => cell && cell.name && cell.position &&
        !/^(?:minecraft:)?(?:air|cave_air|void_air)$/.test(cell.name));
    if (cells.length === 0) fail('LIVE_SANDBOX_EMPTY_SCHEMATIC', 'transformed schematic has no occupied cells');
    const bottomY = Math.min(...cells.map(({ position }) => position.y));
    const bottom = cells.filter(({ position }) => position.y === bottomY);
    const minX = Math.min(...bottom.map(({ position }) => position.x));
    const maxX = Math.max(...bottom.map(({ position }) => position.x));
    const minZ = Math.min(...bottom.map(({ position }) => position.z));
    const maxZ = Math.max(...bottom.map(({ position }) => position.z));
    const centerX = (minX + maxX) / 2;
    const centerZ = (minZ + maxZ) / 2;
    const occupied = new Set(bottom.map(({ position }) => `${position.x},${position.z}`));
    const stairs = bottom.filter(({ name }) => /(?:^|:)[a-z0-9_]*stairs$/.test(name));
    if (stairs.length === 0) fail('LIVE_SANDBOX_EMPTY_STAIR_MAP', 'transformed bottom layer has no perimeter stairs');

    const expected = stairs.filter(({ position }) => position.x === minX || position.x === maxX ||
        position.z === minZ || position.z === maxZ).map((cell) => {
        const { x, y, z } = cell.position;
        const dx = x - centerX;
        const dz = z - centerZ;
        const xEdge = minX !== maxX && (x === minX || x === maxX);
        const zEdge = minZ !== maxZ && (z === minZ || z === maxZ);
        if ((xEdge && zEdge) || (!xEdge && !zEdge && Math.abs(dx) === Math.abs(dz))) {
            fail('LIVE_SANDBOX_AMBIGUOUS_STAIR_OUTWARD', `stair outward direction is geometrically ambiguous at ${x},${y},${z}`);
        }
        const outward = xEdge ? (x === maxX ? 'east' : 'west')
            : zEdge ? (z === maxZ ? 'south' : 'north')
                : Math.abs(dx) > Math.abs(dz) ? (dx > 0 ? 'east' : 'west')
                    : (dz > 0 ? 'south' : 'north');
        if (cell.properties?.half !== 'top') {
            fail('LIVE_SANDBOX_EXPECTED_BOTTOM_STAIR_NOT_TOP', `expected transformed top-half stair at ${x},${y},${z}`);
        }
        if (!HORIZONTAL_DIRECTIONS.some(({ facing }) => facing === outward)) {
            fail('LIVE_SANDBOX_INVALID_STAIR_FACING', `invalid outward cardinal at ${x},${y},${z}`);
        }
        const expectedNeighbor = `${x + HORIZONTAL_DIRECTIONS.find(({ facing }) => facing === outward).dx},${z + HORIZONTAL_DIRECTIONS.find(({ facing }) => facing === outward).dz}`;
        if (occupied.has(expectedNeighbor)) {
            fail('LIVE_SANDBOX_STAIR_NOT_OUTWARD', `geometric outward side is occupied at ${x},${y},${z}`);
        }
        return Object.freeze({ position: Object.freeze({ x, y, z }), name: cell.name,
            half: 'top', facing: outward });
    });
    if (expected.length === 0) fail('LIVE_SANDBOX_EMPTY_STAIR_MAP', 'transformed bottom perimeter stair map is empty');
    return Object.freeze(expected);
}

/** Read fresh block state until every independently expected stair matches or the deadline expires. */
export async function observeExpectedStairs({ expected, readBlock, timeoutMs = 5000, pollMs = 100 } = {}) {
    if (!Array.isArray(expected) || expected.length === 0 || typeof readBlock !== 'function' ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(pollMs) || pollMs < 1) {
        fail('LIVE_SANDBOX_INVALID_STAIR_OBSERVATION', 'nonempty expectations, fresh block reader, and bounded polling are required');
    }
    const deadline = Date.now() + timeoutMs;
    let observed = [];
    while (true) {
        observed = [];
        let matches = true;
        for (const target of expected) {
            const block = await readBlock(target.position);
            const properties = typeof block?.getProperties === 'function' ? block.getProperties() : block?.properties ?? {};
            const actual = { position: target.position, name: block?.name ?? null,
                half: properties.half ?? null, facing: properties.facing ?? null };
            observed.push(actual);
            if (!block || block.name?.replace(/^minecraft:/, '') !== target.name.replace(/^minecraft:/, '') ||
                actual.half !== 'top' || actual.facing !== target.facing) matches = false;
        }
        if (matches) return Object.freeze(observed.map((item) => Object.freeze(item)));
        if (Date.now() >= deadline) {
            const error = new LiveSandboxSafetyError('LIVE_SANDBOX_STAIR_STATE_MISMATCH', 'fresh server stair state differs from the expected bottom-perimeter map');
            error.observed = observed;
            throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - Date.now()))));
    }
}

/** Require a positively identified, non-operator disposable bot before any live session. */
export function assertProbeBuilderIdentity(client) {
    const username = client?.username ?? client?.player?.username;
    const permissionLevel = client?.permissionLevel ?? client?.player?.permissionLevel;
    if (username !== LIVE_SANDBOX_IDENTITY) {
        fail('LIVE_SANDBOX_FORBIDDEN_IDENTITY', `only ${LIVE_SANDBOX_IDENTITY} may connect to the live sandbox`);
    }
    if (permissionLevel !== 0) {
        fail('LIVE_SANDBOX_OPERATOR_OR_UNKNOWN', `${LIVE_SANDBOX_IDENTITY} must be verified as a non-operator (permission level 0)`);
    }
    return true;
}

/** Stop placement and wait for its in-flight work to drain before cleanup can begin. */
export async function quiesceSandboxBuild({ stopBuild, waitForIdle }) {
    if (typeof stopBuild !== 'function' || typeof waitForIdle !== 'function') {
        fail('LIVE_SANDBOX_QUIESCENCE_UNAVAILABLE', 'stopBuild and waitForIdle callbacks are required');
    }
    await stopBuild();
    await waitForIdle();
}

/** Execute every validated bounded air fill, preserving all individual command failures. */
export async function executeSandboxAirCleanup({ executeCommand, boxes }) {
    if (typeof executeCommand !== 'function') fail('LIVE_SANDBOX_CLEANUP_UNAVAILABLE', 'executeCommand callback is required');
    const plan = validateSandboxMutationPlan({ cleanupBoxes: boxes });
    const outcomes = [];
    const errors = [];
    for (const box of plan.cleanupBoxes) {
        const command = validateSandboxRconCommand(formatFill(box));
        try {
            await executeCommand(command);
            outcomes.push({ command, status: 'completed' });
        } catch (error) {
            errors.push(error);
            outcomes.push({ command, status: 'failed', error });
        }
    }
    if (errors.length) {
        throw Object.assign(new AggregateError(errors, `sandbox cleanup failed for ${errors.length} fill command(s)`), { outcomes });
    }
    return outcomes;
}

/** Run an operation with an established, quiesced, bounded cleanup path and preserved errors. */
export async function runWithSandboxCleanup({
    run, stopBuild, waitForIdle, cleanup, disconnect, cleanupBoxes = createAirCleanupBoxes(),
}) {
    if (typeof run !== 'function' || typeof cleanup !== 'function') {
        fail('LIVE_SANDBOX_CLEANUP_UNAVAILABLE', 'run and cleanup callbacks are required');
    }
    if (typeof stopBuild !== 'function' || typeof waitForIdle !== 'function') {
        fail('LIVE_SANDBOX_QUIESCENCE_UNAVAILABLE', 'stopBuild and waitForIdle callbacks are required');
    }
    const plan = validateSandboxMutationPlan({ cleanupBoxes });
    let result;
    let primaryError;
    try {
        result = await run();
    } catch (error) {
        primaryError = error;
    }

    const cleanupErrors = [];
    let quiescent = false;
    try {
        await quiesceSandboxBuild({ stopBuild, waitForIdle });
        quiescent = true;
    } catch (error) {
        cleanupErrors.push(error);
    }
    if (quiescent) {
        try {
            await cleanup(plan.cleanupBoxes);
        } catch (error) {
            cleanupErrors.push(error);
        }
    }
    if (typeof disconnect === 'function') {
        try {
            await disconnect();
        } catch (error) {
            cleanupErrors.push(error);
        }
    }

    if (primaryError && cleanupErrors.length) {
        throw new AggregateError([primaryError, ...cleanupErrors], 'sandbox operation and cleanup failed', { cause: primaryError });
    }
    if (primaryError) throw primaryError;
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'sandbox cleanup failed');
    return result;
}
