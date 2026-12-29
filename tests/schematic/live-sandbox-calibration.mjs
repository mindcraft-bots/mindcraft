import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { Vec3 } from 'vec3';
import mineflayer from 'mineflayer';
import settings from '../../src/agent/settings.js';
import { discoverSchematics, selectSchematicByPrefix } from '../../src/agent/library/schematic/catalog.js';
import { resolveSchematicsDirectory, RUNTIME_ROOT } from '../../src/agent/library/schematic/config.js';
import { parseBoundedNbt } from '../../src/agent/library/schematic/nbt.js';
import { readValidatedSchematicTree } from '../../src/agent/library/schematic/readers.js';
import { createActiveRegistryAdapter } from '../../src/agent/library/schematic/registry.js';
import { transformSchematic } from '../../src/agent/library/schematic/transforms.js';
import { applySchematicElevation } from '../../src/agent/library/schematic/site-validation.js';
import { evaluateSchematicSite } from '../../src/agent/library/schematic/site-evaluators.js';
import { executeSchematic, cancelSchematicExecution } from '../../src/agent/library/schematic/executor.js';
import { createSchematicReachAccessAdapter } from '../../src/agent/commands/actions.js';
import { makeItem } from '../../src/utils/mcdata.js';
import { createSchematicOperationMemory, validateSchematicOperationRecord } from '../../src/agent/library/schematic/operation-memory.js';
import {
    assertProbeBuilderIdentity,
    createAirCleanupBoxes,
    createSandboxRconExecutor,
    deriveBottomPerimeterStairMap,
    executeSandboxAirCleanup,
    isBlockedCalibrationError,
    LIVE_SANDBOX_BOUNDS,
    LIVE_SANDBOX_IDENTITY,
    observeExpectedStairs,
    runWithSandboxCleanup,
    sanitizeSandboxCleanupOutcomes,
    verifyTemporaryBlockOutcomes,
    validateSandboxMutationPlan,
    validateSandboxRuntimeAccess,
    validateSandboxRuntimePlacement,
} from './helpers/live-sandbox-safety.mjs';

const FIXTURE = Object.freeze({ pack: 'pack1', prefix: '02', name: '02_bee_hot_air_balloon', orientation: 'east', elevation: 12 });
const TARGET_ORIGIN = Object.freeze({ x: -64, y: 156, z: 90 });
const REPORT_PATH = path.resolve(RUNTIME_ROOT, 'tmp/live-sandbox-calibration-result.json');
const TEMPORARY_MEMORY_ROOT = path.resolve(RUNTIME_ROOT, 'tmp/live-sandbox-calibration-memory');
const AUTH_TIMEOUT_MS = 12_000;
const BUILD_TIMEOUT_MS = 30 * 60_000;

function sanitize(value, secret = process.env.MC_RCON_PASSWORD) {
    const text = String(value ?? 'unknown');
    return secret ? text.split(secret).join('[redacted]') : text.replace(/(?:password|secret|token)=\S+/gi, '[redacted]');
}

function makeEvidence() {
    return {
        schemaVersion: 1,
        fixture: { ...FIXTURE },
        sandbox: LIVE_SANDBOX_BOUNDS,
        outcome: 'BLOCKED',
        expectedStairs: [],
        observedStairs: [],
        build: { status: 'not-started', unresolvedTemporaryCount: null, remainingOwnedTemporaryCount: null },
        cleanup: { attempted: false, outcomes: [], errors: [] },
        failures: [],
    };
}

async function writeEvidence(evidence) {
    await fs.mkdir(path.dirname(REPORT_PATH), { recursive: true });
    await fs.writeFile(REPORT_PATH, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
}

async function readTemporaryJournal() {
    try {
        const contents = await fs.readFile(path.join(TEMPORARY_MEMORY_ROOT, 'tmp/last_schematic_op.json'), 'utf8');
        return validateSchematicOperationRecord(JSON.parse(contents));
    } catch (error) {
        if (error?.code === 'ENOENT') return null;
        throw error;
    }
}

function withTimeout(promise, timeoutMs, message) {
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    })]).finally(() => clearTimeout(timer));
}

function blockedError(error) {
    const wrapped = new Error(error?.message ?? String(error), { cause: error });
    if (error?.code) wrapped.code = error.code;
    wrapped.blocked = true;
    return wrapped;
}

