// Tests of basic bot abilities. Each gets an empty site and uses coordinates relative to its corner,
// where y=0 is the first layer of air above the ground.

import assert from 'node:assert/strict';
import * as skills from '../../src/agent/library/skills.js';
import * as world from '../../src/agent/library/world.js';
import { SITE_SIZE } from './harness.js';

export const tests = [
    {
        name: 'runCommand returns the error for a bad command',
        run: async ({ bot }) => {
            const reply = await skills.runCommand(bot, '/setblock here there nowhere stone');
            assert.notEqual(reply, '', 'expected an error message from the server');
        }
    },
    {
        name: 'runCommand changes the world',
        run: async ({ bot, at, expectBlock }) => {
            const pos = at(1, 0, 1);
            await skills.runCommand(bot, `setblock ${pos.x} ${pos.y} ${pos.z} gold_block`);
            await expectBlock(1, 0, 1, 'gold_block');
        }
    },
    {
        name: 'placeBlock with cheats places a block',
        run: async ({ bot, at, expectBlock }) => {
            bot.modes.setOn('cheat', true);
            const pos = at(2, 0, 2);
            assert.equal(await skills.placeBlock(bot, 'stone', pos.x, pos.y, pos.z), true);
            await expectBlock(2, 0, 2, 'stone');
        }
    },
    {
        name: 'placeBlock with cheats keeps a given block state',
        run: async ({ bot, at, expectBlock }) => {
            bot.modes.setOn('cheat', true);
            const pos = at(2, 0, 2);
            await skills.placeBlock(bot, 'oak_stairs[facing=north,half=top]', pos.x, pos.y, pos.z);
            const stairs = await expectBlock(2, 0, 2, 'oak_stairs');
            assert.equal(stairs.getProperties().facing, 'north');
            assert.equal(stairs.getProperties().half, 'top');
        }
    },
    {
        name: 'placeBlock with cheats places both halves of doors and beds',
        run: async ({ bot, at, expectBlock }) => {
            bot.modes.setOn('cheat', true);
            const door = at(1, 0, 4);
            await skills.placeBlock(bot, 'oak_door', door.x, door.y, door.z);
            await expectBlock(1, 0, 4, 'oak_door');
            const upper = await expectBlock(1, 1, 4, 'oak_door');
            assert.equal(upper.getProperties().half, 'upper');

            const bed = at(4, 0, 4);
            await skills.placeBlock(bot, 'red_bed[facing=east]', bed.x, bed.y, bed.z);
            await expectBlock(4, 0, 4, 'red_bed');
            const head = await expectBlock(5, 0, 4, 'red_bed');
            assert.equal(head.getProperties().part, 'head');
        }
    },
    {
        name: 'placeBlock by hand places a block within reach',
        run: async ({ bot, at, teleport, expectBlock }) => {
            await teleport(1, 0, 1);
            const pos = at(3, 0, 1);
            assert.equal(await skills.placeBlock(bot, 'oak_planks', pos.x, pos.y, pos.z), true, bot.output);
            await expectBlock(3, 0, 1, 'oak_planks');
        }
    },
    {
        name: 'placeBlock by hand walks to a block that is out of reach',
        run: async ({ bot, at, teleport, expectBlock }) => {
            await teleport(0, 0, 0);
            const far = SITE_SIZE - 1;
            const pos = at(far, 0, far);
            assert.equal(await skills.placeBlock(bot, 'oak_planks', pos.x, pos.y, pos.z), true, bot.output);
            await expectBlock(far, 0, far, 'oak_planks');
        }
    },
    {
        name: 'placeBlock by hand reaches a block overhead',
        run: async ({ bot, at, command, teleport, expectBlock }) => {
            const base = at(4, 0, 4);
            await command(`/fill ${base.x} ${base.y} ${base.z} ${base.x} ${base.y + 3} ${base.z} stone`);
            await expectBlock(4, 3, 4, 'stone');
            await teleport(2, 0, 4);
            assert.equal(await skills.placeBlock(bot, 'oak_planks', base.x, base.y + 4, base.z), true, bot.output);
            await expectBlock(4, 4, 4, 'oak_planks');
        }
    },
    {
        name: 'breakBlockAt by hand removes a block',
        run: async ({ bot, at, command, teleport, expectBlock }) => {
            const pos = at(3, 0, 3);
            await command(`/setblock ${pos.x} ${pos.y} ${pos.z} oak_planks`);
            await expectBlock(3, 0, 3, 'oak_planks');
            await teleport(1, 0, 3);
            assert.equal(await skills.breakBlockAt(bot, pos.x, pos.y, pos.z), true, bot.output);
            await expectBlock(3, 0, 3, 'air');
        }
    },
    {
        name: 'fillBlocks with cheats fills a box and reports a bad block type',
        run: async ({ bot, at, block, expectBlock }) => {
            bot.modes.setOn('cheat', true);
            const a = at(1, 0, 1);
            const b = at(3, 1, 3);
            assert.equal(await skills.fillBlocks(bot, 'glass', a.x, a.y, a.z, b.x, b.y, b.z), true, bot.output);
            await expectBlock(1, 0, 1, 'glass');
            await expectBlock(3, 1, 3, 'glass');
            assert.equal(block(4, 0, 1).name, 'air');
            assert.equal(await skills.fillBlocks(bot, 'not_a_block', a.x, a.y, a.z, b.x, b.y, b.z), false);
        }
    },
    {
        name: 'fillBlocks by hand fills a small box',
        run: async ({ bot, at, teleport, expectBlock }) => {
            await teleport(1, 0, 1);
            const a = at(3, 0, 1);
            const b = at(4, 0, 2);
            assert.equal(await skills.fillBlocks(bot, 'cobblestone', a.x, a.y, a.z, b.x, b.y, b.z), true, bot.output);
            for (const [x, z] of [[3, 1], [3, 2], [4, 1], [4, 2]])
                await expectBlock(x, 0, z, 'cobblestone');
        }
    },
    {
        name: 'scanRegion lists blocks and maps them with their states',
        run: async ({ bot, at, command, expectBlock }) => {
            const a = at(1, 0, 1);
            await command(`/setblock ${a.x} ${a.y} ${a.z} oak_stairs[facing=west]`);
            await command(`/setblock ${a.x + 1} ${a.y} ${a.z} stone`);
            await expectBlock(2, 0, 1, 'stone');
            const scan = world.scanRegion(bot, a.x, a.y, a.z, a.x + 2, a.y, a.z + 1);
            assert.match(scan, /- oak_stairs: 1/);
            assert.match(scan, /- stone: 1/);
            assert.match(scan, /A=oak_stairs\[facing=west,half=bottom\]|B=oak_stairs\[facing=west,half=bottom\]/);
            assert.match(scan, /\n[AB][AB]\.\n\.\.\./);
        }
    },
    {
        name: 'collectBlock in survival collects a stack of logs',
        run: async ({ bot, fill, teleport, gamemode, count }) => {
            await fill(5, 0, 5, 5, 3, 5, 'oak_log');
            await teleport(2, 0, 5);
            await gamemode('survival');
            assert.equal(await skills.collectBlock(bot, 'oak_log', 4), true, bot.output);
            assert.equal(count('oak_log'), 4, bot.output);
        }
    },
    {
        name: 'collectBlock in survival refuses a block it has no tool for',
        run: async ({ bot, fill, teleport, gamemode, block }) => {
            await fill(5, 0, 5, 5, 0, 5, 'iron_ore');
            await teleport(3, 0, 5);
            await gamemode('survival');
            assert.equal(await skills.collectBlock(bot, 'iron_ore', 1), false);
            assert.match(bot.output, /Don't have right tools/);
            assert.equal(block(5, 0, 5).name, 'iron_ore');
        }
    },
    {
        name: 'craftRecipe in survival crafts planks, then a table, then a pickaxe on it',
        run: async ({ bot, teleport, gamemode, give, count }) => {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('oak_log', 3);
            assert.equal(await skills.craftRecipe(bot, 'oak_planks', 3), true, bot.output);
            assert.equal(count('oak_planks'), 12);
            assert.equal(await skills.craftRecipe(bot, 'stick', 1), true, bot.output);
            assert.equal(await skills.craftRecipe(bot, 'crafting_table', 1), true, bot.output);
            assert.equal(await skills.craftRecipe(bot, 'wooden_pickaxe', 1), true, bot.output);
            assert.equal(count('wooden_pickaxe'), 1, bot.output);
        }
    },
    {
        name: 'goToPosition walks across the site',
        run: async ({ bot, at, teleport }) => {
            await teleport(0, 0, 0);
            const far = SITE_SIZE - 1;
            const goal = at(far, 0, far);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(bot.entity.position.distanceTo(goal) <= 2.5, `ended ${bot.entity.position.distanceTo(goal).toFixed(1)} blocks away`);
        }
    },
    {
        name: 'goToPosition gives up when the goal is walled off',
        run: async ({ bot, at, command, teleport, expectBlock }) => {
            // a sealed box that the bot can't break into
            const a = at(4, 0, 4);
            await command(`/fill ${a.x} ${a.y} ${a.z} ${a.x + 2} ${a.y + 3} ${a.z + 2} bedrock hollow`);
            await expectBlock(4, 0, 4, 'bedrock');
            await teleport(0, 0, 0);
            const start = Date.now();
            assert.equal(await skills.goToPosition(bot, a.x + 1, a.y + 1, a.z + 1, 0), false, bot.output);
            assert.ok(Date.now() - start < 60000, 'took more than a minute to give up');
        }
    },
];
