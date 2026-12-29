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
    if (errors.length) throw new AggregateError(errors, `sandbox cleanup failed for ${errors.length} fill command(s)`);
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