class AuthenticatedRcon {
    constructor(socket) {
        this.socket = socket;
        this.nextId = 1;
        this.buffer = Buffer.alloc(0);
        this.pending = new Map();
        socket.on('data', (chunk) => this.onData(chunk));
        socket.on('error', (error) => this.rejectAll(error));
        socket.on('close', () => this.rejectAll(new Error('RCON connection closed')));
    }

    static async connect(password) {
        let socket;
        try {
            socket = net.createConnection({ host: 'host.docker.internal', port: 25575 });
            await withTimeout(new Promise((resolve, reject) => {
                socket.once('connect', resolve);
                socket.once('error', reject);
            }), AUTH_TIMEOUT_MS, 'RCON connection timed out');
            const client = new AuthenticatedRcon(socket);
            const response = client.sendPacket(3, password);
            await withTimeout(response, AUTH_TIMEOUT_MS, 'RCON authentication timed out');
            return client;
        } catch (error) {
            socket?.destroy();
            throw blockedError(error);
        }
    }

    sendPacket(type, payload) {
        const id = this.nextId++;
        const body = Buffer.from(payload, 'utf8');
        const packet = Buffer.alloc(body.length + 14);
        packet.writeInt32LE(body.length + 10, 0);
        packet.writeInt32LE(id, 4);
        packet.writeInt32LE(type, 8);
        body.copy(packet, 12);
        packet.writeInt16LE(0, packet.length - 2);
        const result = new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
        this.socket.write(packet);
        return result;
    }

    command(text) {
        return this.sendPacket(2, text);
    }

    onData(chunk) {
        this.buffer = Buffer.concat([this.buffer, chunk]);
        while (this.buffer.length >= 4) {
            const length = this.buffer.readInt32LE(0);
            if (length < 10 || this.buffer.length < length + 4) return;
            const packet = this.buffer.subarray(4, length + 4);
            this.buffer = this.buffer.subarray(length + 4);
            const id = packet.readInt32LE(0);
            const payload = packet.subarray(8, packet.length - 2).toString('utf8');
            const request = this.pending.get(id);
            if (!request) continue;
            this.pending.delete(id);
            if (id === -1) request.reject(new Error('RCON authentication rejected'));
            else request.resolve(payload);
        }
    }

    rejectAll(error) {
        for (const request of this.pending.values()) request.reject(error);
        this.pending.clear();
    }

    close() {
        this.socket.end();
    }
}

function canonicalSchematic(validated, origin, registry, operations) {
    const cells = validated.indices.map((stateIndex) => {
        const state = validated.states[stateIndex];
        return { name: state.name, stateId: state.stateId, properties: { ...state.properties } };
    });
    const [x, y, z] = validated.dims;
    return transformSchematic({ version: validated.version, size: { x, y, z },
        offset: { x: 0, y: 0, z: 0 }, cells }, { registry, operations, origin });
}

function expectedPlacementYaw(cell) {
    const yaw = { north: 0, east: -Math.PI / 2, south: Math.PI, west: Math.PI / 2 };
    const facing = cell.properties?.facing;
    const reverseFamily = /(?:_trapdoor|_glazed_terracotta|stairs|(?:furnace|smoker|observer|repeater|comparator))$/.test(cell.name);
    const directedFacing = reverseFamily ? { north: 'south', east: 'west', south: 'north', west: 'east' }[facing] : facing;
    return yaw[directedFacing];
}

