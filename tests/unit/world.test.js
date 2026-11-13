import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanRegion } from '../../src/agent/library/world.js';

// a bot whose world is described by a function from coordinates to a block name, state, or null for unloaded
function fakeBot(blockAt) {
    return {
        blockAt: (pos) => {
            const block = blockAt(pos.x, pos.y, pos.z);
            if (block === null) return null;
            const [name, properties] = typeof block === 'string' ? [block, {}] : block;
            return { name, getProperties: () => properties };
        }
    };
}

test('counts blocks and draws each layer from above', () => {
    // a 3x3 stone floor with a log in the middle of the layer above it
    const bot = fakeBot((x, y, z) => y === 0 ? 'stone' : (y === 1 && x === 1 && z === 1 ? ['oak_log', { axis: 'y' }] : 'air'));
    const scan = scanRegion(bot, 0, 0, 0, 2, 2, 2);
    assert.match(scan, /- stone: 9/);
    assert.match(scan, /- oak_log: 1/);
    assert.match(scan, /- air: 17/);
    assert.match(scan, /A=stone B=oak_log\[axis=y\]/);
    assert.match(scan, /y=0:\nAAA\nAAA\nAAA/);
    assert.match(scan, /y=1:\n\.\.\.\n\.B\.\n\.\.\./);
    assert.match(scan, /y=2: all air/);
});

test('rows run north to south and columns west to east, whichever corners are given', () => {
    const bot = fakeBot((x, y, z) => x === 10 && z === 20 ? 'gold_block' : 'air');
    const scan = scanRegion(bot, 11, 5, 21, 10, 5, 20);
    assert.match(scan, /Blocks from \(10, 5, 20\) to \(11, 5, 21\)/);
    assert.match(scan, /y=5:\nA\.\n\.\./);
});

test('separates blocks that only differ by how they face', () => {
    const bot = fakeBot((x) => ['oak_stairs', { facing: x === 0 ? 'north' : 'south', half: 'bottom', waterlogged: false }]);
    const scan = scanRegion(bot, 0, 0, 0, 1, 0, 0);
    assert.match(scan, /- oak_stairs: 2/);
    assert.match(scan, /oak_stairs\[facing=north,half=bottom\]/);
    assert.match(scan, /oak_stairs\[facing=south,half=bottom\]/);
    assert.match(scan, /y=0:\nAB/);
});

test('repeated layers are not drawn twice', () => {
    const bot = fakeBot(() => 'stone');
    const scan = scanRegion(bot, 0, 0, 0, 1, 2, 1);
    assert.match(scan, /y=1: same as y=0/);
    assert.match(scan, /y=2: same as y=0/);
});

test('marks blocks that are too far away to read', () => {
    const bot = fakeBot((x) => x === 0 ? 'stone' : null);
    const scan = scanRegion(bot, 0, 0, 0, 1, 0, 0);
    assert.match(scan, /unloaded \(too far away to read\): 1/);
    assert.match(scan, /y=0:\nA\?/);
});

test('large regions get counts but no map, and huge ones are refused', () => {
    const bot = fakeBot(() => 'stone');
    const large = scanRegion(bot, 0, 0, 0, 31, 31, 31);
    assert.match(large, /- stone: 32768/);
    assert.match(large, /No map, the region is too large/);
    assert.match(scanRegion(bot, 0, 0, 0, 99, 99, 99), /too large to scan/);
});
