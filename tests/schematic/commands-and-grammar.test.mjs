import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import pathfinderPlugin from 'mineflayer-pathfinder';
import { Agent } from '../../src/agent/agent.js';
import { buildCommand, executeCommand, getCommand, getCommandSpec, parseLegacyCommand } from '../../src/agent/commands/index.js';
import { parseCommandBlock } from '../../src/agent/commands/index.js';
import { assertExactSchematicInterpretation, createSchematicReachAccessAdapter, discoverCommandSchematics,
    readSchematicFile } from '../../src/agent/commands/actions.js';
import { cancelSchematicBuild } from '../../src/agent/commands/actions.js';
import { parseSchematicRequest } from '../../src/agent/commands/schematic-request.js';
import { createSchematicOperationMemory, SCHEMATIC_OPERATION_MEMORY_MAX_BYTES, validateSchematicOperationRecord } from '../../src/agent/library/schematic/operation-memory.js';
import { executeSchematic } from '../../src/agent/library/schematic/executor.js';
import { getSchematicRecoveryRecord } from '../../src/agent/library/schematic/recovery.js';
import { createSchematicSiteMemory } from '../../src/agent/library/schematic/site-memory.js';
import { DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS, SCHEMATIC_PLACEMENT_MODES, resolveSchematicPlacementOptions }
    from '../../src/agent/library/schematic/placement-options.js';
import { serverProxy } from '../../src/agent/mindserver_proxy.js';
import settings, { setSettings } from '../../src/agent/settings.js';
import { useVersion } from '../../src/utils/mcdata.js';
import { dirs, getSessionGeneration, restoreSession, setDirs } from '../../src/mindcraft/sessions.js';

const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const output = Buffer.alloc(2); output.writeInt16BE(value); return output; };
const int = (value) => { const output = Buffer.alloc(4); output.writeInt32BE(value); return output; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));
const intArray = (name, values) => tag(11, name, concat(int(values.length), ...values.map(int)));

function minimalSponge(state = 'stone') {
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, `minecraft:${state}`, int(0))]),
        byteArray('BlockData', [0])]);
}

function anchoredOffsetSponge() {
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(2)), tag(2, 'Height', short(1)), tag(2, 'Length', short(2)),
        tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
        byteArray('BlockData', [0, 0, 0, 0]), intArray('Offset', [2, -1, 3]),
        compound('Metadata', [intArray('MindcraftAnchor', [1, 0, 1])])]);
}

function groundedColumn(x, z, top = 63) {
    return new Map(Array.from({ length: top + 1 }, (_, y) => [`${x},${y},${z}`, 'stone']));
}

function reviewedFlightPolicy(footprint = [], bounds = { min: { x: -8, y: 0, z: -8 },
    maxExclusive: { x: 9, y: 128, z: 9 } }) {
    return { bounds, footprint };
}

async function productionBuildFixture(t, world = new Map(), { dimensionHeight = 128,
    botPosition = { x: 0.5, y: 64, z: 0.5 }, entityHeight = 1.8,
    defaultBlock = 'air', schematicState = 'stone', onEquip = () => {}, inventoryItems = [],
    allowTemporaryRemoval = false, onFly = null } = {}) {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-production-search-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge(schematicState));

    const names = ['air', 'stone', 'water', 'poppy', 'chest', 'dirt', 'lava'];
    const definitions = Object.fromEntries(names.map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: name !== 'air' && name !== 'water',
        boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block', hardness: name === 'air' ? 0 : 1, tags: [],
        ...(name === 'poppy' ? { replaceable: true } : {}),
        ...(name === 'chest' ? { blockEntity: true, blockEntityType: 'chest', interactive: true } : {}),
        ...(name === 'stone' ? { material: 'mineable/pickaxe' } : {}),
    }]));
    const runtimeBlock = (name, position) => ({ ...definitions[name], stateId: definitions[name].stateId,
        properties: {}, position: { ...position }, getProperties: () => ({}), entity: null, blockEntity: null, nbt: null });
    const bot = new EventEmitter();
    let placements = 0;
    let digs = 0;
    let blockReads = 0;
    let inventoryReads = 0;
    const stoneItem = { id: definitions.stone.stateId, name: 'stone' };
    Object.assign(bot, {
        version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
            blocksByStateId: Object.fromEntries(Object.values(definitions).map((block) => [block.stateId, block])),
            items: { [stoneItem.id]: stoneItem }, itemsByName: { stone: stoneItem },
            dimensionsByName: { overworld: { name: 'overworld', minY: 0, height: dimensionHeight } } },
        world: {}, game: { dimension: 'overworld', gameMode: 'survival', minY: 0, height: dimensionHeight },
        _client: Object.assign(new EventEmitter(), { host: 'search.test', port: 25565 }),
        entity: { position: { ...botPosition }, eyeHeight: 1.62, width: 0.6, height: entityHeight },
        entities: {}, interrupt_code: false, health: 20,
        blockAt(position) {
            blockReads++;
            const key = `${position.x},${position.y},${position.z}`;
            return runtimeBlock(world.get(key) ?? defaultBlock, position);
        },
        inventory: { items: () => { inventoryReads++; return inventoryItems.map((stack) => ({ ...stack })); },
            findInventoryItem: (name) => ({ name }) },
        equip: () => { onEquip({ bot, world }); return Promise.resolve(); },
        lookAt: () => Promise.resolve(), stopDigging() {}, chat() {},
        placeBlock(support, face) {
            assert.equal(support?.boundingBox, 'block', 'every vanilla placement reference must be a solid block');
            assert.ok(!['air', 'cave_air', 'void_air', 'water', 'lava'].includes(support?.name),
                'air and liquid references are never sent to placeBlock');
            placements++;
            events.push('place');
            world.set(`${support.position.x + face.x},${support.position.y + face.y},${support.position.z + face.z}`, 'stone');
        },
        dig(block) {
            digs++;
            events.push('dig');
            if (!allowTemporaryRemoval || !block?.position) throw new Error('delicate and planning must never dig');
            world.set(`${block.position.x},${block.position.y},${block.position.z}`, 'air');
        },
    });
    const events = [];
    bot.pathfinder = { setGoal() {} };
    if (onFly) bot.creative = { flyTo: async (position) => { events.push('fly'); await onFly({ bot, position, world }); },
        stopFlying: () => { events.push('stopFlying'); } };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = { name: 'Andy', bot, _schematicCommandSource: 'Builder', schematicOperationMemory: memory,
        requestSchematicContinuationConsent: () => true,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };
    return { agent, bot, world, root, memory, counts: () => ({ placements, digs }),
        observations: () => ({ blockReads, inventoryReads }),
        events,
        setClearConsent(callback) { agent.requestSchematicClearConsent = callback; } };
}

test('fresh production builds refuse flight outside the reviewed envelope without editing or auto-enabling cheat', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,79,0', 'stone']]), { botPosition: { x: 0.5, y: 110, z: 0.5 },
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; } });
    f.bot.game.gameMode = 'creative';
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', x: 0, y: 80, z: 0,
    }));
    assert.match(result, /no collision-safe creative flight route/);
    assert.equal(f.events.includes('fly'), false, 'out-of-envelope movement must be refused before flight');
    assert.equal(f.counts().placements, 0, 'refused access must not place schematic blocks');
    assert.equal(f.bot.modes?.isOn?.('cheat') ?? false, false, 'physical access never mutates the cheat mode');
});

test('reviewed obstruction digging refuses out-of-envelope flight before digging or placement', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,80,0', 'poppy'], ['0,79,0', 'stone']]), {
        allowTemporaryRemoval: true, botPosition: { x: 0.5, y: 110, z: 0.5 },
        onFly: ({ bot, position }) => { bot.entity.position = { x: position.x, y: position.y, z: position.z }; },
    });
    f.bot.game.gameMode = 'creative';
    f.agent.requestSchematicClearConsent = () => true;
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', mode: 'clearing', x: 0, y: 80, z: 0,
    }));
    assert.match(result, /no collision-safe creative flight route/);
    assert.equal(f.events.includes('fly'), false, 'out-of-envelope movement must be refused before flight');
    assert.equal(f.counts().digs, 0, 'refused access must not dig a reviewed obstruction remotely');
    assert.equal(f.counts().placements, 0, 'refused access must not place schematic blocks');
});

test('survival obstruction access uses the reviewed envelope before digging and rejects changed targets', async (t) => {
    const originalGetNeighbors = pathfinderPlugin.Movements.prototype.getNeighbors;
    pathfinderPlugin.Movements.prototype.getNeighbors = () => [
        { x: 1, y: 80, z: 0 }, { x: 0, y: 80, z: 0 },
        { x: 2, y: 80, z: 0 }, { x: 1, y: 81, z: 0 },
    ];
    t.after(() => { pathfinderPlugin.Movements.prototype.getNeighbors = originalGetNeighbors; });

    for (const changed of [false, true]) {
        const registry = minecraftData('1.21.6');
        const world = new Map([['0,80,0', 'poppy'], ['0,79,0', 'stone'], ['1,79,0', 'stone']]);
        const f = await productionBuildFixture(t, world, { allowTemporaryRemoval: true,
            inventoryItems: [{ name: 'stone', count: 1, type: registry.itemsByName.stone.id }] });
        f.bot.registry = { ...registry, dimensionsByName: f.bot.registry.dimensionsByName,
            version: { ...registry.version, dataVersion: 1234 },
        };
        const blockAt = f.bot.blockAt.bind(f.bot);
        f.bot.blockAt = (position) => {
            const block = blockAt(position);
            return { ...block, stateId: registry.blocksByName[block.name].defaultState,
                boundingBox: registry.blocksByName[block.name].boundingBox };
        };
        f.setClearConsent(() => true);
        const priorMovements = { marker: 'previous movements' };
        let activeMovements = priorMovements;
        let moves = 0;
        f.bot.pathfinder = {
            movements: priorMovements, goal: null,
            setMovements(value) { activeMovements = value; this.movements = value; },
            setGoal(value) { this.goal = value; },
            goto() {
                moves++;
                f.events.push('walk');
                assert.equal(activeMovements.canDig, false);
                assert.equal(activeMovements.allow1by1towers, false);
                assert.deepEqual(activeMovements.scafoldingBlocks, []);
                assert.deepEqual(activeMovements.getNeighbors({ x: 1, y: 80, z: 1 }),
                    [{ x: 1, y: 80, z: 0 }, { x: 2, y: 80, z: 0 }],
                    'feet and head remain outside the occupied footprint while using the expanded reviewed margin');
                f.bot.entity.position = { x: 1.5, y: 80, z: 0.5 };
                if (changed) world.set('0,80,0', 'chest');
            },
        };
        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', {
            pack: 'pack', name: 'house', mode: 'clearing', x: 0, y: 80, z: 0,
        }));
        assert.equal(moves, 1, result);
        assert.strictEqual(activeMovements, priorMovements);
        if (changed) {
            assert.match(result, /reviewed obstruction changed/);
            assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
        } else {
            assert.match(result, /completed/);
            assert.deepEqual(f.events, ['walk', 'dig', 'place']);
            assert.deepEqual(f.counts(), { placements: 1, digs: 1 });
        }
    }
});

function activeRegistrySponge(registry, state) {
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(registry.version.dataVersion)),
        tag(2, 'Width', short(1)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, `minecraft:${state}`, int(0))]),
        byteArray('BlockData', [0])]);
}

test('shared registry exposes the read-only finder alongside the schematic core commands', () => {
    const schematicNames = getCommandSpec().map(({ name }) => name)
        .filter((name) => /Schematic|Schematics/.test(name)).sort();
    assert.deepEqual(schematicNames, [
        'buildSchematic', 'continueSchematic', 'findSchematicSite', 'listSchematics', 'previewSchematicMaterials',
    ]);
    assert.ok(getCommand('!findSchematicSite'));
    const metadata = getCommandSpec().find(({ name }) => name === 'findSchematicSite');
    assert.ok(['elevation', 'lift'].every((alias) => metadata.params.some(({ name }) => name === alias)));
    assert.equal(metadata.action, true);
});

test('build and finder metadata register elevation and incoming finder/builder parameters', () => {
    const build = getCommand('buildSchematic');
    const finder = getCommand('findSchematicSite');
    assert.ok(['pack', 'name', 'prefix', 'search', 'x', 'y', 'z', 'orientation', 'elevation', 'lift']
        .every((key) => Object.hasOwn(build.params, key)));
    assert.ok(['mode', 'option', 'gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits']
        .every((key) => Object.hasOwn(build.params, key)));
    assert.ok(['options', 'maxTier', 'minSpacing', 'gradingMaxCut', 'elevation', 'lift']
        .every((key) => Object.hasOwn(finder.params, key)));
    assert.match(build.params.radius.description, /candidate search radius/);
    const parsed = parseSchematicRequest('Andy, build #04 from pack1 clearing facing west search=true at -2 64 8', { botName: 'Andy' });
    assert.deepEqual(parsed, {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', prefix: '04', mode: 'clearing', orientation: 'west', search: true, x: -2, y: 64, z: 8 },
    });
    const validated = buildCommand(parsed.commandName, parsed.params);
    assert.equal(validated.error, undefined);
    assert.deepEqual(validated.params, parsed.params);
});

test('parser-dispatched build and finder share effective elevation while finder remains read-only and authority-bound', async (t) => {
    const inventoryItems = [{ type: 1, count: 4 }];
    const initialWorld = new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]);
    const f = await productionBuildFixture(t, new Map(initialWorld), {
        inventoryItems, allowTemporaryRemoval: true, botPosition: { x: -0.5, y: 64, z: 0.5 },
    });
    const findRequest = parseSchematicRequest('Andy, where can you build pack/house at height 2 at 0 64 0', { botName: 'Andy' });
    assert.deepEqual(findRequest, { kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack', name: 'house', elevation: 2, x: 0, y: 64, z: 0 } });
    const liftRequest = parseSchematicRequest('!findSchematicSite pack house lift=2 x=0 y=64 z=0');
    assert.deepEqual(liftRequest.params, findRequest.params,
        'programmatic lift and natural-language elevation use one normalized finder placement');
    const findCommand = buildCommand(findRequest.commandName, findRequest.params);
    assert.equal(findCommand.error, undefined);
    const preview = await executeCommand(f.agent, findCommand);
    assert.match(preview, /Option 1: 0, 66, 0/);
    assert.match(preview, /Choose a current site/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    assert.deepEqual([...f.world], [...initialWorld], 'finder does not edit world blocks');
    assert.deepEqual(inventoryItems, [{ type: 1, count: 4 }], 'finder only observes, never reserves or consumes inventory');
    assert.ok(f.observations().blockReads > 0);
    assert.ok(f.observations().inventoryReads > 0, 'elevated grounded planning may inspect pillar materials without reserving them');
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' },
        'finder does not create an operation journal');

    const buildRequest = parseSchematicRequest('Andy, build pack/house lift 2 at 0 64 0', { botName: 'Andy' });
    assert.deepEqual(buildRequest.params, findRequest.params, 'natural-language elevation aliases normalize to the same handler options');
    const buildResult = await executeCommand(f.agent, buildCommand(buildRequest.commandName, buildRequest.params));
    assert.match(buildResult, /completed .* at 0,66,0/);
    assert.equal(f.world.get('0,66,0'), 'stone', 'build applies the exact previewed effective origin');
    assert.equal(f.world.get('0,64,0'), 'air');
    assert.equal(f.world.get('0,65,0'), 'air');
    assert.deepEqual(f.counts(), { placements: 3, digs: 2 }, 'build journals and cleans only its two temporary pillar blocks');

    assert.match(buildCommand('findSchematicSite', { pack: 'pack', name: 'house', allowMidAir: true }).error, /no param 'allowMidAir'/);
    assert.equal(parseSchematicRequest('Andy, where can you build pack/house allowMidAir=true', { botName: 'Andy' }).kind, 'error',
        'request text cannot grant a runtime capability');
});

test('finder publishes active multi-option results while build retains core resource diagnostics', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    const findRequest = parseSchematicRequest('Andy, where can you build pack/house lift 2 at 0 64 0', { botName: 'Andy' });
    const finderResult = await executeCommand(f.agent, buildCommand(findRequest.commandName, findRequest.params));
    const buildResult = await executeCommand(f.agent, buildCommand('!buildSchematic', findRequest.params));

    assert.match(finderResult, /Option 1: 0, 66, 0/);
    assert.match(finderResult, /Choose a current site with “build option N”/,
        'the active finder advertises only its published selectable option');
    assert.doesNotMatch(finderResult, /Missing survival resources:/,
        'the multi-option finder does not borrow single-site build diagnostics for a published option');
    for (const result of [buildResult]) {
        assert.match(result, /Site geometry at 0,66,0 \(base 0,64,0, elevation 2\) is suitable/i);
        assert.match(result, /Missing survival resources: Elevated survival pillar requires 2 eligible disposable blocks after schematic reservations; 0 are available; 2 more are needed\./i);
        assert.match(result, /carry ordinary full solid, non-liquid, non-gravity/i);
        assert.doesNotMatch(result, /No valid .* site was found|geometry (?:is )?unsafe|no suitable geometry/i,
            'resource-only failures do not retain a contradictory generic geometry failure');
    }
    assert.match(buildResult, /Site geometry[^\n]*\nMissing survival resources:/,
        'single-site build feedback retains its core geometry-then-resource diagnostic');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    assert.equal(f.observations().inventoryReads, 2, 'each command evaluates a fresh inventory snapshot');
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('empty finder output separates validated geometry from missing survival resources without selection guidance', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), { inventoryItems: [] });
    const result = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', elevation: 2, maxTier: 'delicate', radius: 0,
        x: 0, y: 64, z: 0,
    }));

    assert.match(result, /Suitable site geometry found at 0, 66, 0 \(base 0, 64, 0; elevation 2\); anchor and build volume are clear\./);
    assert.match(result, /Missing survival resources: Elevated survival pillar requires 2 eligible disposable blocks after schematic reservations; 0 are available; 2 more are needed\./);
    assert.doesNotMatch(result, /No complete safe site was found|No complete rejection diagnostic is available|Choose a current site with/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    assert.equal(f.observations().inventoryReads, 1);
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('budget-truncated finder retains validated resource shortage without a no-evidence diagnostic', async (t) => {
    const previousSettings = settings;
    // Reject the later clearing attempt so the shared read budget stops the search after the shortage.
    setSettings({ ...previousSettings, schematic_search_threshold: 1 });
    t.after(() => setSettings(previousSettings));
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), { inventoryItems: [] });
    const result = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', elevation: 2, maxTier: 'grading', gradingMaxReads: 9,
        search: true, radius: 1, x: 0, y: 64, z: 0,
    }));

    assert.match(result, /Suitable site geometry found at 0, 66, 0 \(base 0, 64, 0; elevation 2\); anchor and build volume are clear\./);
    assert.match(result, /Missing survival resources: Elevated survival pillar requires 2 eligible disposable blocks after schematic reservations; 0 are available; 2 more are needed\./);
    assert.match(result, /Discovery stopped at its read_budget limit/);
    assert.doesNotMatch(result, /No complete safe site was found|No complete rejection diagnostic is available|Choose a current site with/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('build freshly revalidates world and inventory after multi-option discovery', async (t) => {
    const inventoryItems = [];
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), { inventoryItems });
    const params = { pack: 'pack', name: 'house', elevation: 2, x: 0, y: 64, z: 0 };
    const finderResult = await executeCommand(f.agent, buildCommand('!findSchematicSite', params));
    assert.match(finderResult, /Option 1: 0, 66, 0/);
    assert.match(finderResult, /Choose a current site with/);
    assert.equal(f.observations().inventoryReads, 1);

    inventoryItems.push({ type: 1, count: 2 });
    f.world.set('0,66,0', 'chest');
    const buildResult = await executeCommand(f.agent, buildCommand('!buildSchematic', params));
    assert.match(buildResult, /Schematic build failed:/);
    assert.match(buildResult, /Blocker: chest at 0,66,0/);
    assert.doesNotMatch(buildResult, /Site geometry .* is suitable|Missing survival resources:/,
        'the later build reports its newly observed obstruction, not stale resource evidence');
    assert.equal(f.observations().inventoryReads, 2, 'build reads current inventory rather than reusing the finder snapshot');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('finder without elevation returns a read-only selectable site', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    const request = parseSchematicRequest('Andy, where can you build pack/house at 0 64 0', { botName: 'Andy' });
    const result = await executeCommand(f.agent, buildCommand(request.commandName, request.params));
    assert.match(result, /Option 1: 0, 64, 0/);
    assert.match(result, /Choose a current site/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('finder exposes actionable complete rejection coordinates without discovery side effects', async (t) => {
    const f = await productionBuildFixture(t, new Map(), { inventoryItems: [] });
    const result = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', elevation: 2, maxTier: 'delicate', radius: 0,
        x: 0, y: 64, z: 0,
    }));
    assert.match(result, /Closest complete rejection \(delicate\) at 0, 66, 0 \(base 0, 64, 0; elevation 2\)/);
    assert.match(result, /solid ground anchor/);
    assert.match(result, /Choose a location with a safe solid ground anchor, or adjust location\/elevation/);
    assert.doesNotMatch(result, /Choose a current site with/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    assert.deepEqual([...f.world], []);
    assert.ok(f.observations().blockReads > 0);
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
});

test('finder reports a read-budget stop without claiming incomplete evidence or changing successful output', async (t) => {
    const f = await productionBuildFixture(t);
    const result = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', maxTier: 'grading', gradingMaxReads: 1,
        radius: 0, x: 0, y: 64, z: 0,
    }));
    assert.match(result, /No complete rejection diagnostic is available before the read_budget limit/);
    assert.match(result, /Discovery stopped at its read_budget limit/);
    assert.doesNotMatch(result, /Closest complete rejection/);
    assert.doesNotMatch(result, /Choose a current site with/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
    assert.deepEqual([...f.world], []);
    await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });

    const successful = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]));
    const preview = await executeCommand(successful.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0,
    }));
    assert.deepEqual(preview.split('\n').filter((line) => line.includes('Option ')), [
        '- Option 1: 0, 64, 0; delicate; No preparation edits',
    ]);
});

test('remembered elevated finder option builds at its exact effective placement once', async (t) => {
    const world = new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]);
    const f = await productionBuildFixture(t, world, { inventoryItems: [{ type: 1, count: 4 }],
        allowTemporaryRemoval: true, botPosition: { x: -0.5, y: 64, z: 0.5 } });
    const finder = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', lift: 2,
        radius: 0, x: 0, y: 64, z: 0 });
    const discovered = await executeCommand(f.agent, finder);
    assert.match(discovered, /Option 1: 0, 66, 0/);

    const conflict = await executeCommand(f.agent, buildCommand('!buildSchematic', { option: 1, elevation: 3 }));
    assert.match(conflict, /cannot be combined with selector, coordinate, orientation, policy, or search overrides/);
    assert.equal(world.get('0,64,0'), undefined, 'conflicting selected-build placement is refused before mutation');

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { option: 1 }));
    assert.match(result, /completed .* at 0,66,0/);
    assert.equal(world.get('0,66,0'), 'stone');
    assert.equal(world.get('0,68,0'), undefined, 'selected placement does not apply elevation twice');
    assert.deepEqual(f.counts(), { placements: 3, digs: 2 }, 'the elevated temporary support is cleaned after placement');
    const { record } = await f.memory.read();
    assert.equal(record.schemaVersion, 2);
    assert.equal(record.phase, 'cleanup');
    assert.deepEqual(record.baseOrigin, { x: 0, y: 64, z: 0 });
    assert.deepEqual(record.origin, { x: 0, y: 66, z: 0 });
    assert.equal(record.elevation, 2);
    assert.deepEqual(record.temporaryBlocks, [
        { position: { x: 0, y: 64, z: 0 }, priorState: 'minecraft:air', expectedState: 'minecraft:stone', status: 'removed' },
        { position: { x: 0, y: 65, z: 0 }, priorState: 'minecraft:air', expectedState: 'minecraft:stone', status: 'removed' },
    ]);
    assert.equal(Object.hasOwn(record, 'candidates'), false);
    assert.equal(Object.hasOwn(record, 'options'), false);
});

test('remembered east-facing Sponge option preserves its evaluated grid minimum with anchor, Offset, and elevation', async (t) => {
    // Give the first elevated cell a real ground-connected placement reference.
    const world = groundedColumn(0, -1, 75);
    const f = await productionBuildFixture(t, world, { onFly: ({ bot, position }) => {
        bot.entity.position = { x: position.x, y: position.y, z: position.z };
    }, inventoryItems: [{ type: 1, count: 32 }], allowTemporaryRemoval: true });
    f.bot.game.gameMode = 'creative';
    await fs.writeFile(path.join(f.root, 'pack', 'house', '1.21.6.schem'), anchoredOffsetSponge());

    const evaluatedCells = new Set();
    const blockAt = f.bot.blockAt.bind(f.bot);
    f.bot.blockAt = (position) => {
        if (position.y === 76 && position.x >= 0 && position.x < 2 && position.z >= -1 && position.z < 1) {
            evaluatedCells.add(`${position.x},${position.y},${position.z}`);
        }
        return blockAt(position);
    };
    const discovered = await executeCommand(f.agent, buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', orientation: 'east', elevation: 12, radius: 0, x: 0, y: 64, z: 0,
    }));
    const match = discovered.match(/Option 1: (-?\d+), (-?\d+), (-?\d+)/);
    assert.ok(match, discovered);
    const evaluatedOrigin = { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };
    assert.deepEqual(evaluatedOrigin, { x: 0, y: 76, z: -1 });
    const expectedCells = Array.from({ length: 2 }, (_, z) => Array.from({ length: 2 }, (_, x) =>
        `${evaluatedOrigin.x + x},${evaluatedOrigin.y},${evaluatedOrigin.z + z}`)).flat().sort();
    assert.deepEqual([...evaluatedCells].sort(), expectedCells,
        'finder evaluates every cell at the published transformed grid minimum');

    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { option: 1 }));
    assert.match(result, /completed .* at 0,76,-1/);
    const placedCells = [...world].filter(([key, state]) => state === 'stone' && key.split(',')[1] === '76')
        .map(([key]) => key).sort();
    assert.deepEqual(placedCells, expectedCells,
        'remembered execution places the same transformed Sponge cells that discovery evaluated');
});

