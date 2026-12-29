import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assertProbeBuilderIdentity,
    createAirCleanupBoxes,
    executeSandboxAirCleanup,
    LIVE_SANDBOX_BOUNDS,
    LIVE_SANDBOX_IDENTITY,
    LIVE_SANDBOX_MAX_FILL_VOLUME,
    LiveSandboxSafetyError,
    quiesceSandboxBuild,
    runWithSandboxCleanup,
    validateSandboxMutationPlan,
    validateSandboxRconCommand,
} from './helpers/live-sandbox-safety.mjs';

const sandboxCells = [
    { x: -114, y: 156, z: 40 },
    { x: -14, y: 256, z: 140 },
];

function assertSafetyCode(callback, code) {
    assert.throws(callback, (error) => error instanceof LiveSandboxSafetyError && error.code === code);
}

test('mutation preflight accepts inclusive sandbox endpoints for build, access, support, and cleanup', () => {
    const plan = validateSandboxMutationPlan({
        buildCells: [sandboxCells[0]],
        accessLocations: [sandboxCells[1]],
        supportLocations: [sandboxCells[0], sandboxCells[1]],
        cleanupBoxes: [{ from: sandboxCells[0], to: sandboxCells[1] }],
    });
    assert.equal(plan.buildCells.length, 1);
    assert.equal(plan.accessLocations[0].y, LIVE_SANDBOX_BOUNDS.max.y);
    assert.deepEqual(plan.cleanupBoxes[0].from, LIVE_SANDBOX_BOUNDS.min);
    assert.deepEqual(plan.cleanupBoxes[0].to, LIVE_SANDBOX_BOUNDS.max);
});

