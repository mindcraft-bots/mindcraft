import { test } from 'node:test';
import assert from 'node:assert/strict';
import Vec3 from 'vec3';
import minecraftData from 'minecraft-data';
import { collectBlock } from '../../src/agent/library/skills.js';

const registry = minecraftData('1.20.4');

function createGravelWorldBot(dropSequence, useLeaveDrops = false) {
    // Place gravel blocks along +X at (1..dropSequence.length, 64, 0) on a solid stone floor at y=63
    const cells = new Map();
    for (let x = -4; x <= dropSequence.length + 4; x++) {
        for (let z = -4; z <= 4; z++) {
            cells.set(`${x},63,${z}`, 'stone');
        }
    }
    for (let i = 0; i < dropSequence.length; i++) {
        cells.set(`${i + 1},64,0`, 'gravel');
    }

    const inventoryCounts = new Map();
    const addInv = (name, count = 1) => {
        inventoryCounts.set(name, (inventoryCounts.get(name) || 0) + count);
    };

    let nextEntityId = 100;
    const entities = {};
    let minedGravelOrder = [];
    let dropIndex = 0;

    const makeBlock = (pos) => {
        const fx = Math.floor(pos.x);
        const fy = Math.floor(pos.y);
        const fz = Math.floor(pos.z);
        const key = `${fx},${fy},${fz}`;
        const name = cells.get(key) || 'air';
        const info = registry.blocksByName[name] || registry.blocksByName.air;
        return {
            name,
            type: info.id,
            metadata: 0,
            light: 15,
            skyLight: 15,
            boundingBox: name === 'air' ? 'empty' : 'block',
            shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
            diggable: name !== 'air',
            position: new Vec3(fx, fy, fz),
            canHarvest: () => true,
            getProperties: () => ({}),
        };
    };

    const bot = {
        username: 'FlintTester',
        output: '',
        interrupt_code: false,
        version: '1.20.4',
        registry,
        entities,
        heldItem: null,
        currentWindow: null,
        modes: { isOn: () => false },
        entity: {
            position: new Vec3(0.5, 64, 0.5),
            velocity: new Vec3(0, 0, 0),
            onGround: true,
            isInWater: false,
        },
        inventory: {
            get slots() { return this.items(); },
            items: () => {
                const list = [];
                for (const [name, count] of inventoryCounts.entries()) {
                    if (count > 0) {
                        const it = registry.itemsByName[name];
                        list.push({ name, type: it.id, count });
                    }
                }
                return list;
            },
            findInventoryItem: (name) => {
                const c = inventoryCounts.get(name) || 0;
                if (c <= 0) return null;
                const it = registry.itemsByName[name];
                return { name, type: it.id, count: c };
            },
        },
        tool: {
            equipForBlock: () => Promise.resolve(),
        },
        pathfinder: {
            stop: () => {},
            setMovements: () => {},
            goto: () => Promise.resolve(),
        },
        blockAt: (pos) => makeBlock(pos),
        findBlocks: ({ matching, maxDistance = 64, count = 24 }) => {
            const matcher = typeof matching === 'function'
                ? matching
                : (b) => b && [].concat(matching).includes(b.type);
            const hits = [];
            for (const [key, name] of cells.entries()) {
                if (name === 'air') continue;
                const [x, y, z] = key.split(',').map(Number);
                const pos = new Vec3(x, y, z);
                if (pos.distanceTo(bot.entity.position) > maxDistance) continue;
                const b = makeBlock(pos);
                if (matcher(b)) hits.push(pos);
            }
            hits.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
            return hits.slice(0, count);
        },
        nearestEntity: (pred) => {
            for (const e of Object.values(entities)) {
                if (e.isValid && pred(e)) return e;
            }
            return null;
        },
        collectBlock: {
            collecting: false,
            cancelTask: () => Promise.resolve(),
            collect: (target, opts = {}) => {
                if (Array.isArray(target)) {
                    for (const ent of target) {
                        if (!ent.isValid) continue;
                        ent.isValid = false;
                        delete entities[ent.id];
                        addInv(ent._dropName, 1);
                    }
                    return Promise.resolve();
                }
                if (target && target.name === 'item') {
                    if (target.isValid) {
                        target.isValid = false;
                        delete entities[target.id];
                        addInv(target._dropName, 1);
                    }
                    return Promise.resolve();
                }
                // Mining a block
                const key = `${target.position.x},${target.position.y},${target.position.z}`;
                cells.set(key, 'air');
                minedGravelOrder.push(key);
                const idx = dropIndex++;
                const droppedName = idx < dropSequence.length ? dropSequence[idx] : 'gravel';
                if (droppedName === null) {
                    // Simulated drop destroyed in lava/fire
                    return Promise.resolve();
                }
                if (useLeaveDrops && opts.leaveDrops) {
                    const id = nextEntityId++;
                    const ent = {
                        id,
                        name: 'item',
                        position: target.position.offset(0.5, 0.2, 0.5),
                        isValid: true,
                        _dropName: droppedName,
                        getDroppedItem: () => ({ name: droppedName }),
                    };
                    entities[id] = ent;
                    opts.leaveDrops.push(ent);
                } else {
                    addInv(droppedName, 1);
                }
                return Promise.resolve();
            },
        },
    };
    return { bot, inventoryCounts, minedGravelOrder };
}

test('collectBlock("flint", 2) breaks gravel until 2 flint are collected without counting gravel drops as flint or failures', async () => {
    // 7 gravel blocks drop 'gravel' before the 2nd 'flint' drops (> max_failures = 5!)
    const drops = ['gravel', 'gravel', 'gravel', 'flint', 'gravel', 'gravel', 'gravel', 'gravel', 'flint', 'gravel'];
    const { bot, inventoryCounts, minedGravelOrder } = createGravelWorldBot(drops, false);

    const ok = await collectBlock(bot, 'flint', 2);
    assert.equal(ok, true);
    assert.equal(inventoryCounts.get('flint'), 2);
    assert.equal(inventoryCounts.get('gravel'), 7);
    assert.equal(minedGravelOrder.length, 9);
    assert.match(bot.output, /Collected 2 flint\./);
    assert.doesNotMatch(bot.output, /lost what it dropped/);
    assert.equal(bot.reserved_blocks.has('flint'), true);
    assert.equal(bot.reserved_blocks.has('gravel'), true);
});

test('collectBlock("flint", 2) with leaveDrops does not count lying gravel drops toward requested flint count', async () => {
    const drops = ['gravel', 'gravel', 'flint', 'gravel', 'flint'];
    const { bot, inventoryCounts, minedGravelOrder } = createGravelWorldBot(drops, true);

    const ok = await collectBlock(bot, 'flint', 2);
    assert.equal(ok, true);
    assert.equal(inventoryCounts.get('flint'), 2);
    assert.equal(minedGravelOrder.length, 5);
    assert.match(bot.output, /Collected 2 flint\./);
});

test('collectBlock("flint", 1) still reports genuinely lost drops when neither gravel nor flint is recovered', async () => {
    const drops = [null, 'gravel', 'flint'];
    const { bot, inventoryCounts } = createGravelWorldBot(drops, false);

    const ok = await collectBlock(bot, 'flint', 1);
    assert.equal(ok, true);
    assert.equal(inventoryCounts.get('flint'), 1);
    assert.equal(inventoryCounts.get('gravel'), 1);
    assert.match(bot.output, /Collected 1 flint\. Mined 1 more but lost what they dropped\./);
});