test('finder accepts bounded policy tiers without granting runtime capabilities or editing', async (t) => {
    for (const maxTier of ['delicate', 'clearing', 'raise', 'grading', 'destructive']) {
        await t.test(maxTier, async (subtest) => {
            const f = await productionBuildFixture(subtest);
            const request = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', maxTier,
                radius: 0, x: 0, y: 64, z: 0 });
            assert.equal(request.error, undefined);
            const result = await executeCommand(f.agent, request);
            assert.match(result, /Schematic sites for pack\/house/);
            assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
            await assert.rejects(fs.access(path.join(f.root, 'tmp', 'last_schematic_op.json')), { code: 'ENOENT' });
        });
    }
    assert.match(buildCommand('findSchematicSite', { pack: 'pack', name: 'house', allowMidAir: true }).error, /no param 'allowMidAir'/);
});

test('production clearing and raise builds apply vertical elevation exactly once', async (t) => {
    const clearing = await productionBuildFixture(t, new Map([['1,66,0', 'stone']]));
    const clearingResult = await executeCommand(clearing.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', mode: 'clearing', elevation: 2, x: 0, y: 64, z: 0,
    }));
    assert.match(clearingResult, /completed .* at 0,66,0/);
    assert.equal(clearing.world.get('0,66,0'), 'stone');
    assert.equal(clearing.world.has('0,68,0'), false);

    const raised = await productionBuildFixture(t, new Map([['0,65,0', 'stone']]));
    const raisedResult = await executeCommand(raised.agent, buildCommand('!buildSchematic', {
        pack: 'pack', name: 'house', mode: 'raise', elevation: 2, x: 0, y: 64, z: 0,
    }));
    assert.match(raisedResult, /completed .* at 0,66,0/);
    assert.equal(raised.world.get('0,66,0'), 'stone');
    assert.equal(raised.world.get('0,67,0'), undefined, 'the offset is not applied a second time');
});

test('production dispatch relocates delicate builds without digging and preserves exact placement when search is off', async (t) => {
    const world = new Map([['0,64,0', 'water'], ['1,63,0', 'stone']]);
    const f = await productionBuildFixture(t, world);
    const searched = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'delicate',
        x: 0, y: 64, z: 0, search: true, radius: 1, strategy: 'all' });
    assert.equal(searched.error, undefined);
    const result = await executeCommand(f.agent, searched);
    assert.match(result, /completed .* at 1,64,0/);
    assert.equal(world.get('1,64,0'), 'stone');
    assert.deepEqual(f.counts(), { placements: 1, digs: 0 }, 'delicate relocation never gains digging authority');

    const exactWorld = new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]);
    const exactFixture = await productionBuildFixture(t, exactWorld, { botPosition: { x: -0.5, y: 64, z: 0.5 } });
    const exactSearch = await executeCommand(exactFixture.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'delicate', x: 0, y: 64, z: 0, search: true, radius: 0 }));
    assert.match(exactSearch, /completed .* at 0,64,0/);
    assert.equal(exactWorld.get('0,64,0'), 'stone', 'explicit zero radius preserves valid exact placement');

    const exact = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'delicate', x: 0, y: 64, z: 0 }));
    assert.match(exact, /Schematic build failed:/);
    assert.match(exact, /Nearest evaluated candidate placement: 0,64,0/);
    assert.equal(f.counts().placements, 1, 'search-disabled request does not relocate to the successful nearby site');
});

test('production placement policies reject all-air schematics before candidate acceptance', async (t) => {
    for (const mode of ['delicate', 'raise']) {
        const f = await productionBuildFixture(t, new Map(), { schematicState: 'air' });
        const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
            mode, x: 0, y: 64, z: 0, search: true, radius: 1, strategy: 'all' }));

        assert.match(result, /Schematic build failed: All-air schematics have no occupied placement footprint/, mode);
        assert.deepEqual(f.counts(), { placements: 0, digs: 0 }, `${mode} all-air search must not mutate the world`);
    }
});

test('production search revalidates its selected owned site immediately before placement', async (t) => {
    const world = new Map([['0,64,0', 'water'], ['1,63,0', 'stone']]);
    const f = await productionBuildFixture(t, world, { onEquip: () => world.set('1,63,0', 'air') });
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'delicate', x: 0, y: 64, z: 0, search: true, radius: 1, strategy: 'all' }));
    assert.match(result, /Schematic build failed:/);
    assert.match(result, /changed support/);
    assert.equal(world.get('1,64,0'), undefined);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 }, 'a stale selected site is rejected without mutation');
});

test('production clearing search keeps consent and protected-block boundaries and renders bounded diagnostics', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,64,0', 'chest']]), { defaultBlock: 'chest' });
    let consentCalls = 0;
    f.setClearConsent(() => { consentCalls++; return false; });
    const request = (extra = {}) => buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'clearing',
        x: 0, y: 64, z: 0, search: true, radius: 0, strategy: 'all', ...extra });

    const protectedResult = await executeCommand(f.agent, request());
    assert.match(protectedResult, /Schematic build failed:/);
    assert.match(protectedResult, /Blocker: chest at 0,64,0/);
    assert.match(protectedResult, /Clearing cannot resolve this protected or non-allowlisted obstruction/);
    assert.match(protectedResult, /destructive mode is unavailable through this command/);
    assert.equal(consentCalls, 0, 'protected blocks are rejected before consent is requested');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });

    f.world.set('0,64,0', 'poppy');
    const consentResult = await executeCommand(f.agent, request());
    assert.match(consentResult, /Schematic build failed: Fresh clearing consent was declined or invalidated/);
    assert.equal(consentCalls, 1, 'allowlisted vegetation still needs per-operation consent');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 }, 'declined consent causes no edit');
});

test('production raise search accepts signed surface anchors but enforces request-relative rise bounds', async (t) => {
    const negative = await productionBuildFixture(t,
        new Map([['0,62,0', 'stone'], ['0,63,0', 'stone'], ['0,64,0', 'chest']]),
        { botPosition: { x: 0.5, y: 100, z: 0.5 } });
    const result = await executeCommand(negative.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'raise', x: 0, y: 64, z: 0, search: true, radius: 0, strategy: 'all' }));
    assert.match(result, /completed .* at 0,63,0/);
    assert.equal(negative.world.get('0,63,0'), 'stone');
    assert.deepEqual(negative.counts(), { placements: 0, digs: 0 }, 'negative signed anchor is selected without an unnecessary edit');

    const bounded = await productionBuildFixture(t, new Map([['0,96,0', 'stone'], ['0,97,0', 'air']]),
        { botPosition: { x: 0.5, y: 120, z: 0.5 }, defaultBlock: 'chest' });
    const boundedResult = await executeCommand(bounded.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'raise', x: 0, y: 64, z: 0, search: true, radius: 0, strategy: 'all' }));
    assert.match(boundedResult, /Schematic build failed:/);
    assert.deepEqual(bounded.counts(), { placements: 0, digs: 0 }, 'signed anchor does not bypass verified dimension or original-rise bounds');
});

test('production raise-search failure renders evaluated placement and completed support evidence', async (t) => {
    const f = await productionBuildFixture(t, new Map(), { defaultBlock: 'air' });
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'raise', x: 0, y: 64, z: 0, search: true, radius: 0, strategy: 'all' }));
    assert.match(result, /Schematic build failed:/);
    assert.match(result, /Nearest evaluated candidate placement: 0,64,0/);
    assert.match(result, /Completed support inspection found 1 unsupported placement/);
    assert.match(result, /clearing or destructive removal cannot supply support/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 }, 'failed raise diagnostics never authorize edits');
});

test('production raise-search failure reports unavailable observations without invented support evidence', async (t) => {
    const f = await productionBuildFixture(t);
    f.bot.blockAt = () => null;
    const result = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
        mode: 'raise', x: 0, y: 64, z: 0, search: true, radius: 0, strategy: 'all' }));
    assert.match(result, /Schematic build failed:/);
    assert.match(result, /Nearest evaluated candidate placement: 0,64,0/);
    assert.match(result, /Required world observations were unavailable at 0,63,0/);
    assert.doesNotMatch(result, /Blocker:|Completed support inspection found/);
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
});

test('production raise budget diagnostics distinguish no evidence from completed evidence', async (t) => {
    for (const search of [false, true]) {
        for (const stopAtRead of [1, 33]) {
            const f = await productionBuildFixture(t, new Map(), { defaultBlock: 'air' });
            const originalBlockAt = f.bot.blockAt;
            let time = 0;
            let reads = 0;
            f.bot.blockAt = (position) => {
                const result = originalBlockAt(position);
                if (++reads === stopAtRead) time = 2_000;
                return result;
            };
            const originalNow = Object.getOwnPropertyDescriptor(performance, 'now');
            let result;
            try {
                Object.defineProperty(performance, 'now', { configurable: true, value: () => time });
                result = await executeCommand(f.agent, buildCommand('!buildSchematic', { pack: 'pack', name: 'house',
                    mode: 'raise', x: 0, y: 64, z: 0, search, radius: 0, strategy: 'all' }));
            } finally {
                if (originalNow) Object.defineProperty(performance, 'now', originalNow);
                else delete performance.now;
            }
            assert.match(result, /Schematic build failed: .*budget/);
            assert.match(result, /Search stopped before completion; evidence covers only \d+ fully evaluated candidates?\./);
            if (stopAtRead === 1) {
                assert.match(result, /Requested placement: 0,64,0/);
                assert.match(result, /only 0 fully evaluated candidates/);
                assert.doesNotMatch(result, /Nearest evaluated candidate|Blocker:|Completed support inspection found|observations were unavailable/);
            } else {
                assert.match(result, /Nearest evaluated candidate placement: 0,64,0/);
                assert.match(result, /Completed support inspection found 1 unsupported placement/);
                assert.match(result, /only 1 fully evaluated candidate\./);
            }
            assert.deepEqual(f.counts(), { placements: 0, digs: 0 });
        }
    }
});

test('schematic search radius resolves explicit, configured, and conditional fallback values', () => {
    const resolve = (args, config, search) => resolveSchematicPlacementOptions(args, config, { search });

    assert.equal(resolve({}, {}, false).radius, 4, 'search-disabled fallback remains unchanged');
    assert.equal(resolve({}, {}, true).radius, 12, 'search-enabled fallback is bounded at the supported radius');
    assert.equal(resolve({ radius: 6 }, { schematic_search_radius: 3 }, true).radius, 6,
        'explicit values override local settings');
    assert.equal(resolve({}, { schematic_search_radius: 7 }, true).radius, 7,
        'local settings override the conditional fallback');
    assert.equal(resolve({ radius: 0 }, { schematic_search_radius: 7 }, true).radius, 0,
        'explicit zero is meaningful');
    assert.equal(resolve({}, { schematic_search_radius: 0 }, true).radius, 0,
        'configured zero is meaningful');

    assert.throws(() => resolve({ radius: -1 }, {}, true),
        (error) => error.code === 'SCHEMATIC_INVALID_OPTION' && error.field === 'radius');
    assert.throws(() => resolve({}, { schematic_search_radius: 17 }, true),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.field === 'radius');
});

test('named validation rejects unknown options and invalid parser policies', () => {
    for (const params of [
        { pack: 'p', name: 'n', options: 2 },
        { pack: 'p', name: 'n', maxTier: 'clearing' },
        { pack: 'p', name: 'n', destructive: true },
    ]) assert.match(buildCommand('buildSchematic', params).error, /no param/);
    for (const mode of ['invalid', 'finder']) {
        const request = parseSchematicRequest(`Andy, build pack1/hall mode=${mode}`, { botName: 'Andy' });
        assert.equal(request.kind, 'error', mode);
    }
});

test('finder command preserves an omitted count for shared settings and explicit precedence', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const previousSettings = { ...settings };
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-finder-count-'));
    process.env.SCHEMATICS_DIR = root;
    setSettings({ ...previousSettings, schematic_search_options: 3 });
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        setSettings(previousSettings);
        await fs.rm(root, { recursive: true, force: true });
    });

    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge());
    const definitions = Object.fromEntries(['air', 'stone'].map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: name !== 'air', boundingBox: name === 'air' ? 'empty' : 'block', hardness: 1, tags: [],
    }]));
    const runtimeBlock = (definition) => ({ ...definition, properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map([['0,63,0', runtimeBlock(definitions.stone)]]);
    const bot = new EventEmitter();
    Object.assign(bot, {
        version: '1.21.6',
        registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
            blocksByStateId: Object.fromEntries(Object.values(definitions).map((block) => [block.stateId, block])) },
        world: {}, game: { dimension: 'overworld', gameMode: 'survival' },
        _client: Object.assign(new EventEmitter(), { host: 'test.local', port: 25565 }),
        entity: { position: { x: 0.5, y: 64, z: 0.5 } }, interrupt_code: false,
        blockAt(position) { return world.get(`${position.x},${position.y},${position.z}`) ?? runtimeBlock(definitions.air); },
        chat() {},
    });
    const agent = { name: 'Andy', bot, actions: { async runAction(_name, callback) {
        await callback();
        const message = agent.bot.output;
        agent.bot.output = '';
        return { message, interrupted: false, timedout: false };
    } } };

    const omittedCount = buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0,
    });
    assert.equal(omittedCount.error, undefined);
    assert.equal(Object.hasOwn(omittedCount.params, 'options'), false);
    assert.equal(omittedCount.args[8], undefined);
    assert.match(await executeCommand(agent, omittedCount), /Only 1 of 3 requested complete sites were found\./);

    const explicitCount = buildCommand('!findSchematicSite', {
        pack: 'pack', name: 'house', options: 2, radius: 0, x: 0, y: 64, z: 0,
    });
    assert.equal(explicitCount.error, undefined);
    assert.match(await executeCommand(agent, explicitCount), /Only 1 of 2 requested complete sites were found\./);
});

test('command ingress rejects duplicate policy, selector, and finder ceiling specifications', () => {
    const rejected = [
        'Andy, build pack1/house delicate mode=destructive',
        'Andy, build pack1/house mode=destructive delicate',
        'Andy, find pack1/house destructive maxTier=grading',
        'Andy, find pack1/house maxTier=grading destructive',
        'Andy, find pack1/house including demolition maxTier=grading',
        'Andy, find pack1/house maxTier=grading including demolition',
        'Andy, find #04 from pack1 prefix=05',
        '!findSchematicSite pack1 prefix=04 prefix=05',
        '!buildSchematic pack1 house mode=grading mode=destructive',
    ];
    for (const input of rejected) {
        const parsed = parseSchematicRequest(input, { botName: 'Andy' });
        assert.equal(parsed.kind, 'error', input);
        assert.equal(parsed.commandName, undefined, input);
    }
});

test('invalid direct build policy is rejected before catalog or block access', async () => {
    let reads = 0;
    const bot = { get version() { reads++; throw new Error('world access occurred'); },
        get entity() { reads++; throw new Error('world access occurred'); },
        output: '',
    };
    const agent = { bot, actions: { async runAction(_label, fn) { await fn(); return { message: bot.output }; } } };
    const result = await getCommand('buildSchematic').perform(agent, 'p', 'n', undefined, undefined, 'invalid');
    assert.match(result, /Schematic build failed:.*delicate, clearing, raise, grading, or destructive/);
    assert.equal(reads, 0);
});

test('continuation preserves early refusal for absent, self, and other-bot requesters', async (t) => {
    const f = await productionBuildFixture(t);
    f.bot.output = '';
    const originalAgents = serverProxy.agents;
    t.after(() => { serverProxy.agents = originalAgents; });

    const continuation = buildCommand('!continueSchematic', {});
    const requesters = [
        { category: 'absent', source: undefined, agents: [] },
        { category: 'self', source: f.agent.name, agents: [] },
        { category: 'other-bot', source: 'OtherBot', agents: [{ name: 'OtherBot' }] },
    ];
    for (const { category, source, agents } of requesters) {
        f.agent._schematicCommandSource = source;
        serverProxy.agents = agents;
        const result = await executeCommand(f.agent, continuation);
        assert.match(result, /Schematic continuation failed: Schematic continuation requires an explicit player-issued request\./,
            `${category} requester should receive the normal continuation refusal`);
    }
});

test('named build command hands resolved placement metadata to the executor exactly once', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-command-build-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge());

    const definitions = Object.fromEntries(['air', 'stone'].map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: name !== 'air', boundingBox: name === 'air' ? 'empty' : 'block', hardness: 1, tags: [],
    }]));
    const runtimeBlock = (definition) => ({ ...definition, properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map([['0,63,0', runtimeBlock(definitions.stone)], ['-1,63,0', runtimeBlock(definitions.stone)]]);
    const bot = new EventEmitter();
    let placements = 0;
    const stoneItem = { id: definitions.stone.stateId, name: 'stone' };
    Object.assign(bot, { version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((block) => [block.stateId, block])),
        items: { [stoneItem.id]: stoneItem }, itemsByName: { stone: stoneItem } },
    world: {}, game: { dimension: 'overworld', gameMode: 'survival' }, _client: Object.assign(new EventEmitter(), { host: 'test.local', port: 25565 }),
    entity: { position: { x: -0.5, y: 64, z: 0.5 } },
    interrupt_code: false, health: 20, inventory: { findInventoryItem: (name) => ({ name }) },
    blockAt(position) { return world.get(`${position.x},${position.y},${position.z}`) ?? runtimeBlock(definitions.air); },
    equip() { return Promise.resolve(); }, lookAt() { return Promise.resolve(); },
    placeBlock() { placements++; world.set('0,64,0', runtimeBlock(definitions.stone)); },
    stopDigging() {}, chat() {} });
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = { name: 'Andy', bot, _schematicCommandSource: 'Builder', schematicOperationMemory: memory,
        requestSchematicContinuationConsent: () => true,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = agent.bot.output;
            agent.bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };
    const command = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'delicate', x: 0, y: 64, z: 0 });
    assert.equal(command.error, undefined);
    assert.match(await executeCommand(agent, command), /completed/);
    assert.equal(world.get('0,64,0').name, 'stone');
    assert.equal(placements, 1);
    const stored = (await memory.read()).record;
    assert.equal(stored.mode, 'delicate');
    assert.equal(stored.contentFingerprint.length, 64);
    assert.equal(stored.owner, 'Builder');
    assert.equal(stored.dimension, 'overworld');
    assert.equal(stored.worldIdentity.length, 64);

    const continuation = buildCommand('!continueSchematic', {});
    assert.equal(continuation.error, undefined);
    assert.match(await executeCommand(agent, continuation), /already complete/);
    assert.equal(placements, 1, 'valid continuation revalidates the completed build without another placement');

    agent._schematicCommandSource = 'DifferentBuilder';
    const wrongOwner = await executeCommand(agent, continuation);
    assert.match(wrongOwner, /owner, world, or dimension no longer matches/);
    assert.equal(placements, 1, 'a different player cannot continue another request owner\'s operation');
    agent._schematicCommandSource = 'Builder';

    const originalWorld = bot.world;
    const originalClient = bot._client;
    for (const replacement of [
        { ...bot },
        { ...bot, _client: Object.assign(new EventEmitter(), { host: 'test.local', port: 25565 }) },
        { ...bot, world: {} },
    ]) {
        agent.bot = Object.assign(new EventEmitter(), replacement);
        const result = await executeCommand(agent, continuation);
        assert.match(result, /remembered operation owner, world, or dimension no longer matches/);
        assert.equal(placements, 1, 'continuation refuses a different bot, connection, or world at the same endpoint');
    }
    agent.bot = bot;
    bot.world = originalWorld;
    bot._client = originalClient;

    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge('air'));
    assert.match(await executeCommand(agent, continuation), /content fingerprint changed/);
    assert.equal(placements, 1, 'changed content is rejected before any continuation placement');

    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge());
    let preparationCalls = 0;
    for (const race of ['target', 'support', 'lifecycle', 'look-target', 'look-support', 'look-lifecycle', 'world']) {
        world.set('0,64,0', runtimeBlock(definitions.air));
        world.set('0,63,0', runtimeBlock(definitions.stone));
        bot.world = originalWorld;
        bot.interrupt_code = false;
        preparationCalls = 0;
        bot.equip = () => {
            preparationCalls++;
            if (race === 'target') world.set('0,64,0', runtimeBlock(definitions.stone));
            if (race === 'support') world.set('0,63,0', runtimeBlock(definitions.air));
            if (race === 'lifecycle') bot.interrupt_code = true;
            if (race === 'world') bot.world = {};
            return Promise.resolve();
        };
        bot.lookAt = () => {
            preparationCalls++;
            if (race === 'look-target') world.set('0,64,0', runtimeBlock(definitions.stone));
            if (race === 'look-support') world.set('0,63,0', runtimeBlock(definitions.air));
            if (race === 'look-lifecycle') bot.interrupt_code = true;
            return Promise.resolve();
        };
        const result = await executeCommand(agent, command);
        assert.match(result, /Schematic build failed:/, `${race} race should refuse the placement`);
        assert.ok(preparationCalls > 0, `${race} must exercise equip/look preparation`);
        assert.equal(placements, 1, `${race} changed after equip must be rejected before placement`);
    }

    bot.world = originalWorld;
    bot.interrupt_code = false;
    world.set('0,64,0', runtimeBlock(definitions.air));
    const finder = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0 });
    const rememberedBuild = buildCommand('!buildSchematic', { option: 1 });
    assert.equal(finder.error, undefined);
    assert.equal(rememberedBuild.error, undefined);

    const discoverOption = async () => {
        assert.match(await executeCommand(agent, finder), /Schematic sites/);
    };
    const startPreparation = async (duringPreparation) => {
        let selected;
        const selectedForBuild = new Promise((resolve) => { selected = resolve; });
        const versionDescriptor = Object.getOwnPropertyDescriptor(bot, 'version');
        let versionReads = 0;
        Object.defineProperty(bot, 'version', { configurable: true, get() {
            versionReads++;
            if (versionReads === 2) selected();
            return versionDescriptor.value;
        } });
        const pending = executeCommand(agent, rememberedBuild);
        await selectedForBuild;
        await duringPreparation(pending);
        Object.defineProperty(bot, 'version', versionDescriptor);
        return pending;
    };

    await discoverOption();
    const originalBuildWorld = bot.world;
    const replacementResult = await startPreparation(() => { bot.world = {}; });
    assert.match(replacementResult, /remembered site (?:selection.*cancelled|changed)|No remembered site options are available; find sites again\./i);
    assert.equal(placements, 1, 'world replacement during remembered-option preparation causes zero placements');
    bot.world = originalBuildWorld;

    await discoverOption();
    const cancellationResult = await startPreparation(() => { cancelSchematicBuild(agent, 'explicit-stop'); });
    assert.match(cancellationResult, /remembered site (?:selection.*cancelled|changed)|No remembered site options are available; find sites again\./i);
    assert.equal(placements, 1, 'explicit cancellation during remembered-option preparation causes zero placements');
});

test('continuation loses edit authority when its claimed generation is replaced or cancelled', async (t) => {
    for (const cause of ['replacement', 'explicit-stop']) {
        await t.test(cause, async (t) => {
            let active = false;
            let triggered = false;
            let replacement;
            const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]), {
                botPosition: { x: -0.5, y: 64, z: 0.5 },
                onEquip: () => {
                    if (!active || triggered) return;
                    triggered = true;
                    if (cause === 'replacement') replacement = f.memory.beginOperation();
                    else cancelSchematicBuild(f.agent, 'explicit-stop');
                },
            });
            const build = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', x: 0, y: 64, z: 0 });
            assert.match(await executeCommand(f.agent, build), /completed/);
            f.world.set('0,64,0', 'air');
            active = true;
            const result = await executeCommand(f.agent, buildCommand('!continueSchematic', {}));
            assert.match(result, /Schematic continuation failed:/);
            assert.equal(triggered, true, 'the race occurs after the continuation claims its execution generation');
            assert.equal(f.world.get('0,64,0'), 'air');
            assert.deepEqual(f.counts(), { placements: 1, digs: 0 });
            if (replacement) assert.equal(f.memory.isCurrent(replacement), true, 'the newer generation is not revoked');
            else assert.equal((await f.memory.read()).record, null, 'explicit stop removes the cancelled journal');
        });
    }
});

test('preview and build action handlers resolve minecraft-data block metadata without schematicStates', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-action-active-registry-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const registry = minecraftData('1.21.6');
    const stoneBricks = registry.blocksByName.stone_bricks;
    assert.equal(stoneBricks.schematicStates, undefined);
    assert.deepEqual(stoneBricks.states, []);
    const asset = path.join(root, 'registry-pack', 'stone-bricks');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), activeRegistrySponge(registry, 'stone_bricks'));

    const world = new Map([['0,63,0', 'stone'], ['-1,63,0', 'stone']]);
    const runtimeBlock = (name) => {
        const definition = registry.blocksByName[name];
        return { ...definition, stateId: definition.defaultState, boundingBox: name === 'air' ? 'empty' : 'block', diggable: true,
            properties: {}, getProperties: () => ({}) };
    };
    const bot = new EventEmitter();
    let placements = 0;
    Object.assign(bot, {
        version: '1.21.6', registry, output: '', world: {},
        game: { dimension: 'overworld', gameMode: 'survival' },
        _client: Object.assign(new EventEmitter(), { host: 'registry.test', port: 25565 }),
        entity: { position: { x: -0.5, y: 64, z: 0.5 } }, interrupt_code: false, health: 20,
        inventory: { items: () => [], findInventoryItem: (name) => ({ name }) },
        blockAt(position) {
            const name = world.get(`${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`) ?? 'air';
            return runtimeBlock(name);
        },
        equip: () => Promise.resolve(), lookAt: () => Promise.resolve(), stopDigging() {}, chat() {},
        placeBlock() { placements++; world.set('0,64,0', 'stone_bricks'); },
    });
    bot.pathfinder = { setGoal() {} };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = { name: 'Registry test', bot, _schematicCommandSource: 'Registry test', schematicOperationMemory: memory,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };

    const preview = await executeCommand(agent, buildCommand('!previewSchematicMaterials', {
        pack: 'registry-pack', name: 'stone-bricks',
    }));
    assert.match(preview, /stone_bricks .* required 1/);
    assert.doesNotMatch(preview, /Active canonical state table is unavailable/);

    const build = await executeCommand(agent, buildCommand('!buildSchematic', {
        pack: 'registry-pack', name: 'stone-bricks', mode: 'delicate', x: 0, y: 64, z: 0,
    }));
    assert.match(build, /completed/);
    assert.equal(placements, 1);
    assert.equal(world.get('0,64,0'), 'stone_bricks');
});

