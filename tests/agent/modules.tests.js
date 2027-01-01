import assert from 'node:assert/strict';
import { constructSchematicInWorld } from '../../src/agent/building/schematic_builder.js';
import { farm } from '../../src/agent/modules/farm.js';
import { mine } from '../../src/agent/modules/mining.js';
import { pearl } from '../../src/agent/modules/pearl.js';
import { trade } from '../../src/agent/modules/trade.js';
import { sleep } from './site.js';

export const tests = [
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