export function createNormalPlaceCell({ bot, ensureAccess, temporaryAttempts }) {
    const directions = [
        { offset: [-1, 0, 0], face: [1, 0, 0] }, { offset: [1, 0, 0], face: [-1, 0, 0] },
        { offset: [0, 0, -1], face: [0, 0, 1] }, { offset: [0, 0, 1], face: [0, 0, -1] },
        { offset: [0, -1, 0], face: [0, 1, 0] }, { offset: [0, 1, 0], face: [0, -1, 0] },
    ];
    return async ({ cell, position, Vec3Class, validateLifecycle = () => {}, temporary = false }) => {
        validateSandboxRuntimePlacement(position, temporary);
        if (temporary) {
            temporaryAttempts.count++;
            throw new Error(`live calibration refuses untracked temporary support at ${position.x},${position.y},${position.z}`);
        }
        await ensureAccess({ bot, cell, position, validateLifecycle, purpose: 'schematic-placement' });
        validateLifecycle();
        const target = bot.blockAt(new Vec3Class(position.x, position.y, position.z));
        if (!target || !['air', 'cave_air', 'void_air'].includes(target.name?.replace(/^minecraft:/, ''))) {
            throw new Error(`expected=air actual=${target?.name ?? 'unknown'} at ${position.x},${position.y},${position.z}`);
        }
        const topSide = (cell.properties?.half === 'top' || cell.properties?.type === 'top') && /(?:stairs|slab)$/.test(cell.name);
        const supports = (topSide ? directions.filter(({ face }) => face[1] === 0) : directions).map(({ offset, face }) => {
            const location = { x: position.x + offset[0], y: position.y + offset[1], z: position.z + offset[2] };
            const block = bot.blockAt(new Vec3Class(location.x, location.y, location.z));
            return { location, block, face: new Vec3Class(...face) };
        }).filter(({ block }) => block?.boundingBox === 'block' && !['air', 'cave_air', 'void_air', 'water', 'lava'].includes(block.name?.replace(/^minecraft:/, '')));
        const support = supports.find(({ location }) => {
            return location.x >= -114 && location.x <= -14 && location.y >= 156 && location.y <= 256 && location.z >= 40 && location.z <= 140;
        });
        if (!support) throw new Error(`no fresh in-bounds solid placement reference at ${position.x},${position.y},${position.z}`);
        const itemName = cell.name.replace(/^minecraft:/, '');
        let item = bot.inventory?.findInventoryItem?.(itemName);
        if (!item && (bot.game?.gameMode === 'creative' || bot.player?.gamemode === 1) && bot.creative?.setInventorySlot) {
            await bot.creative.setInventorySlot(36, makeItem(itemName, 1));
            item = bot.inventory?.findInventoryItem?.(itemName) ?? bot.inventory?.slots?.[36];
        }
        if (!item) throw new Error(`required placement item unavailable: ${itemName}`);
        await bot.equip(item, 'hand');
        const yaw = expectedPlacementYaw(cell);
        if (Number.isFinite(yaw)) await bot.look(yaw, 0, true);
        validateLifecycle();
        await bot.placeBlock(support.block, support.face, topSide ? { cursorPos: new Vec3(0.5, 0.85, 0.5) } : {});
    };
}

export function createBoundedEnsureAccess({ bot, reach }) {
    return (options) => {
        validateSandboxRuntimeAccess(bot, options?.position);
        return reach({ ...options, validateLifecycle: options.validateLifecycle ?? (() => {}) });
    };
}

async function prepareFixture(entry, bot) {
    const registry = createActiveRegistryAdapter(bot);
    const bytes = await fs.readFile(entry.path);
    const parsed = await parseBoundedNbt(bytes, 'big');
    const validated = readValidatedSchematicTree(parsed.parsed, entry.version, entry.format, { registry });
    const source = canonicalSchematic(validated, TARGET_ORIGIN, registry, ['rotate90']);
    const raised = applySchematicElevation(source, FIXTURE.elevation);
    const expectedStairs = deriveBottomPerimeterStairMap(raised);
    const buildCells = raised.cells.filter(({ name }) => !/^(?:minecraft:)?(?:air|cave_air|void_air)$/.test(name)).map(({ position }) => position);
    const supportLocations = buildCells.flatMap(({ x, y, z }) => [
        { x: x - 1, y, z }, { x: x + 1, y, z }, { x, y: y - 1, z },
        { x, y: y + 1, z }, { x, y, z: z - 1 }, { x, y, z: z + 1 },
    ]);
    const cleanupBoxes = createAirCleanupBoxes();
    const staticPlan = validateSandboxMutationPlan({ buildCells, accessLocations: [{ x: -64, y: 156, z: 90 }], supportLocations, cleanupBoxes });
    return { registry, source, raised, expectedStairs, staticPlan, cleanupBoxes, bytes };
}