test('schematic file consumption refuses ancestor replacement at the safe-open boundary', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-open-race-'));
    t.after(() => fs.rm(container, { recursive: true, force: true }));
    const ancestor = path.join(container, 'ancestor');
    const movedAncestor = path.join(container, 'ancestor-original');
    const outside = path.join(container, 'outside');
    const root = path.join(ancestor, 'catalog');
    const outsideRoot = path.join(outside, 'catalog');
    const entryPath = path.join(root, 'pack', 'house', '1.21.6.schem');
    await fs.mkdir(path.dirname(entryPath), { recursive: true });
    await fs.mkdir(path.join(outsideRoot, 'pack', 'house'), { recursive: true });
    const originalBytes = Buffer.from('selected in pinned directory');
    await fs.writeFile(entryPath, originalBytes);
    await fs.writeFile(path.join(outsideRoot, 'pack', 'house', '1.21.6.schem'), 'outside replacement');
    let swapped = false;
    const filesystem = { ...fs, async open(target, ...args) {
        if (!swapped && typeof target === 'string' && target.endsWith('/catalog')) {
            swapped = true;
            await fs.rename(ancestor, movedAncestor);
            await fs.symlink(outside, ancestor, 'dir');
        }
        return fs.open(target, ...args);
    } };
    try {
        await assert.rejects(readSchematicFile(root, entryPath, filesystem), /path changed during safe open/);
        assert.equal(swapped, true, 'ancestor was replaced at the consuming open boundary');
        assert.deepEqual(await fs.readFile(path.join(outsideRoot, 'pack', 'house', '1.21.6.schem')),
            Buffer.from('outside replacement'), 'outside replacement content is never consumed');
    } finally {
        await fs.unlink(ancestor).catch(() => {});
        await fs.rename(movedAncestor, ancestor).catch(() => {});
    }
});

test('action and !listSchematics discovery refuse ancestor replacement before reading outside dimensions', async (t) => {
    const container = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-command-discovery-race-'));
    t.after(() => fs.rm(container, { recursive: true, force: true }));
    const listSchematics = getCommand('!listSchematics');
    const discoveryPaths = [
        ['action', (options) => discoverCommandSchematics(options)],
        ['query', (options) => listSchematics.perform(undefined, options)],
    ];
    for (const [label, discover] of discoveryPaths) {
        const ancestor = path.join(container, `${label}-ancestor`);
        const movedAncestor = path.join(container, `${label}-ancestor-original`);
        const outside = path.join(container, `${label}-outside`);
        const root = path.join(ancestor, 'catalog');
        const outsideRoot = path.join(outside, 'catalog');
        const entryPath = path.join(root, 'pack', 'house', '1.21.6.schem');
        const outsideEntry = path.join(outsideRoot, 'pack', 'house', '1.21.6.schem');
        await fs.mkdir(path.dirname(entryPath), { recursive: true });
        await fs.mkdir(path.dirname(outsideEntry), { recursive: true });
        await fs.writeFile(entryPath, minimalSponge());
        await fs.writeFile(outsideEntry, minimalSponge('air'));

        let swapped = false;
        let readsAfterSwap = 0;
        const filesystem = { ...fs, async open(target, ...args) {
            if (!swapped && typeof target === 'string' && target.endsWith('/catalog')) {
                swapped = true;
                await fs.rename(ancestor, movedAncestor);
                await fs.symlink(outside, ancestor, 'dir');
            }
            const handle = await fs.open(target, ...args);
            return new Proxy(handle, { get(targetHandle, property) {
                if (property === 'read') return (...readArgs) => {
                    if (swapped) readsAfterSwap++;
                    return targetHandle.read(...readArgs);
                };
                const value = Reflect.get(targetHandle, property, targetHandle);
                return typeof value === 'function' ? value.bind(targetHandle) : value;
            } });
        } };
        try {
            await assert.rejects(discover({ env: { SCHEMATICS_DIR: root }, filesystem }),
                /path changed during safe open/);
            assert.equal(swapped, true, `${label} discovery hit the ancestor replacement at metadata open`);
            assert.equal(readsAfterSwap, 0, `${label} discovery read no outside file bytes or dimensions after replacement`);
        } finally {
            await fs.unlink(ancestor).catch(() => {});
            await fs.rename(movedAncestor, ancestor).catch(() => {});
        }
    }
});

test('adapted schematic consumers reject reader results with inexact legacy state fallback', () => {
    assert.throws(() => assertExactSchematicInterpretation({
        warnings: [{ code: 'legacy-metadata-zero-fallback', uncertainCells: 1 }],
    }), /inexact ID\/zero-metadata state fallback/);
    assert.doesNotThrow(() => assertExactSchematicInterpretation({ warnings: [] }));
});

{
    const parse = (message, options = { botName: 'Andy', knownBotNames: ['Alex'] }) => parseSchematicRequest(message, options);

    test('addressed and bang build ingress normalize to the shared named command', () => {
        const addressed = parse('Andy, build pack1/hall clearing facing east search=true at 1 64 -2');
        const bang = parse('!buildSchematic pack1 hall mode=clearing orientation=east search=true x=1 y=64 z=-2');
        const expected = {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'hall', mode: 'clearing', orientation: 'east', search: true, x: 1, y: 64, z: -2 },
        };
        assert.deepEqual(addressed, expected);
        assert.deepEqual(bang, expected);
        assert.deepEqual(buildCommand(addressed.commandName, addressed.params).params, expected.params);
    });

    test('natural-language defaults keep coordinates omitted and do not manufacture search consent', () => {
        const defaulted = parse('Andy, build pack1/hall');
        assert.deepEqual(defaulted, { kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'hall' } });
        assert.equal(buildCommand(defaulted.commandName, defaulted.params).error, undefined);

        const nearby = parse('Andy, build pack1/hall nearby');
        assert.deepEqual(nearby, { kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'hall', search: true } });
        assert.equal(buildCommand(nearby.commandName, nearby.params).error, undefined);
        for (const partial of ['at 1 2', 'x=1 y=2', 'at x=1 y=2']) {
            assert.equal(parse(`Andy, build pack1/hall ${partial}`).kind, 'error', partial);
        }
    });

    test('documented continuation bang command is recognized case-insensitively', () => {
        for (const message of ['!continueSchematic', '!continueschematic', '!CONTINUESCHEMATIC']) {
            assert.deepEqual(parse(message), { kind: 'request', commandName: '!continueSchematic', params: {} }, message);
        }
    });

    test('prefix selection, coordinates, and cardinal orientation are supported without option selection', () => {
        assert.deepEqual(parse('Andy, build #02 from pack1 rotated south at x=-4 y=70 z=9'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', prefix: '02', orientation: 'south', x: -4, y: 70, z: 9 },
        });
        assert.equal(parse('Andy, build pack1/hall option=1').kind, 'error');
        assert.equal(parse('!buildSchematic pack1 hall maxTier=raise').kind, 'error');
        for (const coordinates of [
            'at x=1 y=2', 'at x=1 y=2 z=NaN', 'at x=1 y=2 z=3=4',
            'at y=2 x=1 z=3', 'at x=1 2 z=3', 'x=1 at x=1 y=2 z=3',
        ]) assert.equal(parse(`Andy, build pack1/hall ${coordinates}`).kind, 'error', coordinates);
    });

    test('addressed and bang finder requests normalize while unsupported policy requests remain terminal refusals', () => {
        assert.deepEqual(parse('Andy, where can you build pack1/hall'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parse('Andy, find a spot for pack1/hall'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parse('!findSchematicSite pack1 hall'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall' },
        });
        for (const message of [
            'Andy, build pack1/hall option 2',
            'Andy, build pack1/hall tier=raise',
        ]) assert.equal(parse(message).kind, 'error', message);
        assert.deepEqual(parse('Andy, build pack1/hall grading'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', mode: 'grading' },
        });
        assert.deepEqual(parse('!buildSchematic pack1 hall mode=destructive'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', mode: 'destructive' },
        });
        assert.deepEqual(parse('Andy, build pack1/hall demolish and rebuild'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', mode: 'destructive' },
        });
    });

    test('direct chat accepts PR2 natural commands without an address while public parsing stays safe', () => {
        const direct = (text) => parseSchematicRequest(text, {
            botName: 'Andy', knownBotNames: ['Alex'], direct: true,
        });
        const requests = [
            ['find pack1/house', '!findSchematicSite', { pack: 'pack1', name: 'house' }],
            ['check pack1/house', '!findSchematicSite', { pack: 'pack1', name: 'house' }],
            ['where can you build pack1/house', '!findSchematicSite', { pack: 'pack1', name: 'house' }],
            ['build option 2', '!buildSchematic', { option: 2 }],
            ['use spot 2', '!buildSchematic', { option: 2 }],
            ['go with 2', '!buildSchematic', { option: 2 }],
        ];
        for (const [text, commandName, params] of requests) {
            assert.deepEqual(direct(text), { kind: 'request', commandName, params }, text);
            assert.equal(parseSchematicRequest(text, { botName: 'Andy', knownBotNames: ['Alex'] }).kind,
                'no-match', `${text} remains non-intercepting without direct-channel context`);
        }
        assert.equal(direct('Alex, find pack1/house').kind, 'other-bot',
            'direct channel mode does not override an explicit different-bot address');
        assert.equal(parseSchematicRequest('Alex, find pack1/house', {
            botName: 'Andy', knownBotNames: ['Alex'],
        }).kind, 'other-bot', 'public parsing also preserves explicit different-bot routing');
    });

    test('local addressed build ingress dispatches normalized requests and rejects before world work', async (t) => {
        const previousAgents = serverProxy.agents;
        serverProxy.agents = [{ name: 'Alex', in_game: true }];
        t.after(() => { serverProxy.agents = previousAgents; });
        const dispatches = [];
        const responses = [];
        const agent = Object.create(Agent.prototype, Object.getOwnPropertyDescriptors({
            name: 'Andy', shut_up: false,
            routeResponse: (...args) => responses.push(args),
            runUserCommand: (...args) => dispatches.push(args),
            get bot() { assert.fail('rejected requests must not access world state'); return undefined; },
        }));

        assert.equal(await agent.handleMessage('player', 'Andy, build pack1/hall east'), true);
        assert.equal(dispatches.length, 1);
        assert.deepEqual(dispatches[0][1].params, { pack: 'pack1', name: 'hall', orientation: 'east' });

        assert.equal(await agent.handleMessage('player', 'Andy, build pack1/hall option=2'), false);
        assert.equal(await agent.handleMessage('player', 'Andy, build pack1/hall grading'), true);
        assert.equal(dispatches.length, 2);
        assert.deepEqual(dispatches[1][1].params, { pack: 'pack1', name: 'hall', mode: 'grading' });
        assert.equal(responses.length, 1);
        assert.ok(responses.every(([, text]) => /Schematic request refused/.test(text)));

        assert.equal(await agent.handleMessage('player', 'Alex, build pack1/hall'), false);
        assert.equal(dispatches.length, 2, 'another bot address is not handled locally');
    });

    test('shared chat ingress preserves public and whisper context for the same speaker', async (t) => {
        const previousSettings = { ...settings };
        const previousAgents = serverProxy.agents;
        const previousAgent = serverProxy.agent;
        setSettings({ ...previousSettings, only_chat_with: [], listen_cooldown: 0, max_commands: 1 });
        serverProxy.agents = [{ name: 'Andy', in_game: true }, { name: 'Alex', in_game: false }];
        t.after(() => {
            setSettings(previousSettings);
            serverProxy.agents = previousAgents;
            serverProxy.agent = previousAgent;
        });

        const dispatches = [];
        const ingressCalls = [];
        const bot = new EventEmitter();
        Object.assign(bot, {
            autoEat: { eat() {} },
            modes: { behavior_log: '', flushBehaviorLog: () => '' },
        });
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', bot, shut_up: true, player_messages: [],
            history: { async add() {}, save() {} },
            self_prompter: { isActive: () => false, shouldInterrupt: () => true },
            routeResponse() {},
            runUserCommand(...args) { dispatches.push(args); return 'done'; },
        });
        await agent._setupEventHandlers(null, null);
        const originalHandleMessage = agent.handleMessage.bind(agent);
        agent.handleMessage = (...args) => {
            const call = { args, result: originalHandleMessage(...args) };
            ingressCalls.push(call);
            return call.result;
        };
        serverProxy.setAgent(agent);

        const send = async (event, ...args) => {
            const previousCount = ingressCalls.length;
            bot.emit(event, ...args);
            while (ingressCalls.length === previousCount) await new Promise((resolve) => setImmediate(resolve));
            return ingressCalls.at(-1);
        };

        const publicCall = await send('chat', 'Builder', 'build pack1/hall');
        assert.equal(await publicCall.result, false);
        assert.deepEqual(publicCall.args[3], { channel: 'public', direct: false });
        assert.equal(dispatches.length, 0, 'an unprefixed public request stays non-intercepting');

        const whisperCall = await send('whisper', 'Builder', 'build pack1/hall');
        assert.equal(await whisperCall.result, true);
        assert.deepEqual(whisperCall.args[3], { channel: 'whisper', direct: true });
        assert.equal(dispatches.length, 1, 'the same speaker can issue the request in a whisper');
    });

    test('ADMIN web conversation is direct, missing context stays public, and named commands dispatch once', async (t) => {
        const previousSettings = { ...settings };
        const previousAgents = serverProxy.agents;
        const previousAgent = serverProxy.agent;
        setSettings({ ...previousSettings, only_chat_with: [], listen_cooldown: 0, max_commands: 1 });
        serverProxy.agents = [{ name: 'Andy', in_game: true }, { name: 'Alex', in_game: false }];
        t.after(() => {
            setSettings(previousSettings);
            serverProxy.agents = previousAgents;
            serverProxy.agent = previousAgent;
        });

        const dispatches = [];
        const bot = new EventEmitter();
        Object.assign(bot, { autoEat: { eat() {} }, modes: { behavior_log: '', flushBehaviorLog: () => '' } });
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', bot, shut_up: true, player_messages: [],
            history: { async add() {}, save() {} },
            self_prompter: { isActive: () => false, shouldInterrupt: () => true },
            routeResponse() {},
            runUserCommand(...args) { dispatches.push(args); return 'done'; },
        });
        await agent._setupEventHandlers(null, null);
        serverProxy.setAgent(agent);

        assert.equal(await agent.handleMessage('Builder', 'build pack1/hall'), false,
            'callers without explicit metadata retain public-safe parsing');
        assert.equal(dispatches.length, 0);

        await serverProxy.handleWebMessage({ from: 'ADMIN', message: 'build pack1/hall' });
        assert.equal(dispatches.length, 1, 'web conversational text enters the direct parser exactly once');
        assert.equal(dispatches[0][0], 'ADMIN');
        assert.equal(dispatches[0][1].commandName, '!buildSchematic');
        assert.equal(dispatches[0][2], 'build pack1/hall');

        const named = await serverProxy.runNamedCommand('ADMIN', {
            name: '!buildSchematic', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(named, { result: 'done', error: null });
        assert.equal(dispatches.length, 2, 'the separate named-command route executes only its own request');
        assert.equal(dispatches[1][0], 'ADMIN');
        assert.equal(dispatches[1].length, 4, 'the named-command route omits text and supplies web channel context');
        assert.equal(dispatches[1][2], null);
        assert.deepEqual(dispatches[1][3], { channel: 'web', direct: true });

        assert.equal(await agent.handleMessage('Builder', 'Alex, build pack1/hall'), false);
        assert.equal(dispatches.length, 2, 'another known bot address is excluded in public mode');
        assert.equal(await agent.handleMessage('ADMIN', 'Alex, build pack1/hall', null, { channel: 'web', direct: true }), false);
        assert.equal(dispatches.length, 2, 'another known bot address is excluded in direct mode');
    });

    test('ADMIN schematic input is recorded and visible, and formatted whispers are handled and answered privately', async (t) => {
        const previousSettings = { ...settings };
        const previousAgents = serverProxy.agents;
        const previousAgent = serverProxy.agent;
        const previousGetSocket = serverProxy.getSocket;
        const previousDirectory = process.env.SCHEMATICS_DIR;
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-whisper-routing-'));
        const history = [];
        const emissions = [];
        const whispers = [];
        const ingressCalls = [];
        let commandRoutes = 0;
        const socket = { connected: true, emit: (...args) => emissions.push(args) };
        const bot = new EventEmitter();
        Object.assign(bot, {
            autoEat: { eat() {} },
            modes: { behavior_log: '', flushBehaviorLog: () => '' },
            whisper: (source, message) => whispers.push([source, message]),
        });
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', bot, shut_up: false, player_messages: [],
            history: { add(source, message) { history.push([source, message]); }, save() {} },
            self_prompter: { isActive: () => false, shouldInterrupt: () => true },
            async runUserCommand(source, command, message, channelContext) {
                commandRoutes++;
                await this.routeResponse(source, `handled ${command.commandName}`, null, channelContext);
                return 'done';
            },
        });
        setSettings({ ...previousSettings, language: 'english', only_chat_with: [], listen_cooldown: 0, max_commands: 1,
            speak: false, chat_ingame: false });
        process.env.SCHEMATICS_DIR = root;
        serverProxy.agents = [{ name: 'Andy', in_game: true }];
        serverProxy.getSocket = () => socket;
        t.after(async () => {
            setSettings(previousSettings);
            serverProxy.agents = previousAgents;
            serverProxy.setAgent(previousAgent);
            serverProxy.getSocket = previousGetSocket;
            if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
            else process.env.SCHEMATICS_DIR = previousDirectory;
            await fs.rm(root, { recursive: true, force: true });
        });
        await agent._setupEventHandlers(null, null);
        serverProxy.setAgent(agent);
        const originalHandleMessage = agent.handleMessage.bind(agent);
        agent.handleMessage = (...args) => {
            const result = originalHandleMessage(...args);
            ingressCalls.push({ args, result });
            return result;
        };

        const webMessage = 'build pack1/hall';
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: webMessage });
        assert.ok(history.some(([source, message]) => source === 'ADMIN' && message === webMessage),
            'the intercepted ADMIN request is recorded as the incoming user message');
        assert.ok(emissions.some(([event, source, message]) => event === 'bot-output' && source === 'ADMIN' && message === webMessage),
            'the incoming ADMIN request is emitted to the web chat');

        const whisperMessage = '!buildSchematic pack1 hall';
        const chatPacket = {};
        const emitWhisperFallback = async (message, position, jsonMsg = {}) => {
            const priorCount = ingressCalls.length;
            bot.emit('messagestr', message, position, jsonMsg);
            for (let attempt = 0; attempt < 50 && ingressCalls.length === priorCount; attempt++) {
                await new Promise((resolve) => setImmediate(resolve));
            }
            assert.equal(ingressCalls.length, priorCount + 1, 'the formatted whisper reaches message ingress once');
            await ingressCalls.at(-1).result;
        };
        await emitWhisperFallback(`[Builder -> Andy] ${whisperMessage}`, 'chat', chatPacket);
        assert.ok(history.some(([source, message]) => source === 'Builder' && message === whisperMessage),
            'the formatted direct whisper reaches the schematic request handler');
        assert.ok(emissions.some(([event, source, message]) => event === 'bot-output' && source === 'Builder' && message === whisperMessage),
            'the incoming whisper is visible in web chat');
        assert.deepEqual(whispers, [['Builder', 'handled !buildSchematic']],
            'the schematic response is whispered to its requester');
        assert.ok(emissions.some(([event, source, message]) => event === 'bot-output' && source === 'Andy' && message === 'handled !buildSchematic'),
            'the whisper reply is echoed to web chat');

        await emitWhisperFallback(`[PlayerOne -> you] ${whisperMessage}`, 'system');
        await emitWhisperFallback(`[PlayerTwo → Andy] ${whisperMessage}`, 'system');
        const whisperCountBeforeLocalized = whispers.length;
        await emitWhisperFallback('[Builder -> self] !buildSchematic pack1 hall', 'system');
        assert.equal(whispers.length, whisperCountBeforeLocalized + 1,
            'the localized system whisper triggers a private response');
        const incomingJson = { translate: 'commands.message.display.incoming',
            with: [{ text: 'PlayerThree' }, { text: whisperMessage }] };
        await emitWhisperFallback('Localized private-message text', 'system', incomingJson);
        assert.ok(history.some(([source, message]) => source === 'PlayerOne' && message === whisperMessage),
            'system-position [Player -> you] messages are handled as whispers');
        assert.ok(history.some(([source, message]) => source === 'PlayerTwo' && message === whisperMessage),
            'Unicode-arrow [Player -> bot-name] messages are handled as whispers');
        assert.ok(history.some(([source, message]) => source === 'Builder' && message === whisperMessage),
            'EssentialsX system whispers accept a localized single-token self-recipient');
        assert.ok(history.some(([source, message]) => source === 'PlayerThree' && message === whisperMessage),
            'translated incoming-message packets are parsed independent of localized display text');
        assert.ok(whispers.some(([source, message]) => source === 'PlayerThree' && message === 'handled !buildSchematic'),
            'translated whisper requests receive a private command response');
        assert.ok(emissions.some(([event, source, message]) => event === 'bot-output' && source === 'Andy' && message === 'handled !buildSchematic'),
            'system and translated whisper replies are mirrored to web chat');

        bot.players = { Sunny26639: {} };
        const historyBeforeEcho = history.length;
        const ingressBeforeEcho = ingressCalls.length;
        const routesBeforeEcho = commandRoutes;
        bot.emit('messagestr', '[self -> Sunny26639] Action output: !buildSchematic pack1 hall', 'system');
        bot.emit('messagestr', '[Sunny26639 -> Andy] Action output: command completed', 'system');
        bot.emit('messagestr', '[Sunny26639 -> Andy] *formatted server echo*', 'system');
        bot.emit('messagestr', '[DisconnectedPlayer -> Sunny26639] !buildSchematic pack1 hall', 'system');
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(history.length, historyBeforeEcho, 'outgoing server echoes are not forwarded to the LLM history');
        assert.equal(ingressCalls.length, ingressBeforeEcho, 'outgoing server echoes never reach message ingress');
        assert.equal(commandRoutes, routesBeforeEcho, 'outgoing server echoes never reach the command router');

        whispers.length = 0;
        await Agent.prototype.runUserCommand.call(agent, 'Builder', {
            commandName: '!buildSchematic', error: 'test command failure',
        }, whisperMessage, { channel: 'whisper', direct: true });
        assert.deepEqual(whispers, [['Builder', 'test command failure']],
            'the real user-command error path preserves whisper routing');

        const whisperCount = whispers.length;
        bot.emit('whisper', 'Builder', whisperMessage, undefined, chatPacket);
        assert.equal(whispers.length, whisperCount,
            'Mineflayer whisper and formatted-message fallback do not dispatch the same packet twice');
    });

    test('schematic refusals and named results emit once through both configured web-output branches', async (t) => {
        const previousSettings = { ...settings };
        const previousAgent = serverProxy.agent;
        const previousGetSocket = serverProxy.getSocket;
        const previousDirectory = process.env.SCHEMATICS_DIR;
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-web-output-'));
        const emissions = [];
        const whispers = [];
        const chats = [];
        const history = [];
        const socket = { connected: true, emit: (...args) => emissions.push(args) };
        serverProxy.getSocket = () => socket;
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', shut_up: false,
            bot: { modes: { behavior_log: '' }, chat: (message) => chats.push(message),
                whisper: (name, message) => whispers.push([name, message]) },
            prompter: { profile: { speak_model: null } },
            history: { add(source, message) { history.push([source, message]); }, save() {} },
        });
        serverProxy.setAgent(agent);
        process.env.SCHEMATICS_DIR = root;
        t.after(async () => {
            setSettings(previousSettings);
            serverProxy.setAgent(previousAgent);
            serverProxy.getSocket = previousGetSocket;
            if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
            else process.env.SCHEMATICS_DIR = previousDirectory;
            await fs.rm(root, { recursive: true, force: true });
        });

        setSettings({ ...previousSettings, language: 'en', only_chat_with: [], speak: false, chat_ingame: true,
            max_ingame_chat_chars: 500, show_command_syntax: 'none' });
        assert.equal(await agent.handleMessage('Builder', 'Andy, build pack1/hall option=2'), false);
        const refusal = history.find(([, message]) => /Schematic request refused/.test(message))?.[1];
        assert.ok(refusal, 'the parser refusal is recorded in History');
        assert.equal(history.filter(([, message]) => message === refusal).length, 1);
        assert.equal(emissions.filter(([event, , message]) => event === 'bot-output' && message === refusal).length, 1);
        assert.equal(chats.filter((message) => message === refusal).length, 1,
            'the applicable in-game route receives one copy');

        emissions.length = 0;
        chats.length = 0;
        whispers.length = 0;
        setSettings({ ...settings, only_chat_with: ['Builder', 'ADMIN'], chat_ingame: false });
        const named = await serverProxy.runNamedCommand('ADMIN', { name: '!listSchematics', params: {} });
        assert.equal(named.error, null);
        assert.match(named.result, /COMPILED SCHEMATICS/);
        const deliveredResult = named.result.trim().replaceAll('\n', ' ');
        assert.equal(emissions.filter(([event, , message]) => event === 'bot-output' && message === deliveredResult).length, 1,
            'the named schematic result has one real transport emission');
        assert.equal(history.filter(([, message]) => message === named.result).length, 1,
            'the named schematic result has one History entry');
        assert.deepEqual(whispers.filter(([, message]) => message === deliveredResult), [['Builder', deliveredResult]],
            'the configured player gets the result exactly once');
        assert.deepEqual(whispers.filter(([, message]) => message === '*ADMIN used listSchematics*'),
            [['Builder', '*ADMIN used listSchematics*']], 'the existing command announcement is preserved');
        assert.equal(whispers.some(([recipient]) => recipient === 'ADMIN'), false,
            'ADMIN is never treated as an in-game whisper recipient');
    });

    test('consent prompts bind replies to source/channel/action and fail closed on stale, ambiguous, or failed delivery', async (t) => {
        const previousSettings = { ...settings };
        const previousAgents = serverProxy.agents;
        const previousAgent = serverProxy.agent;
        const previousGetSocket = serverProxy.getSocket;
        setSettings({ ...previousSettings, only_chat_with: [], listen_cooldown: 0, max_commands: 1 });
        serverProxy.agents = [];
        const emissions = [];
        const whispers = [];
        const ordinary = [];
        const history = [];
        let failWhisper = false;
        let delayedHistory = null;
        let delayedWeb = null;
        const socket = { connected: true, emit: (...args) => {
            assert.ok(agent._schematicClearPrompt, 'pending consent exists before transport delivery');
            emissions.push(args);
            return delayedWeb?.promise;
        } };
        serverProxy.getSocket = () => socket;
        const bot = new EventEmitter();
        Object.assign(bot, {
            autoEat: { eat() {} }, modes: { behavior_log: '', flushBehaviorLog: () => '' }, interrupt_code: false,
            whisper(source, message) {
                if (failWhisper) throw new Error('whisper unavailable');
                whispers.push([source, message]);
            },
            chat() {},
        });
        const agent = Object.create(Agent.prototype);
        Object.assign(agent, {
            name: 'Andy', bot, shut_up: true, player_messages: [], _schematicClearPrompt: null,
            history: { add(source, message) { history.push([source, message]); return delayedHistory?.promise; }, save() {} },
            self_prompter: { isActive: () => false, shouldInterrupt: () => true },
        });
        await agent._setupEventHandlers(null, null);
        const originalRespond = agent.respondFunc;
        agent.respondFunc = (...args) => { ordinary.push(args); return originalRespond(...args); };
        serverProxy.setAgent(agent);
        t.after(() => {
            setSettings(previousSettings);
            serverProxy.agents = previousAgents;
            serverProxy.setAgent(previousAgent);
            serverProxy.getSocket = previousGetSocket;
        });
        const tick = () => new Promise((resolve) => setImmediate(resolve));
        const consentReply = (answer, pending = agent._schematicClearPrompt) => `${answer} ${pending.replyToken}`;
        const deferred = () => {
            let resolve;
            let reject;
            const promise = new Promise((resolvePromise, rejectPromise) => { resolve = resolvePromise; reject = rejectPromise; });
            return { promise, resolve, reject };
        };

        const adminApproved = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Admin prompt? yes/no' });
        await tick();
        assert.equal(whispers.length, 0, 'ADMIN prompt does not require or invoke whisper');
        const adminPrompt = agent._schematicClearPrompt.message;
        assert.match(adminPrompt, /yes schematic-consent-\d+.*no schematic-consent-\d+/);
        assert.equal(emissions.filter(([event, , message]) => event === 'bot-output' && message === adminPrompt).length, 1);
        assert.equal(history.filter(([, message]) => message === adminPrompt).length, 1);
        const firstPending = agent._schematicClearPrompt;
        assert.equal(await agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Second ADMIN prompt' }), false,
            'a second indistinguishable ADMIN action is refused while the first is pending');
        assert.equal(agent._schematicClearPrompt, firstPending);
        await serverProxy.handleWebMessage({ from: 'not-ADMIN', message: 'yes' });
        assert.equal(agent._schematicClearPrompt, firstPending, 'cross-source web reply cannot consume or approve');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes', firstPending) });
        assert.equal(await adminApproved, true, 'the matching web reply approves once');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: 'yes' });
        assert.equal(ordinary.length, 0, 'duplicate bare confirmation is not sent to ordinary command handling');

        delayedHistory = deferred();
        const historyRace = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Delayed History? yes/no' });
        const historyPending = agent._schematicClearPrompt;
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes', historyPending) });
        assert.equal(historyPending.deliveryReady, false, 'a reply cannot approve while History delivery is pending');
        assert.strictEqual(agent._schematicClearPrompt, historyPending, 'premature reply is consumed without settling pending consent');
        const historyFailure = delayedHistory;
        delayedHistory = null;
        historyFailure.reject(new Error('delayed History failure'));
        assert.equal(await historyRace, false, 'a reply racing delayed History failure cannot authorize the action');
        assert.equal(agent._schematicClearPrompt, null);

        delayedWeb = deferred();
        const webRace = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Delayed web? yes/no' });
        await tick();
        const webPending = agent._schematicClearPrompt;
        assert.equal(webPending.deliveryReady, false, 'web transport completion is required before approval');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes', webPending) });
        assert.equal(agent._schematicClearPrompt, webPending, 'reply during web delivery does not settle the action');
        const webFailure = delayedWeb;
        delayedWeb = null;
        webFailure.reject(new Error('delayed web transport failure'));
        assert.equal(await webRace, false, 'a reply racing delayed web transport failure cannot authorize the action');
        assert.equal(agent._schematicClearPrompt, null);

        const nextAdminApproval = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Next ADMIN prompt' });
        await tick();
        const nextAdminPending = agent._schematicClearPrompt;
        assert.notEqual(nextAdminPending.replyToken, firstPending.replyToken, 'each action has a distinct reply token');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: 'yes' });
        assert.strictEqual(agent._schematicClearPrompt, nextAdminPending, 'a stale bare yes cannot approve a later action');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes', firstPending) });
        assert.strictEqual(agent._schematicClearPrompt, nextAdminPending, 'a prior action token cannot approve a later action');
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes', nextAdminPending) });
        assert.equal(await nextAdminApproval, true, 'a prompt-specific timely reply still approves');

        const playerApproved = agent.requestSchematicConsent({ source: 'Builder', isCurrent: () => true, message: 'Player prompt? yes/no' });
        await tick();
        const playerPending = agent._schematicClearPrompt;
        assert.deepEqual(whispers.at(-1), ['Builder', playerPending.message]);
        assert.equal(emissions.filter(([event, , message]) => event === 'bot-output' && message === playerPending.message).length, 1,
            'the player prompt reaches web output exactly once');
        assert.equal(history.filter(([, message]) => message === playerPending.message).length, 1,
            'the player prompt has one History entry');
        await serverProxy.handleWebMessage({ from: 'Builder', message: consentReply('yes', playerPending) });
        assert.equal(agent._schematicClearPrompt.source, 'Builder', 'web reply cannot answer a player whisper prompt');
        bot.emit('chat', 'Builder', 'yes');
        assert.equal(agent._schematicClearPrompt.source, 'Builder', 'public chat cannot answer a player whisper prompt');
        bot.emit('whisper', 'OtherPlayer', 'yes');
        assert.equal(agent._schematicClearPrompt.source, 'Builder', 'another player cannot answer the pending prompt');
        bot.emit('whisper', 'Builder', consentReply('yes', playerPending));
        assert.equal(await playerApproved, true);
        bot.emit('whisper', 'Builder', 'yes');
        assert.equal(ordinary.length, 0, 'duplicate whisper confirmation is not ordinary conversational input');

        const denied = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Deny this action? yes/no' });
        await tick();
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('no') });
        assert.equal(await denied, false, 'a matching no denies without authorization');

        let now = Date.now();
        const clock = t.mock.method(Date, 'now', () => now);
        const timely = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Timely action? yes/no' });
        await tick();
        now = agent._schematicClearPrompt.expiresAt - 1;
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: consentReply('yes') });
        assert.equal(await timely, true, 'a matching reply just before the deadline approves');

        for (const [source, offset] of [['ADMIN', 0], ['ADMIN', 1], ['Builder', 1]]) {
            const expired = agent.requestSchematicConsent({ source, isCurrent: () => true, message: 'Expire this action? yes/no' });
            await tick();
            const pending = agent._schematicClearPrompt;
            now = pending.expiresAt + offset;
            assert.equal(agent._schematicClearPrompt, pending, 'the timeout callback has not run');
            if (source === 'ADMIN') await serverProxy.handleWebMessage({ from: source, message: consentReply('yes', pending) });
            else bot.emit('whisper', source, consentReply('yes', pending));
            assert.equal(await expired, false, 'a reply at or after the deadline denies the action');
            assert.equal(agent._schematicClearPrompt, null, 'the expired pending action is cleared');
        }
        clock.mock.restore();
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: 'yes' });
        assert.equal(ordinary.length, 0, 'an expired reply cannot authorize later work');

        const cancelled = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Cancel this action? yes/no' });
        await tick();
        const cancelledToken = agent._schematicClearPrompt.replyToken;
        agent.cancelSchematicConsent();
        assert.equal(await cancelled, false);
        await serverProxy.handleWebMessage({ from: 'ADMIN', message: `yes ${cancelledToken}` });
        assert.equal(ordinary.length, 0, 'a post-cancellation reply is consumed but cannot authorize');

        failWhisper = true;
        const failedPlayer = agent.requestSchematicConsent({ source: 'Builder', isCurrent: () => true, message: 'Undeliverable whisper? yes/no' });
        assert.equal(await failedPlayer, false, 'player whisper delivery failure denies the action');
        assert.equal(agent._schematicClearPrompt, null);

        socket.connected = false;
        const failedAdmin = agent.requestSchematicConsent({ source: 'ADMIN', isCurrent: () => true, message: 'Undeliverable web? yes/no' });
        assert.equal(await failedAdmin, false, 'ADMIN web transport failure denies the action');
        assert.equal(agent._schematicClearPrompt, null);
    });

    test('model command blocks remain on the existing named-parameter validation path', () => {
        const parsed = parseCommandBlock('```command\n{"name":"buildSchematic","params":{"pack":"pack1","name":"hall","orientation":"west","search":true}}\n```');
        assert.equal(parsed.commandName, '!buildSchematic');
        assert.equal(parsed.error, undefined);
        assert.deepEqual(parsed.params, { pack: 'pack1', name: 'hall', orientation: 'west', search: true });
        assert.match(buildCommand(parsed.commandName, { ...parsed.params, maxTier: 'destructive' }).error, /no param/);
    });

    test('user guide has a concise exact-token usage grammar reference', async () => {
        const guide = await fs.readFile(new URL('../../schematics/USER_GUIDE.md', import.meta.url), 'utf8');
        const heading = '## CLI-style Usage & Keyword Grammar Reference';
        const start = guide.indexOf(`${heading}\n`);
        const nextHeading = guide.indexOf('\n## ', start + heading.length);
        const section = start < 0 ? '' : guide.slice(start, nextHeading < 0 ? guide.length : nextHeading);

        assert.ok(section, 'usage reference section exists');
        for (const token of [
            '!listSchematics', '!previewSchematicMaterials', '!buildSchematic', '!findSchematicSite', '!continueSchematic',
            '<pack>/<name>', '[#]<digits> <of|from> <pack>', 'prefix=<digits>', 'facing|rotated',
            'at <x> <y> <z>', 'nearby|search', 'elevation=<0..128>|lift=<0..128>', 'delicate', 'clearing', 'raise',
            'continue building', 'list schematics', 'preview materials', 'mode=<delicate|clearing|raise|grading|destructive>',
            'Unknown or trailing words',
        ]) assert.ok(section.includes(token), `usage reference includes ${token}`);

        assert.doesNotMatch(guide, /Verification limitation|task 3\.3/i);
        assert.match(guide, /\| Policy \| Accepted token or phrase \|/);
        assert.match(guide, /\| Setting \| Built-in default \| Accepted values \|/);
        assert.ok(guide.includes('The five policies are distinct.'));
        assert.ok(guide.includes('grading` permits only bounded cut/fill'));
        assert.ok(guide.includes('The offline runtime checks are `npm test`, `npm run test:schematic`, and `npm run test:ownership`.'));
    });

    test('guide elevation aliases, phrase grammar, mode rules, limits, and finder contract match public commands', async () => {
        const guide = await fs.readFile(new URL('../../schematics/USER_GUIDE.md', import.meta.url), 'utf8');
        const phrases = [
            'at height N', 'lift N', 'elevate N', 'elevation N', 'altitude N', 'N blocks high',
            'N blocks above ground', 'in the air N', 'на висоті N', 'підніми на N', 'підняти на N',
            'висота N', 'на N блоків вгору', 'у повітрі на N',
        ];
        const commands = ['buildSchematic', 'findSchematicSite'];

        assert.match(guide, /defaults to `0` and accepts at most `128`/);
        assert.match(guide, /complete translated schematic grid \(including declared air cells\).*active dimension's verified vertical bounds/);
        assert.match(guide, /`elevation` is a non-negative integer.*`lift` is an alias/);
        assert.match(guide, /`!findSchematicSite`.*Read-only/);
        assert.match(guide, /Creative mode, active flight, observed zero gravity, or a trusted explicit mid-air capability/);
        assert.match(guide, /Missing or unknown capability evidence uses grounded-survival rules/);
        assert.match(guide, /six-directionally connected build path/);
        assert.match(guide, /clear, verified shaft/);
        assert.match(guide, /ordinary full solid blocks that are non-liquid, non-gravity, non-interactive, non-block-entity/);
        assert.match(guide, /connected schematic work is built from confirmed support/);
        assert.match(guide, /removing only recorded temporary blocks top-to-bottom/);
        assert.match(guide, /diagnostic identifies the unresolved location/);
        assert.match(guide, /`raise` remains a separate existing policy.*existing 32-block limit/);

        for (const phrase of phrases) {
            assert.ok(guide.includes(`\`${phrase}\``), `guide documents ${phrase}`);
            for (const commandName of commands) {
                const text = commandName === 'buildSchematic'
                    ? `Andy, build pack/house ${phrase.replace('N', '3')}`
                    : `Andy, where can you build pack/house ${phrase.replace('N', '3')}`;
                assert.deepEqual(parseSchematicRequest(text, { botName: 'Andy' }), {
                    kind: 'request', commandName: `!${commandName}`,
                    params: { pack: 'pack', name: 'house', elevation: 3 },
                }, `${commandName} accepts ${phrase}`);
            }
        }

        for (const commandName of commands) {
            const command = getCommand(commandName);
            assert.ok(Object.hasOwn(command.params, 'elevation'), `${commandName} exposes elevation`);
            assert.ok(Object.hasOwn(command.params, 'lift'), `${commandName} exposes lift`);
            assert.equal(buildCommand(commandName, { pack: 'pack', name: 'house', elevation: 0 }).error, undefined);
            assert.equal(buildCommand(commandName, { pack: 'pack', name: 'house', lift: 128 }).error, undefined);
            assert.equal(Object.hasOwn(command.params, 'allowMidAir'), false,
                `${commandName} cannot accept request-supplied flight authority`);
        }
        assert.throws(() => resolveSchematicPlacementOptions({ elevation: 129 }, {}),
            (error) => error.field === 'elevation', 'the shared public option validator rejects values above 128');

        const representativeHeading = 'Representative commands that are parsed and dispatched by the runtime:';
        const representativeStart = guide.indexOf(representativeHeading);
        const nextHeading = guide.indexOf('\n## ', representativeStart + representativeHeading.length);
        const representativeSection = representativeStart < 0
            ? ''
            : guide.slice(representativeStart, nextHeading < 0 ? guide.length : nextHeading);
        const representativeElevationCommand = 'Andy, find 3 spots for 02_bee_hot_air_balloon of pack1 facing east at height 12';
        assert.ok(representativeSection.includes(representativeElevationCommand),
            'representative commands include the elevation finder example');
        assert.deepEqual(parseSchematicRequest(representativeElevationCommand, { botName: 'Andy' }), {
            kind: 'request', commandName: '!findSchematicSite',
            params: {
                pack: 'pack1', name: '02_bee_hot_air_balloon', options: 3,
                orientation: 'east', elevation: 12,
            },
        }, 'the representative elevation example parses as a read-only finder request');
    });
}