test('mutation preflight rejects out-of-bounds build, access, support, and cleanup extents', () => {
    for (const [key, point] of [
        ['buildCells', { x: -115, y: 156, z: 40 }],
        ['accessLocations', { x: -14, y: 257, z: 140 }],
        ['supportLocations', { x: -64, y: 155, z: 90 }],
    ]) {
        assertSafetyCode(() => validateSandboxMutationPlan({ [key]: [point] }), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    }
    assertSafetyCode(() => validateSandboxMutationPlan({
        cleanupBoxes: [{ from: { x: -64, y: 155, z: 90 }, to: { x: -64, y: 156, z: 90 } }],
    }), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    assertSafetyCode(() => validateSandboxMutationPlan({ buildCells: [{ x: 0, y: 10, z: Number.NaN }] }),
        'LIVE_SANDBOX_INVALID_COORDINATE');
});

test('only a permission-level-zero ProbeBuilder identity is accepted', () => {
    assert.equal(assertProbeBuilderIdentity({ username: LIVE_SANDBOX_IDENTITY, permissionLevel: 0 }), true);
    for (const client of [
        { username: 'Alice', permissionLevel: 0 },
        { username: 'Andy', permissionLevel: 0 },
        { username: LIVE_SANDBOX_IDENTITY, permissionLevel: 4 },
        { username: LIVE_SANDBOX_IDENTITY },
    ]) {
        assertSafetyCode(() => assertProbeBuilderIdentity(client),
            client.username === LIVE_SANDBOX_IDENTITY ? 'LIVE_SANDBOX_OPERATOR_OR_UNKNOWN' : 'LIVE_SANDBOX_FORBIDDEN_IDENTITY');
    }
});

test('RCON allowlist permits only ProbeBuilder setup and bounded air fills', () => {
    assert.equal(validateSandboxRconCommand('/gamemode creative ProbeBuilder'), 'gamemode creative ProbeBuilder');
    assert.equal(validateSandboxRconCommand('tp ProbeBuilder -64 156 90'), 'tp ProbeBuilder -64 156 90');
    assert.equal(validateSandboxRconCommand('fill -114 156 40 -14 158 140 air'),
        'fill -114 156 40 -14 158 140 air');
    for (const command of [
        'op ProbeBuilder',
        'gamemode creative Alice',
        'tp Alice -64 156 90',
        'give ProbeBuilder diamond',
        'setblock -64 156 90 stone',
        'fill -64 155 90 -64 156 90 air',
        'fill -115 156 40 -14 156 40 air',
        'fill -64 156 90 -64 156 90 stone',
    ]) {
        assertSafetyCode(() => validateSandboxRconCommand(command),
            command.startsWith('fill') && command.includes('155') || command.includes('-115')
                ? 'LIVE_SANDBOX_OUT_OF_BOUNDS' : 'LIVE_SANDBOX_FORBIDDEN_COMMAND');
    }
});

test('cleanup boxes stay above y=155 and under the server fill-volume limit', () => {
    const boxes = createAirCleanupBoxes();
    assert.ok(boxes.length > 1);
    let volume = 0;
    for (const { from, to } of boxes) {
        const boxVolume = (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1);
        assert.ok(boxVolume <= LIVE_SANDBOX_MAX_FILL_VOLUME);
        assert.ok(from.y >= 156 && to.y <= 256);
        assert.ok(from.x >= -114 && to.x <= -14);
        assert.ok(from.z >= 40 && to.z <= 140);
        volume += boxVolume;
    }
    assert.equal(volume, 101 ** 3, 'partition covers the full sandbox without omitted or overlapping volume');
    assert.deepEqual(createAirCleanupBoxes(), boxes, 'partition ordering is deterministic');
    assert.ok(createAirCleanupBoxes({ maxVolume: 1000 }).every((box) => {
        const { from, to } = box;
        return (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1) <= 1000;
    }));
    assertSafetyCode(() => createAirCleanupBoxes({ maxVolume: LIVE_SANDBOX_MAX_FILL_VOLUME + 1 }),
        'LIVE_SANDBOX_INVALID_FILL_LIMIT');
    assertSafetyCode(() => validateSandboxRconCommand('fill -114 156 40 -14 159 140 air'),
        'LIVE_SANDBOX_FILL_TOO_LARGE');
});

test('quiescence stops the active build and drains it before cleanup proceeds', async () => {
    const events = [];
    await quiesceSandboxBuild({
        stopBuild: () => { events.push('stop'); },
        waitForIdle: () => { events.push('idle'); },
    });
    assert.deepEqual(events, ['stop', 'idle']);
});

test('finally wrapper rejects unavailable quiescence callbacks before running or cleaning up', async () => {
    const omitted = Symbol('omitted');
    for (const [callbackName, invalidValue] of [
        ['stopBuild', omitted],
        ['stopBuild', null],
        ['waitForIdle', omitted],
        ['waitForIdle', null],
    ]) {
        const events = [];
        const options = {
            cleanupBoxes: [],
            run: () => { events.push('run'); },
            stopBuild: () => { events.push('stop'); },
            waitForIdle: () => { events.push('idle'); },
            cleanup: () => { events.push('cleanup'); },
            disconnect: () => { events.push('disconnect'); },
        };
        if (invalidValue === omitted) delete options[callbackName];
        else options[callbackName] = invalidValue;

        await assert.rejects(runWithSandboxCleanup(options), (error) =>
            error instanceof LiveSandboxSafetyError && error.code === 'LIVE_SANDBOX_QUIESCENCE_UNAVAILABLE');
        assert.deepEqual(events, [], `${callbackName} must be validated before run or cleanup`);
    }
});

test('air cleanup attempts every validated fill and reports all failures', async () => {
    const boxes = [
        { from: { x: -114, y: 156, z: 40 }, to: { x: -114, y: 156, z: 40 } },
        { from: { x: -14, y: 256, z: 140 }, to: { x: -14, y: 256, z: 140 } },
    ];
    const attempted = [];
    await assert.rejects(executeSandboxAirCleanup({ boxes, executeCommand: (command) => {
        attempted.push(command);
        if (attempted.length === 1) throw new Error('first fill unavailable');
    } }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 1);
        assert.match(error.errors[0].message, /first fill unavailable/);
        return true;
    });
    assert.deepEqual(attempted, [
        'fill -114 156 40 -114 156 40 air',
        'fill -14 256 140 -14 256 140 air',
    ]);
});

test('finally cleanup waits for quiescence, disconnects, and preserves operation plus cleanup errors', async () => {
    const originalError = new Error('build assertion failed');
    const cleanupError = new Error('cleanup fill failed');
    const events = [];
    const cleanupBoxes = [{
        from: { x: -114, y: 156, z: 40 }, to: { x: -114, y: 156, z: 40 },
    }];
    await assert.rejects(runWithSandboxCleanup({
        cleanupBoxes,
        run: () => { events.push('run'); throw originalError; },
        stopBuild: () => { events.push('stop'); },
        waitForIdle: () => { events.push('idle'); },
        cleanup: (boxes) => { events.push('cleanup'); assert.deepEqual(boxes, cleanupBoxes); throw cleanupError; },
        disconnect: () => { events.push('disconnect'); },
    }), (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.cause, originalError);
        assert.deepEqual(error.errors, [originalError, cleanupError]);
        return true;
    });
    assert.deepEqual(events, ['run', 'stop', 'idle', 'cleanup', 'disconnect']);
});

test('finally cleanup never clears while a build has not reached quiescence', async () => {
    const events = [];
    await assert.rejects(runWithSandboxCleanup({
        cleanupBoxes: [],
        run: () => 'built',
        stopBuild: () => { events.push('stop'); },
        waitForIdle: async () => { events.push('idle'); throw new Error('build is still active'); },
        cleanup: async () => { events.push('cleanup'); },
        disconnect: async () => { events.push('disconnect'); },
    }), (error) => error instanceof AggregateError && /cleanup failed/.test(error.message));
    assert.deepEqual(events, ['stop', 'idle', 'disconnect']);
});
