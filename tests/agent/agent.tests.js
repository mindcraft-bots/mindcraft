// Tests of a whole agent process driven by the mock model. Each test may give rules for what the model says,
// which only apply to that test. The agent starts each test at site position (2, 0, 2) with an empty inventory
// and an empty chat history. Coordinates are relative to the corner of the test site, as in the skill tests.

import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { sleep, waitFor } from './site.js';
import { commandBlock } from '../../src/agent/commands/index.js';

const code = (source) => '```\n' + source + '\n```';
// what the model writes to use a command
const use = (name, params) => commandBlock(name, params);
const xyz = (pos) => `${pos.x}, ${pos.y}, ${pos.z}`;

export const tests = [
    {
        name: 'runs a direct command without the model',
        run: async ({ agent }) => {
            agent.command('!stats');
            const stats = await agent.expectOutput(/STATS/);
            assert.match(stats, /Gamemode: creative/);
        }
    },
    {
        name: 'says what the model answers',
        rules: () => [{ match: 'ping', respond: 'pong from the mock' }],
        run: async ({ agent }) => {
            agent.say('ping');
            await agent.expectOutput(/pong from the mock/);
        }
    },
    {
        name: 'runs a command for the model and gives it the result',
        rules: () => [
            { match: 'what are you carrying', respond: 'Let me look.\n' + use('inventory') },
            { match: 'INVENTORY', respond: 'I looked at my inventory.' },
        ],
        run: async ({ agent }) => {
            agent.say('what are you carrying?');
            await agent.expectOutput(/I looked at my inventory/);
        }
    },
    {
        name: 'shows the command it used in chat, after what it said',
        rules: () => [
            { match: 'how far can you see', respond: 'Let me check.\n' + use('setMode', { mode_name: 'hunting', on: false }) },
        ],
        run: async ({ agent }) => {
            agent.say('how far can you see?');
            const said = await agent.expectOutput(/Let me check/);
            assert.equal(said, 'Let me check. *setMode mode_name="hunting" on=false*');
        }
    },
    {
        name: 'does not run a command that the model only mentions',
        rules: () => [
            { match: 'what can you do', respond: 'I could use !stats, or stats("all"), to see how I am doing.' },
            { match: 'STATS', respond: 'I ran the stats command.' },
        ],
        run: async ({ agent }) => {
            agent.say('what can you do?');
            await agent.expectOutput(/I could use !stats/);
            await sleep(2000);
            assert.ok(!agent.outputs.some(output => /I ran the stats command/.test(output)), 'it ran a command it only mentioned');
        }
    },
    {
        name: 'tells the model when a command does not exist',
        rules: () => [
            { match: 'do a flip', respond: 'Sure!\n' + use('doAFlip') },
            { match: 'doAFlip is not a command', respond: 'I can not do that.' },
        ],
        run: async ({ agent }) => {
            agent.say('do a flip');
            await agent.expectOutput(/I can not do that/);
        }
    },
    {
        name: 'tells the model when a command has bad arguments',
        rules: () => [
            { match: 'come over', respond: use('blockAt', { x: 1, y: 2 }) },
            { match: "missing param 'z'", respond: 'I got the arguments wrong.' },
        ],
        run: async ({ agent }) => {
            agent.say('come over');
            await agent.expectOutput(/I got the arguments wrong/);
        }
    },
    {
        name: 'tells the model when its command block is not valid JSON',
        rules: () => [
            { match: 'jump around', respond: 'Okay!\n```command\n{"name": "moveAway", "params": {"distance": 3,}}\n```' },
            { match: 'not valid JSON', respond: 'My command was broken.' },
        ],
        run: async ({ agent }) => {
            agent.say('jump around');
            await agent.expectOutput(/My command was broken/);
        }
    },
    {
        name: 'does not take the output of another player\'s command for chat',
        rules: () => [{ match: 'Set the weather', respond: 'Thanks for telling me about the weather.' }],
        run: async ({ agent, command, readLog }) => {
            // operators are shown each other's command output as "[skill_tester: Set the weather to clear]"
            await command('/weather clear');
            await sleep(1500);
            assert.ok(!/received message from skill_tester/.test(readLog()), 'the agent treated command output as a chat message');
            assert.equal(agent.outputs.length, 0);
        }
    },
    {
        name: 'fills blocks by hand with the fillBlocks command',
        run: async ({ agent, at, expectBlock }) => {
            agent.command(`!fillBlocks("oak_planks", ${xyz(at(4, 0, 2))}, ${xyz(at(5, 0, 3))})`);
            await agent.expectOutput(/Filled 4 of 4 blocks/);
            for (const [x, z] of [[4, 2], [4, 3], [5, 2], [5, 3]])
                await expectBlock(x, 0, z, 'oak_planks');
        }
    },
    {
        name: 'scans a region with the scanBlocks command',
        run: async ({ agent, at, fill }) => {
            await fill(4, 0, 2, 4, 1, 2, 'gold_block');
            agent.command(`!scanBlocks(${xyz(at(3, 0, 2))}, ${xyz(at(5, 1, 2))})`);
            const scan = await agent.expectOutput(/gold_block: 2/);
            assert.match(scan, /\.A\./);
        }
    },
    {
        name: 'writes and runs code for newAction',
        rules: ({ at }) => [
            { match: 'build a pillar', respond: 'On it.\n' + use('newAction', { prompt: 'Build a 3 high cobblestone pillar.' }) },
            { match: 'Code generation started', respond: code(`for (let i = 0; i < 3; i++) {\n    await skills.placeBlock(bot, 'cobblestone', ${at(5, 0, 2).x}, ${at(5, 0, 2).y} + i, ${at(5, 0, 2).z});\n}`) },
            { match: 'Agent wrote this code', respond: 'The pillar is up.' },
        ],
        run: async ({ agent, expectBlock }) => {
            agent.say('build a pillar');
            await agent.expectOutput(/The pillar is up/, 30000);
            for (let y = 0; y < 3; y++) await expectBlock(5, y, 2, 'cobblestone');
        }
    },
    {
        name: 'gives code output back to the model, with if/else working as written',
        rules: () => [
            { match: 'count things', respond: use('newAction', { prompt: 'Count.' }) },
            { match: 'Code generation started', respond: code(`let ok = 0;\nconst bad = [];\nfor (const n of [1, 2, 3]) {\n    if (n > 0) ok++;\n    else bad.push(n);\n}\nawait skills.wait(bot, 10);\nlog(bot, ok + ' ok, ' + bad.length + ' bad');`) },
            { match: '3 ok, 0 bad', respond: 'Counted correctly.' },
            { match: 'ok, \\d bad', respond: 'The count came out wrong.' },
        ],
        run: async ({ agent }) => {
            agent.say('count things');
            await agent.expectOutput(/Counted correctly/, 30000);
        }
    },
    {
        name: 'asks for new code when the code has a syntax error',
        rules: ({ at }) => [
            { match: 'place some gold', respond: use('newAction', { prompt: 'Place a gold block.' }) },
            { match: 'Code generation started', respond: code('let where = ;') },
            { match: 'Code lint error', respond: code(`await skills.placeBlock(bot, 'gold_block', ${xyz(at(5, 0, 2))});`) },
            { match: 'Agent wrote this code', respond: 'Placed the gold.' },
        ],
        run: async ({ agent, expectBlock }) => {
            agent.say('place some gold');
            await agent.expectOutput(/Placed the gold/, 30000);
            await expectBlock(5, 0, 2, 'gold_block');
        }
    },
    {
        name: 'asks for new code when the response was cut off',
        rules: ({ at }) => [
            { match: 'place some iron', respond: use('newAction', { prompt: 'Place an iron block.' }) },
            { match: 'Code generation started', respond: '```\nawait skills.placeBlock(bot, ' },
            { match: 'never closed', respond: code(`await skills.placeBlock(bot, 'iron_block', ${xyz(at(5, 0, 2))});`) },
            { match: 'Agent wrote this code', respond: 'Placed the iron.' },
        ],
        run: async ({ agent, expectBlock }) => {
            agent.say('place some iron');
            await agent.expectOutput(/Placed the iron/, 30000);
            await expectBlock(5, 0, 2, 'iron_block');
        }
    },
    {
        name: 'asks for new code when the code throws, and shows the error',
        rules: ({ at }) => [
            { match: 'place some coal', respond: use('newAction', { prompt: 'Place a coal block.' }) },
            { match: 'Code generation started', respond: code('await skills.wait(bot, 10);\nthrow new Error("the first try always fails");') },
            { match: 'THREW ERROR: Error: the first try always fails', respond: code(`await skills.placeBlock(bot, 'coal_block', ${xyz(at(5, 0, 2))});`) },
            { match: 'Agent wrote this code', respond: 'Placed the coal.' },
        ],
        run: async ({ agent, expectBlock }) => {
            agent.say('place some coal');
            await agent.expectOutput(/Placed the coal/, 30000);
            await expectBlock(5, 0, 2, 'coal_block');
        }
    },
    {
        name: 'rejects code that calls a skill that does not exist',
        rules: () => [
            { match: 'teleport home', respond: use('newAction', { prompt: 'Teleport home.' }) },
            { match: 'Code generation started', respond: code('await skills.teleportHome(bot);') },
            { match: 'These functions do not exist:\\s*skills.teleportHome', respond: code("await skills.wait(bot, 10);\nlog(bot, 'There is no such skill.');") },
            { match: 'There is no such skill', respond: 'I can not teleport.' },
        ],
        run: async ({ agent }) => {
            agent.say('teleport home');
            await agent.expectOutput(/I can not teleport/, 30000);
        }
    },
    {
        name: 'stops code that would never end, and keeps running',
        rules: () => [
            { match: 'wait forever', respond: use('newAction', { prompt: 'Wait forever.' }) },
            { match: 'Code generation started', respond: code('while (true) {\n    await skills.wait(bot, 200);\n}') },
        ],
        run: async ({ agent, readLog }) => {
            agent.say('wait forever');
            await agent.untilAction('action:newAction');
            agent.command('!stop');
            await agent.expectOutput(/Agent stopped/, 15000);
            await agent.untilIdle();
            agent.outputs.length = 0;
            agent.command('!stats');
            await agent.expectOutput(/STATS/);
            assert.ok(!/Restarting agent|exited with code/.test(readLog()), 'the agent process restarted');
        }
    },
    {
        name: 'saves the conversation so it survives a restart',
        rules: () => [{ match: 'remember the word', respond: 'I will remember marmalade.' }],
        run: async ({ agent }) => {
            agent.say('remember the word marmalade');
            await agent.expectOutput(/I will remember marmalade/);
            await sleep(500);
            const saved = JSON.parse(readFileSync(`./bots/${agent.name}/memory.json`, 'utf8'));
            const turns = saved.turns.map(turn => turn.content).join('\n');
            assert.match(turns, /remember the word marmalade/);
            assert.match(turns, /I will remember marmalade/);
        }
    },
    {
        name: 'collects blocks and crafts in survival',
        gamemode: 'survival',
        run: async ({ agent, fill }) => {
            await fill(5, 0, 2, 5, 1, 2, 'oak_log');
            agent.command('!collectBlocks("oak_log", 2)');
            // the second log can get mined on the way to the first, so check what it reports gaining
            await agent.expectOutput(/Collected \d oak_log\. Gained 2 oak_log/, 40000);
            agent.outputs.length = 0;
            agent.command('!craftRecipe("oak_planks", 2)');
            await agent.expectOutput(/crafted/i, 20000);
            await agent.untilIdle();
            assert.equal(agent.inventory.oak_planks, 8);
        }
    },
    {
        name: 'smelts without restarting, and can craft with what it smelted',
        gamemode: 'survival',
        run: async ({ agent, command, readLog }) => {
            await command(`/give ${agent.name} furnace 1`);
            await command(`/give ${agent.name} raw_iron 2`);
            await command(`/give ${agent.name} coal 1`);
            agent.command('!smeltItem("raw_iron", 2)');
            await agent.expectOutput(/Successfully smelted raw_iron, got 2 iron_ingot/, 60000);
            agent.outputs.length = 0;
            agent.command('!craftRecipe("shears", 1)');
            await agent.expectOutput(/Successfully crafted shears/, 20000);
            assert.ok(!/Restarting agent|exited with code/.test(readLog()), 'the agent process restarted');
        }
    },
    {
        name: 'smelts in the furnace it is given, not the nearest',
        gamemode: 'survival',
        run: async ({ agent, command, at }) => {
            const near = at(4, 0, 2), far = at(11, 0, 11);
            try {
                await command(`/setblock ${near.x} ${near.y} ${near.z} furnace`);
                await command(`/setblock ${far.x} ${far.y} ${far.z} furnace`);
                await command(`/give ${agent.name} raw_iron 1`);
                await command(`/give ${agent.name} coal 1`);
                agent.command(`!smeltItem("raw_iron", 1, "${far.x}, ${far.y}, ${far.z}")`);
                await agent.expectOutput(/Successfully smelted raw_iron, got 1 iron_ingot/, 60000);
                const p = agent.state.gameplay.position;
                const to = (block) => Math.hypot(p.x - block.x - 0.5, p.y - block.y, p.z - block.z - 0.5);
                assert.ok(to(far) < 5 && to(near) > 5, `it is ${to(far).toFixed(1)} from the furnace it was given and ${to(near).toFixed(1)} from the nearest`);
            } finally {
                await command(`/setblock ${near.x} ${near.y} ${near.z} air`);
                await command(`/setblock ${far.x} ${far.y} ${far.z} air`);
            }
        }
    },
    {
        name: 'places a block from its inventory in survival',
        gamemode: 'survival',
        run: async ({ agent, command, at, expectBlock }) => {
            await command(`/give ${agent.name} cobblestone 4`);
            agent.command(`!fillBlocks("cobblestone", ${xyz(at(4, 0, 2))}, ${xyz(at(4, 0, 3))})`);
            await agent.expectOutput(/Filled 2 of 2 blocks/);
            await expectBlock(4, 0, 3, 'cobblestone');
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 2);
        }
    },
    {
        name: 'puts several items in a chest with one command, and takes some back',
        gamemode: 'survival',
        rules: () => [
            { match: 'store your things', respond: 'Storing them.\n' + use('putInChest', { items: { cobblestone: 10, coal: 3 } }) },
            { match: /put 10 cobblestone in the chest[\s\S]*put 3 coal in the chest/, respond: 'Both are stored.' },
        ],
        run: async ({ agent, command, fill }) => {
            await fill(4, 0, 2, 4, 0, 2, 'chest');
            await command(`/give ${agent.name} cobblestone 12`);
            await command(`/give ${agent.name} coal 3`);
            agent.say('store your things');
            const said = await agent.expectOutput(/Storing them/);
            assert.equal(said, 'Storing them. *putInChest items=10 cobblestone, 3 coal*');
            await agent.expectOutput(/Both are stored/, 30000);
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 2);
            assert.equal(agent.inventory.coal, undefined);
            agent.outputs.length = 0;
            // the old syntax, as a player types it: pairs of item and count
            agent.command('!takeFromChest("coal", 2, "cobblestone", 4)');
            await agent.expectOutput(/took 2 coal from the chest[\s\S]*took 4 cobblestone from the chest/, 30000);
            await agent.untilIdle();
            assert.equal(agent.inventory.cobblestone, 6);
            assert.equal(agent.inventory.coal, 2);
        }
    },
    {
        name: 'fights a zombie when it is healthy',
        gamemode: 'survival',
        modes: ['aggression'],
        run: async ({ agent, command, at, fill }) => {
            await command(`/give ${agent.name} stone_sword`);
            // a roof, so the zombie does not burn in daylight before the agent notices it
            await fill(6, 3, 2, 6, 3, 2, 'stone');
            await command(`/summon zombie ${at(6, 0, 2).x + 0.5} ${at(6, 0, 2).y} ${at(6, 0, 2).z + 0.5} {NoAI:1b}`);
            await agent.expectOutput(/Fighting zombie/, 15000);
        }
    },
    {
        name: 'gets away from a zombie when it is badly hurt',
        gamemode: 'survival',
        modes: ['self_preservation', 'self_defense', 'aggression'],
        run: async ({ agent, command, at, fill }) => {
            // in three blows, none of which is most of what it has left: that is another reaction ("I'm dying!").
            // A second blow within half a second of the first does nothing, and health must not come back between
            await command('/gamerule natural_health_regeneration false');
            try {
                for (const blow of [6, 5, 4]) {
                    await command(`/damage ${agent.name} ${blow}`);
                    await sleep(1100);
                }
                await fill(6, 3, 2, 6, 3, 2, 'stone');
                await command(`/summon zombie ${at(6, 0, 2).x + 0.5} ${at(6, 0, 2).y} ${at(6, 0, 2).z + 0.5} {NoAI:1b}`);
                await agent.expectOutput(/Too hurt to fight/, 15000);
                assert.ok(!agent.outputs.some(output => /Fighting zombie/.test(output)), 'it fought anyway');
            } finally {
                await command('/gamerule natural_health_regeneration true');
            }
        }
    },
    {
        name: 'with aggression off, does not go to a zombie and hits one that is in reach',
        gamemode: 'survival',
        modes: ['self_preservation', 'self_defense'],
        run: async ({ agent, command, at, fill, bot }) => {
            await command(`/give ${agent.name} stone_sword`);
            await fill(1, 3, 1, 7, 3, 3, 'stone');
            const far = at(6, 0, 2), near = at(3, 0, 2);
            try {
                await command(`/summon zombie ${far.x + 0.5} ${far.y} ${far.z + 0.5} {NoAI:1b,Tags:["test_zombie"]}`);
                await sleep(5000);
                assert.ok(!agent.outputs.some(output => /Fighting zombie/.test(output)), 'it went to fight with aggression off');
                await command(`/summon zombie ${near.x + 0.5} ${near.y} ${near.z + 0.5} {NoAI:1b,Tags:["test_zombie","test_near"]}`);
                await sleep(6000);
                assert.ok(!agent.outputs.some(output => /Fighting zombie/.test(output)), 'it went to fight with aggression off');
                const seen = Object.values(bot.entities).find(entity => entity.name === 'zombie' && entity.position.distanceTo(near) < 1.5);
                assert.ok(!seen || seen.metadata[9] < 20, `the zombie in reach was not hit, its health is ${seen?.metadata[9]}`);
            } finally {
                await command('/kill @e[tag=test_zombie]');
            }
        }
    },
    {
        name: 'raises its shield to a skeleton that shoots at it',
        gamemode: 'survival',
        modes: ['self_defense'],
        run: async ({ agent, command, at, fill, bot }) => {
            await command(`/item replace entity ${agent.name} weapon.offhand with shield`);
            await fill(1, 3, 1, 12, 3, 3, 'stone');
            const spot = at(10, 0, 2);
            try {
                // it stands where it is and shoots: Silent, and no way to walk
                await command(`/summon skeleton ${spot.x + 0.5} ${spot.y} ${spot.z + 0.5} {Tags:["test_skeleton"],equipment:{mainhand:{id:"minecraft:bow"}},attributes:[{id:"minecraft:movement_speed",base:0}]}`);
                // the tester sees the agent's hand in use (the shield up) while the skeleton draws, several times over
                let raised = 0;
                for (let i = 0; i < 100; i++) {
                    await sleep(100);
                    const seen = bot.players[agent.name]?.entity;
                    if (seen && ((seen.metadata?.[8] ?? 0) & 1)) raised++;
                }
                assert.ok(raised > 10, `the shield was up for ${raised} of 100 looks`);
                assert.ok((bot.players[agent.name]?.entity?.metadata?.[9] ?? 20) >= 17, `it was hurt behind its shield: health ${bot.players[agent.name]?.entity?.metadata?.[9]}`);
            } finally {
                await command('/kill @e[tag=test_skeleton]');
                await command('/kill @e[type=arrow,distance=..40]');
            }
        }
    },
    {
        name: 'eats to heal after its shield was up for an archer that is gone',
        gamemode: 'survival',
        modes: ['self_defense'],
        run: async ({ agent, command, at, fill, bot }) => {
            await command(`/item replace entity ${agent.name} weapon.offhand with shield`);
            await command(`/give ${agent.name} bread 8`);
            await fill(1, 3, 1, 12, 3, 3, 'stone');
            const spot = at(10, 0, 2);
            try {
                await command(`/summon skeleton ${spot.x + 0.5} ${spot.y} ${spot.z + 0.5} {Tags:["test_skeleton"],equipment:{mainhand:{id:"minecraft:bow"}},attributes:[{id:"minecraft:movement_speed",base:0}]}`);
                await waitFor(() => ((bot.players[agent.name]?.entity?.metadata?.[8] ?? 0) & 1), 15000, 'the shield to go up');
            } finally {
                await command('/kill @e[tag=test_skeleton]');
                await command('/kill @e[type=arrow,distance=..40]');
            }
            // on only now: with the archer there it would have run from it
            await sleep(1500);
            agent.command('!setMode("self_preservation", true)');
            // hungry enough that health does not come back by itself, then hurt
            await command(`/effect give ${agent.name} hunger 5 200 true`); // through the 20 of saturation it starts with, and five more
            await sleep(5500);
            await command(`/damage ${agent.name} 9`); // under what it eats at, and not a blow to run from
            await agent.expectOutput(/Eating to heal/, 15000);
            // the meal is eaten: the server ignores a meal while it still has the shield up
            await waitFor(() => agent.inventory.bread < 8, 12000, 'the agent to eat its bread');
        }
    },
    {
        name: 'with aggression off, leaves a magma cube alone and only swipes at one in reach',
        gamemode: 'survival',
        modes: ['self_defense'],
        run: async ({ agent, command, at, bot }) => {
            // bare hands: a swipe does one point, and the cube outlasts the test
            const spot = at(4, 0, 2);
            try {
                await command(`/summon magma_cube ${spot.x + 0.5} ${spot.y} ${spot.z + 0.5} {NoAI:1b,Size:3,Tags:["test_cube"]}`);
                await sleep(5000);
                assert.ok(!agent.outputs.some(output => /magma/.test(output)), 'it took on a magma cube that had not hurt it');
                // the swipes land all the same: the cube has lost health
                const seen = Object.values(bot.entities).find(entity => entity.name === 'magma_cube' && entity.position.distanceTo(spot) < 2);
                assert.ok(seen, 'the tester does not see the cube');
                assert.ok(seen.metadata[9] < 16, `the cube in reach was not swiped at, its health is ${seen.metadata[9]}`);
            } finally {
                // shrunk first: a cube that is killed at this size leaves smaller ones behind, without the tag
                await command('/execute as @e[tag=test_cube] run data merge entity @s {Size:0}');
                await command('/kill @e[tag=test_cube]');
            }
        }
    },
    {
        name: 'with aggression on, fights a magma cube that is near and has not hurt it',
        gamemode: 'survival',
        modes: ['self_defense', 'aggression'],
        run: async ({ agent, command, at }) => {
            const spot = at(6, 0, 2);
            try {
                await command(`/summon magma_cube ${spot.x + 0.5} ${spot.y} ${spot.z + 0.5} {NoAI:1b,Size:3,Tags:["test_cube"]}`);
                await agent.expectOutput(/Fighting magma_cube/, 15000);
            } finally {
                // shrunk first: a cube that is killed at this size leaves smaller ones behind, without the tag
                await command('/execute as @e[tag=test_cube] run data merge entity @s {Size:0}');
                await command('/kill @e[tag=test_cube]');
            }
        }
    },
    {
        name: 'gets out of sight of a blaze that hits it from far off, when idle',
        gamemode: 'survival',
        modes: ['self_preservation', 'self_defense'],
        run: async ({ agent, command, at }) => {
            await command(`/give ${agent.name} stone_sword`);
            // a blow from the test before this one is not to count as the blaze's
            await sleep(5500);
            // 26 blocks off: further than a shooter was looked for, and no fight is picked with it before the hit
            await command(`/summon blaze ${at(28, 1, 2).x + 0.5} ${at(28, 1, 2).y} ${at(28, 1, 2).z + 0.5} {NoAI:1b,Tags:["far_blaze"]}`);
            await sleep(4000);
            assert.ok(!agent.outputs.some(output => /blaze/.test(output)), 'it answered a blaze that had not hurt it');
            await command(`/damage ${agent.name} 2`);
            try {
                await agent.expectOutput(/blaze is shooting at me from far off/, 15000);
            } finally {
                await command('/kill @e[tag=far_blaze]');
            }
        }
    },
    {
        name: 'comes up for air when an action keeps it under water',
        gamemode: 'survival',
        modes: ['self_preservation'],
        rules: () => [
            { match: 'hold your breath', respond: use('newAction', { prompt: 'Sit on the bottom of the pool.' }) },
            // the mode makes an idle bot float, so the action has to keep undoing that to stay down
            { match: 'Code generation started', respond: code(`const sink = () => bot.setControlState('jump', false);\nbot.on('physicsTick', sink);\ntry {\n    for (let i = 0; i < 600; i++) {\n        await skills.wait(bot, 100);\n    }\n} finally {\n    bot.removeListener('physicsTick', sink);\n}`) },
        ],
        run: async ({ agent, fill, teleport, at }) => {
            await fill(4, 0, 4, 10, 5, 10, 'stone');
            await fill(5, 1, 5, 9, 5, 9, 'water');
            await teleport(7, 1, 7, agent.name);
            agent.say('hold your breath');
            await agent.expectOutput(/running out of air/, 40000);
            // it should be back at the surface well before it would have drowned
            await waitFor(() => agent.state.gameplay.position.y >= at(7, 4, 7).y, 15000, 'the agent to reach the surface');
            assert.ok(agent.state.gameplay.health >= 16, `health dropped to ${agent.state.gameplay.health}`);
        }
    },
    {
        name: 'carries on with what it was doing after self_preservation interrupts it',
        gamemode: 'survival',
        modes: ['self_preservation'],
        rules: () => [
            { match: 'gather six logs', respond: use('collectBlocks', { type: 'oak_log', num: 6 }) },
            // a mode that cuts an action short tells the model so, and the model is what picks the action up again
            { match: 'was interrupted by self_preservation', respond: 'Back to the logs.\n' + use('collectBlocks', { type: 'oak_log', num: 6 }) },
        ],
        run: async ({ agent, fill, command, block }) => {
            // in the middle of the site: a drop knocked off the edge of the platform is a log the test can never count
            await fill(6, 0, 7, 8, 0, 8, 'oak_log');
            const logs = [6, 7, 8].flatMap(x => [7, 8].map(z => [x, 0, z]));
            await waitFor(() => logs.every(spot => block(...spot)?.name === 'oak_log'), 5000, 'the six logs to stand');
            agent.say('gather six logs');
            // the first log broken, not the first picked up: an agent that leaves the drops lying and fetches them
            // in one round has all six at once, and there is nothing left to interrupt
            await waitFor(() => logs.some(spot => block(...spot)?.name !== 'oak_log'), 40000, 'the agent to break its first log');
            await command(`/damage ${agent.name} 17`);
            await agent.expectOutput(/dying/, 10000);
            await agent.expectOutput(/Back to the logs/, 40000);
            await waitFor(() => agent.inventory.oak_log >= 6, 90000, 'the agent to have all six logs');
        }
    },
    {
        name: 'gives up on a goal it can not reach instead of hanging',
        gamemode: 'survival',
        run: async ({ agent, fill, at }) => {
            await fill(6, 0, 6, 10, 4, 10, 'bedrock hollow');
            agent.command(`!goTo("${xyz(at(8, 1, 8))}", 0)`);
            await agent.expectOutput(/Pathfinding stopped|Unable to reach|Path not found/, 60000);
            await agent.untilIdle(60000);
        }
    },
    {
        name: 'follows an entity for a number of seconds, and a player until it is stopped',
        modes: ['item_collecting'],
        run: async ({ agent, command, at, bot }) => {
            const spot = at(7, 1, 7);
            await command(`/summon cow ${spot.x} ${spot.y} ${spot.z} {NoAI:1b,Tags:["follow_test"]}`);
            try {
                // what lies near is picked up, once the bot is close to what it follows
                const drop = at(2, 1, 8); // off the way to the cow: it is gone for once the bot is up with the cow
                await command(`/summon item ${drop.x} ${drop.y} ${drop.z} {Item:{id:"minecraft:emerald",count:1}}`);
                agent.command('!follow("cow", 12, 2)');
                await agent.expectOutput(/actively following cow \(entity \d+\) for 12 seconds/);
                // picked up while it follows, well before the time is up and the idle bot's mode could do it
                await waitFor(() => agent.inventory.emerald >= 1, 9000, 'the emerald to be picked up while following');
                // it ends by itself when the time is up, and is not taken up again
                await agent.expectOutput(/Followed cow \(entity \d+\) for 1[23] seconds/, 20000);
                await agent.untilIdle(10000);
                // with no time limit it goes on until it is stopped
                agent.command(`!follow("${bot.username}", -1)`);
                await agent.untilAction('action:follow');
                agent.command('!stop');
                await agent.untilIdle(10000);
                // nothing there to follow is said, not thrown
                agent.command('!follow("warden", 5)');
                await agent.expectOutput(/warden/i);
                await agent.untilIdle(10000);
            } finally {
                await command('/kill @e[tag=follow_test]');
            }
        }
    },
    {
        name: 'three bots that running water keeps pushing together stop making room for each other',
        gamemode: 'survival',
        modes: ['elbow_room'],
        extras: 2,
        run: async ({ agent, extras, fill, command, teleport, readLog }) => {
            // a trench in bedrock, one wide and four deep, with water running down it to a dead end: no way out,
            // and whoever moves up it is carried back onto the others
            await fill(3, 0, 6, 12, 4, 8, 'bedrock');
            await fill(4, 1, 7, 11, 4, 7, 'air');
            await fill(4, 1, 7, 4, 1, 7, 'water');
            await sleep(2500); // the water has run to the end
            const all = [agent, ...extras];
            for (const [i, one] of all.entries()) {
                await command(`/gamemode survival ${one.name}`);
                await teleport(7 + i, 2, 7, one.name);
            }
            for (const extra of extras) extra.command('!setMode("elbow_room", true)');
            const moves = () => [readLog(), ...extras.map(extra => extra.readLog())]
                .map(log => (log.match(/Mode elbow_room finished/g) ?? []).length).reduce((a, b) => a + b, 0);
            // they do try: three moves each is what the mode allows before it rests
            await waitFor(() => moves() >= 3, 20000, 'the bots to try to make room');
            await sleep(15000);
            // and then they stay as they are. Without the rest it is some thirty moves in these twenty seconds
            const before = moves();
            await sleep(20000);
            assert.ok(moves() - before <= 3, `they made ${moves() - before} more moves in twenty seconds, ${moves()} in all`);
        }
    },
];