// Parser regressions for bounded elevation grammar; kept separate from format fixtures.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const test = (await import('node:test')).default;
    const { parseSchematicRequest } = await import('../../src/agent/commands/schematic-request.js');

    const english = [
        (n) => `at height ${n}`,
        (n) => `lift ${n}`,
        (n) => `elevate ${n}`,
        (n) => `elevation ${n}`,
        (n) => `altitude ${n}`,
        (n) => `${n} blocks high`,
        (n) => `${n} blocks above ground`,
        (n) => `in the air ${n}`,
    ];
    const ukrainian = [
        (n) => `на висоті ${n}`,
        (n) => `підніми на ${n}`,
        (n) => `підняти на ${n}`,
        (n) => `висота ${n}`,
        (n) => `на ${n} блоків вгору`,
        (n) => `у повітрі на ${n}`,
    ];
    const parse = (message) => parseSchematicRequest(message, { botName: 'Andy', knownBotNames: ['Alex'] });
    const parseDirect = (message) => parseSchematicRequest(message, { botName: 'Andy', knownBotNames: ['Alex'], direct: true });

    test('missing channel intent stays public-safe while direct intent accepts unprefixed natural forms', () => {
        assert.deepEqual(parse('build pack1/hall'), { kind: 'no-match' });
        assert.deepEqual(parse('find a spot for pack1/hall'), { kind: 'no-match' });

        assert.deepEqual(parseDirect('build pack1/hall'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parseDirect('find a spot for pack1/hall'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall' },
        });
        assert.deepEqual(parseDirect('where can you build #04 from pack1'), {
            kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', prefix: '04' },
        });
        assert.deepEqual(parseDirect('continue the last schematic'), {
            kind: 'request', commandName: '!continueSchematic', params: {},
        });
    });

    test('direct requests may optionally address this bot without changing the parsed request', () => {
        assert.deepEqual(parseDirect('Andy, build pack1/hall clearing facing west search=true at 1 64 -2'),
            parseDirect('build pack1/hall clearing facing west search=true at 1 64 -2'));
        assert.equal(parseDirect('Alex, build pack1/hall').kind, 'other-bot');
        assert.deepEqual(parseDirect('Unknown, build pack1/hall'), { kind: 'no-match' });
    });

    test('direct parsing retains named-command grammar and ignores unrelated conversation', () => {
        assert.deepEqual(parseDirect('build #02 from pack1 rotated south at x=-4 y=70 z=9'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', prefix: '02', orientation: 'south', x: -4, y: 70, z: 9 },
        });
        assert.deepEqual(parseDirect('Could you build pack1/hall?'), { kind: 'no-match' });
        assert.deepEqual(parseDirect('hello, how are you?'), { kind: 'no-match' });
        assert.deepEqual(parse('!buildSchematic pack1 hall'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall' },
        });
    });

    test('every English and Ukrainian elevation phrase parses for builds and addressed finders', () => {
        for (const phrase of [...english, ...ukrainian]) {
            for (const render of [phrase, (number) => phrase(number).toLocaleUpperCase()]) {
                const text = render(17);
                assert.deepEqual(parse(`Andy, build pack1/hall ${text}`), {
                    kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', elevation: 17 },
                }, `build: ${text}`);
                assert.deepEqual(parse(`Andy, find pack1/hall ${text}`), {
                    kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', name: 'hall', elevation: 17 },
                }, `finder: ${text}`);
            }
        }
    });

    test('elevation and lift assignments canonicalize equal aliases and enforce inclusive bounds', () => {
        for (const elevation of [0, 128]) {
            for (const command of ['build', 'find']) {
                const parsed = parse(`Andy, ${command} pack1/hall elevation=${elevation} lift=${elevation}`);
                assert.equal(parsed.kind, 'request');
                assert.equal(parsed.params.elevation, elevation);
                assert.equal(Object.hasOwn(parsed.params, 'lift'), false);
            }
        }
        assert.deepEqual(parse('!buildSchematic pack1 hall elevation=7 lift=7'), {
            kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', elevation: 7 },
        });
    });

    test('bare lift is rejected instead of selecting the raise placement policy', () => {
        const parsed = parse('Andy, build pack1/hall lift');
        assert.equal(parsed.kind, 'error');
        assert.notEqual(parsed.params?.mode, 'raise');
    });

    test('conflicting elevation aliases and mixed natural-language phrases fail closed', () => {
        for (const message of [
            'Andy, build pack1/hall elevation=4 lift=5',
            'Andy, find pack1/hall lift=4 elevation=5',
            'Andy, build pack1/hall lift 4 elevation 5',
            'Andy, find pack1/hall на висоті 4 lift 5',
        ]) {
            assert.equal(parse(message).kind, 'error', message);
        }
    });

    test('malformed, missing, fractional, unsafe, and out-of-range elevation numbers are rejected', () => {
        for (const number of ['-1', '+1', '1.5', '1e2', 'NaN', '9007199254740992', '129']) {
            for (const command of ['build', 'find']) {
                const parsed = parse(`Andy, ${command} pack1/hall lift ${number}`);
                assert.equal(parsed.kind, 'error', `${command} lift ${number}`);
            }
        }
        for (const message of [
            'Andy, build pack1/hall at height',
            'Andy, find pack1/hall у повітрі на',
            'Andy, build pack1/hall на висоті 129',
            'Andy, find pack1/hall altitude 1.25',
            'Andy, build pack1/hall на 1.5 блоків вгору',
        ]) assert.equal(parse(message).kind, 'error', message);
    });

    test('phrase matching has token boundaries and preserves selectors, coordinates, raise, and unrelated chat', () => {
        assert.deepEqual(parse('Andy, build pack1/at-height raise at 1 64 -2'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'at-height', mode: 'raise', x: 1, y: 64, z: -2 },
        });
        assert.deepEqual(parse('Andy, build pack1/lift at 1 64 -2 elevation 3 raise'), {
            kind: 'request', commandName: '!buildSchematic',
            params: { pack: 'pack1', name: 'lift', x: 1, y: 64, z: -2, elevation: 3, mode: 'raise' },
        });
        for (const text of [
            'Andy, build pack1/hall lifted 4',
            'Andy, build pack1/hall altitude4',
            'Andy, build pack1/hall 5blocks high',
            'Andy, build pack1/hall in the airborne 4',
        ]) assert.equal(parse(text).kind, 'error', text);
        assert.equal(parse('Alex, build pack1/hall lift 4').kind, 'other-bot');
        assert.deepEqual(parse('Andy, can you lift this box?'), { kind: 'no-match' });
        assert.deepEqual(parse('Someone, build pack1/hall lift 4'), { kind: 'no-match' });
    });
})();

