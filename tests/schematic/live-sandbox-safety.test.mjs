import assert from 'node:assert/strict';
import test from 'node:test';
import {
    assertProbeBuilderIdentity,
    createSandboxRconExecutor,
    createAirCleanupBoxes,
    deriveBottomPerimeterStairMap,
    executeSandboxAirCleanup,
    LIVE_SANDBOX_BOUNDS,
    LIVE_SANDBOX_IDENTITY,
    LIVE_SANDBOX_MAX_FILL_VOLUME,
    LiveSandboxSafetyError,
    observeExpectedStairs,
    isBlockedCalibrationError,
    quiesceSandboxBuild,
    runWithSandboxCleanup,
    sanitizeSandboxCleanupOutcomes,
    validateSandboxMutationPlan,
    validateSandboxRconCommand,
    validateSandboxRuntimeAccess,
    validateSandboxRuntimePlacement,
    verifyTemporaryBlockOutcomes,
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

test('runtime placement and reach bounds reject unsafe build, support, target, and rounded bot coordinates', () => {
    const bot = { entity: { position: { x: -64.4, y: 156, z: 90 } } };
    assertSafetyCode(() => validateSandboxRuntimeAccess(bot, { x: -115, y: 156, z: 90 }), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    bot.entity.position = { x: -13.4, y: 156, z: 90 };
    assertSafetyCode(() => validateSandboxRuntimeAccess(bot, { x: -64, y: 156, z: 90 }), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    assertSafetyCode(() => validateSandboxRuntimePlacement({ x: -64, y: 155, z: 90 }), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    assertSafetyCode(() => validateSandboxRuntimePlacement({ x: -64, y: 155, z: 90 }, true), 'LIVE_SANDBOX_OUT_OF_BOUNDS');
});

test('unavailable service/auth and disposable identity failures classify as blocked only', () => {
    assert.equal(isBlockedCalibrationError({ blocked: true }), true);
    assert.equal(isBlockedCalibrationError({ code: 'LIVE_SANDBOX_FORBIDDEN_IDENTITY' }), true);
    assert.equal(isBlockedCalibrationError({ code: 'LIVE_SANDBOX_OPERATOR_OR_UNKNOWN' }), true);
    assert.equal(isBlockedCalibrationError({ code: 'LIVE_SANDBOX_OUT_OF_BOUNDS' }), false);
    assert.equal(isBlockedCalibrationError(new Error('placement failed')), false);
});

test('temporary journal outcomes are reconciled against fresh normalized world state', async () => {
    const position = { x: -64, y: 156, z: 90 };
    const removed = await verifyTemporaryBlockOutcomes({ buildResult: { unresolvedTemporaryCount: 0, remainingOwnedTemporaryCount: 0 },
        journalRecord: { temporaryBlocks: [{ position, expectedState: 'minecraft:stone', status: 'removed' }] },
        readBlock: () => ({ name: 'minecraft:air' }) });
    assert.deepEqual(removed, { unresolvedTemporaryCount: 0, remainingOwnedTemporaryCount: 0 });

    await assert.rejects(verifyTemporaryBlockOutcomes({ buildResult: { unresolvedTemporaryCount: 0 },
        journalRecord: { temporaryBlocks: [{ position, expectedState: 'minecraft:stone', status: 'confirmed_placed' }] },
        readBlock: () => ({ name: 'stone' }) }), (error) => error.code === 'LIVE_SANDBOX_TEMPORARY_COUNT_MISMATCH');
    await assert.rejects(verifyTemporaryBlockOutcomes({ journalRecord: { temporaryBlocks: [
        { position, expectedState: 'stone', status: 'removed' },
    ] }, readBlock: () => ({ name: 'chest' }) }), (error) => error.code === 'LIVE_SANDBOX_TEMPORARY_STATE_MISMATCH');
});

test('temporary journal verification rejects missing or malformed records and entries', async () => {
    const position = { x: -64, y: 156, z: 90 };
    const zeroCounters = { unresolvedTemporaryCount: 0, remainingOwnedTemporaryCount: 0 };
    const readBlock = () => ({ name: 'air' });
    const invalidRecords = [
        { buildResult: zeroCounters },
        { buildResult: zeroCounters, journalRecord: null },
        { buildResult: zeroCounters, journalRecord: {} },
        { buildResult: zeroCounters, journalRecord: { temporaryBlocks: 'invalid' } },
        { buildResult: zeroCounters, journalRecord: { temporaryBlocks: [null] } },
        { buildResult: zeroCounters, journalRecord: { temporaryBlocks: [{ position, expectedState: 'stone' }] } },
    ];

    for (const input of invalidRecords) {
        await assert.rejects(verifyTemporaryBlockOutcomes({ ...input, readBlock }),
            (error) => error.code === 'LIVE_SANDBOX_INVALID_TEMPORARY_JOURNAL');
    }
});

test('cleanup outcomes retain per-fill failures with sanitized error messages', () => {
    const outcomes = sanitizeSandboxCleanupOutcomes([
        { command: 'fill -64 156 90 -64 156 90 air', status: 'failed', error: new Error('secret=hidden') },
    ], (message) => message.replace('secret=hidden', 'secret=[redacted]'));
    assert.deepEqual(outcomes, [{ command: 'fill -64 156 90 -64 156 90 air', status: 'failed', error: 'secret=[redacted]' }]);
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

test('RCON executor validates every command before dispatch and never exposes a raw bypass', async () => {
    const dispatched = [];
    const execute = createSandboxRconExecutor({ sendCommand: (command) => {
        dispatched.push(command);
        return 'ok';
    } });
    assert.equal(await execute('/gamemode creative ProbeBuilder'), 'ok');
    assert.deepEqual(dispatched, ['gamemode creative ProbeBuilder']);
    await assert.rejects(execute('op ProbeBuilder'), (error) => error.code === 'LIVE_SANDBOX_FORBIDDEN_COMMAND');
    await assert.rejects(execute('fill -64 155 90 -64 156 90 air'), (error) => error.code === 'LIVE_SANDBOX_OUT_OF_BOUNDS');
    assert.deepEqual(dispatched, ['gamemode creative ProbeBuilder'], 'rejected commands never reach the authenticated client');
});

test('bottom perimeter stair map derives outward facing from geometry and refuses empty or ambiguous maps', () => {
    const cells = [
        { name: 'minecraft:stone', position: { x: -2, y: 156, z: 0 }, properties: {} },
        { name: 'minecraft:stone', position: { x: 0, y: 156, z: 0 }, properties: {} },
        { name: 'minecraft:oak_stairs', position: { x: 2, y: 156, z: 0 }, properties: { half: 'top', facing: 'east' } },
        { name: 'minecraft:oak_stairs', position: { x: 0, y: 157, z: 0 }, properties: { half: 'bottom', facing: 'north' } },
    ];
    assert.deepEqual(deriveBottomPerimeterStairMap({ cells }), [{
        position: { x: 2, y: 156, z: 0 }, name: 'minecraft:oak_stairs', half: 'top', facing: 'east',
    }]);
    assert.throws(() => deriveBottomPerimeterStairMap({ cells: cells.slice(0, 2) }),
        (error) => error.code === 'LIVE_SANDBOX_EMPTY_STAIR_MAP');
    assert.throws(() => deriveBottomPerimeterStairMap({ cells: [
        ...cells.slice(0, 2), { name: 'minecraft:oak_stairs', position: { x: 1, y: 156, z: 2 },
            properties: { half: 'top', facing: 'east' } },
    ] }), (error) => error.code === 'LIVE_SANDBOX_AMBIGUOUS_STAIR_OUTWARD');
});

test('rectangular perimeter stairs use their edge and reject ambiguous corners', () => {
    const stone = (x, z) => ({ name: 'stone', position: { x, y: 156, z }, properties: {} });
    const stair = (x, z) => ({ name: 'oak_stairs', position: { x, y: 156, z }, properties: { half: 'top' } });
    const bounds = [stone(-10, -2), stone(10, 2)];
    const targets = [stair(9, -2), stair(9, 2), stair(-10, 1), stair(10, 1)];
    assert.deepEqual(deriveBottomPerimeterStairMap({ cells: [...bounds, ...targets] })
        .map(({ facing }) => facing), ['north', 'south', 'west', 'east']);
    assert.throws(() => deriveBottomPerimeterStairMap({ cells: [...bounds, stair(10, -2)] }),
        (error) => error.code === 'LIVE_SANDBOX_AMBIGUOUS_STAIR_OUTWARD' && /10,156,-2/.test(error.message));
});

test('fresh stair observation requires all expected coordinates and correct top-half outward state', async () => {
    const expected = [{ position: { x: -14, y: 156, z: 40 }, name: 'minecraft:oak_stairs', half: 'top', facing: 'east' }];
    const observed = await observeExpectedStairs({ expected, timeoutMs: 100, pollMs: 1,
        readBlock: () => Promise.resolve({ name: 'oak_stairs', getProperties: () => ({ half: 'top', facing: 'east' }) }) });
    assert.equal(observed[0].facing, 'east');
    await assert.rejects(observeExpectedStairs({ expected, timeoutMs: 5, pollMs: 1,
        readBlock: () => Promise.resolve({ name: 'oak_stairs', properties: { half: 'bottom', facing: 'west' } }) }),
    (error) => error.code === 'LIVE_SANDBOX_STAIR_STATE_MISMATCH' && error.observed[0].half === 'bottom');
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
        assert.deepEqual(error.outcomes.map(({ command, status, error: outcomeError }) => ({
            command, status, error: outcomeError?.message,
        })), [
            { command: attempted[0], status: 'failed', error: 'first fill unavailable' },
            { command: attempted[1], status: 'completed', error: undefined },
        ]);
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
        waitForIdle: () => { events.push('idle'); throw new Error('build is still active'); },
        cleanup: () => { events.push('cleanup'); },
        disconnect: () => { events.push('disconnect'); },
    }), (error) => error instanceof AggregateError && /cleanup failed/.test(error.message));
    assert.deepEqual(events, ['stop', 'idle', 'disconnect']);
});
