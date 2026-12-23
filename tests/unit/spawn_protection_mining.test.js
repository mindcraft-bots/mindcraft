import { test } from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import { breakBlockAt, collectBlock } from '../../src/agent/library/skills.js';

function makeMockBot({ blockName = 'oak_log', afterDigName = 'air', digError = null, collectError = null, inventoryGainOnDig = 1 } = {}) {
    const pos = new Vec3(0, 64, 0);
    let currentName = blockName;
    const logs = [];
    const inventoryCounts = {};

    const makeBlock = (name) => ({
        name,
        position: pos.clone(),
        boundingBox: name === 'air' ? 'empty' : 'block',
        metadata: 0,
        canHarvest: () => true,
        drops: [],
    });

    const bot = {
        output: '',
        username: 'TestBot',
        entity: {
            position: new Vec3(2, 64, 0),
            isInWater: false,
        },
        entities: {},
        oxygenLevel: 20,
        interrupt_code: false,
        game: { gameMode: 'survival' },
        heldItem: null,
        registry: {
            blocksByName: {
                [blockName]: { id: 17, name: blockName, drops: [17] },
            },
            items: {
                17: { id: 17, name: blockName },
            },
            itemsByName: {
                [blockName]: { id: 17, name: blockName },
            },
            itemsArray: [{ id: 17, name: blockName }],
        },
        modes: {
            isOn: () => false,
        },
        tool: {
            equipForBlock: async () => {},
        },
        pathfinder: {
            setMovements: () => {},
            stop: () => {},
            setGoal: () => {},
        },
        inventory: {
            items: () => Object.entries(inventoryCounts)
                .filter(([, count]) => count > 0)
                .map(([name, count]) => ({ name, count, type: 17 })),
            get slots() {
                return Object.entries(inventoryCounts)
                    .filter(([, count]) => count > 0)
                    .map(([name, count]) => ({ name, count, type: 17 }));
            },
            findInventoryItem: () => null,
        },
        blockAt: (p) => {
            if (p.x === pos.x && p.y === pos.y && p.z === pos.z) {
                return makeBlock(currentName);
            }
            if (p.x === pos.x && p.y === pos.y - 1 && p.z === pos.z) {
                return { name: 'dirt', position: p.clone(), boundingBox: 'block' };
            }
            return { name: 'air', position: p.clone(), boundingBox: 'empty' };
        },
        findBlocks: () => (currentName === blockName ? [pos.clone()] : []),
        nearestEntity: () => null,
        dig: async () => {
            if (digError) throw digError;
            currentName = afterDigName;
            if (inventoryGainOnDig > 0) {
                inventoryCounts[blockName] = (inventoryCounts[blockName] || 0) + inventoryGainOnDig;
            }
        },
        collectBlock: {
            collecting: false,
            landFirst: async () => {},
            cancelTask: async () => {},
            collect: async () => {
                if (collectError) throw collectError;
                currentName = afterDigName;
                if (inventoryGainOnDig > 0) {
                    inventoryCounts[blockName] = (inventoryCounts[blockName] || 0) + inventoryGainOnDig;
                }
            },
        },
        chat: (msg) => logs.push(msg),
    };

    // Capture skills.log() output which writes to bot.output.
    let outputVal = '';
    Object.defineProperty(bot, 'output', {
        get() { return outputVal; },
        set(val) {
            if (val && val.length > outputVal.length) {
                logs.push(val.slice(outputVal.length).trim());
            } else if (val) {
                logs.push(val.trim());
            }
            outputVal = val;
        },
    });

    return { bot, logs, pos };
}

test('breakBlockAt returns true when block becomes air after dig', async () => {
    const { bot, logs } = makeMockBot({ blockName: 'oak_log', afterDigName: 'air' });
    const ok = await breakBlockAt(bot, 0, 64, 0);
    assert.equal(ok, true);
    assert.ok(logs.some((m) => m.includes('Broke oak_log')));
});

test('breakBlockAt detects spawn-protected revert and returns false with actionable warning', async () => {
    const { bot, logs } = makeMockBot({ blockName: 'oak_log', afterDigName: 'oak_log', inventoryGainOnDig: 0 });
    const ok = await breakBlockAt(bot, 0, 64, 0);
    assert.equal(ok, false);
    const combined = logs.join('\n');
    assert.match(combined, /Could not break oak_log at \(0, 64, 0\)/);
    assert.match(combined, /reverted or blocked/i);
    assert.match(combined, /spawn protection/i);
    assert.ok(!combined.includes('Broke oak_log'), 'must not claim the block was broken');
});

test('breakBlockAt propagates normal errors thrown by bot.dig', async () => {
    const { bot } = makeMockBot({ digError: new Error('dig interrupted') });
    await assert.rejects(
        () => breakBlockAt(bot, 0, 64, 0),
        /dig interrupted/,
    );
});

test('collectBlock returns true when block breaks and inventory increases', async () => {
    const { bot, logs } = makeMockBot({ blockName: 'oak_log', afterDigName: 'air', inventoryGainOnDig: 1 });
    const ok = await collectBlock(bot, 'oak_log', 1);
    assert.equal(ok, true);
    assert.ok(logs.some((m) => m.includes('Collected 1 oak_log')));
});

test('collectBlock detects spawn-protected revert, logs warning, and returns false without spinning', async () => {
    const { bot, logs } = makeMockBot({ blockName: 'oak_log', afterDigName: 'oak_log', inventoryGainOnDig: 0 });
    let collectCalls = 0;
    const origCollect = bot.collectBlock.collect;
    bot.collectBlock.collect = async (...args) => {
        collectCalls++;
        return origCollect(...args);
    };

    const ok = await collectBlock(bot, 'oak_log', 3);
    assert.equal(ok, false);
    assert.equal(collectCalls, 1, 'should stop immediately instead of spinning on protected blocks');
    const combined = logs.join('\n');
    assert.match(combined, /Could not break oak_log at \(0, 64, 0\)/);
    assert.match(combined, /spawn protection/i);
    assert.ok(!combined.includes('Collected 0 oak_log'), 'must not emit misleading Collected 0 summary');
});

test('collectBlock handles thrown errors without misreporting spawn protection', async () => {
    const { bot, logs } = makeMockBot({
        blockName: 'oak_log',
        afterDigName: 'oak_log',
        inventoryGainOnDig: 0,
        collectError: new Error('NoPath: unreachable'),
    });
    const ok = await collectBlock(bot, 'oak_log', 1);
    assert.equal(ok, false);
    const combined = logs.join('\n');
    assert.match(combined, /Failed to collect oak_log/);
    assert.ok(!combined.includes('spawn protection'), 'path errors must not be labeled spawn protection');
});