test('schematic suite inventory and npm runners contain only current destinations', async () => {
    const expectedDirectoryEntries = [
        'README.md', 'catalog-and-registry.test.mjs', 'commands-and-grammar.test.mjs', 'executor-and-scaffolding.test.mjs',
        'nbt-and-formats.test.mjs', 'planner-and-search.test.mjs',
        'recovery-and-memory.test.mjs', 'transforms-and-symmetry.test.mjs',
    ];
    const expectedSuites = [
        'catalog-and-registry.test.mjs', 'commands-and-grammar.test.mjs', 'executor-and-scaffolding.test.mjs',
        'nbt-and-formats.test.mjs', 'planner-and-search.test.mjs',
        'recovery-and-memory.test.mjs', 'transforms-and-symmetry.test.mjs',
    ];
    const schematicDirectory = path.dirname(new URL(import.meta.url).pathname);
    const testDirectory = path.resolve(schematicDirectory, '..');
    const collectEntries = async (directory, prefix = '') => {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const nested = await Promise.all(entries.map(async (entry) => {
            const relativePath = path.join(prefix, entry.name);
            if (entry.isDirectory()) return [relativePath, ...await collectEntries(path.join(directory, entry.name), relativePath)];
            return [relativePath];
        }));
        return nested.flat();
    };
    const directoryEntries = await collectEntries(schematicDirectory);
    assert.deepEqual(directoryEntries.sort(), expectedDirectoryEntries);
    const suiteFiles = directoryEntries
        .filter((filename) => filename.endsWith('.test.mjs')).sort();
    assert.deepEqual(suiteFiles, expectedSuites);

    const legacyTestDirectory = path.resolve(testDirectory, '..', 'test');
    const legacyTestDirectoryExists = await fs.stat(legacyTestDirectory)
        .then(() => true, (error) => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
    assert.equal(legacyTestDirectoryExists, false, 'the legacy test tree is absent');

    const canonicalPaths = new Set(expectedSuites.map((filename) => path.join(schematicDirectory, filename)));
    const collectTestFiles = async (directory) => {
        const entries = await fs.readdir(directory, { withFileTypes: true });
        const nested = await Promise.all(entries.map((entry) => {
            const entryPath = path.join(directory, entry.name);
            if (entry.isDirectory()) return collectTestFiles(entryPath);
            return entry.isFile() && /\.(?:mjs|cjs|js)$/.test(entry.name) ? [entryPath] : [];
        }));
        return nested.flat();
    };
    const testFiles = await collectTestFiles(testDirectory);
    for (const testFile of testFiles) {
        const source = await fs.readFile(testFile, 'utf8');
        const moduleSpecifiers = source.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g);
        for (const [, specifier] of moduleSpecifiers) {
            if (!specifier.startsWith('.')) continue;
            const importedPath = path.resolve(path.dirname(testFile), specifier);
            if (importedPath.startsWith(`${schematicDirectory}${path.sep}`) && importedPath.endsWith('.mjs')) {
                assert.ok(canonicalPaths.has(importedPath),
                    `${path.relative(testDirectory, testFile)} must not import schematic fragment ${specifier}`);
            }
        }
    }

    const readme = await fs.readFile(new URL('./README.md', import.meta.url), 'utf8');
    for (const suite of expectedSuites) {
        assert.ok(readme.includes(suite), `README documents ${suite}`);
    }
    for (const command of ['npm test', 'npm run test:schematic', 'npm run test:ownership']) {
        assert.ok(readme.includes(command), `README documents ${command}`);
    }
    assert.match(readme, /offline fixtures/i, 'README describes the offline test scope');
    assert.match(readme, /live Minecraft-world behavior/i, 'README distinguishes live-world verification');
    const manifest = JSON.parse(await fs.readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(manifest.scripts.test,
        'node --test --test-reporter=dot "tests/unit/*.test.js" && npm run test:schematic');
    assert.equal(manifest.scripts['test:schematic'],
        'node --test --test-reporter=dot tests/schematic/*.test.mjs');
    assert.equal(manifest.scripts['test:ownership'],
        'node --test --test-reporter=dot tests/schematic/recovery-and-memory.test.mjs tests/schematic/commands-and-grammar.test.mjs tests/ownership.test.mjs');
    assert.ok(await fs.stat(path.join(testDirectory, 'ownership.test.mjs')),
        'standalone ownership tests use their canonical location');

    const makefile = await fs.readFile(new URL('../../Makefile', import.meta.url), 'utf8');
    assert.match(makefile, /test-schematic:\s*\n\s*npm run test:schematic(?:\n|$)/,
        'the Make target delegates to the complete schematic runner');
    const eslintConfig = await fs.readFile(new URL('../../eslint.config.js', import.meta.url), 'utf8');
    for (const pattern of ['"src/**/*.js"', '"tests/**/*.mjs"', '"tests/unit/**/*.js"']) {
        assert.ok(eslintConfig.includes(pattern), `ESLint retains Node globals for ${pattern}`);
    }

    const architecture = await fs.readFile(new URL('../../schematics/README.md', import.meta.url), 'utf8');
    const guide = await fs.readFile(new URL('../../schematics/USER_GUIDE.md', import.meta.url), 'utf8');
    assert.ok(architecture.includes('../tests/schematic/README.md'), 'architecture docs link to the canonical test overview');
    for (const command of ['npm test', 'npm run test:schematic', 'npm run test:ownership']) {
        assert.ok(architecture.includes(command), `architecture docs document ${command}`);
        assert.ok(guide.includes(command), `the user guide documents ${command}`);
    }

    const supersededSuites = [
        'anchor-placement.test.mjs', 'candidate-generator.test.mjs', 'catalog.test.mjs', 'chat-ingress.test.mjs',
        'compiler-shopping-list.test.mjs', 'config.test.mjs', 'continuation.test.mjs', 'formats.test.mjs',
        'modes.test.mjs', 'nbt.test.mjs', 'operation-memory.test.mjs', 'ownership.test.mjs',
        'placement-options.test.mjs', 'planner.test.mjs', 'raise.test.mjs', 'registry.test.mjs',
        'transforms.test.mjs', 'user-guide.test.mjs',
    ];
    for (const [scriptName, script] of Object.entries(manifest.scripts)) {
        for (const suite of supersededSuites) {
            assert.doesNotMatch(script, new RegExp(`tests/schematic/${suite.replaceAll('.', '\\.')}(?=\\s|$)`),
                `${scriptName} must not reference removed tests/schematic/${suite}`);
        }
    }
});


const parseFeatureIngress = (message, options = { botName: 'Andy', knownBotNames: ['Alex'] }) => parseSchematicRequest(message, options);

test('migrated ingress: addressed and bang build ingress normalize to the shared named command', () => {
    const addressed = parseFeatureIngress('Andy, build pack1/hall clearing facing east search=true at 1 64 -2');
    const bang = parseFeatureIngress('!buildSchematic pack1 hall mode=clearing orientation=east search=true x=1 y=64 z=-2');
    const expected = {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', name: 'hall', mode: 'clearing', orientation: 'east', search: true, x: 1, y: 64, z: -2 },
    };
    assert.deepEqual(addressed, expected);
    assert.deepEqual(bang, expected);
    assert.deepEqual(buildCommand(addressed.commandName, addressed.params).params, expected.params);
});

test('migrated ingress: documented continuation bang command is recognized case-insensitively', () => {
    for (const message of ['!continueSchematic', '!continueschematic', '!CONTINUESCHEMATIC']) {
        assert.deepEqual(parseFeatureIngress(message), { kind: 'request', commandName: '!continueSchematic', params: {} }, message);
    }
});

test('migrated ingress: prefix selection, coordinates, and cardinal orientation are supported without option selection', () => {
    assert.deepEqual(parseFeatureIngress('Andy, build #02 from pack1 rotated south at x=-4 y=70 z=9'), {
        kind: 'request', commandName: '!buildSchematic',
        params: { pack: 'pack1', prefix: '02', orientation: 'south', x: -4, y: 70, z: 9 },
    });
    assert.equal(parseFeatureIngress('Andy, build pack1/hall option=1').kind, 'error');
    assert.equal(parseFeatureIngress('!buildSchematic pack1 hall maxTier=raise').kind, 'error');
    for (const coordinates of [
        'at x=1 y=2', 'at x=1 y=2 z=NaN', 'at x=1 y=2 z=3=4',
        'at y=2 x=1 z=3', 'at x=1 2 z=3', 'x=1 at x=1 y=2 z=3',
    ]) assert.equal(parseFeatureIngress(`Andy, build pack1/hall ${coordinates}`).kind, 'error', coordinates);
});

test('migrated ingress: finder, grading, destructive intent, and remembered options normalize to registered actions', () => {
    assert.deepEqual(parseFeatureIngress('Andy, find 3 spots for 04 of pack1'), {
        kind: 'request', commandName: '!findSchematicSite', params: { pack: 'pack1', prefix: '04', options: 3 },
    });
    assert.deepEqual(parseFeatureIngress('!findSchematicSite pack1 hall east options=3 maxTier=destructive'), {
        kind: 'request', commandName: '!findSchematicSite',
        params: { pack: 'pack1', name: 'hall', orientation: 'east', options: 3, maxTier: 'destructive' },
    });
    assert.deepEqual(parseFeatureIngress('Andy, build pack1/hall grade the slope gradingMaxCut=1'), {
        kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', mode: 'grading', gradingMaxCut: 1 },
    });
    assert.deepEqual(parseFeatureIngress('Andy, build pack1/hall demolish and rebuild'), {
        kind: 'request', commandName: '!buildSchematic', params: { pack: 'pack1', name: 'hall', mode: 'destructive' },
    });
    for (const text of ['Andy, build option 2', 'Andy, use spot 2', 'Andy, go with #2', '!buildSchematic option=2']) {
        assert.deepEqual(parseFeatureIngress(text), { kind: 'request', commandName: '!buildSchematic', params: { option: 2 } }, text);
    }
});

test('migrated ingress: unknown, conflicting, trailing, malformed and casually mentioned requests fail closed or are ignored', () => {
    for (const message of [
        'Andy, where can you build pack1/hall and remove anything dangerous',
        '!findSchematicSite pack1 hall options=2 options=3',
        'Andy, build pack1/hall grading raise',
        'Andy, build option 2 at 1 2 3',
        'Andy, find 6 spots for 04 of pack1',
        'Andy, build a small house',
    ]) assert.equal(parseFeatureIngress(message).kind, 'error', message);
    assert.equal(parseFeatureIngress('find a place for pack1/hall').kind, 'no-match');
});

test('migrated ingress: local addressed ingress dispatches normalized requests and rejects malformed requests before world work', async (t) => {
    const previousAgents = serverProxy.agents;
    serverProxy.agents = [{ name: 'Alex', in_game: true }];
    t.after(() => { serverProxy.agents = previousAgents; });
    const dispatches = [];
    const responses = [];
    const agent = Object.create(Agent.prototype, Object.getOwnPropertyDescriptors({
        name: 'Andy', shut_up: false,
        routeResponse: (...args) => responses.push(args),
        runUserCommand: (...args) => dispatches.push(args),
        get bot() { assert.fail('rejected requests must not access world state'); return undefined; },
    }));

    assert.equal(await agent.handleMessage('player', 'Andy, build pack1/hall east'), true);
    assert.equal(dispatches.length, 1);
    assert.deepEqual(dispatches[0][1].params, { pack: 'pack1', name: 'hall', orientation: 'east' });

    for (const message of [
        'Andy, find a spot for pack1/hall',
        'Andy, build option 2',
        'Andy, build pack1/hall grading',
        '!findSchematicSite pack1 hall',
    ]) assert.equal(await agent.handleMessage('player', message), true, message);
    assert.equal(dispatches.length, 5);
    for (const message of ['Andy, find pack1/hall and remove anything dangerous', '!findSchematicSite pack1 hall options=2 options=3']) {
        assert.equal(await agent.handleMessage('player', message), false, message);
    }
    assert.equal(responses.length, 2);
    assert.ok(responses.every(([, text]) => /Schematic request refused/.test(text)));

    assert.equal(await agent.handleMessage('player', 'Alex, build pack1/hall'), false);
    assert.equal(dispatches.length, 5, 'another bot address is not handled locally');
});

test('migrated ingress: model command blocks remain on the existing named-parameter validation path', () => {
    const parsed = parseCommandBlock('```command\n{"name":"buildSchematic","params":{"pack":"pack1","name":"hall","orientation":"west","search":true}}\n```');
    assert.equal(parsed.commandName, '!buildSchematic');
    assert.equal(parsed.error, undefined);
    assert.deepEqual(parsed.params, { pack: 'pack1', name: 'hall', orientation: 'west', search: true });
    assert.match(buildCommand(parsed.commandName, { ...parsed.params, maxTier: 'destructive' }).error, /no param/);
});

test('direct destructive commands require fresh owner-scoped confirmation before world edits', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.resolve('tmp/schematic-destructive-command-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const asset = path.join(root, 'pack', 'house');
    await fs.mkdir(asset, { recursive: true });
    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge('dirt'));

    const definitions = Object.fromEntries(['air', 'stone', 'dirt'].map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: true, boundingBox: name === 'air' ? 'empty' : 'block', hardness: 1, tags: [],
    }]));
    const runtimeBlock = (name) => ({ ...definitions[name], properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map([['0,64,0', runtimeBlock('dirt')], ['0,63,0', runtimeBlock('stone')],
        ['2,63,0', runtimeBlock('stone')]]);
    const edits = [];
    const bot = Object.assign(new EventEmitter(), {
        version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
            blocksByStateId: Object.fromEntries(Object.values(definitions).map((block) => [block.stateId, block])) },
        world: {}, game: { dimension: 'overworld', gameMode: 'survival' },
        _client: Object.assign(new EventEmitter(), { host: 'test.local', port: 25565 }),
        entity: { position: { x: 2.5, y: 64, z: 0.5 } }, health: 20, interrupt_code: false,
        inventory: { findInventoryItem: (name) => ({ name }) },
        blockAt(position) { return world.get(`${position.x},${position.y},${position.z}`) ?? runtimeBlock('air'); },
        dig() { edits.push('dig'); world.set('0,64,0', runtimeBlock('air')); },
        equip() { return Promise.resolve(); }, lookAt() { return Promise.resolve(); },
        placeBlock() { edits.push('place'); world.set('0,64,0', runtimeBlock('dirt')); },
        stopDigging() {}, chat() {},
    });
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    let journalWrites = 0;
    const trackedMemory = { ...memory, update(...args) { journalWrites++; return memory.update(...args); },
        delete(...args) { journalWrites++; return memory.delete(...args); } };
    const agent = { name: 'Andy', bot, _schematicCommandSource: 'Builder',
        schematicOperationMemory: trackedMemory,
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };
    const parsed = parseSchematicRequest('Andy, build pack/house destructive at 0 64 0', { botName: 'Andy' });
    assert.equal(parsed.kind, 'request');
    const command = buildCommand(parsed.commandName, parsed.params);
    assert.equal(command.error, undefined);

    assert.match(await executeCommand(agent, command), /approval was declined/);
    assert.deepEqual(edits, []);
    assert.equal(journalWrites, 0);
    let prompts = 0;
    agent.requestSchematicConsent = ({ source, isCurrent, message }) => {
        prompts++;
        assert.equal(source, 'Builder');
        assert.equal(isCurrent(), true);
        assert.match(message, /demolish 1 occupied blocks.*0,64,0.*Approve this build only/);
        assert.deepEqual(edits, []);
        assert.equal(journalWrites, 0);
        return false;
    };
    assert.match(await executeCommand(agent, command), /approval was declined/);
    assert.equal(prompts, 1);
    assert.deepEqual(edits, []);
    assert.equal(journalWrites, 0);

    agent.requestSchematicConsent = ({ source, isCurrent }) => {
        prompts++;
        assert.equal(source, 'Builder');
        assert.equal(isCurrent(), true);
        assert.equal(edits.length, (prompts - 2) * 2);
        assert.equal(journalWrites, prompts - 2);
        return true;
    };
    for (let i = 0; i < 2; i++) assert.match(await executeCommand(agent, command), /completed/);
    assert.equal(prompts, 3, 'approval is not reused for a later build');
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place']);
    assert.equal(journalWrites, 2);

    agent.requestSchematicConsent = ({ isCurrent }) => {
        prompts++;
        assert.equal(isCurrent(), true);
        bot.world = {};
        assert.equal(isCurrent(), false);
        return true;
    };
    assert.match(await executeCommand(agent, command), /Schematic build failed:/);
    assert.equal(prompts, 4);
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place'], 'stale confirmation cannot authorize edits');
    assert.equal(journalWrites, 2);

    agent.requestSchematicConsent = ({ isCurrent }) => {
        prompts++;
        assert.equal(isCurrent(), true);
        memory.beginOperation();
        return true;
    };
    assert.match(await executeCommand(agent, command), /Schematic build failed:/);
    assert.equal(prompts, 5);
    assert.equal(journalWrites, 2, 'a replaced owner cannot publish or edit after approval');
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place']);

    agent.requestSchematicConsent = () => {
        prompts++;
        world.set('0,64,0', runtimeBlock('air'));
        return true;
    };
    assert.match(await executeCommand(agent, command), /Destructive footprint changed after preflight/);
    assert.equal(prompts, 6);
    assert.equal(journalWrites, 2, 'a changed site cannot publish or edit after approval');
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place']);
    world.set('0,64,0', runtimeBlock('dirt'));

    await fs.writeFile(path.join(asset, '1.21.6.schem'), minimalSponge('stone'));
    bot.registry.dimensionsByName = { overworld: { name: 'overworld', minY: -64, height: 384 } };
    Object.assign(bot.game, { minY: -64, height: 384 });
    bot.entities = { obstruction: { position: { x: 0.5, y: 65, z: 0.5 }, width: 0.6, height: 50 } };
    const finder = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', maxTier: 'destructive',
        radius: 0, x: 0, y: 64, z: 0 });
    assert.equal(finder.error, undefined);
    const found = await executeCommand(agent, finder);
    assert.match(found, /Option 1: 0, 64, 0; destructive/);
    assert.equal(prompts, 6, 'discovery must not request consent');
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place'], 'discovery must not edit');
    agent.requestSchematicConsent = ({ source, isCurrent }) => {
        prompts++;
        assert.equal(source, 'Builder');
        assert.equal(isCurrent(), true);
        return false;
    };
    const remembered = buildCommand('!buildSchematic', { option: 1 });
    assert.equal(remembered.error, undefined);
    assert.match(await executeCommand(agent, remembered), /approval was declined/);
    assert.equal(prompts, 7, 'remembered selection does not grant demolition approval');
    assert.deepEqual(edits, ['dig', 'place', 'dig', 'place']);
    assert.equal(journalWrites, 2);
});

test('!listSchematics queries the compiled catalogue directly', async (t) => {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-list-query-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(root, 'pack', 'house'), { recursive: true });
    await fs.writeFile(path.join(root, 'pack', 'house', '1.21.6.schem'), minimalSponge());
    const listed = await getCommand('!listSchematics').perform(undefined);
    assert.match(listed, /pack\/house@1\.21\.6 \(sponge; 1x1x1;/);
});

test('production destructive command requires fresh owner-scoped consent before editing', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,64,0', 'dirt'], ['0,63,0', 'stone'], ['2,63,0', 'stone']]), {
        allowTemporaryRemoval: true, botPosition: { x: 2.5, y: 64, z: 0.5 },
    });
    const request = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'destructive', x: 0, y: 64, z: 0 });
    assert.equal(request.error, undefined);
    const denied = await executeCommand(f.agent, request);
    assert.match(denied, /approval was declined/);
    assert.equal(f.world.get('0,64,0'), 'dirt');
    assert.deepEqual(f.counts(), { placements: 0, digs: 0 });

    let approvals = 0;
    f.agent.requestSchematicConsent = ({ isCurrent, message }) => {
        approvals++;
        assert.equal(isCurrent(), true);
        assert.match(message, /demolish 1 occupied blocks.*Approve this build only/);
        return true;
    };
    const approved = await executeCommand(f.agent, request);
    assert.match(approved, /completed/);
    assert.equal(approvals, 1);
    assert.equal(f.world.get('0,64,0'), 'stone');
    assert.deepEqual(f.counts(), { placements: 1, digs: 1 });
});

test('registry validates incoming finder bounds and grading/destructive build policies', () => {
    assert.equal(buildCommand('findSchematicSite', { pack: 'p', name: 'n', options: 5,
        maxTier: 'destructive', minSpacing: 32, elevation: 128 }).error, undefined);
    assert.match(buildCommand('findSchematicSite', { pack: 'p', name: 'n', options: 6 }).error, /must be in/);
    assert.match(buildCommand('findSchematicSite', { pack: 'p', name: 'n', minSpacing: 1 }).error, /must be in/);
    assert.equal(buildCommand('buildSchematic', { pack: 'p', name: 'n', mode: 'grading', gradingMaxCut: 1 }).error, undefined);
    assert.equal(buildCommand('buildSchematic', { pack: 'p', name: 'n', mode: 'destructive' }).error, undefined);
});

test('remembered site placement contract defaults legacy candidates to zero elevation', () => {
    const identity = { pack: 'pack', name: 'house', release: '1.21.6', format: 'sponge', orientation: 'north',
        worldKey: 'server:overworld', sourceIdentity: 'source-1', attemptIdentity: 'attempt-1', sessionGeneration: 3 };
    const memory = createSchematicSiteMemory();
    const candidate = { index: 1, origin: { x: 12, y: 70, z: -8 }, recommendedMode: 'clearing',
        summary: 'Clear the site', stats: { reads: 4 } };
    const record = memory.publishDiscovery(memory.beginDiscovery(identity), { candidates: [candidate] });
    const option = record.candidates[0];

    assert.deepEqual(option.baseOrigin, candidate.origin);
    assert.deepEqual(option.effectiveOrigin, candidate.origin);
    assert.equal(option.elevation, 0);
    assert.equal(Object.isFrozen(option.baseOrigin), true);
    assert.equal(Object.keys(option).includes('baseOrigin'), false,
        'legacy records keep their enumerable public key set while exposing deterministic placement defaults');
});

test('remembered site placement fields are explicit, cloned, and isolated from caller mutation', () => {
    const identity = { pack: 'pack', name: 'house', release: '1.21.6', format: 'sponge', orientation: 'east',
        worldKey: 'server:overworld', sourceIdentity: 'source-2', attemptIdentity: 'attempt-2', sessionGeneration: 4 };
    const memory = createSchematicSiteMemory();
    const input = { index: 1, origin: { x: 12, y: 74, z: -8 }, baseOrigin: { x: 12, y: 70, z: -8 },
        effectiveOrigin: { x: 12, y: 74, z: -8 }, elevation: 4, recommendedMode: 'grading',
        gradingOptions: { gradingMaxCut: 2, gradingMaxFill: 3, gradingMaxReads: 500, gradingMaxEdits: 20 },
        summary: 'Grade the site', stats: { reads: 7 },
        snapshot: { plan: { origin: { x: 12, y: 74, z: -8 }, baseOrigin: { x: 12, y: 70, z: -8 } },
            snapshots: [{ position: { x: 12, y: 74, z: -8 }, state: { name: 'air' } }] } };
    const record = memory.publishDiscovery(memory.beginDiscovery(identity), { candidates: [input] });
    const option = record.candidates[0];

    assert.deepEqual(Object.keys(option), ['index', 'origin', 'recommendedMode', 'gradingMaxCut', 'gradingMaxFill',
        'gradingMaxReads', 'gradingMaxEdits', 'summary', 'stats', 'baseOrigin', 'effectiveOrigin', 'elevation']);
    assert.deepEqual(option.baseOrigin, { x: 12, y: 70, z: -8 });
    assert.deepEqual(option.effectiveOrigin, { x: 12, y: 74, z: -8 });
    assert.equal(option.elevation, 4);
    assert.equal(option.recommendedMode, 'grading');
    assert.equal(option.gradingMaxCut, 2);
    assert.equal(option.gradingMaxFill, 3);
    assert.equal(option.gradingMaxReads, 500);
    assert.equal(option.gradingMaxEdits, 20);
    input.origin.y = 999;
    input.baseOrigin.y = 999;
    input.effectiveOrigin.y = 999;
    input.gradingOptions.gradingMaxCut = 99;
    input.stats.reads = 999;
    input.snapshot.snapshots[0].state.name = 'stone';
    assert.equal(option.origin.y, 74);
    assert.equal(option.baseOrigin.y, 70);
    assert.equal(option.effectiveOrigin.y, 74);
    assert.equal(option.gradingMaxCut, 2);
    assert.equal(option.stats.reads, 7);
    const selected = memory.consumeOption(1, identity, { validateSnapshot: (_candidate, snapshot, boundIdentity) => {
        assert.deepEqual(snapshot.snapshots[0].state, { name: 'air' });
        assert.equal(boundIdentity.sourceIdentity, identity.sourceIdentity);
        assert.equal(boundIdentity.attemptIdentity, identity.attemptIdentity);
        assert.equal(boundIdentity.sessionGeneration, identity.sessionGeneration);
        return true;
    } });
    assert.equal(selected.guard.worldKey, identity.worldKey);
});

test('legacy remembered placement uses trusted elevation once and rejects inconsistent metadata', () => {
    const identity = { pack: 'pack', name: 'house', release: '1.21.6', format: 'sponge', orientation: 'south',
        worldKey: 'server:overworld', sourceIdentity: 'source-3', attemptIdentity: 'attempt-3', sessionGeneration: 5 };
    const memory = createSchematicSiteMemory();
    const legacy = { index: 1, origin: { x: 1, y: 68, z: 2 }, recommendedMode: 'delicate',
        summary: 'Safe site', stats: { reads: 1 } };
    const record = memory.publishDiscovery(memory.beginDiscovery(identity), { candidates: [legacy] },
        { placementContext: { elevation: 4 } });
    assert.deepEqual(record.candidates[0].effectiveOrigin, { x: 1, y: 68, z: 2 });
    assert.deepEqual(record.candidates[0].baseOrigin, { x: 1, y: 64, z: 2 });
    assert.equal(record.candidates[0].elevation, 4);

    const inconsistentMemory = createSchematicSiteMemory();
    const attempt = inconsistentMemory.beginDiscovery(identity);
    assert.throws(() => inconsistentMemory.publishDiscovery(attempt, { candidates: [{ ...legacy,
        baseOrigin: { x: 1, y: 65, z: 2 }, effectiveOrigin: { x: 1, y: 68, z: 2 }, elevation: 4 }] }),
    /conflict with elevation/);
    assert.equal(inconsistentMemory.hasRecord(), false);

    assert.throws(() => inconsistentMemory.publishDiscovery(attempt, { candidates: [{ ...legacy,
        baseOrigin: { x: 1, y: 64, z: 2 }, elevation: 4,
        snapshot: { plan: { origin: { x: 1, y: 68, z: 2 }, baseOrigin: { x: 1, y: 63, z: 2 } } } }] }),
    /base origin must match the evaluated base origin/);
    assert.equal(inconsistentMemory.hasRecord(), false);
});

test('remembered selection rejects stale identity, changed snapshots, and placement overrides', () => {
    const identity = { pack: 'pack', name: 'house', release: '1.21.6', format: 'sponge', orientation: 'north',
        worldKey: 'server:overworld', sourceIdentity: 'source-4', attemptIdentity: 'attempt-4', sessionGeneration: 6 };
    const candidate = { index: 1, origin: { x: 1, y: 68, z: 2 }, baseOrigin: { x: 1, y: 64, z: 2 },
        effectiveOrigin: { x: 1, y: 68, z: 2 }, elevation: 4, recommendedMode: 'delicate',
        summary: 'Safe elevated site', stats: { reads: 2 },
        snapshot: { plan: { origin: { x: 1, y: 68, z: 2 }, baseOrigin: { x: 1, y: 64, z: 2 } },
            snapshots: [{ position: { x: 1, y: 68, z: 2 }, state: { name: 'air' } }] } };

    const staleIdentityMemory = createSchematicSiteMemory();
    staleIdentityMemory.publishDiscovery(staleIdentityMemory.beginDiscovery(identity), { candidates: [candidate] });
    assert.throws(() => staleIdentityMemory.lookupOption(1, { ...identity, worldKey: 'other:overworld' }),
        (error) => error.code === 'SCHEMATIC_SITE_MEMORY_STALE');
    assert.equal(staleIdentityMemory.hasRecord(), false, 'identity mismatch invalidates the remembered list');

    const staleSnapshotMemory = createSchematicSiteMemory();
    staleSnapshotMemory.publishDiscovery(staleSnapshotMemory.beginDiscovery(identity), { candidates: [candidate] });
    assert.throws(() => staleSnapshotMemory.selectOption(1, identity, {
        validateSnapshot: () => false,
    }), (error) => error.code === 'SCHEMATIC_SITE_MEMORY_STALE');
    assert.equal(staleSnapshotMemory.hasRecord(), false, 'failed fresh snapshot validation invalidates the list');

    const conflictMemory = createSchematicSiteMemory();
    conflictMemory.publishDiscovery(conflictMemory.beginDiscovery(identity), { candidates: [candidate] });
    assert.throws(() => conflictMemory.lookupOption(1, identity, {
        overrides: { coordinates: { x: 1, y: 69, z: 2 } },
    }), (error) => error.code === 'SCHEMATIC_SITE_MEMORY_CONFLICT');
    assert.equal(conflictMemory.hasRecord(), true, 'a caller override conflict does not destroy a valid option');
});

test('version-2 recovery round-trips elevated base/effective placement without site options', async (t) => {
    const f = await productionBuildFixture(t);
    const operation = f.memory.beginOperation();
    const version2Record = { schemaVersion: 2, pack: 'pack', name: 'house', release: '1.21.6', format: 'sponge',
        origin: { x: 0, y: 66, z: 0 }, orientation: 'north', mode: 'delicate',
        owner: 'Builder', worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64),
        baseOrigin: { x: 0, y: 64, z: 0 }, elevation: 2, operationId: 'schematic-test-operation', phase: 'execution',
        temporaryBlocks: [] };
    assert.equal(await f.memory.update(operation, version2Record), true);
    const restored = createSchematicOperationMemory({ rootDir: f.root, warn: () => {} });
    const { record } = await restored.read();
    assert.equal(record.schemaVersion, 2);
    assert.deepEqual(record.origin, { x: 0, y: 66, z: 0 });
    assert.deepEqual(record.baseOrigin, { x: 0, y: 64, z: 0 });
    assert.equal(record.elevation, 2);
    assert.equal(Object.hasOwn(record, 'candidates'), false);
    assert.equal(Object.hasOwn(record, 'options'), false);
    assert.deepEqual(record, await (async () => (await f.memory.read()).record)(),
        'a separate memory reader restores the same version-2 placement contract');
});

