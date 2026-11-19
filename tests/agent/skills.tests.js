// Tests of basic bot abilities. Each gets an empty site and uses coordinates relative to its corner,
// where y=0 is the first layer of air above the ground.

import assert from 'node:assert/strict';
import * as skills from '../../src/agent/library/skills.js';
import * as world from '../../src/agent/library/world.js';
import { SITE_SIZE, sleep, waitFor } from './site.js';

/**
 * Interrupts a running skill the way the agent does, again every 300 ms like ActionManager.stop,
 * and checks that the skill returns well before the agent would kill itself for it (10 seconds).
 */
async function expectStopsWhenInterrupted(bot, running, within = 3000) {
    let finished = false;
    running.then(() => { finished = true; }, () => { finished = true; });
    const listeners_before = bot.listenerCount('collectBlock_finished');
    const start = Date.now();
    while (!finished && Date.now() - start < within) {
        bot.interrupt_code = true;
        bot.stopDigging();
        bot.collectBlock.cancelTask();
        bot.pathfinder.stop();
        await sleep(300);
    }
    assert.ok(finished, `still running ${within} ms after the interrupt. Output: ${bot.output}`);
    await sleep(100);
    assert.ok(bot.listenerCount('collectBlock_finished') <= listeners_before,
        `${bot.listenerCount('collectBlock_finished')} collectBlock_finished listeners left behind`);
}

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
        name: 'collectBlock stops when interrupted on the way to a block, in survival',
        run: async ({ bot, fill, teleport, gamemode }) => {
            await fill(14, 0, 14, 14, 0, 14, 'oak_log');
            await teleport(0, 0, 0);
            await gamemode('survival');
            const collecting = skills.collectBlock(bot, 'oak_log', 1);
            await waitFor(() => bot.pathfinder.isMoving(), 5000, 'the bot to start walking');
            await sleep(500);
            await expectStopsWhenInterrupted(bot, collecting);
        }
    },
    {
        name: 'collectBlock stops when interrupted while waiting to pick up a drop, in survival',
        run: async ({ bot, fill, teleport, gamemode, command }) => {
            await fill(5, 0, 5, 5, 0, 5, 'oak_log');
            await teleport(3, 0, 5);
            await gamemode('survival');
            // a drop that can't be picked up, like one stuck where the bot can't reach it, is waited on until it is gone
            const drop_spawned = new Promise(resolve => bot.once('itemDrop', resolve));
            const collecting = skills.collectBlock(bot, 'oak_log', 1);
            await drop_spawned;
            await command('/data merge entity @e[type=item,limit=1,sort=nearest] {PickupDelay:32767s}');
            await sleep(1000);
            await expectStopsWhenInterrupted(bot, collecting);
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
        name: 'the inventory still matches the server after crafting, in survival',
        run: async ({ bot, teleport, gamemode, give }) => {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('oak_log', 6);
            await give('cobblestone', 11);
            for (const [item, times] of [['oak_planks', 6], ['stick', 2], ['crafting_table', 1], ['wooden_pickaxe', 1], ['stone_pickaxe', 1], ['furnace', 1], ['oak_door', 1]]) {
                assert.equal(await skills.craftRecipe(bot, item, times), true, bot.output);
            }
            // a click with an impossible state id makes the server send the real inventory
            const believed = world.getInventoryCounts(bot);
            await bot._syncWindow(bot.inventory);
            assert.deepEqual(believed, world.getInventoryCounts(bot));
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
        // Paper teleports a player back when its hitbox overlaps a block by any amount, and a bot whose hitbox
        // is even 1e-8 smaller than the server's presses into every wall it walks against. Vanilla allows it.
        name: 'goToPosition jumps up steps and out of a hole without the server pulling it back, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            let pulled_back = 0;
            const count = () => pulled_back++;
            bot.on('forcedMove', count);
            try {
                await gamemode('survival');
                // two steps up along x
                await fill(6, 0, 5, 9, 0, 9, 'stone');
                await fill(8, 1, 5, 9, 1, 9, 'stone');
                await teleport(2, 0, 7);
                pulled_back = 0; // a teleport counts as a forced move too
                const top = at(9, 2, 7);
                assert.equal(await skills.goToPosition(bot, top.x, top.y, top.z, 0), true, bot.output);
                const pulled_on_steps = pulled_back;
                assert.ok(bot.entity.position.y >= top.y - 0.1, `stopped at y ${bot.entity.position.y.toFixed(2)}, below the top step`);
                // a hole one block deep and wide, in a layer of stone on the floor
                await fill(1, 0, 10, 5, 0, 13, 'stone');
                await fill(3, 0, 11, 3, 0, 11, 'air');
                await teleport(3, 0, 11);
                pulled_back = 0;
                assert.equal(await skills.moveAway(bot, 1), true, bot.output);
                assert.ok(bot.entity.position.y >= at(0, 1, 0).y - 0.1, `still in the hole at y ${bot.entity.position.y.toFixed(2)}`);
                assert.equal(pulled_on_steps + pulled_back, 0, `the server pulled the bot back ${pulled_on_steps} times on the steps and ${pulled_back} times getting out of the hole`);
            } finally {
                bot.off('forcedMove', count);
            }
        }
    },
    {
        name: 'goToPosition climbs out of a pit by digging, in survival',
        run: async ({ bot, at, fill, teleport, gamemode, give }) => {
            // a 3 deep hole, one block wide, in a block of stone
            await fill(4, 0, 4, 10, 3, 10, 'stone');
            await fill(7, 1, 7, 7, 3, 7, 'air');
            await teleport(7, 1, 7);
            await gamemode('survival');
            await give('stone_pickaxe');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition swims out of deep water, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // a pool with sheer sides, full to the brim, with the bot at the bottom and nothing to build with
            await fill(4, 0, 4, 10, 4, 10, 'stone');
            await fill(5, 1, 5, 9, 4, 9, 'water');
            await teleport(7, 1, 7);
            await gamemode('survival');
            const goal = at(4, 5, 4);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(bot.health > 10, `health dropped to ${bot.health}`);
        }
    },
    {
        name: 'goToPosition swims across a pool at a normal pace, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // two islands in a walled pool, with no way around and nothing to build with
            await fill(0, 0, 0, 14, 4, 14, 'stone');
            await fill(1, 1, 1, 13, 4, 13, 'air');
            await fill(1, 1, 1, 13, 2, 13, 'water');
            await fill(1, 1, 1, 3, 2, 13, 'stone');
            await fill(11, 1, 1, 13, 2, 13, 'stone');
            await teleport(2, 3, 7);
            await gamemode('survival');
            const goal = at(12, 3, 7);
            const start = Date.now();
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(Date.now() - start < 15000, `took ${((Date.now() - start) / 1000).toFixed(0)}s to swim 7 blocks`);
        }
    },
    {
        name: 'goToPosition swims across a pool overgrown with seagrass, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // seagrass is not a water block, and a pathfinder that takes it for air plans to walk along the bottom
            await fill(0, 0, 0, 14, 5, 14, 'stone');
            await fill(1, 1, 1, 13, 5, 13, 'air');
            await fill(1, 1, 1, 13, 3, 13, 'water');
            await fill(1, 1, 1, 13, 1, 13, 'seagrass');
            await fill(1, 1, 1, 3, 3, 13, 'stone');
            await fill(11, 1, 1, 13, 3, 13, 'stone');
            await fill(4, 2, 1, 10, 2, 13, 'tall_seagrass[half=lower]');
            await fill(4, 3, 1, 10, 3, 13, 'tall_seagrass[half=upper]');
            await teleport(2, 4, 7);
            await gamemode('survival');
            const goal = at(12, 4, 7);
            const start = Date.now();
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(Date.now() - start < 15000, `took ${((Date.now() - start) / 1000).toFixed(0)}s to swim 7 blocks`);
        }
    },
    {
        name: 'goToPosition dives to a goal at the bottom of a pool, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            await fill(4, 0, 4, 10, 4, 10, 'stone');
            await fill(5, 1, 5, 9, 4, 9, 'water');
            await teleport(4, 5, 4);
            await gamemode('survival');
            const goal = at(9, 1, 9);
            const start = Date.now();
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(bot.entity.position.y < at(0, 3, 0).y, `stayed up at y=${bot.entity.position.y}`);
            assert.ok(Date.now() - start < 20000, `took ${((Date.now() - start) / 1000).toFixed(0)}s to dive 4 blocks`);
            assert.ok(bot.health >= 18, `health dropped to ${bot.health}`);
        }
    },
    {
        name: 'goToPosition goes around stone it has no pickaxe for, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // a stone wall with a gap at the far end, digging straight through would be shorter
            await fill(7, 0, 0, 7, 2, 11, 'stone');
            await teleport(5, 0, 2);
            await gamemode('survival');
            const goal = at(9, 0, 2);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition gets down from the top of a tree, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            await fill(7, 0, 7, 7, 5, 7, 'oak_log');
            await fill(5, 4, 5, 9, 5, 9, 'oak_leaves[persistent=true]');
            await fill(7, 4, 7, 7, 5, 7, 'oak_log');
            await fill(6, 6, 6, 8, 6, 8, 'oak_leaves[persistent=true]');
            await teleport(7, 7, 7);
            await gamemode('survival');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(bot.health >= 14, `health dropped to ${bot.health}`);
        }
    },
    {
        name: 'goToPosition breaks out of a sealed room, in survival',
        run: async ({ bot, at, fill, teleport, gamemode, give }) => {
            await fill(5, 0, 5, 9, 3, 9, 'cobblestone hollow');
            await teleport(7, 1, 7);
            await gamemode('survival');
            await give('stone_pickaxe');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition gets out of a fenced pen with bare hands, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            await fill(5, 0, 5, 9, 0, 9, 'oak_fence');
            await fill(6, 0, 6, 8, 0, 8, 'air');
            await teleport(7, 0, 7);
            await gamemode('survival');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition gets out of a dirt pit with bare hands, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            await fill(4, 0, 4, 10, 3, 10, 'dirt');
            await fill(7, 1, 7, 7, 3, 7, 'air');
            await teleport(7, 1, 7);
            await gamemode('survival');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition follows a path that doubles back while it is still being worked out, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // the way out of this pit is a step up on one side and then a jump back across to the other.
            // with so little time to think per tick the search always takes several ticks, as it does for
            // far away goals, and the bot starts moving on the partial path in the meantime
            await fill(4, 0, 4, 10, 3, 10, 'dirt');
            await fill(7, 1, 7, 7, 3, 7, 'air');
            await fill(8, 2, 7, 8, 3, 7, 'air');
            await fill(6, 3, 7, 6, 3, 7, 'air');
            await teleport(7, 1, 7);
            await gamemode('survival');
            const tick_timeout = bot.pathfinder.tickTimeout;
            bot.pathfinder.tickTimeout = 1;
            try {
                const goal = at(1, 0, 1);
                assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            } finally {
                bot.pathfinder.tickTimeout = tick_timeout;
            }
        }
    },
    {
        name: 'goToPosition digs itself out when buried in gravel, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // a column of gravel comes down on the bot, as happens when mining under it
            await teleport(7, 0, 7);
            await gamemode('survival');
            await fill(7, 0, 7, 7, 4, 7, 'gravel');
            await sleep(500);
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
            assert.ok(bot.health > 6, `health dropped to ${bot.health}`);
        }
    },
    {
        name: 'goToPosition cuts its way out of cobwebs, in survival',
        run: async ({ bot, at, fill, teleport, gamemode, give }) => {
            await fill(5, 0, 5, 9, 1, 9, 'cobweb');
            await teleport(7, 0, 7);
            await gamemode('survival');
            await give('stone_sword');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'goToPosition climbs a ladder, in survival',
        run: async ({ bot, at, fill, teleport, gamemode }) => {
            // a tower of stone it has no tool for, with a ladder up one side
            await fill(7, 0, 7, 9, 4, 9, 'stone');
            await fill(6, 0, 8, 6, 4, 8, 'ladder[facing=west]');
            await teleport(3, 0, 8);
            await gamemode('survival');
            const goal = at(8, 5, 8);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 0), true, bot.output);
        }
    },
    {
        name: 'goToPosition gets out of a boat first, in survival',
        run: async ({ bot, at, command, teleport, gamemode }) => {
            await teleport(7, 0, 7);
            await gamemode('survival');
            await command(`/summon oak_boat ${at(7, 0, 7).x + 0.5} ${at(7, 0, 7).y} ${at(7, 0, 7).z + 0.5}`);
            await command('/ride @s mount @e[type=oak_boat,limit=1,sort=nearest]');
            await sleep(500);
            assert.ok(bot.vehicle, 'the bot did not get into the boat');
            const goal = at(1, 0, 1);
            assert.equal(await skills.goToPosition(bot, goal.x, goal.y, goal.z, 1), true, bot.output);
        }
    },
    {
        name: 'digDown refuses to dig a shaft while standing in water, in survival',
        run: async ({ bot, fill, teleport, gamemode, give, block }) => {
            await fill(4, 0, 4, 10, 2, 10, 'stone');
            await fill(5, 2, 5, 9, 2, 9, 'water');
            await teleport(7, 2, 7);
            await gamemode('survival');
            await give('stone_pickaxe');
            assert.equal(await skills.digDown(bot, 2), false);
            assert.match(bot.output, /standing in water/);
            assert.equal(block(7, 1, 7).name, 'stone');
        }
    },
    {
        name: 'digDown stops at the bottom and goToSurface climbs back out, in survival',
        run: async ({ bot, at, fill, teleport, gamemode, give }) => {
            await fill(4, 0, 4, 10, 5, 10, 'stone');
            await teleport(7, 6, 7);
            await gamemode('survival');
            await give('stone_pickaxe');
            assert.equal(await skills.digDown(bot, 4), true, bot.output);
            await sleep(1000);
            assert.ok(bot.entity.position.y <= at(7, 2, 7).y + 0.1, `only got down to y=${bot.entity.position.y}`);
            bot.output = '';
            assert.equal(await skills.goToSurface(bot), true, bot.output);
            assert.ok(bot.entity.position.y >= at(7, 6, 7).y - 0.1, `only got up to y=${bot.entity.position.y}, expected ${at(7, 6, 7).y}`);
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
    {
        name: 'goToPosition stops the bot when it gives up, in survival',
        run: async ({ bot, at, command, teleport, expectBlock, gamemode }) => {
            // the pathfinder walks the best path it found even when it can't get all the way,
            // which must not go on after the skill has reported failure
            const a = at(10, 0, 10);
            await command(`/fill ${a.x} ${a.y} ${a.z} ${a.x + 2} ${a.y + 3} ${a.z + 2} bedrock hollow`);
            await expectBlock(10, 0, 10, 'bedrock');
            await teleport(0, 0, 0);
            await gamemode('survival');
            assert.equal(await skills.goToPosition(bot, a.x + 1, a.y + 1, a.z + 1, 0), false, bot.output);
            assert.equal(bot.pathfinder.goal, null, 'the pathfinder still has a goal');
            await sleep(500);
            const stopped_at = bot.entity.position.clone();
            await sleep(1500);
            assert.ok(bot.entity.position.distanceTo(stopped_at) < 0.1, `kept walking, from ${stopped_at.floored()} to ${bot.entity.position.floored()}`);
        }
    },
];
