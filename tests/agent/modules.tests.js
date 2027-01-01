import assert from 'node:assert/strict';
import process from 'node:process';
import { constructSchematicInWorld } from '../../src/agent/building/schematic_builder.js';
import { farm } from '../../src/agent/modules/farm.js';
import { mine } from '../../src/agent/modules/mining.js';
import mineflayer from 'mineflayer';
import { once } from 'node:events';
import { recover } from '../../src/agent/modules/recovery.js';
import { installPull, setPearl, pearl } from '../../src/agent/modules/pearl.js';
import { trade } from '../../src/agent/modules/trade.js';
import { sleep, waitFor } from './site.js';

export const tests = [
    {
        name: 'modules farm harvests consecutive rows in alternating directions',
        async run({ bot, at, teleport, gamemode, fill, give, block }) {
            await teleport(2, 0, 3);
            await fill(4, -1, 3, 6, -1, 4, 'farmland[moisture=7]');
            await fill(4, 0, 3, 6, 0, 4, 'carrots[age=7]');
            await gamemode('survival');
            await give('carrot', 6);
            const order = [];
            const onDig = b => order.push([b.position.x - at(0,0,0).x, b.position.z - at(0,0,0).z]);
            bot.on('diggingCompleted', onDig);
            try {
                const result = await farm({ bot }, 'carrots', 6, 12);
                assert.match(result, /Harvested 6, replanted 6/);
                assert.deepEqual(order, [[4,3],[5,3],[6,3],[6,4],[5,4],[4,4]]);
                for (const [x,z] of order) assert.equal(block(x,0,z).name, 'carrots');
            } finally { bot.off('diggingCompleted', onDig); }
        },
    },
    {
        name: 'modules distant button and default pearl binding',
        async run({ bot, at, teleport, gamemode, fill, block }) {
            await teleport(2, 0, 3);
            await fill(10, 0, 3, 10, 0, 3, 'stone_button[face=floor]');
            await gamemode('survival');
            const agent = { name: 'skill_tester', bot };
            const p = at(10, 0, 3);
            assert.match(await setPearl(agent, 'button', p.x, p.y, p.z), /Registered/);
            assert.match(await pearl(agent, ''), /Triggered/);
            assert.equal(block(10, 0, 3).getProperties().powered, true);
        },
    },
    {
        name: 'modules creative cheat supplies two missing items and restores survival',
        async run({ bot, at, teleport, gamemode, give, count }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('emerald', 1);
            bot.modes.setOn('cheat', true);
            try {
                const blocks = [{ x: 0, y: 0, z: 0, block: 'bricks' }, { x: 0, y: 0, z: 1, block: 'stone' }];
                const result = await constructSchematicInWorld(bot, { blocks }, { origin: at(5, 0, 3) });
                assert.ok(result.built, bot.output);
                assert.equal(count('emerald'), 1);
                assert.equal(bot.game.gameMode, 'survival');
            } finally { bot.modes.setOn('cheat', false); }
        },
    },
    {
        name: 'modules recovery clears only one safe two-block exit',
        async run({ bot, fill, teleport, gamemode, block }) {
            await teleport(4, 0, 4);
            for (const [x,z] of [[3,4],[4,5],[4,3],[5,4]]) await fill(x, 0, z, x, 1, z, x === 5 ? 'dirt' : 'bricks');
            await gamemode('survival');
            const result = await recover({ bot });
            assert.match(result, /Cleared 2 blocks/);
            assert.equal(block(3, 0, 4).name, 'bricks');
            assert.equal(block(5, -1, 4).name, 'smooth_stone');
        },
    },
    ...(process.env.MINDCRAFT_MODULE_FIXTURE ? [{
        name: 'modules private pull walks around a wall to the approved switch',
        async run({ bot, fill, at, teleport, gamemode, block }) {
            await teleport(2, 0, 3);
            await fill(6, 0, 1, 6, 2, 5, 'bricks');
            await fill(11, 0, 3, 11, 0, 3, 'oak_trapdoor[open=true]');
            await gamemode('survival');
            const peer = mineflayer.createBot({ host: '127.0.0.1', port: bot._client.socket.remotePort,
                auth: 'offline', username: 'pulltester', version: bot.version });
            const agent = { bot, name: 'skill_tester', actions: { runAction: (label, run) => run() } };
            const before = bot.listeners('message');
            try {
                await once(peer, 'spawn', { signal: AbortSignal.timeout(20000) });
                await waitFor(() => bot.players.pulltester);
                const p = at(11, 0, 3);
                assert.match(await setPearl(agent, 'testmsg', p.x, p.y, p.z, 'pulltester'), /Registered/);
                installPull(agent);
                peer.chat('pull');
                await sleep(500);
                assert.equal(block(11, 0, 3).getProperties().open, true);
                peer.chat('/msg ' + bot.username + ' pull');
                await waitFor(() => block(11, 0, 3).getProperties().open === false, 19000, 'private pull');
                assert.ok(bot.entity.position.distanceTo(p) < 4.6);
            } finally {
                for (const fn of bot.listeners('message')) if (!before.includes(fn)) bot.off('message', fn);
                peer.quit();
            }
        },
    }] : []),
    {
        name: 'modules trade buys all 12 Mending books then the next librarian stock',
        async run({ bot, at, teleport, command, gamemode, give, count }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('emerald', 32);
            await give('book', 16);
            try {
                for (const [x,stock] of [[5,12],[11,2]]) {
                    const p = at(x, 0, 3);
                    await command('/summon villager ' + [p.x,p.y,p.z].join(' ') +
                        ' {NoAI:1b,Tags:["lib' + x + '"],VillagerData:{profession:"minecraft:librarian",level:2,type:"minecraft:plains"}}');
                    await command('/data merge entity @e[tag=lib' + x + ',limit=1] ' +
                        '{Offers:{Recipes:[{buy:{id:"emerald",count:2},buyB:{id:"book",count:1},sell:{id:"enchanted_book",components:{stored_enchantments:{mending:1}}},maxUses:' + stock + '}]}}');
                }
                await sleep(400);
                const result = await trade({ bot }, 'enchanted_book[mending=1]', 'all', 'emerald', 2, true);
                await sleep(300);
                assert.equal(count('enchanted_book'), 14, result);
                assert.equal(count('emerald'), 4);
                assert.equal(count('book'), 2);
            } finally { await command('/kill @e[type=villager,distance=..20]'); }
        },
    },
    {
        name: 'modules physical build places stairs facing east with bottom slabs from inventory',
        async run({ bot, at, teleport, gamemode, give, block }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('oak_stairs', 1);
            await give('oak_slab', 1);
            const blocks = [
                { x: 0, y: 0, z: 0, block: 'oak_stairs[facing=east,half=bottom]' },
                { x: 0, y: 0, z: 1, block: 'oak_slab[type=bottom]' },
            ];
            const result = await constructSchematicInWorld(bot, { blocks }, { origin: at(5, 0, 3) });
            assert.ok(result.built, bot.output);
            assert.equal(block(5, 0, 3).getProperties().facing, 'east');
            assert.equal(block(5, 0, 4).getProperties().type, 'bottom');
        },
    },
    {
        name: 'modules trade selects a book by enchantment and level and accounts for both payments',
        async run({ bot, at, teleport, command, gamemode, give, count }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('emerald', 2);
            await give('book', 1);
            const p = at(5, 0, 3);
            await command('/summon villager ' + [p.x, p.y, p.z].join(' ') +
                ' {NoAI:1b,VillagerData:{profession:"minecraft:librarian",level:2,type:"minecraft:plains"}}');
            try {
                await command('/data merge entity @e[type=villager,sort=nearest,limit=1] ' +
                    '{Offers:{Recipes:[{buy:{id:"emerald",count:2},buyB:{id:"book",count:1},sell:{id:"enchanted_book",components:{stored_enchantments:{mending:1}}},maxUses:1}]}}');
                await sleep(300);
                const result = await trade({ bot }, 'minecraft:enchanted_book[mending=1]', 1, 'emerald', 2, false);
                await sleep(300);
                assert.equal(count('enchanted_book'), 1, result);
                assert.equal(count('book'), 0);
                assert.equal(count('emerald'), 0);
            } finally {
                await command('/kill @e[type=villager,distance=..20]');
            }
        },
    },
    {
        name: 'modules physical build verifies a three-layer survival schematic and refuses a wrong state',
        async run({ bot, at, teleport, gamemode, give, block }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('oak_log', 3);
            const blocks = [0, 1, 2].map(y => ({ x: 0, y, z: 0, block: 'oak_log[axis=y]' }));
            const origin = at(5, 0, 3);
            const build = await constructSchematicInWorld(bot, { blocks }, { origin });
            assert.ok(build.built, bot.output);
            assert.equal(block(5, 2, 3).getProperties().axis, 'y');
            blocks[1].block = 'oak_log[axis=x]';
            assert.equal((await constructSchematicInWorld(bot, { blocks }, { origin })).built, false);
        },
    },
    {
        name: 'modules pearl chamber confirms a manual trapdoor change',
        async run({ bot, at, teleport, gamemode, fill, block }) {
            await teleport(3, 0, 3);
            await fill(5, 0, 3, 5, 0, 3, 'oak_trapdoor[open=true]');
            await gamemode('survival');
            const pos = at(5, 0, 3);
            const agent = { bot, name: 'skill_tester' };
            assert.match(await pearl(agent, 'test', pos.x, pos.y, pos.z), /Registered/);
            assert.match(await pearl(agent, 'test'), /Triggered/);
            assert.equal(block(5, 0, 3).getProperties().open, false);
        },
    },
    {
        name: 'modules farm collects and replants carrots without breaking seedlings',
        async run({ bot, teleport, gamemode, give, fill, block }) {
            await teleport(3, 0, 3);
            await fill(4, -1, 3, 6, -1, 3, 'farmland[moisture=7]');
            await fill(4, 0, 3, 5, 0, 3, 'carrots[age=7]');
            await fill(6, 0, 3, 6, 0, 3, 'carrots[age=3]');
            await gamemode('survival');
            await give('carrot', 2);
            const result = await farm({ bot }, 'carrots', 3, 12);
            assert.match(result, /Harvested 2, replanted 2/);
            assert.equal(block(4, 0, 3).name, 'carrots');
            assert.ok(block(6, 0, 3).getProperties().age >= 3);
        },
    },
    {
        name: 'modules mining collects diamond ore using a pickaxe',
        async run({ bot, teleport, gamemode, give, fill, count }) {
            await teleport(3, 0, 3);
            await fill(5, 0, 3, 5, 0, 3, 'diamond_ore');
            await gamemode('survival');
            await give('iron_pickaxe');
            await mine({ bot }, 'diamond', 1, 'nearby');
            assert.ok(count('diamond') >= 1, bot.output);
        },
    },
    {
        name: 'modules trade follows a path to the next villager when one sells out',
        async run({ bot, at, teleport, command, gamemode, give, count }) {
            await teleport(3, 0, 3);
            await gamemode('survival');
            await give('emerald', 2);
            const idle = at(4, 0, 4);
            await command('/summon villager ' + [idle.x, idle.y, idle.z].join(' ') +
                ' {NoAI:1b,VillagerData:{profession:"minecraft:nitwit",level:1,type:"minecraft:plains"}}');
            const listeners = bot._client.listenerCount('trade_list');
            for (const x of [5, 11]) {
                const p = at(x, 0, 3);
                await command('/summon villager ' + [p.x, p.y, p.z].join(' ') +
                    ' {NoAI:1b,VillagerData:{profession:"minecraft:farmer",level:2,type:"minecraft:plains"},Offers:{Recipes:[{buy:{id:"minecraft:emerald",count:1},sell:{id:"minecraft:bread",count:2},maxUses:1}]}}');
            }
            await sleep(300);
            const result = await trade({ bot }, 'minecraft:bread', 2, 'emerald', 1, true);
            await sleep(300);
            assert.equal(count('bread'), 4, result);
            assert.equal(count('emerald'), 0);
            assert.equal(bot.currentWindow, null);
            assert.equal(bot._client.listenerCount('trade_list'), listeners);
            await command('/kill @e[type=villager,distance=..20]');
        },
    },
];