// Migrated from shopping-list.spec.mjs; temporary content and environment cleanup remain test-scoped.
await (async () => {
    const assert = (await import('node:assert/strict')).default;
    const { Buffer } = await import('node:buffer');
    const fs = (await import('node:fs/promises')).default;
    const os = (await import('node:os')).default;
    const path = (await import('node:path')).default;
    const process = (await import('node:process')).default;
    const test = (await import('node:test')).default;
    const { buildCommand, executeCommand, getCommand } = await import('../../src/agent/commands/index.js');

    const concat = (...parts) => Buffer.concat(parts);
    const byte = (value) => Buffer.from([value & 0xff]);
    const short = (value) => { const output = Buffer.alloc(2); output.writeInt16BE(value); return output; };
    const int = (value) => { const output = Buffer.alloc(4); output.writeInt32BE(value); return output; };
    const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
    const tag = (type, name, payload) => concat(byte(type), string(name), payload);
    const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
    const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));
    const compoundList = (name, entries) => tag(9, name,
        concat(byte(10), int(entries.length), ...entries.map((children) => concat(...children, byte(0)))));

    function shoppingMetadata({ target = '1.21.6', dataVersion = 1234, entries = [['minecraft:stone', 2]] } = {}) {
        const summaryEntries = entries.map(([state, count]) => [tag(8, 'State', string(state)), tag(3, 'Count', int(count))]);
        return compound('Metadata', [compound('MindcraftShoppingList', [tag(3, 'SchemaVersion', int(1)),
            tag(8, 'TargetVersion', string(target)), tag(3, 'DataVersion', int(dataVersion)),
            compoundList('Entries', summaryEntries)])]);
    }

    function schematicBytes({ metadata = true, summary = {} } = {}) {
        const palette = compound('Palette', [tag(3, 'minecraft:air', int(0)), tag(3, 'minecraft:stone', int(1))]);
        return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
            tag(2, 'Width', short(3)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
            tag(3, 'PaletteMax', int(2)), palette, byteArray('BlockData', [1, 1, 0]),
            ...(metadata ? [shoppingMetadata(summary)] : [])]);
    }

    function activeRegistry({ gatherable = true } = {}) {
        const air = { name: 'air', stateId: 0, defaultState: 0, states: [], schematicStates: [{ stateId: 0, properties: {} }],
            drops: [], boundingBox: 'empty' };
        const stone = { name: 'stone', stateId: 1, defaultState: 1, states: [],
            schematicStates: [{ stateId: 1, properties: {} }], drops: gatherable ? [1] : [], boundingBox: 'block' };
        const item = { id: 1, name: 'stone' };
        return { version: { dataVersion: 1234 }, blocksByName: { air, stone }, blocksByStateId: { 0: air, 1: stone },
            items: { 1: item }, itemsByName: { stone: item } };
    }

    function preview(agent) {
        const command = buildCommand('!previewSchematicMaterials', { pack: 'runtime-preview', name: 'house' });
        assert.equal(command.error, undefined);
        return executeCommand(agent, command);
    }

    test('registered materials preview uses validated shopping metadata without world edits and falls back equivalently', async (t) => {
        const previousDirectory = process.env.SCHEMATICS_DIR;
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-shopping-list-'));
        process.env.SCHEMATICS_DIR = root;
        t.after(async () => {
            if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
            else process.env.SCHEMATICS_DIR = previousDirectory;
            await fs.rm(root, { recursive: true, force: true });
        });

        const asset = path.join(root, 'runtime-preview', 'house');
        await fs.mkdir(asset, { recursive: true });
        const file = path.join(asset, '1.21.6.schem');
        const bot = { version: '1.21.6', registry: activeRegistry(), game: { gameMode: 'survival' },
            entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [{ type: 1, count: 1 }] },
            output: '', blockAt() { assert.fail('material preview must not inspect the world'); },
            placeBlock() { assert.fail('material preview must never place blocks'); } };
        const agent = { bot, actions: { async runAction(_name, action) {
            bot.output = '';
            await action();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } } };

        const registered = getCommand('!previewSchematicMaterials');
        assert.ok(registered, 'materials preview remains a registered action');
        assert.equal(registered.params.orientation, undefined, 'preview does not accept a build orientation');
        assert.equal(registered.params.format.optional, true);

        await fs.writeFile(file, schematicBytes());
        const summarized = await preview(agent);
        assert.match(summarized, /required 2, available 1, shortfall 1/);
        assert.doesNotMatch(summarized, /Unresolved states/);

        await fs.writeFile(file, schematicBytes({ metadata: false }));
        const scanned = await preview(agent);
        assert.equal(scanned, summarized, 'metadata and full-grid paths report identical verified requirements');

        bot.registry = activeRegistry({ gatherable: false });
        await fs.writeFile(file, schematicBytes());
        const unresolved = await preview(agent);
        assert.match(unresolved, /Unresolved states \(no quantity claimed\)/);
        assert.match(unresolved, /- stone:/);
        assert.doesNotMatch(unresolved, /required 2,/);
    });
})();


// Migrated from site-feature-options.spec.mjs; block scope preserves fixture isolation.
{
const FEATURE_SETTINGS = {
    continuationPolicy: 'schematic_continuation_policy',
    options: 'schematic_search_options',
    maxTier: 'schematic_search_max_tier',
    minSpacing: 'schematic_search_min_spacing',
    gradingMaxCut: 'schematic_grading_max_cut',
    gradingMaxFill: 'schematic_grading_max_fill',
    gradingMaxReads: 'schematic_grading_max_reads',
    gradingMaxEdits: 'schematic_grading_max_edits',
};

test('finder, continuation, and grading built-ins match the verified contracts', () => {
    assert.deepEqual(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS, {
        mode: 'delicate',
        continuationPolicy: 'ask',
        radius: 4,
        threshold: 9,
        strategy: 'stepped',
        step: 2,
        selection: 'first_valid',
        bisectDepth: 2,
        options: 1,
        maxTier: 'grading',
        minSpacing: 6,
        gradingMaxCut: 2,
        gradingMaxFill: 2,
        gradingMaxReads: 16_384,
        gradingMaxEdits: 128,
    });
    assert.deepEqual(SCHEMATIC_PLACEMENT_MODES,
        ['delicate', 'clearing', 'raise', 'grading', 'destructive']);
    assert.deepEqual(resolveSchematicPlacementOptions({}, {}).maxTier, 'grading');
});

test('feature settings and explicit arguments resolve independently with source precedence', () => {
    const configured = {
        schematic_continuation_policy: 'allow',
        schematic_search_options: 3,
        schematic_search_max_tier: 'destructive',
        schematic_search_min_spacing: 12,
        schematic_grading_max_cut: 0,
        schematic_grading_max_fill: 3,
        schematic_grading_max_reads: 5000,
        schematic_grading_max_edits: 200,
    };
    const fromSettings = resolveSchematicPlacementOptions({}, configured);
    assert.deepEqual(Object.fromEntries(Object.keys(FEATURE_SETTINGS)
        .map((key) => [key, fromSettings[key]])), {
        continuationPolicy: 'allow', options: 3, maxTier: 'destructive', minSpacing: 12,
        gradingMaxCut: 0, gradingMaxFill: 3, gradingMaxReads: 5000, gradingMaxEdits: 200,
    });
    assert.equal(fromSettings.sources.mode, 'default');
    for (const key of Object.keys(FEATURE_SETTINGS)) {
        assert.equal(fromSettings.sources[key], 'settings', key);
        assert.equal(resolveSchematicPlacementOptions({}, {}).sources[key], 'default', key);
    }

    const explicit = {
        continuationPolicy: 'deny', options: 2, maxTier: 'raise', minSpacing: 2,
        gradingMaxCut: 1, gradingMaxFill: 0, gradingMaxReads: 1, gradingMaxEdits: 1,
    };
    const overridden = resolveSchematicPlacementOptions(explicit, configured);
    for (const [key, value] of Object.entries(explicit)) {
        assert.equal(overridden[key], value);
        assert.equal(overridden.sources[key], 'argument', key);
    }
    assert.equal(overridden.sources.mode, 'default');
    assert.ok(Object.isFrozen(overridden.sources));
});

test('continuation, finder tiers, and finite count/spacing/grading limits validate', () => {
    for (const continuationPolicy of ['ask', 'allow', 'deny', 'off']) {
        assert.equal(resolveSchematicPlacementOptions({ continuationPolicy }, {}).continuationPolicy,
            continuationPolicy);
    }
    for (const mode of SCHEMATIC_PLACEMENT_MODES) {
        assert.equal(resolveSchematicPlacementOptions({ mode, maxTier: mode }, {}).mode, mode);
        assert.equal(resolveSchematicPlacementOptions({ maxTier: mode }, {}).maxTier, mode);
    }
    const bounds = resolveSchematicPlacementOptions({
        options: 1, minSpacing: 2, gradingMaxCut: 0, gradingMaxFill: 0,
        gradingMaxReads: 1, gradingMaxEdits: 1,
    }, {});
    assert.deepEqual([bounds.options, bounds.minSpacing, bounds.gradingMaxCut, bounds.gradingMaxFill,
        bounds.gradingMaxReads, bounds.gradingMaxEdits], [1, 2, 0, 0, 1, 1]);
    const upperBounds = resolveSchematicPlacementOptions({ options: 5, minSpacing: 32,
        gradingMaxCut: Number.MAX_SAFE_INTEGER, gradingMaxFill: Number.MAX_SAFE_INTEGER,
        gradingMaxReads: Number.MAX_SAFE_INTEGER, gradingMaxEdits: Number.MAX_SAFE_INTEGER }, {});
    assert.equal(upperBounds.options, 5);
    assert.equal(upperBounds.minSpacing, 32);
});

test('invalid feature arguments and settings fail closed, including overridden bad settings', () => {
    const invalidArguments = [
        ['continuationPolicy', 'sometimes'], ['maxTier', 'balanced'],
        ['options', 0], ['options', 6], ['options', 1.5],
        ['minSpacing', 1], ['minSpacing', 33], ['minSpacing', Infinity],
        ['gradingMaxCut', -1], ['gradingMaxCut', 1.5],
        ['gradingMaxFill', -1], ['gradingMaxFill', Number.MAX_SAFE_INTEGER + 1],
        ['gradingMaxReads', 0], ['gradingMaxReads', 1.5],
        ['gradingMaxEdits', 0], ['gradingMaxEdits', Infinity],
    ];
    for (const [key, value] of invalidArguments) {
        assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}),
            (error) => error.code === 'SCHEMATIC_INVALID_OPTION' && error.field === key);
    }

    const invalidSettings = [
        ['schematic_continuation_policy', 'sometimes'], ['schematic_search_max_tier', 'balanced'],
        ['schematic_search_options', 0], ['schematic_search_options', 6],
        ['schematic_search_min_spacing', 1], ['schematic_search_min_spacing', 33],
        ['schematic_grading_max_cut', -1], ['schematic_grading_max_fill', 1.5],
        ['schematic_grading_max_reads', 0], ['schematic_grading_max_edits', Number.MAX_SAFE_INTEGER + 1],
    ];
    for (const [key, value] of invalidSettings) {
        assert.throws(() => resolveSchematicPlacementOptions({}, { [key]: value }),
            (error) => error.code === 'SCHEMATIC_INVALID_CONFIG');
    }
    assert.throws(() => resolveSchematicPlacementOptions({ gradingMaxReads: 10 }, {
        schematic_grading_max_reads: 0,
    }), { code: 'SCHEMATIC_INVALID_CONFIG', field: 'gradingMaxReads' });
});

test('unsupported arguments and schematic setting aliases reject before resolution', () => {
    assert.throws(() => resolveSchematicPlacementOptions({ siteFinder: true }, {}),
        { code: 'SCHEMATIC_INVALID_OPTION', field: 'siteFinder' });
    for (const key of ['schematic_balanced_radius', 'schematic_balanced_mode', 'schematic_unknown']) {
        assert.throws(() => resolveSchematicPlacementOptions({}, { [key]: true }),
            (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.field === key);
    }
});
}


// Migrated from site-memory.spec.mjs; block scope preserves fixture isolation.
{
const sourceIdentity = Object.freeze({ catalogueGeneration: 4 });
const attemptIdentity = Object.freeze({ scan: 9 });
const sessionGeneration = 2;
const identity = Object.freeze({ pack: 'pack1', name: '04_pagoda', release: 'r1', format: 'schem',
    orientation: 'east', worldKey: 'server:overworld', sourceIdentity, attemptIdentity, sessionGeneration });
const candidate = (index, more = {}) => ({ index, origin: { x: 100 + index, y: 64, z: -20 },
    recommendedMode: 'clearing', summary: `Clear ${index} grass blocks`, stats: { tier: 3, reads: index * 4 }, ...more });

function publish(memory, candidates = [candidate(1), candidate(2)]) {
    const attempt = memory.beginDiscovery(identity);
    return memory.publishDiscovery(attempt, { candidates }, { createdAt: 1000 });
}

test('publishes detached public summaries while retaining private validated snapshots', () => {
    const memory = createSchematicSiteMemory({ now: () => 1000 });
    const evidence = { plan: { origin: { x: 101, y: 64, z: -20 }, cells: [{ properties: { facing: 'north' } }] },
        snapshots: [{ position: { x: 101, y: 64, z: -20 }, name: 'air', tags: ['natural'] }] };
    const original = structuredClone(evidence);
    const record = memory.publishDiscovery(memory.beginDiscovery(identity), {
        candidates: [candidate(1, { snapshot: evidence, warnings: ['private/excluded'], requiresDemolitionConfirmation: false })],
    });

    evidence.snapshots[0].name = 'stone';
    evidence.plan.cells[0].properties.facing = 'south';
    assert.deepEqual(Object.keys(record), ['pack', 'name', 'release', 'format', 'orientation', 'createdAt', 'worldKey', 'candidates']);
    assert.deepEqual(Object.keys(record.candidates[0]), ['index', 'origin', 'recommendedMode', 'summary', 'stats']);
    assert.equal(record.candidates[0].warnings, undefined);
    assert.deepEqual(memory.lookupOption(1, identity), record.candidates[0]);
    const selected = memory.consumeOption(1, identity, { validateSnapshot: (_item, snapshot) => {
        assert.deepEqual(snapshot, original);
        assert.notEqual(snapshot, evidence);
        assert.equal(Object.isFrozen(snapshot.plan.cells[0].properties), true);
        return true;
    } });
    assert.deepEqual(selected.guard.snapshots, original);
    assert.equal(selected.guard.attemptIdentity, attemptIdentity);
    assert.equal(JSON.stringify(record).includes('snapshots'), false);
    assert.equal(JSON.stringify(record).includes('attemptIdentity'), false);
    assert.equal(Object.keys(memory).some((key) => /journal|filesystem|path|serialize/i.test(key)), false);
    assert.equal(memory.hasRecord(), false, 'consumption is one-use');
});

test('enforces the positive one-based five-option bound and never substitutes a fallback candidate', () => {
    const memory = createSchematicSiteMemory();
    const record = publish(memory, Array.from({ length: 5 }, (_, index) => candidate(index + 1)));
    assert.equal(record.candidates.length, 5);
    assert.deepEqual(record.candidates.map(({ index }) => index), [1, 2, 3, 4, 5]);
    for (const invalid of [0, -1, 1.5, 6, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => memory.lookupOption(invalid, identity), { code: 'SCHEMATIC_SITE_MEMORY_OUT_OF_RANGE' });
    }
    assert.throws(() => memory.lookupOption(1, { ...identity, worldKey: 'other-world' }),
        { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false);
    assert.throws(() => memory.lookupOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });

    const empty = createSchematicSiteMemory();
    assert.equal(empty.publishDiscovery(empty.beginDiscovery(identity), { candidates: [] }).candidates.length, 0);
    assert.throws(() => empty.lookupOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_OUT_OF_RANGE' });
    assert.equal(empty.hasRecord(), true, 'an empty list does not silently choose another site');
});

test('validates identity fields and invalidates on source, scan, session, orientation, or world changes', () => {
    const memory = createSchematicSiteMemory();
    assert.throws(() => memory.beginDiscovery({ ...identity, orientation: 'up' }), /orientation/);
    assert.throws(() => memory.beginDiscovery({ ...identity, pack: '' }), /pack/);
    const changes = [
        { sourceIdentity: {} }, { attemptIdentity: {} }, { sessionGeneration: sessionGeneration + 1 },
        { worldKey: 'server:nether' }, { orientation: 'south' }, { pack: 'other-pack' },
        { name: 'other-name' }, { release: 'r2' }, { format: 'schematic' },
    ];
    for (const change of changes) {
        publish(memory, [candidate(1)]);
        assert.equal(memory.invalidateIfIdentityChanged({ ...identity, ...change }), true);
        assert.equal(memory.hasRecord(), false, 'every bound identity component invalidates the options');
    }
});

test('requires every identity binding at discovery and selection', () => {
    const memory = createSchematicSiteMemory();
    for (const key of Object.keys(identity)) {
        const omitted = { ...identity };
        delete omitted[key];
        assert.throws(() => memory.beginDiscovery(omitted), TypeError, `${key} is required`);
        for (const value of [undefined, null]) {
            assert.throws(() => memory.beginDiscovery({ ...identity, [key]: value }), TypeError, `${key} cannot be ${value}`);
        }
        publish(memory, [candidate(1)]);
        assert.throws(() => memory.consumeOption(1, omitted, { validateSnapshot: () => true }),
            { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
        assert.equal(memory.hasRecord(), false);
    }
    for (const sessionGeneration of [-1, 1.5, NaN, Infinity, '2']) {
        assert.throws(() => memory.beginDiscovery({ ...identity, sessionGeneration }), /sessionGeneration/);
    }
});

test('consumption requires synchronous positive freshness validation', () => {
    const memory = createSchematicSiteMemory();
    for (const options of [undefined, {}, { validateSnapshot: null }]) {
        publish(memory, [candidate(1, { snapshot: { snapshots: [{ name: 'air' }] } })]);
        assert.throws(() => memory.consumeOption(1, identity, options), /snapshot validator/);
        assert.equal(memory.hasRecord(), true, 'missing validation must not consume the option');
    }
    assert.equal(memory.consumeOption(1, identity, { validateSnapshot: () => true }).candidate.index, 1);
    for (const validateSnapshot of [() => false, () => Promise.resolve(true), () => { throw new Error('changed'); }]) {
        publish(memory, [candidate(1, { snapshot: { snapshots: [{ name: 'air' }] } })]);
        assert.throws(() => memory.consumeOption(1, identity, { validateSnapshot }),
            { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
        assert.equal(memory.hasRecord(), false);
    }
});

test('remembered selection stays available during preparation and its guard dies on replacement or cancellation', async () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1, { snapshot: { snapshots: [{ name: 'air' }] } })]);
    const selected = memory.selectOption(1, identity, { validateSnapshot: () => true });
    assert.equal(memory.hasRecord(), true, 'reservation does not consume the option before preparation completes');
    assert.equal(memory.isSelectionCurrent(selected), true);

    await Promise.resolve();
    assert.equal(memory.hasRecord(), true, 'async preparation may finish before the option is consumed');
    const consumed = memory.consumeSelection(selected);
    assert.equal(consumed.guard.attemptIdentity, attemptIdentity);
    assert.equal(memory.hasRecord(), false);
    assert.equal(memory.isSelectionCurrent(selected), true, 'the private guard remains live through execution');
    memory.invalidateForCancellation();
    assert.equal(memory.isSelectionCurrent(selected), false, 'explicit cancellation revokes the consumed selection guard');

    publish(memory, [candidate(1)]);
    const replaced = memory.selectOption(1, identity, { validateSnapshot: () => true });
    assert.equal(memory.invalidateIfIdentityChanged({ ...identity, worldKey: 'replacement:overworld' }), true);
    assert.equal(memory.isSelectionCurrent(replaced), false, 'world replacement revokes a reserved selection');
    assert.throws(() => memory.consumeSelection(replaced), { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
});

test('a validator cannot return a snapshot after replacing or invalidating its discovery', () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1)]);
    assert.throws(() => memory.consumeOption(1, identity, { validateSnapshot: () => {
        publish(memory, [candidate(1, { summary: 'Replacement' })]);
        return true;
    } }), { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.getRecord(identity).candidates[0].summary, 'Replacement');
    assert.throws(() => memory.consumeOption(1, identity, { validateSnapshot: () => {
        memory.invalidateForCancellation();
        return true;
    } }), { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false);
});

test('replacement scans invalidate immediately and cancellation cannot publish or revive stale work', () => {
    const memory = createSchematicSiteMemory();
    const oldAttempt = memory.beginDiscovery(identity);
    memory.publishDiscovery(oldAttempt, { candidates: [candidate(1)] });
    const replacementAttempt = memory.beginDiscovery(identity);
    assert.equal(memory.getRecord(identity), null);
    assert.throws(() => memory.lookupOption(1, identity), { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });
    assert.equal(memory.publishDiscovery(oldAttempt, { candidates: [candidate(1)] }), false,
        'a completed older scan cannot publish over its replacement');
    assert.equal(memory.publishDiscovery(replacementAttempt, { candidates: [candidate(1)] }).candidates.length, 1);

    const cancelled = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(cancelled, { cancelled: true, candidates: [candidate(1)] }), false);
    assert.equal(memory.hasRecord(), false);
    const invalidated = memory.beginDiscovery(identity);
    memory.invalidateForCancellation();
    assert.equal(memory.publishDiscovery(invalidated, { candidates: [candidate(1)] }), false);
    assert.equal(memory.hasRecord(), false);

    const replacement = memory.beginDiscovery(identity);
    assert.throws(() => memory.publishDiscovery(replacement, { candidates: [candidate(1), candidate(3)] }), /one-based/);
    assert.equal(memory.hasRecord(), false, 'invalid lists never partially publish');
    const complete = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(complete, { candidates: [candidate(1)] }).candidates.length, 1);
});

test('rejects conflicting overrides without consuming and invalidates stale snapshots', () => {
    const memory = createSchematicSiteMemory();
    publish(memory, [candidate(1)]);
    const conflicts = [
        { selector: 'another-pack/04_pagoda' }, { orientation: 'north' },
        { coordinates: { x: 0, y: 64, z: 0 } }, { policy: 'destructive' },
        { recommendedMode: 'destructive' }, { origin: { x: 0, y: 64, z: 0 } },
    ];
    for (const overrides of conflicts) {
        assert.throws(() => memory.lookupOption(1, identity, { overrides }),
            { code: 'SCHEMATIC_SITE_MEMORY_CONFLICT' });
        assert.equal(memory.hasRecord(), true, 'a conflict does not consume a valid remembered option');
    }
    assert.doesNotThrow(() => memory.lookupOption(1, identity, { overrides: {
        selector: 'pack1/04_pagoda', orientation: 'east', policy: 'clearing',
        coordinates: { x: 101, y: 64, z: -20 },
    } }));

    assert.throws(() => memory.lookupOption(1, identity, { validateSnapshot: () => false }),
        { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false, 'stale evidence invalidates the entire remembered list');
    publish(memory, [candidate(1)]);
    assert.throws(() => memory.consumeOption(1, identity, { validateSnapshot: () => { throw new Error('stale'); } }),
        { code: 'SCHEMATIC_SITE_MEMORY_STALE' });
    assert.equal(memory.hasRecord(), false);
});

test('rejects malformed candidate data, invalid timestamps, and lists over the strict bound', () => {
    const memory = createSchematicSiteMemory();
    const tooMany = memory.beginDiscovery(identity);
    assert.equal(memory.publishDiscovery(tooMany, { candidates: Array.from({ length: 6 }, (_, i) => candidate(i + 1)) }), false);
    for (const invalid of [
        { createdAt: Infinity },
        { candidates: [candidate(2)] },
        { candidates: [candidate(1, { origin: { x: 1, y: 2 } })] },
        { candidates: [candidate(1, { summary: '' })] },
        { candidates: [candidate(1, { stats: { reads: NaN } })] },
        { candidates: [candidate(1, { snapshot: (() => { const cycle = {}; cycle.self = cycle; return cycle; })() })] },
    ]) {
        const attempt = memory.beginDiscovery(identity);
        if (invalid.createdAt !== undefined) {
            assert.throws(() => memory.publishDiscovery(attempt, { candidates: [candidate(1)] }, invalid), /createdAt/);
        } else {
            assert.throws(() => memory.publishDiscovery(attempt, { candidates: invalid.candidates }), TypeError);
        }
        assert.equal(memory.hasRecord(), false);
    }
});

test('restoring a session advances the in-process generation and invalidates an old selection identity', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'schematic-site-memory-'));
    const priorDirs = { bots: dirs.bots, sessions: dirs.sessions };
    const sessionDirectory = path.join(root, 'sessions', 'restore_test');
    mkdirSync(sessionDirectory, { recursive: true });
    writeFileSync(path.join(sessionDirectory, 'session.json'), JSON.stringify({ name: 'restore_test', agents: [] }));
    const beforeDirectoryReplacement = getSessionGeneration();
    setDirs({ bots: path.join(root, 'bots'), sessions: path.join(root, 'sessions') });
    try {
        assert.equal(getSessionGeneration(), beforeDirectoryReplacement + 1,
            'replacing the active session roots invalidates session-scoped selections');
        const memory = createSchematicSiteMemory();
        const oldGeneration = getSessionGeneration();
        const oldIdentity = { ...identity, sessionGeneration: oldGeneration };
        const attempt = memory.beginDiscovery(oldIdentity);
        memory.publishDiscovery(attempt, { candidates: [candidate(1)] });
        assert.deepEqual(restoreSession('restore_test').session.name, 'restore_test');
        const currentGeneration = getSessionGeneration();
        assert.equal(currentGeneration, oldGeneration + 1);
        assert.equal(memory.invalidateIfIdentityChanged({ ...oldIdentity, sessionGeneration: currentGeneration }), true);
        assert.equal(memory.hasRecord(), false);
        assert.throws(() => memory.lookupOption(1, { ...oldIdentity, sessionGeneration: currentGeneration }),
            { code: 'SCHEMATIC_SITE_MEMORY_MISSING' });
    } finally {
        setDirs(priorDirs);
        rmSync(root, { recursive: true, force: true });
    }
});
}


// Migrated from operation-memory.spec.mjs; block scope preserves fixture isolation.
{
const record = Object.freeze({
    schemaVersion: 1,
    pack: 'example-pack',
    name: 'small-house',
    release: '1.21.6',
    format: 'sponge-v2',
    origin: Object.freeze({ x: -12, y: 64, z: 35 }),
    orientation: 'west',
    mode: 'clearing',
    owner: 'Builder',
    worldIdentity: 'a'.repeat(64),
    dimension: 'overworld',
    contentFingerprint: 'b'.repeat(64),
});

async function temporaryRoot(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'schematic-operation-memory-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function warningSink() {
    const warnings = [];
    return { warnings, warn: (warning) => warnings.push(warning) };
}

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;

function executionFixture({ names = ['stone'], mode = 'delicate' } = {}) {
    const allNames = [...new Set(['air', 'stone', 'dirt', 'poppy', 'chest', ...names])];
    const definitions = Object.fromEntries(allNames.map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, diggable: true, boundingBox: name === 'air' ? 'empty' : 'block',
        ...(name === 'poppy' ? { replaceable: true } : {}),
    }]));
    const registry = { blocksByName: definitions,
        blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) };
    const block = (name) => ({ ...definitions[name], properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const world = new Map();
    const bot = new EventEmitter();
    Object.assign(bot, { world: {}, game: { dimension: 'overworld' }, _client: new EventEmitter(), entity: {},
        version: '1.21.6', registry, health: 20, interrupt_code: false,
        blockAt(position) { return world.get(pointKey(position)) ?? block('air'); },
        pathfinder: { setGoal() {} }, stopDigging() {} });
    world.set('0,63,0', block('stone'));
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 },
        size: { x: names.length, y: 1, z: 1 }, cells: names.map((name, index) => ({ index,
            position: { x: index, y: 64, z: 0 }, name, stateId: definitions[name].stateId, properties: {} })) };
    return { bot, world, schematic, block, mode, Vec3Class: Vec3 };
}