async function runCalibration() {
    const evidence = makeEvidence();
    let bot = null;
    let rcon = null;
    let buildActive = false;
    let execution = null;
    let cleanupCommand = null;
    const temporaryAttempts = { count: 0 };
    try {
        const password = process.env.MC_RCON_PASSWORD;
        if (!password) throw Object.assign(new Error('MC_RCON_PASSWORD is not configured'), { blocked: true });
        const catalog = await discoverSchematics({ env: process.env, config: settings, projectRoot: RUNTIME_ROOT });
        const entry = selectSchematicByPrefix(catalog, { pack: FIXTURE.pack, prefix: FIXTURE.prefix });
        if (entry.name !== FIXTURE.name) throw Object.assign(new Error('selected pack prefix did not resolve to the required fixture'), { blocked: true });
        evidence.fixture.release = entry.version;
        evidence.fixture.format = entry.format;
        evidence.configuration = { schematicsDirectory: resolveSchematicsDirectory({ env: process.env, config: settings, projectRoot: RUNTIME_ROOT }),
            packAvailable: true, configurationAvailable: true };
        if (settings.schematics_dir !== undefined && typeof settings.schematics_dir !== 'string') {
            throw Object.assign(new Error('schematics_dir configuration must be a path string'), { blocked: true });
        }

        try {
            bot = mineflayer.createBot({ host: 'host.docker.internal', port: 25565, username: LIVE_SANDBOX_IDENTITY });
        } catch (error) {
            throw blockedError(error);
        }
        await withTimeout(new Promise((resolve, reject) => {
            bot.once('spawn', resolve);
            bot.once('error', reject);
            bot.once('kicked', () => reject(new Error('Minecraft rejected the disposable identity')));
        }), AUTH_TIMEOUT_MS, 'Minecraft authentication or spawn timed out').catch((error) => {
            throw blockedError(error);
        });
        assertProbeBuilderIdentity({ username: bot.username, permissionLevel: bot.permissionLevel ?? bot.player?.permissionLevel });
        const prepared = await prepareFixture(entry, bot);
        evidence.expectedStairs = prepared.expectedStairs;
        evidence.transformedPlan = { origin: prepared.raised.origin, size: prepared.raised.size, cellCount: prepared.staticPlan.buildCells.length };

        const site = await evaluateSchematicSite(bot, prepared.source, { policy: 'delicate', elevation: FIXTURE.elevation,
            search: false, isInterrupted: () => Boolean(bot.interrupt_code), maxDurationMs: 120_000 });
        const plannedCells = site.site.plan.cells.filter(({ name }) => !/^(?:minecraft:)?(?:air|cave_air|void_air)$/.test(name));
        validateSandboxMutationPlan({ buildCells: plannedCells.map(({ position }) => position),
            accessLocations: [{ x: -64, y: 156, z: 90 }], supportLocations: prepared.staticPlan.supportLocations,
            cleanupBoxes: prepared.cleanupBoxes });
        evidence.sitePlan = { origin: site.site.plan.origin, cellCount: plannedCells.length, status: 'preflighted' };

        rcon = await AuthenticatedRcon.connect(password);
        cleanupCommand = createSandboxRconExecutor({ sendCommand: (command) => rcon.command(command) });
        const cleanup = async (boxes) => {
            evidence.cleanup.attempted = true;
            const recordOutcomes = (outcomes) => evidence.cleanup.outcomes.push(...sanitizeSandboxCleanupOutcomes(outcomes, sanitize));
            try {
                recordOutcomes(await executeSandboxAirCleanup({ boxes, executeCommand: cleanupCommand }));
            } catch (error) {
                recordOutcomes(error?.outcomes ?? []);
                throw error;
            }
        };
        const result = await runWithSandboxCleanup({ cleanupBoxes: prepared.cleanupBoxes,
            run: async () => {
                await cleanup(prepared.cleanupBoxes);
                await cleanupCommand('gamemode creative ProbeBuilder');
                await cleanupCommand('tp ProbeBuilder -64 156 90');
                buildActive = true;
                const reach = createSchematicReachAccessAdapter({ bot, Vec3Class: Vec3 });
                const ensureAccess = createBoundedEnsureAccess({ bot, reach });
                const buildPromise = executeSchematic(bot, prepared.source, {
                    placementOptions: { mode: 'delicate', radius: 0, threshold: 0, strategy: 'first_valid',
                        step: 1, selection: 'first_valid', bisectDepth: 0, elevation: FIXTURE.elevation },
                    planOptions: { search: false, horizontalSearch: false },
                    Vec3Class: Vec3,
                    placeCell: createNormalPlaceCell({ bot, ensureAccess, temporaryAttempts }),
                    ensureAccess,
                    operationMemory: createSchematicOperationMemory({ rootDir: TEMPORARY_MEMORY_ROOT, warn: () => {} }),
                    stop: () => { bot.stopDigging?.(); bot.pathfinder?.setGoal?.(null); },
                    cleanup: () => { bot.stopDigging?.(); bot.pathfinder?.setGoal?.(null); },
                });
                execution = buildPromise;
                const buildResult = await withTimeout(buildPromise, BUILD_TIMEOUT_MS, 'schematic calibration build timed out');
                buildActive = false;
                evidence.build.status = buildResult.status;
                if (buildResult.status !== 'completed') throw new Error(`expected result.status=completed actual=${buildResult.status}`);
                const temporaryOutcomes = await verifyTemporaryBlockOutcomes({ buildResult, journalRecord: await readTemporaryJournal(),
                    readBlock: async ({ x, y, z }) => await bot.blockAt(new Vec3(x, y, z)) });
                evidence.build.unresolvedTemporaryCount = temporaryOutcomes.unresolvedTemporaryCount;
                evidence.build.remainingOwnedTemporaryCount = temporaryOutcomes.remainingOwnedTemporaryCount;
                if (evidence.build.unresolvedTemporaryCount !== 0) {
                    throw new Error(`expected unresolved temporary count=0 actual=${evidence.build.unresolvedTemporaryCount}`);
                }
                if (evidence.build.remainingOwnedTemporaryCount !== 0) {
                    throw new Error(`expected remaining owned temporary count=0 actual=${evidence.build.remainingOwnedTemporaryCount}`);
                }
                if (temporaryAttempts.count !== 0) throw new Error(`expected temporary block count=0 actual=${temporaryAttempts.count}`);
                const observed = await observeExpectedStairs({ expected: prepared.expectedStairs,
                    readBlock: async ({ x, y, z }) => await bot.blockAt(new Vec3(x, y, z)), timeoutMs: 15_000, pollMs: 150 });
                evidence.observedStairs = observed;
                return buildResult;
            },
            stopBuild: async () => {
                if (buildActive) cancelSchematicExecution(bot, 'live-calibration-finally');
                if (execution) await execution.catch(() => {});
                buildActive = false;
            },
            waitForIdle: async () => { if (execution) await execution.catch(() => {}); },
            cleanup,
            disconnect: async () => {
                rcon?.close();
                if (bot && bot._client?.socket?.writable) await bot.quit('live calibration complete');
            },
        });
        if (result.status !== 'completed') throw new Error(`expected result.status=completed actual=${result.status}`);
        if (evidence.cleanup.outcomes.some(({ status }) => status !== 'completed')) throw new Error('final bounded cleanup did not complete');
        evidence.outcome = 'PASS';
    } catch (error) {
        evidence.outcome = isBlockedCalibrationError(error) ? 'BLOCKED' : 'FAIL';
        evidence.failures.push({ code: error?.code ?? 'CALIBRATION_ERROR', message: sanitize(error?.message) });
        if (error instanceof AggregateError) {
            evidence.failures.push(...error.errors.map((nested) => ({ code: nested?.code ?? 'CLEANUP_ERROR', message: sanitize(nested?.message) })));
        }
        if (Array.isArray(error?.observed)) evidence.observedStairs = error.observed;
        if (evidence.build.status === 'not-started' && buildActive) evidence.build.status = 'failed';
        try { rcon?.close(); } catch { /* Evidence records the failed session; no secret is logged. */ }
        try { bot?.quit('live calibration stopped'); } catch { /* A disconnected client may already be closed. */ }
    } finally {
        try {
            evidence.sandbox = LIVE_SANDBOX_BOUNDS;
            await writeEvidence(evidence);
        } catch (error) {
            console.error(`Unable to persist calibration evidence: ${sanitize(error?.message)}`);
            process.exitCode = 1;
        }
    }
    const summary = { outcome: evidence.outcome, evidence: path.relative(RUNTIME_ROOT, REPORT_PATH), failureCount: evidence.failures.length };
    console.log(JSON.stringify(summary));
    if (evidence.outcome !== 'PASS') process.exitCode = evidence.outcome === 'BLOCKED' ? 2 : 1;
    return evidence;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    if (!process.argv.includes('--live')) {
        const evidence = makeEvidence();
        evidence.failures.push({ code: 'LIVE_OPT_IN_REQUIRED', message: 'run with --live only during the authorized live-run task' });
        await writeEvidence(evidence);
        console.log(JSON.stringify({ outcome: 'BLOCKED', evidence: path.relative(RUNTIME_ROOT, REPORT_PATH) }));
        process.exitCode = 2;
    } else {
        await runCalibration();
    }
}

export { runCalibration };