test('explicit restart read returns the compact record and never runs it', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const identity = first.beginOperation();
    assert.equal(await first.update(identity, record), true);

    const persisted = await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8');
    assert.deepEqual(Object.keys(JSON.parse(persisted)), [
        'schemaVersion', 'pack', 'name', 'release', 'format', 'origin', 'orientation', 'mode',
        'owner', 'worldIdentity', 'dimension', 'contentFingerprint',
    ]);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.deepEqual((await restarted.read()).record, record);
});

test('removed balanced operation records are rejected', () => {
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'balanced' }), { kind: 'corrupt' });
});

test('bounded grading and destructive summaries persist no live progress or consent', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'balanced' }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, consent: true }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, journal: [] }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, contentFingerprint: 'unknown' }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, owner: undefined }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, worldIdentity: 'test.local:25565' }), { kind: 'corrupt' },
        'server addresses do not prove bot, connection, or world continuity');
    assert.doesNotThrow(() => validateSchematicOperationRecord({ ...record, worldIdentity: 'unavailable' }),
        'an explicitly unavailable identity remains detached but cannot authorize continuation');
    assert.throws(() => memory.update(memory.beginOperation(), {
        schemaVersion: 1, pack: 'p', name: 'n', release: '1.21.6', format: 'sponge',
        origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate',
    }), { kind: 'corrupt' }, 'new continuation records require complete persisted identity context');
    const gradingOptions = { gradingMaxCut: 0, gradingMaxFill: 2, gradingMaxReads: 4096, gradingMaxEdits: 128 };
    for (const mode of ['grading', 'destructive']) {
        const summary = validateSchematicOperationRecord({ ...record, mode, gradingOptions });
        assert.deepEqual(summary.gradingOptions, gradingOptions);
        const identity = memory.beginOperation();
        assert.equal(await memory.update(identity, summary), true);
        assert.deepEqual((await memory.read()).record, summary);
        const persisted = JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8'));
        assert.equal(Object.hasOwn(persisted, 'completedWork'), false);
        assert.equal(Object.hasOwn(persisted, 'consent'), false);
        assert.equal(Object.hasOwn(persisted, 'journal'), false);
    }
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'grading' }), { kind: 'corrupt' });
    assert.throws(() => validateSchematicOperationRecord({ ...record, mode: 'destructive',
        gradingOptions: { ...gradingOptions, gradingMaxCut: -1 } }), { kind: 'corrupt' });
});

test('independent instances reread the latest shared record without reviving a stale generation', async (t) => {
    const root = await temporaryRoot(t);
    const first = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const second = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const firstIdentity = first.beginOperation();
    assert.equal(await first.update(firstIdentity, record), true);
    assert.deepEqual((await first.read()).record, record);

    const latestRecord = { ...record, name: 'new-operation' };
    const latestIdentity = second.beginOperation();
    assert.equal(await second.update(latestIdentity, latestRecord), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);

    const latest = await first.read();
    assert.deepEqual(latest.record, latestRecord);
    assert.equal(latest.identity, latestIdentity);
    assert.equal(first.isCurrent(latest.identity), true);
    assert.equal(await first.update(firstIdentity, record), false);
    assert.equal(await first.delete(firstIdentity), false);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'tmp', 'last_schematic_op.json'), 'utf8')), latestRecord);
});

test('a generation replaced during a journal read cannot select another generation record', async (t) => {
    const root = await temporaryRoot(t);
    const writer = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal(await writer.update(writer.beginOperation(), record), true);
    let started;
    let resume;
    const readStarted = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { resume = resolve; });
    let delayed = true;
    const filesystem = { ...fs, async lstat(target) {
        if (delayed && target === root) {
            delayed = false;
            started();
            await gate;
        }
        return fs.lstat(target);
    } };
    const reader = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const reading = reader.read();
    await readStarted;
    const latest = writer.beginOperation();
    const publishing = writer.update(latest, { ...record, name: 'new-operation' });
    resume();
    assert.equal((await reading).record, null);
    assert.equal(await publishing, true);
    assert.equal((await reader.read()).record.name, 'new-operation');
});

test('a journal replaced between validation and removal is restored instead of deleted', async (t) => {
    const root = await temporaryRoot(t);
    let startMove;
    let resumeMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) {
            startMove();
            await moveGate;
        }
        return fs.rename(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const latest = { ...record, name: 'new-operation' };
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeMove();
    await deletion;
    assert.deepEqual((await memory.read()).record, latest);
});

test('restoring a raced selection never overwrites a still newer published journal', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    let resumeMove;
    let startMove;
    const moveStarted = new Promise((resolve) => { startMove = resolve; });
    const moveGate = new Promise((resolve) => { resumeMove = resolve; });
    let resumeRestore;
    let startRestore;
    const restoreStarted = new Promise((resolve) => { startRestore = resolve; });
    const restoreGate = new Promise((resolve) => { resumeRestore = resolve; });
    const filesystem = { ...fs, async rename(from, to) {
        if (from === journal) { startMove(); await moveGate; }
        return fs.rename(from, to);
    }, async link(from, to) {
        startRestore();
        await restoreGate;
        return fs.link(from, to);
    } };
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify(record));
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem });
    const selected = await memory.read();
    const deletion = memory.delete(memory.beginOperation({ invalidate: selected.identity }));
    await moveStarted;
    const incoming = path.join(root, 'tmp', 'incoming.json');
    await fs.writeFile(incoming, JSON.stringify({ ...record, name: 'replacement-b' }));
    await fs.rename(incoming, journal);
    resumeMove();
    await restoreStarted;
    const latest = { ...record, name: 'replacement-c' };
    await fs.writeFile(incoming, JSON.stringify(latest));
    await fs.rename(incoming, journal);
    resumeRestore();
    assert.equal(await deletion, false);
    assert.deepEqual((await memory.read()).record, latest);
});

test('each explicit read validates externally replaced or removed journal data', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    assert.equal(await memory.update(memory.beginOperation(), record), true);
    assert.deepEqual((await memory.read()).record, record);

    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(journal, JSON.stringify({ ...record, name: 'external-operation' }));
    assert.equal((await memory.read()).record.name, 'external-operation');
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    assert.equal((await memory.read()).record, null);
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1));
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    const outside = path.join(root, 'outside.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.symlink(outside, journal);
    assert.equal((await memory.read()).record, null);
    await fs.unlink(journal);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings.map(({ code }) => code), [
        'SCHEMATIC_MEMORY_CORRUPT', 'SCHEMATIC_MEMORY_UNSAFE', 'SCHEMATIC_MEMORY_ABSENT',
    ]);
});

test('unsupported schema and malformed content disable memory with one deterministic warning', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, JSON.stringify({ ...record, schemaVersion: 2 }));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal((await memory.read()).record, null);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_CORRUPT',
        message: 'Remembered schematic operation is invalid; continuation is unavailable.',
    }]);
});

test('oversized journal is rejected before an unbounded read', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.alloc(SCHEMATIC_OPERATION_MEMORY_MAX_BYTES + 1, 0x20));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('malformed UTF-8 and JSON are rejected as corrupt memory', async (t) => {
    const root = await temporaryRoot(t);
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.mkdir(path.dirname(journal));
    await fs.writeFile(journal, Buffer.from([0x7b, 0xff, 0x7d]));
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_CORRUPT');
});

test('symlinked journal paths are rejected without following the link', async (t) => {
    const root = await temporaryRoot(t);
    const outside = path.join(root, 'outside.json');
    const journal = path.join(root, 'tmp', 'last_schematic_op.json');
    await fs.writeFile(outside, JSON.stringify(record));
    await fs.mkdir(path.dirname(journal));
    await fs.symlink(outside, journal);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });

    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_UNSAFE');
    assert.equal(await fs.readFile(outside, 'utf8'), JSON.stringify(record));
});

test('stale updates and deletes cannot replace or remove a newer operation', async (t) => {
    const root = await temporaryRoot(t);
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = memory.beginOperation();
    const staleUpdate = memory.update(stale, { ...record, name: 'old-operation' });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const latest = secondWriter.beginOperation();
    const latestUpdate = secondWriter.update(latest, { ...record, name: 'new-operation' });

    assert.equal(await staleUpdate, false);
    assert.equal(await latestUpdate, true);
    assert.equal(await memory.delete(stale), false);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'new-operation');
});

test('a generation claimed during atomic publication invalidates the in-flight stale write', async (t) => {
    const root = await temporaryRoot(t);
    let startRename;
    let allowRename;
    const renameStarted = new Promise((resolve) => { startRename = resolve; });
    const renameGate = new Promise((resolve) => { allowRename = resolve; });
    const delayedFilesystem = {
        ...fs,
        rename: async (from, to) => {
            startRename();
            await renameGate;
            await fs.rename(from, to);
        },
    };
    const firstWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {}, filesystem: delayedFilesystem });
    const secondWriter = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const stale = firstWriter.beginOperation();
    const staleWrite = firstWriter.update(stale, { ...record, name: 'stale-during-rename' });
    await renameStarted;
    const latest = secondWriter.beginOperation();
    allowRename();

    assert.equal(await staleWrite, false);
    assert.equal(await fs.stat(path.join(root, 'tmp', 'last_schematic_op.json')).then(() => true, () => false), false);
    assert.equal(await secondWriter.update(latest, { ...record, name: 'latest-operation' }), true);
    const restarted = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    assert.equal((await restarted.read()).record.name, 'latest-operation');
});

test('write failures report deterministic memory-unavailable warnings', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const failingFilesystem = {
        ...fs,
        // eslint-disable-next-line require-await -- preserve the asynchronous callback contract
        rename: async () => { throw Object.assign(new Error('private OS detail'), { code: 'EIO' }); },
    };
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn, filesystem: failingFilesystem });
    const identity = memory.beginOperation();

    assert.equal(await memory.update(identity, record), false);
    assert.deepEqual(sink.warnings, [{
        code: 'SCHEMATIC_MEMORY_WRITE_FAILED',
        message: 'Remembered schematic operation could not be saved; memory is unavailable.',
    }]);
    assert.deepEqual(await fs.readdir(path.join(root, 'tmp')), []);
});

test('missing journal warns once while leaving ordinary operation writes available', async (t) => {
    const root = await temporaryRoot(t);
    const sink = warningSink();
    const memory = createSchematicOperationMemory({ rootDir: root, warn: sink.warn });
    const missing = await memory.read();
    assert.equal(missing.record, null);
    assert.equal((await memory.read()).record, null);
    assert.equal(sink.warnings[0].code, 'SCHEMATIC_MEMORY_ABSENT');
    assert.equal(await memory.update(memory.beginOperation(), record), true);
});

test('owned execution stops before a later edit when its exact world state changes', async () => {
    const f = executionFixture({ names: ['stone', 'stone'] });
    const writes = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            writes.push(cell.index);
            f.world.set(pointKey(position), f.block(cell.name));
            if (cell.index === 0) f.world.set('1,64,0', f.block('chest'));
        } }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(writes, [0]);
});

test('delicate execution cleans a temporary scaffold placed in an authored cutout-air cell', async (t) => {
    const f = await productionBuildFixture(t, new Map([['0,63,0', 'stone']]), {
        inventoryItems: [{ type: 1, count: 2 }], allowTemporaryRemoval: true,
    });
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 },
        size: { x: 2, y: 1, z: 1 }, cells: [
            { index: 0, position: { x: 0, y: 64, z: 0 }, name: 'stone', stateId: 1, properties: {} },
            { index: 1, position: { x: 1, y: 64, z: 0 }, name: 'air', stateId: 0, properties: {} },
        ] };
    const operationRecord = { schemaVersion: 1, pack: 'pack', name: 'cutout', release: '1.21.6', format: 'sponge-v2',
        origin: { x: 0, y: 64, z: 0 }, orientation: 'north', mode: 'delicate', owner: 'Builder',
        worldIdentity: 'a'.repeat(64), dimension: 'overworld', contentFingerprint: 'b'.repeat(64) };
    const result = await executeSchematic(f.bot, schematic, {
        Vec3Class: Vec3, config: {}, now: () => 0, yieldControl: async () => {},
        operationMemory: f.memory, operationRecord, placementOptions: { mode: 'delicate' },
        ensureAccess: async ({ placeTemporaryBlock }) => {
            await placeTemporaryBlock({ position: { x: 1, y: 64, z: 0 }, expectedState: 'stone' });
            return true;
        },
        verifyTemporaryOwnership: ({ entry, observed }) => observed?.name === 'stone' &&
            pointKey(entry.position) === '1,64,0',
        placeCell: ({ cell, position, temporary }) => {
            f.world.set(pointKey(position), temporary ? 'stone' : cell.name);
            if (!temporary) assert.equal(f.world.get('1,64,0'), 'stone', 'the scaffold occupies authored cutout air through placement');
        },
        removeTemporaryBlock: ({ position }) => { f.world.set(pointKey(position), 'air'); },
    });

    assert.equal(result.status, 'completed');
    assert.equal(f.world.get('0,64,0'), 'stone');
    assert.equal(f.world.get('1,64,0'), 'air', 'cleanup removes the owned scaffold from authored cutout air');
    assert.equal((await f.memory.read()).record.temporaryBlocks[0].status, 'removed');
});

test('owned execution stops on world identity change and never resumes automatically', async () => {
    const f = executionFixture({ names: ['stone', 'stone'] });
    const writes = [];
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: ({ cell, position }) => {
            writes.push(cell.index);
            f.world.set(pointKey(position), f.block(cell.name));
            if (cell.index === 0) f.bot.world = {};
        } }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.deepEqual(writes, [0]);
});

test('explicit clearing intent skips redundant consent but still confirms each world edit', async () => {
    const f = executionFixture({ names: ['stone'], mode: 'clearing' });
    f.world.set('0,64,0', f.block('poppy'));
    let digs = 0;
    let placements = 0;
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'clearing', radius: 0, threshold: 2 },
        clearSite: true,
        requestClearConsent: () => { throw new Error('explicit clearing must not prompt twice'); },
        digObstruction: ({ position }) => { digs++; f.world.set(pointKey(position), f.block('air')); },
        placeCell: ({ cell, position }) => { placements++; f.world.set(pointKey(position), f.block(cell.name)); } });
    assert.equal(result.status, 'completed');
    assert.equal(digs, 1);
    assert.equal(placements, 1);
});

test('clearing vegetation from an authored-air cell does not place a replacement', async () => {
    const f = executionFixture({ names: ['air'], mode: 'clearing' });
    f.world.set('0,64,0', f.block('poppy'));
    let digs = 0;
    let placements = 0;
    const result = await executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'clearing', radius: 0, threshold: 2 },
        requestClearConsent: () => true,
        digObstruction: ({ position }) => { digs++; f.world.set(pointKey(position), f.block('air')); },
        placeCell: () => { placements++; } });
    assert.equal(result.status, 'completed');
    assert.equal(digs, 1);
    assert.equal(placements, 0);
});

test('overlapping executions cannot authorize one another', async () => {
    const f = executionFixture();
    let release;
    let started;
    const startedPromise = new Promise((resolve) => { started = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    const first = executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        yieldControl: async () => {}, cleanup: () => {}, placementOptions: { mode: 'delicate' },
        placeCell: async ({ cell, position }) => { started(); await gate; f.world.set(pointKey(position), f.block(cell.name)); } });
    await startedPromise;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { Vec3Class: f.Vec3Class, config: {}, now: () => 0,
        cleanup: () => {}, placementOptions: { mode: 'delicate' }, placeCell: () => {} }),
    { code: 'SCHEMATIC_OPERATION_BUSY' });
    release();
    await assert.rejects(first, { code: 'SCHEMATIC_CLEAR_CANCELLED' });
});
}


// Migrated from site-clear-consent.spec.mjs; block scope preserves source fixture isolation.
{
class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
}

const names = ['air', 'stone', 'short_grass', 'dirt', 'chest', 'fern'];
const definitions = Object.fromEntries(names.map((name, stateId) => [name, { name, stateId,
    ...(['short_grass', 'fern'].includes(name) ? { replaceable: true } : {}) }]));
const registry = {
    blocksByName: definitions,
    blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])),
};
const key = ({ x, y, z }) => `${x},${y},${z}`;

function block(name) {
    const definition = definitions[name] ?? { stateId: 99 };
    return { name, stateId: definition.stateId, diggable: true, hardness: 1,
        boundingBox: name === 'air' ? 'empty' : 'block', getProperties: () => ({}) };
}

function fixture({ count = 1, initial = ['short_grass'] } = {}) {
    const world = new Map(initial.map((name, index) => [`${index},64,0`, block(name)]));
    const bot = {
        world: {}, game: { dimension: 'overworld' }, _client: { socket: {} }, entity: {}, version: '1.21.6',
        registry, health: 20, interrupt_code: false, blockAt(position) { return world.get(key(position)) ?? block('air'); },
    };
    const schematic = { version: '1.21.6', origin: { x: 0, y: 64, z: 0 }, size: { x: count, y: 1, z: 1 },
        cells: Array.from({ length: count }, (_, index) => ({ index, position: { x: index, y: 64, z: 0 },
            name: 'stone', stateId: definitions.stone.stateId, properties: {} })) };
    const calls = { prompts: 0, digs: 0, placements: 0 };
    const common = {
        Vec3Class: Vec3, placementOptions: { mode: 'clearing', radius: 0, threshold: count + 1 }, now: () => 0,
        yieldControl: async () => {},
        requestClearConsent: () => { calls.prompts++; return true; },
        isClearSiteCurrent: () => true,
        digObstruction: ({ position }) => { calls.digs++; world.set(key(position), block('air')); },
        placeCell: ({ cell }) => { calls.placements++; world.set(key(cell.position), block(cell.name)); },
        cleanup: () => {},
    };
    return { bot, schematic, world, calls, common };
}

test('clearing mode clears only the reviewed plant after fresh per-operation consent', async () => {
    const f = fixture();
    const outcome = await executeSchematic(f.bot, f.schematic, f.common);
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(f.calls, { prompts: 1, digs: 1, placements: 1 });
    assert.equal(f.world.get('0,64,0').name, 'stone');
});

test('initial clearSite intent is transient for this execution and skips the prompt', async () => {
    const f = fixture();
    await executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: true });
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
});

test('unclassified obstruction anywhere in the declared volume rejects before prompt or first dig', async () => {
    const f = fixture({ count: 2, initial: ['short_grass', 'dirt'] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('protected, unknown, and unavailable cells reject the complete volume before any dig', async (t) => {
    for (const [label, name] of [['protected', 'chest'], ['unknown', 'not_registered'], ['unavailable', null]]) {
        await t.test(label, async () => {
            const f = fixture({ count: 2, initial: ['short_grass', 'air'] });
            if (name === null) {
                const read = f.bot.blockAt.bind(f.bot);
                f.bot.blockAt = (position) => position.x === 1 ? null : read(position);
            } else {
                f.world.set('1,64,0', block(name));
            }
            await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_UNSAFE' });
            assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
        });
    }
});

test('clearing mode requires a fresh consent callback', async () => {
    const f = fixture();
    await executeSchematic(f.bot, f.schematic, f.common);
    assert.deepEqual(f.calls, { prompts: 1, digs: 1, placements: 1 });
});

test('source, site, or world changes invalidate the one-build authorization', async (t) => {
    await t.test('world identity changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.bot.world = {}; },
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.calls.digs, 0);
    });
    await t.test('source/build identity changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            isClearSiteCurrent: () => false,
        }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
        assert.equal(f.calls.digs, 0);
    });
    await t.test('site changes', async () => {
        const f = fixture();
        await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
            onSiteSelected: () => { f.world.set('0,64,0', block('dirt')); },
        }), { code: 'SCHEMATIC_SITE_CHANGED' });
        assert.equal(f.calls.digs, 0);
    });
});

test('selected obstruction is re-read immediately before digging', async () => {
    const f = fixture();
    const originalBlockAt = f.bot.blockAt.bind(f.bot);
    let reads = 0;
    f.bot.blockAt = (position) => {
        if (++reads === 5) return block('dirt');
        return originalBlockAt(position);
    };
    await assert.rejects(executeSchematic(f.bot, f.schematic, f.common), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.equal(f.calls.digs, 0);
    assert.equal(f.calls.placements, 0);
});

test('an allowlisted plant changing to another after review is never dug', async (t) => {
    for (const [label, changedRead] of [['volume revalidation', 4], ['immediate dig read', 5]]) {
        for (const explicit of [false, true]) await t.test(`${label}, clearSite ${explicit}`, async () => {
            const f = fixture();
            const originalBlockAt = f.bot.blockAt.bind(f.bot);
            let reads = 0;
            f.bot.blockAt = (position) => {
                if (++reads === changedRead) f.world.set('0,64,0', block('fern'));
                return originalBlockAt(position);
            };
            await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common, clearSite: explicit }),
                { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(f.calls, { prompts: explicit ? 0 : 1, digs: 0, placements: 0 });
            assert.equal(f.world.get('0,64,0').name, 'fern');
        });
    }
});

test('a later reviewed plant changing to another stops before that plant is dug', async () => {
    const f = fixture({ count: 2, initial: ['short_grass', 'short_grass'] });
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placeCell: ({ cell }) => {
            f.calls.placements++;
            f.world.set(key(cell.position), block(cell.name));
            f.world.set('1,64,0', block('fern'));
        },
    }), { code: 'SCHEMATIC_SITE_CHANGED' });
    assert.deepEqual(f.calls, { prompts: 1, digs: 1, placements: 1 });
    assert.equal(f.world.get('1,64,0').name, 'fern');
});

test('interrupted clearing retains only the original reviewed states', async (t) => {
    for (const scenario of ['unchanged plant', 'changed plant', 'changed plant with refreshed candidate']) await t.test(scenario, async () => {
        const f = fixture({ count: 2, initial: ['short_grass', 'short_grass'] });
        f.bot = Object.assign(new EventEmitter(), f.bot);
        f.bot._client = Object.assign(new EventEmitter(), { socket: {} });
        f.common.placeCell = ({ bot, cell }) => {
            f.calls.placements++;
            f.world.set(key(cell.position), block(cell.name));
            if (cell.index === 0) bot.interrupt_code = true;
        };
        const paused = await executeSchematic(f.bot, f.schematic, { ...f.common, isTemporaryInterruption: () => true });
        assert.equal(paused.status, 'interrupted');
        assert.deepEqual(paused.completedWork, [0]);
        f.bot.interrupt_code = false;
        if (scenario !== 'unchanged plant') f.world.set('1,64,0', block('fern'));
        if (scenario === 'changed plant with refreshed candidate') {
            const record = getSchematicRecoveryRecord(paused.recovery);
            const snapshots = [...record.candidate.site.snapshots];
            snapshots[1] = Object.freeze({ ...snapshots[1], name: 'fern', stateId: definitions.fern.stateId });
            record.candidate = Object.freeze({ ...record.candidate, site: Object.freeze({ ...record.candidate.site,
                snapshots: Object.freeze(snapshots) }) });
        }
        const resumed = executeSchematic(f.bot, f.schematic, { ...f.common, recovery: paused.recovery });
        if (scenario === 'changed plant with refreshed candidate') {
            await assert.rejects(resumed, { code: 'SCHEMATIC_RECOVERY_INVALID' });
            assert.deepEqual(f.calls, { prompts: 1, digs: 1, placements: 1 });
            assert.equal(f.world.get('1,64,0').name, 'fern');
        } else if (scenario !== 'unchanged plant') {
            await assert.rejects(resumed, { code: 'SCHEMATIC_SITE_CHANGED' });
            assert.deepEqual(f.calls, { prompts: 1, digs: 1, placements: 1 });
            assert.equal(f.world.get('1,64,0').name, 'fern');
        } else {
            assert.equal((await resumed).status, 'completed');
            assert.deepEqual(f.calls, { prompts: 2, digs: 2, placements: 2 });
        }
    });
});

test('a dig that does not produce air is unconfirmed and prevents placement', async () => {
    const f = fixture();
    await assert.rejects(executeSchematic(f.bot, f.schematic, {
        ...f.common, digObstruction: () => { f.calls.digs++; },
    }), { code: 'SCHEMATIC_EDIT_UNCERTAIN' });
    assert.equal(f.calls.digs, 1);
    assert.equal(f.calls.placements, 0);
});

test('clearing consent and clearSite never authorize a destructive rebuild', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('20,79,20', block('stone'));
    let destructivePrompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, clearSite: true, destructiveIntent: false,
        validateDigTool: () => true,
        requestDestructiveConsent: () => { destructivePrompts++; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(destructivePrompts, 1);
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('destructive command wording requires separate per-build confirmation', async () => {
    const request = parseSchematicRequest('Andy, build pack1/house destructive', { botName: 'Andy' });
    assert.deepEqual(request.params, { pack: 'pack1', name: 'house', mode: 'destructive' });
    assert.equal(buildCommand(request.commandName, request.params).error, undefined);
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('20,79,20', block('stone'));
    let prompts = 0;
    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: request.params.mode },
        validateDigTool: () => true,
        requestDestructiveConsent: () => { prompts++; return false; },
    }), { code: 'SCHEMATIC_CLEAR_CANCELLED' });
    assert.equal(prompts, 1);
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('the common destructive preflight rejects hazards before either consent lifecycle runs', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('0,64,0', block('chest'));
    f.world.set('20,79,20', block('stone'));
    let clearPrompts = 0;
    let demolitionPrompts = 0;

    await assert.rejects(executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, clearSite: true, destructiveIntent: false,
        requestClearConsent: () => { clearPrompts++; return true; },
        requestDestructiveConsent: () => { demolitionPrompts++; return true; },
    }), { code: 'SCHEMATIC_SITE_UNSAFE' });
    assert.equal(clearPrompts, 0);
    assert.equal(demolitionPrompts, 0);
    assert.deepEqual(f.calls, { prompts: 0, digs: 0, placements: 0 });
});

test('destructive human approval is separate, one-shot, and applies only to the current attempt', async () => {
    const f = fixture();
    f.bot.entity.position = { x: 20.5, y: 80, z: 20.5 };
    f.world.set('20,79,20', block('stone'));
    let promptContext;
    let guardContext;
    const result = await executeSchematic(f.bot, f.schematic, { ...f.common,
        placementOptions: { mode: 'destructive' }, destructiveIntent: false,
        validateDigTool: () => true,
        requestDestructiveConsent: (context) => { promptContext = context; return true; },
        isDestructiveConsentCurrent: (context) => { guardContext = context; return true; },
    });
    assert.equal(result.status, 'completed');
    assert.equal(promptContext.occupied, 1);
    assert.equal(guardContext, promptContext);
    assert.deepEqual(f.calls, { prompts: 0, digs: 1, placements: 1 });
});
}


// Migrated from site-feature-grammar.spec.mjs; block scope preserves source fixture isolation.
{
const parse = (text) => parseSchematicRequest(text, { botName: 'Andy', knownBotNames: ['Alex'] });

test('verified addressed finder families, count syntax, selectors, and optional modifiers normalize consistently', () => {
    const cases = [
        ['Andy, find 3 spots for 04 of pack1', { pack: 'pack1', prefix: '04', options: 3 }],
        ['Andy, find house from pack1', { pack: 'pack1', name: 'house' }],
        ['Andy, check schematic 02_bee_hot_air_balloon OF pack1', { pack: 'pack1', name: '02_bee_hot_air_balloon' }],
        ['Andy, where can you build 04 from pack1', { pack: 'pack1', prefix: '04' }],
        ['Andy, find a spot pack1/house', { pack: 'pack1', name: 'house' }],
        ['Andy, find a flat spot for #02 from pack1', { pack: 'pack1', prefix: '02', search: true }],
        ['Andy, where can you build schematic #02 from pack1 facing east', { pack: 'pack1', prefix: '02', orientation: 'east' }],
        ['Andy, check pack1/house including demolition', { pack: 'pack1', name: 'house', maxTier: 'destructive' }],
        ['Andy, find pack1/house nearby minSpacing=8 maxTier=grading', { pack: 'pack1', name: 'house', search: true, minSpacing: 8, maxTier: 'grading' }],
    ];
    for (const [input, params] of cases) {
        const parsed = parse(input);
        assert.deepEqual(parsed, { kind: 'request', commandName: '!findSchematicSite', params }, input);
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined, input);
    }
});

test('named finder selectors reject unsafe, incomplete, and conflicting forms without broadening builds', () => {
    for (const input of [
        'Andy, find ../house of pack1', 'Andy, find house of ..', 'Andy, find house of',
        'Andy, find #house of pack1', 'Andy, find house of pack1 prefix=02',
        'Andy, find house of pack1 other/house', 'Andy, build house of pack1',
    ]) assert.equal(parse(input).kind, 'error', input);
});

test('all declared policy synonyms map to exactly one build policy or finder ceiling', () => {
    const policies = [
        [['exact'], 'delicate'], [['without', 'clearing'], 'delicate'], [["don't", 'dig'], 'delicate'], [['delicate'], 'delicate'],
        [['clear', 'vegetation'], 'clearing'], [['clear', 'plants'], 'clearing'], [['clear', 'grass'], 'clearing'], [['clearing'], 'clearing'],
        [['with', 'a', 'foundation'], 'raise'], [['above', 'ground'], 'raise'], [['raise'], 'raise'],
        [['level', 'the', 'ground'], 'grading'], [['flatten', 'terrain'], 'grading'], [['grade', 'the', 'slope'], 'grading'], [['grading'], 'grading'],
        [['demolish', 'and', 'rebuild'], 'destructive'], [['tear', 'down', 'and', 'build'], 'destructive'],
        [['replace', 'existing'], 'destructive'], [['destructive'], 'destructive'],
    ];
    for (const [phrase, mode] of policies) {
        const parsed = parse(`Andy, build pack1/house ${phrase.join(' ')}`);
        assert.deepEqual(parsed.params, { pack: 'pack1', name: 'house', mode }, phrase.join(' '));
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined, phrase.join(' '));
        const finder = parse(`Andy, find pack1/house ${phrase.join(' ')}`);
        assert.equal(finder.params.maxTier, mode, phrase.join(' '));
    }
    assert.equal(parse('Andy, build pack1/house grading destructive').kind, 'error');
    assert.deepEqual(parse('Andy, build pack1/house lift 2').params,
        { pack: 'pack1', name: 'house', elevation: 2 }, 'lift is a bounded elevation alias, not a raise policy synonym');
    assert.equal(parse('Andy, find pack1/house including demolition').params.maxTier, 'destructive');
    assert.equal(parse('Andy, build pack1/house including demolition').kind, 'error');
});

test('natural policy phrases cannot be combined with assignment or another tier-ceiling form', () => {
    const rejected = [
        'Andy, build pack1/house delicate mode=destructive',
        'Andy, build pack1/house mode=destructive delicate',
        'Andy, build pack1/house grading mode=grading',
        'Andy, find pack1/house destructive maxTier=grading',
        'Andy, find pack1/house maxTier=grading destructive',
        'Andy, find pack1/house including demolition maxTier=grading',
        'Andy, find pack1/house maxTier=grading including demolition',
        'Andy, find pack1/house maxTier=grading maxTier=destructive',
        'Andy, find #04 from pack1 prefix=05',
        'Andy, find pack1/house prefix=05',
    ];
    for (const input of rejected) assert.equal(parse(input).kind, 'error', input);

    for (const input of [
        'Andy, build pack1/house delicate',
        'Andy, build pack1/house mode=destructive',
        'Andy, find pack1/house maxTier=grading',
        'Andy, find pack1/house including demolition',
    ]) assert.equal(parse(input).kind, 'request', input);
});

test('requested benign phrases are position-specific and never substitute for selectors', () => {
    const accepted = [
        'Andy, could you please find a cozy cottage pack1/house nearby around here',
        'Andy, please build a small house pack1/house',
        'Andy, build pack1/house please',
        'Andy, find a cozy cottage pack1/house',
    ];
    for (const input of accepted) assert.equal(parse(input).kind, 'request', input);
    for (const input of [
        'Andy, build a small house',
        'Andy, find a cozy cottage',
        'Andy, please build pack1/house and demolish nearby buildings',
        'Andy, build pack1/house please guess',
    ]) assert.equal(parse(input).kind, 'error', input);
});

test('indexed selection has exact one-based forms and rejects overrides and malformed tails', () => {
    for (const input of ['Andy, build option 2', 'Andy, use spot 2', 'Andy, go with #2', '!buildSchematic option=2']) {
        const parsed = parse(input);
        assert.deepEqual(parsed, { kind: 'request', commandName: '!buildSchematic', params: { option: 2 } }, input);
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined, input);
    }
    for (const input of ['Andy, build option 0', 'Andy, build option 6', 'Andy, use spot 1 at 0 64 0',
        'Andy, go with 2 please', '!buildSchematic option=2 east', '!buildSchematic option=0']) {
        assert.equal(parse(input).kind, 'error', input);
    }
});

test('parser outputs agree with registered metadata and reject unknown, conflicting, or incomplete syntax', () => {
    const valid = [
        '!findSchematicSite pack1 house east options=3 maxTier=destructive search=true radius=8 strategy=all step=1 bisectDepth=3 minSpacing=8 gradingMaxCut=0 gradingMaxFill=2 gradingMaxReads=5000 gradingMaxEdits=64',
        '!buildSchematic pack1 house mode=grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64 x=1 y=64 z=-2',
        'Andy, build pack1/house format=sponge facing south at x=1 y=64 z=-2',
    ];
    for (const input of valid) {
        const parsed = parse(input);
        assert.equal(parsed.kind, 'request', input);
        assert.equal(buildCommand(parsed.commandName, parsed.params).error, undefined, input);
    }
    assert.ok(getCommand('findSchematicSite'));
    assert.ok(getCommand('buildSchematic'));
    for (const input of [
        'Andy, find 0 spots pack1/house', 'Andy, find 6 spots pack1/house', 'Andy, find pack1/house words',
        'Andy, find pack1/house mode=grading', 'Andy, find pack1/house threshold=4',
        'Andy, build pack1/house gradingMaxCut=1', 'Andy, build pack1/house at x=1 y=2',
        'Andy, build pack1/house orientation=up', 'Andy, find pack1/house minSpacing=1',
        'Andy, build pack1/house option=2', 'Andy, build pack1/house selector=wrong',
        '!findSchematicSite pack1 house mode=grading', '!findSchematicSite pack1 house options=2 trailing',
    ]) assert.equal(parse(input).kind, 'error', input);
    assert.equal(parse('casual chat about a cottage').kind, 'no-match');
    assert.equal(parse('Alex, build pack1/house').kind, 'other-bot');
});
}


// Migrated from site-feature-guide.spec.mjs; block scope preserves source fixture isolation.
{
const guideUrl = new URL('../../schematics/USER_GUIDE.md', import.meta.url);
const parse = (text) => parseSchematicRequest(text, { botName: 'Andy', knownBotNames: ['Alex'] });

function assertDispatchableRequest(input, commandName, params) {
    const parsed = parse(input);
    assert.deepEqual(parsed, { kind: 'request', commandName, params }, input);
    assert.ok(getCommand(commandName.slice(1)), `${commandName} is registered`);
    assert.equal(buildCommand(commandName, params).error, undefined, input);
}

function assertDispatchableLegacyCommand(input, params) {
    const parsed = parseLegacyCommand(input);
    assert.equal(parsed.commandName, '!previewSchematicMaterials', input);
    assert.deepEqual(parsed.params, params, input);
    assert.ok(getCommand(parsed.commandName), `${parsed.commandName} is registered`);
}

test('documented preview examples dispatch through the actual player legacy-command parser', async () => {
    const guide = await readFile(guideUrl, 'utf8');
    const examples = [
        ['!previewSchematicMaterials("pack1", "house")', { pack: 'pack1', name: 'house' }],
        ['!previewSchematicMaterials("pack1", "house", "sponge")',
            { pack: 'pack1', name: 'house', format: 'sponge' }],
    ];

    for (const [input, params] of examples) {
        assert.ok(guide.includes(input), `player guide documents: ${input}`);
        assertDispatchableLegacyCommand(input, params);
    }

    assert.ok(parseLegacyCommand('!previewSchematicMaterials pack1 house').error,
        'unsupported whitespace-separated preview syntax fails through player ingress');
});

test('documented finder, grading, destructive, selector, coordinate, and indexed forms dispatch as written', async () => {
    const guide = await readFile(guideUrl, 'utf8');
    const examples = [
        ['Andy, find 3 spots for 04 of pack1 grade the slope to the north at 120 64 -30', '!findSchematicSite',
            { pack: 'pack1', prefix: '04', options: 3, maxTier: 'grading', orientation: 'north', x: 120, y: 64, z: -30 }],
        ['!findSchematicSite pack1 04_pagoda east options=3 maxTier=destructive', '!findSchematicSite',
            { pack: 'pack1', name: '04_pagoda', orientation: 'east', options: 3, maxTier: 'destructive' }],
        ['Andy, build pack1/04_pagoda grading gradingMaxCut=1 gradingMaxFill=2 gradingMaxReads=3000 gradingMaxEdits=64',
            '!buildSchematic', { pack: 'pack1', name: '04_pagoda', mode: 'grading', gradingMaxCut: 1,
                gradingMaxFill: 2, gradingMaxReads: 3000, gradingMaxEdits: 64 }],
        ['Andy, build option 2', '!buildSchematic', { option: 2 }],
        ['!buildSchematic option=2', '!buildSchematic', { option: 2 }],
        ['Andy, could you please find a cozy cottage pack1/house nearby around here', '!findSchematicSite',
            { pack: 'pack1', name: 'house', search: true }],
        ['Andy, please build a small house pack1/house', '!buildSchematic', { pack: 'pack1', name: 'house' }],
        ['Andy, find a spot pack1/house', '!findSchematicSite', { pack: 'pack1', name: 'house' }],
        ['Andy, find a flat spot for #02 from pack1', '!findSchematicSite', { pack: 'pack1', prefix: '02', search: true }],
        ['Andy, check pack1/house including demolition', '!findSchematicSite',
            { pack: 'pack1', name: 'house', maxTier: 'destructive' }],
        ['Andy, where can you build schematic #02 from pack1 facing east', '!findSchematicSite',
            { pack: 'pack1', prefix: '02', orientation: 'east' }],
        ['Andy, build pack1/house format=sponge facing south at x=1 y=64 z=-2', '!buildSchematic',
            { pack: 'pack1', name: 'house', format: 'sponge', orientation: 'south', x: 1, y: 64, z: -2 }],
    ];
    for (const [input, commandName, params] of examples) {
        assert.ok(guide.includes(input), `player guide documents: ${input}`);
        assertDispatchableRequest(input, commandName, params);
    }
});

test('documented policy synonyms, requested benign phrases, and continuation phrases match parser behavior', async () => {
    const guide = await readFile(guideUrl, 'utf8');
    const policies = [
        [['delicate'], 'delicate'], [['exact'], 'delicate'], [["don't", 'dig'], 'delicate'], [['without', 'clearing'], 'delicate'],
        [['clearing'], 'clearing'], [['clear', 'vegetation'], 'clearing'], [['clear', 'plants'], 'clearing'], [['clear', 'grass'], 'clearing'],
        [['raise'], 'raise'], [['with', 'a', 'foundation'], 'raise'], [['above', 'ground'], 'raise'],
        [['grading'], 'grading'], [['level', 'the', 'ground'], 'grading'], [['flatten', 'terrain'], 'grading'], [['grade', 'the', 'slope'], 'grading'],
        [['destructive'], 'destructive'], [['demolish', 'and', 'rebuild'], 'destructive'],
        [['tear', 'down', 'and', 'build'], 'destructive'], [['replace', 'existing'], 'destructive'],
    ];
    for (const [words, mode] of policies) {
        const phrase = words.join(' ');
        assert.ok(guide.includes(phrase), `guide lists policy phrase: ${phrase}`);
        const build = parse(`Andy, build pack1/house ${phrase}`);
        assert.equal(build.kind, 'request', phrase);
        assert.equal(build.params.mode, mode, phrase);
        assert.equal(buildCommand(build.commandName, build.params).error, undefined, phrase);
        const finder = parse(`Andy, find pack1/house ${phrase}`);
        assert.equal(finder.kind, 'request', phrase);
        assert.equal(finder.params.maxTier, mode, phrase);
        assert.equal(buildCommand(finder.commandName, finder.params).error, undefined, phrase);
    }
    assert.equal(parse('Andy, find pack1/house including demolition').params.maxTier, 'destructive');
    assert.equal(parse('Andy, build pack1/house including demolition').kind, 'error');

    for (const phrase of ['could you please', 'please', 'a cozy cottage', 'a small house', 'around here']) {
        assert.ok(guide.includes(phrase), `guide documents requested benign phrase: ${phrase}`);
    }
    for (const input of [
        'Andy, could you please find a cozy cottage pack1/house nearby around here',
        'Andy, please build a small house pack1/house',
        'Andy, build pack1/house please',
    ]) assert.equal(parse(input).kind, 'request', input);
    for (const input of ['Andy, build a small house', 'Andy, find a cozy cottage',
        'Andy, find pack1/house please guess', 'Andy, build pack1/house and remove anything dangerous']) {
        assert.equal(parse(input).kind, 'error', input);
    }

    const continuations = ['continue the last schematic', 'continue building', 'resume the build', 'resume building',
        'finish the schematic', 'finish schematic'];
    for (const phrase of continuations) {
        assert.ok(guide.includes(phrase), `guide lists continuation phrase: ${phrase}`);
        assertDispatchableRequest(`Andy, ${phrase}`, '!continueSchematic', {});
    }
});

test('guide explains advisory tiers, bounded budgets, invalidation, consent, and fail-closed unknown words', async () => {
    const guide = await readFile(guideUrl, 'utf8');
    for (const phrase of [
        'read-only', 'maximum discovery tier', '250,000-world-read', '2,000 ms', 'gradingMaxCut',
        'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits', 'stale snapshot', 'session-private',
        'fresh validation', 'Approve this build only?', '30 seconds', 'explicit cancellation',
        'Unaddressed casual chat is ignored.', 'rejected rather than stripped or guessed.',
    ]) assert.ok(guide.includes(phrase), `guide covers safety contract: ${phrase}`);

    for (const input of [
        'Andy, find pack1/house please guess',
        'Andy, find 6 spots pack1/house',
        'Andy, build option 2 at 1 2 3',
        'Andy, build pack1/house gradingMaxCut=1',
        'Andy, find pack1/house mode=grading',
    ]) assert.equal(parse(input).kind, 'error', input);
    assert.equal(parse('ordinary chat about a cottage').kind, 'no-match');
});
}


// Migrated from site-feature-integration.spec.mjs; block scope preserves source fixture isolation.
{
const concat = (...parts) => Buffer.concat(parts);
const byte = (value) => Buffer.from([value & 0xff]);
const short = (value) => { const output = Buffer.alloc(2); output.writeInt16BE(value); return output; };
const int = (value) => { const output = Buffer.alloc(4); output.writeInt32BE(value); return output; };
const string = (value) => { const data = Buffer.from(value); const size = Buffer.alloc(2); size.writeUInt16BE(data.length); return concat(size, data); };
const tag = (type, name, payload) => concat(byte(type), string(name), payload);
const compound = (name, children) => tag(10, name, concat(...children, byte(0)));
const byteArray = (name, values) => tag(7, name, concat(int(values.length), Buffer.from(values)));

function twoCellSchematic() {
    return compound('', [tag(3, 'Version', int(2)), tag(3, 'DataVersion', int(1234)),
        tag(2, 'Width', short(2)), tag(2, 'Height', short(1)), tag(2, 'Length', short(1)),
        tag(3, 'PaletteMax', int(1)), compound('Palette', [tag(3, 'minecraft:stone', int(0))]),
        byteArray('BlockData', [0, 0])]);
}

class Vec3 {
    constructor(x, y, z) { Object.assign(this, { x, y, z }); }
    offset(x, y, z) { return new Vec3(this.x + x, this.y + y, this.z + z); }
}

function integrationFixture(root, { interruptAfterFirst = true, changeSupportAfterFirst = false } = {}) {
    const directory = path.join(root, 'pack', 'house');
    const definitions = Object.fromEntries(['air', 'stone'].map((name, stateId) => [name, {
        name, stateId, defaultState: stateId, states: [], schematicStates: [{ stateId, properties: {} }],
        diggable: true, boundingBox: name === 'air' ? 'empty' : 'block', hardness: 1,
        tags: name === 'stone' ? ['minecraft:natural_terrain'] : [],
    }]));
    const runtimeBlock = (name) => ({ ...definitions[name], properties: {}, getProperties: () => ({}),
        entity: null, blockEntity: null, nbt: null });
    const blocks = new Map();
    for (let z = -1; z <= 1; z++) for (let x = -1; x <= 2; x++) {
        for (let y = 60; y <= 63; y++) blocks.set(`${x},${y},${z}`, runtimeBlock('stone'));
    }
    const bot = new EventEmitter();
    let aimed;
    let placements = 0;
    Object.assign(bot, {
        version: '1.21.6', registry: { version: { dataVersion: 1234 }, blocksByName: definitions,
            blocksByStateId: Object.fromEntries(Object.values(definitions).map((definition) => [definition.stateId, definition])) },
        world: {}, game: { dimension: 'overworld', gameMode: 'survival' },
        _client: Object.assign(new EventEmitter(), { host: 'integration.test', port: 25565 }),
        entity: { position: new Vec3(-0.5, 64, 0.5) }, interrupt_code: false, health: 20,
        inventory: { findInventoryItem: (name) => ({ name }), items: () => [{ name: 'stone', count: 2 }] },
        modes: { behavior_log: '', isOn: () => false },
        blockAt(position) { return blocks.get(`${position.x},${position.y},${position.z}`) ?? runtimeBlock('air'); },
        equip: async () => {}, lookAt(position) { aimed = position; }, stopDigging() {}, chat() {},
        placeBlock() {
            const target = new Vec3(Math.floor(aimed.x), Math.floor(aimed.y), Math.floor(aimed.z));
            assert.notDeepEqual(
                [Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y), Math.floor(bot.entity.position.z)],
                [target.x, target.y, target.z], 'fixture bot must not occupy the placement target');
            placements++;
            blocks.set(`${target.x},${target.y},${target.z}`, runtimeBlock('stone'));
            if (placements === 1 && interruptAfterFirst) {
                bot.in_combat = true;
                bot.interrupt_code = true;
            }
            if (placements === 1 && changeSupportAfterFirst) blocks.set('2,64,0', runtimeBlock('stone'));
        },
    });
    const memory = createSchematicOperationMemory({ rootDir: root, warn: () => {} });
    const agent = Object.assign(Object.create(Agent.prototype), {
        name: 'Andy', bot, schematicOperationMemory: memory, shut_up: false,
        routeResponse() {},
        actions: { async runAction(_name, callback) {
            await callback();
            const message = bot.output;
            bot.output = '';
            return { message, interrupted: false, timedout: false };
        } },
    });
    return { agent, bot, blocks, memory, placements: () => placements, runtimeBlock };
}

async function prepareFixture(t, fixtureOptions) {
    const previousDirectory = process.env.SCHEMATICS_DIR;
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'site-feature-integration-'));
    process.env.SCHEMATICS_DIR = root;
    t.after(async () => {
        if (previousDirectory === undefined) delete process.env.SCHEMATICS_DIR;
        else process.env.SCHEMATICS_DIR = previousDirectory;
        await fs.rm(root, { recursive: true, force: true });
    });
    const fixture = integrationFixture(root, fixtureOptions);
    await fs.mkdir(path.join(root, 'pack', 'house'), { recursive: true });
    await fs.writeFile(path.join(root, 'pack', 'house', '1.21.6.schem'), twoCellSchematic());
    fixture.agent._schematicCommandSource = 'Builder';
    return fixture;
}

test('eligible interrupted builds retain player/source/site/progress ownership and resume only after fresh validation', async (t) => {
    const fixture = await prepareFixture(t);
    const command = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'delicate', x: 0, y: 64, z: 0 });
    assert.equal(command.error, undefined);

    const paused = await fixture.agent.runUserCommand('Builder', command);
    assert.match(paused, /paused after 1 confirmed cells/);
    assert.equal(fixture.placements(), 1);
    const remembered = (await fixture.memory.read()).record;
    assert.equal(remembered.owner, 'Builder');
    assert.deepEqual(remembered.origin, { x: 0, y: 64, z: 0 });
    assert.equal(remembered.dimension, 'overworld');
    assert.equal(remembered.contentFingerprint.length, 64);

    fixture.bot.interrupt_code = false;
    fixture.bot.in_combat = false;
    const completed = await fixture.agent.runUserCommand('Builder', command);
    assert.match(completed, /completed/);
    assert.equal(fixture.placements(), 2, 'only the unfinished cell is placed after the retained recovery is revalidated');
    assert.equal(fixture.blocks.get('0,64,0').name, 'stone');
    assert.equal(fixture.blocks.get('1,64,0').name, 'stone');
});

test('finder discovery does not replace an interrupted build; changed progress fails closed on continuation', async (t) => {
    const fixture = await prepareFixture(t);
    const build = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'delicate', x: 0, y: 64, z: 0 });
    const finder = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0 });
    assert.equal(build.error, undefined);
    assert.equal(finder.error, undefined);
    assert.match(await fixture.agent.runUserCommand('Builder', build), /paused after 1 confirmed cells/);
    assert.equal(fixture.placements(), 1);

    fixture.blocks.set('0,64,0', fixture.runtimeBlock('air'));
    fixture.bot.interrupt_code = false;
    fixture.bot.in_combat = false;
    assert.match(await fixture.agent.runUserCommand('Builder', finder), /Schematic sites|No complete safe site/);
    assert.equal(fixture.placements(), 1, 'finder remains read-only while a build recovery is owned');

    const refused = await fixture.agent.runUserCommand('Builder', build);
    assert.match(refused, /recovery|changed|fresh/i);
    assert.equal(fixture.placements(), 1, 'stale recovery cannot replay or replace completed progress');
    assert.equal(fixture.blocks.get('0,64,0').name, 'air');
});

test('grading command completes adjacent schematic placements using confirmed support', async (t) => {
    const fixture = await prepareFixture(t, { interruptAfterFirst: false });
    const command = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'grading', x: 0, y: 64, z: 0 });
    assert.equal(command.error, undefined);

    const completed = await fixture.agent.runUserCommand('Builder', command);
    assert.match(completed, /completed/);
    assert.equal(fixture.placements(), 2);
    assert.equal(fixture.blocks.get('0,64,0').name, 'stone');
    assert.equal(fixture.blocks.get('1,64,0').name, 'stone');
});

test('grading command rejects an external support change between adjacent placements', async (t) => {
    const fixture = await prepareFixture(t, { interruptAfterFirst: false, changeSupportAfterFirst: true });
    const command = buildCommand('!buildSchematic', { pack: 'pack', name: 'house', mode: 'grading', x: 0, y: 64, z: 0 });
    assert.equal(command.error, undefined);

    const failed = await fixture.agent.runUserCommand('Builder', command);
    assert.match(failed, /changed/i);
    assert.equal(fixture.placements(), 1);
    assert.equal(fixture.blocks.get('2,64,0').name, 'stone');
});

test('remembered-option preparation fails closed on world replacement and explicit cancellation', async (t) => {
    const fixture = await prepareFixture(t, { interruptAfterFirst: false });
    const finder = buildCommand('!findSchematicSite', { pack: 'pack', name: 'house', radius: 0, x: 0, y: 64, z: 0 });
    const rememberedBuild = buildCommand('!buildSchematic', { option: 1 });
    assert.equal(finder.error, undefined);
    assert.equal(rememberedBuild.error, undefined);

    const findOption = async () => {
        assert.match(await fixture.agent.runUserCommand('Builder', finder), /Schematic sites/);
    };
    const runPreparationRace = async (invalidate) => {
        let resolveSelection;
        const selectionReached = new Promise((resolve) => { resolveSelection = resolve; });
        const versionDescriptor = Object.getOwnPropertyDescriptor(fixture.bot, 'version');
        let versionReads = 0;
        Object.defineProperty(fixture.bot, 'version', { configurable: true, get() {
            versionReads++;
            if (versionReads === 2) resolveSelection();
            return versionDescriptor.value;
        } });
        const pendingBuild = fixture.agent.runUserCommand('Builder', rememberedBuild);
        await selectionReached;
        invalidate();
        Object.defineProperty(fixture.bot, 'version', versionDescriptor);
        return pendingBuild;
    };

    await findOption();
    const originalWorld = fixture.bot.world;
    const replaced = await runPreparationRace(() => { fixture.bot.world = {}; });
    assert.match(replaced, /remembered site (?:selection.*cancelled|changed)|No remembered site options are available; find sites again\./i);
    assert.equal(fixture.placements(), 0, 'world replacement during preparation prevents all placements');
    fixture.bot.world = originalWorld;

    await findOption();
    const cancelled = await runPreparationRace(() => cancelSchematicBuild(fixture.agent, 'explicit-stop'));
    assert.match(cancelled, /remembered site (?:selection.*cancelled|changed)|No remembered site options are available; find sites again\./i);
    assert.equal(fixture.placements(), 0, 'explicit cancellation during preparation prevents all placements');
});
}
