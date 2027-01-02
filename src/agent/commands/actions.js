import * as skills from '../library/skills.js';
import { modules } from '../modules/spec.js';
import { farm } from '../modules/farm.js';
import { trade } from '../modules/trade.js';
import { recover } from '../modules/recovery.js';
import { pearl, setPearl, pull } from '../modules/pearl.js';
import { mine, locateStructure } from '../modules/mining.js';
import * as world from '../library/world.js';
import settings from '../settings.js';
import { serverProxy } from '../mindserver_proxy.js';
import { designHouseSchematic, loadSchematicFromFile } from '../building/schematic_designer.js';
import { constructSchematicInWorld, chooseSiteOrientation } from '../building/schematic_builder.js';
import { resolveTarget, findTarget, CHEST, FURNACE, BED, ATTACKED, VILLAGER, USED_ON, DESTINATION, LOOKED_AT, FOLLOWED } from './target.js';

function runAsAction (actionFn, resume = false, timeout = -1) {
    let actionLabel = null;  // Will be set on first use
    
    const wrappedAction = async function (agent, ...args) {
        // Set actionLabel only once, when the action is first created
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // Remove the ! prefix
        }

        const actionFnWithAgent = async () => {
            await actionFn(agent, ...args);
        };
        const code_return = await agent.actions.runAction(`action:${actionLabel}`, actionFnWithAgent, { timeout, resume });
        if (code_return.interrupted && !code_return.timedout)
            return;
        return code_return.message;
    }

    return wrappedAction;
}

/** Runs fn for each item of an items-and-counts param, one after another, until interrupted. */
async function forEachItem(agent, items, fn) {
    for (const [item_name, num] of Object.entries(items)) {
        if (agent.bot.interrupt_code) break;
        await fn(item_name, num);
    }
}

export const actionsList = [
    ...Object.entries({ pearl, setPearl, pull, recover, trade, farm, mine, locateStructure }).map(([name, execute]) => ({
        name: '!' + name,
        ...modules[name],
        operatorOnly: ['pearl', 'setPearl', 'pull', 'recover', 'locateStructure'].includes(name),
        perform: runAsAction(async (agent, ...args) => {
            try {
                const result = await execute(agent, ...args);
                if (result) skills.log(agent.bot, result);
            } catch (err) {
                console.warn(name + ' stopped:', err.message);
                skills.log(agent.bot, name + ' stopped: ' + err.message);
            }
        }, false, 10),
    })),
    {
        name: '!newAction',
        description: 'Perform new and unknown custom behaviors that are not available as a command.', 
        params: {
            'prompt': { type: 'string', description: 'A short, simple description for the desired action. ' }
        },
        perform: async function(agent, prompt) {
            // just ignore prompt - it is now in context in chat history
            if (!settings.allow_insecure_coding) { 
                agent.openChat('newAction is disabled. Enable with allow_insecure_coding=true in settings.js');
                return "newAction not allowed! Code writing is disabled in settings. Notify the user.";
            }
            let result = "";
            const actionFn = async () => {
                try {
                    result = await agent.coder.generateCode(agent.history);
                } catch (e) {
                    result = 'Error generating code: ' + e.toString();
                }
            };
            await agent.actions.runAction('action:newAction', actionFn, {timeout: settings.code_timeout_mins});
            return result;
        }
    },
    {
        name: '!stop',
        description: 'Force stop all actions and commands that are currently executing.',
        perform: async function (agent) {
            await agent.actions.stop();
            agent.clearBotLogs();
            agent.actions.cancelResume();
            agent.bot.emit('idle');
            let msg = 'Agent stopped.';
            if (agent.self_prompter.isActive())
                msg += ' Self-prompting still active.';
            return msg;
        }
    },
    {
        name: '!stfu',
        operatorOnly: true,
        description: 'Stop all chatting and self prompting, but continue current action.',
        perform: async function (agent) {
            agent.openChat('Shutting up.');
            agent.shutUp();
            return;
        }
    },
    {
        name: '!restart',
        operatorOnly: true,
        description: 'Restart the agent process.',
        perform: async function (agent) {
            agent.cleanKill();
        }
    },
    {
        name: '!clearChat',
        operatorOnly: true,
        description: 'Clear the chat history.',
        perform: async function (agent) {
            agent.history.clear();
            return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
        }
    },
    {
        name: '!goTo',
        description: 'Go to a target: a player, the nearest entity or block of a type, one entity by its id, or the block at a position.',
        params: {
            'target': DESTINATION,
            'closeness': {type: 'float', description: 'How close to get to it.', domain: [0, Infinity], optional: true, default: 3},
            'search_range': { type: 'float', description: 'How far to look for the nearest entity or block of a type.', domain: [10, 512, '[]'], optional: true, default: 64 }
        },
        perform: runAsAction(async (agent, target, closeness, range) => {
            const bot = agent.bot;
            if (target.player) return await skills.goToPlayer(bot, target.player, closeness);
            if (target.block_type) return await skills.goToNearestBlock(bot, target.block_type, closeness, range);
            if (target.entity_type) return await skills.goToNearestEntity(bot, target.entity_type, closeness, range);
            // a position is gone to as it is: the block there may be too far away to see yet
            if (target.block_loc) {
                const [x, y, z] = target.block_loc;
                return await skills.goToPosition(bot, x + 0.5, y, z + 0.5, closeness); // the middle of the block
            }
            const found = findTarget(agent, target, DESTINATION);
            if (!found) return;
            const { x, y, z } = found.entity.position;
            skills.log(bot, `Going to ${found.entity.name} (entity ${found.entity.id}) at (${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)}).`);
            await skills.goToPosition(bot, x, y, z, closeness);
        })
    },
    {
        name: '!follow',
        description: 'Follow a player or an entity for a number of seconds. Being interrupted ends it, when you defend yourself for one: give the command again to go on following.',
        params: {
            'target': FOLLOWED,
            'seconds': { type: 'int', description: 'The number of seconds to follow for. -1 for until interrupted.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'follow_dist': {type: 'float', description: 'The distance to follow from.', domain: [0, Infinity], optional: true, default: 4}
        },
        perform: runAsAction(async (agent, target, seconds, follow_dist) => {
            const bot = agent.bot;
            if (target.player) return await skills.followPlayer(bot, target.player, follow_dist, seconds);
            const first = findTarget(agent, target, FOLLOWED);
            if (!first) return;
            // one entity by its id is followed until it is gone. The nearest of a type: when that one is lost, the nearest again
            let entity = first.entity;
            const find = () => {
                if (bot.entities[entity.id] === entity) return entity;
                if (!target.entity_type) return null;
                const again = resolveTarget(bot, target, FOLLOWED);
                if (again.error) return null;
                entity = again.entity;
                return entity;
            };
            await skills.followEntity(bot, find, follow_dist, seconds);
        })
    },
    {
        name: '!moveAway',
        description: 'Move away from the current location in any direction by a given distance.',
        params: {'distance': { type: 'float', description: 'The distance to move away.', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!givePlayer',
        description: 'Give items to the given player.',
        params: {
            'player_name': { type: 'string', description: 'The name of the player to give the items to.' },
            'items': { type: 'ItemCounts', description: 'The items to give and how many of each, like {"stone": 10, "stick": 2}.' }
        },
        perform: runAsAction(async (agent, player_name, items) => {
            await forEachItem(agent, items, (item_name, num) => skills.giveToPlayer(agent.bot, item_name, player_name, num));
        })
    },
    {
        name: '!consume',
        description: 'Eat/drink the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to consume.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: 'Equip the given item.',
        params: {'item_name': { type: 'ItemName', description: 'The name of the item to equip.' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: 'Put items in a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to put in the chest and how many of each, like {"cobblestone": 64, "coal": 12}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.putInChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!takeFromChest',
        description: 'Take items from a chest: the nearest, or the one given.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to take and how many of each, like {"iron_ingot": 3, "bread": 5}.' },
            'chest': CHEST,
        },
        perform: runAsAction(async (agent, items, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await forEachItem(agent, items, (item_name, num) => skills.takeFromChest(agent.bot, item_name, num, found.block));
        })
    },
    {
        name: '!viewChest',
        description: 'View the items/counts of a chest: the nearest, or the one given.',
        params: { 'chest': CHEST },
        perform: runAsAction(async (agent, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await skills.viewChest(agent.bot, found.block);
        })
    },
    {
        name: '!discard',
        description: 'Discard items from the inventory.',
        params: {
            'items': { type: 'ItemCounts', description: 'The items to discard and how many of each, like {"dirt": 64, "rotten_flesh": 3}.' }
        },
        perform: runAsAction(async (agent, items) => {
            const start_loc = agent.bot.entity.position;
            await skills.moveAway(agent.bot, 5);
            await forEachItem(agent, items, (item_name, num) => skills.discard(agent.bot, item_name, num));
            await skills.goToPosition(agent.bot, start_loc.x, start_loc.y, start_loc.z, 0);
        })
    },
    {
        name: '!collectBlocks',
        description: 'Collect the nearest blocks of a given type.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to collect.' },
            'num': { type: 'int', description: 'The number of blocks to collect.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, type, num) => {
            await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 minute timeout
    },
    {
        name: '!craftRecipe',
        description: 'Craft the given recipe a given number of times.',
        params: {
            'recipe_name': { type: 'ItemName', description: 'The name of the output item to craft.' },
            'num': { type: 'int', description: 'The number of times to craft the recipe. This is NOT the number of output items, as it may craft many more items depending on the recipe.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: 'Smelt the given item the given number of times, in the nearest furnace or the one given. Places a furnace you carry if there is none near.',
        params: {
            'item_name': { type: 'ItemName', description: 'The name of the input item to smelt.' },
            'num': { type: 'int', description: 'The number of times to smelt the item.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
            'furnace': FURNACE
        },
        perform: runAsAction(async (agent, item_name, num, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.smeltItem(agent.bot, item_name, num, found.block);
        })
    },
    {
        name: '!clearFurnace',
        description: 'Take all items out of a furnace: the nearest, or the one given.',
        params: { 'furnace': FURNACE },
        perform: runAsAction(async (agent, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.clearNearestFurnace(agent.bot, found.block);
        })
    },
        {
        name: '!placeHere',
        description: 'Place a given block in the current location. Do NOT use to build structures, only use for single blocks/torches.',
        params: {'type': { type: 'BlockOrItemName', description: 'The block type to place.' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!fillBlocks',
        description: 'Fill a box between two corners with one block type, or clear it with "air". Much faster than newAction for simple shapes like floors, walls and pillars.',
        params: {
            'type': { type: 'string', description: 'The block type to fill with.' },
            'x1': { type: 'int', description: 'x coordinate of the first corner' },
            'y1': { type: 'int', description: 'y coordinate of the first corner' },
            'z1': { type: 'int', description: 'z coordinate of the first corner' },
            'x2': { type: 'int', description: 'x coordinate of the opposite corner' },
            'y2': { type: 'int', description: 'y coordinate of the opposite corner' },
            'z2': { type: 'int', description: 'z coordinate of the opposite corner' }
        },
        perform: runAsAction(async (agent, type, x1, y1, z1, x2, y2, z2) => {
            await skills.fillBlocks(agent.bot, type, x1, y1, z1, x2, y2, z2);
        })
    },
    {
        name: '!attack',
        description: 'Attack and kill an entity or a player: the nearest entity of a given type, one by its id, or a player by name, until they die or get away. Remember this is just a game and does not cause real life harm.',
        params: {
            'target': ATTACKED,
            // (y2b) a hunt in one call: without it a herd takes a call, and a turn of the model, for each animal
            'num': { type: 'int', description: 'With an entity_type: how many of that type to kill, one after another, picking up what each drops.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, target, num) => {
            if (target.entity_type) {
                let killed = 0;
                for (let i = 0; i < (num ?? 1) && !agent.bot.interrupt_code; i++) {
                    if (!await skills.attackNearest(agent.bot, target.entity_type, true)) break;
                    killed++;
                }
                if ((num ?? 1) > 1) skills.log(agent.bot, `Killed ${killed} of the ${num} ${target.entity_type} asked for.`);
                return;
            }
            const found = findTarget(agent, target, ATTACKED);
            if (!found) return;
            if (found.entity.type === 'player') await skills.attackEntity(agent.bot, found.entity, true);
            else await skills.attackNearest(agent.bot, found.entity.name, true, found.entity);
        })
    },
    {
        name: '!goToBed',
        description: 'Go to a bed and sleep: the nearest, or the one given.',
        params: { 'bed': BED },
        perform: runAsAction(async (agent, bed) => {
            const found = bed ? findTarget(agent, bed, BED) : {};
            if (!found) return;
            await skills.goToBed(agent.bot, found.block);
        })
    },
    {
        name: '!stay',
        description: 'Stay in the current location. You still defend yourself and avoid danger, which ends the stay, and you pick up items dropped near you. It is not a way to rest or heal.',
        params: {
            'seconds': { type: 'int', description: 'The number of seconds to stay. -1 for forever.', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'strict': { type: 'boolean', description: 'Stay no matter what: pauses all modes, so you will not defend yourself, avoid danger or pick anything up. Only somewhere safe.', optional: true, default: false },
        },
        perform: runAsAction(async (agent, seconds, strict) => {
            await skills.stay(agent.bot, seconds, strict);
        })
    },
    {
        name: '!setMode',
        description: 'Set a mode to on or off. A mode is an automatic behavior that constantly checks and responds to the environment.',
        params: {
            'mode_name': { type: 'string', description: 'The name of the mode to enable.' },
            'on': { type: 'boolean', description: 'Whether to enable or disable the mode.' }
        },
        perform: async function (agent, mode_name, on) {
            const modes = agent.bot.modes;
            if (!modes.exists(mode_name))
            return `Mode ${mode_name} does not exist.` + modes.getDocs();
            if (modes.isOn(mode_name) === on)
            return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
            modes.setOn(mode_name, on);
            serverProxy.reportModes(modes.getList()); // kept by the MindServer: a restart starts from it
            return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
        }
    },
    {
        name: '!goal',
        description: 'Set a goal prompt to endlessly work towards with continuous self-prompting.',
        params: {
            'prompt': { type: 'string', description: 'The goal prompt.' },
        },
        perform: async function (agent, prompt) {
            agent.self_prompter.start(prompt);
        }
    },
    {
        name: '!endGoal',
        description: 'Call when you have accomplished your goal. It will stop self-prompting and the current action. ',
        perform: async function (agent) {
            agent.self_prompter.stop();
            return 'Self-prompting stopped.';
        }
    },
    {
        name: '!showVillagerTrades',
        description: 'Show trades of a specified villager.',
        params: {'villager': VILLAGER},
        perform: runAsAction(async (agent, villager) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.showVillagerTrades(agent.bot, found.entity.id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: 'Trade with a specified villager.',
        params: {
            'villager': VILLAGER,
            'index': { type: 'int', description: 'The index of the trade you want executed (1-indexed).', domain: [1, Number.MAX_SAFE_INTEGER] },
            'num': { type: 'int', description: 'How many times that trade should be executed.', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
        },
        perform: runAsAction(async (agent, villager, index, count) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.tradeWithVillager(agent.bot, found.entity.id, index, count);
        })
    },
    {
        name: '!messageBot',
        description: 'Send a message to another bot, or to all bots. This is the only way to talk to a bot: they do not hear what you say in chat. The message is shown to them with their next prompt, and no reply is owed.',
        params: {
            'recipient': { type: 'string', description: 'The name of the bot, or * for all bots.' },
            'message': { type: 'string', description: 'The message to send.' },
            'interrupt': { type: 'boolean', description: 'Wake the bot to read the message now, whatever it is doing. Use sparingly, when the message cannot wait.', optional: true, default: false },
        },
        perform: async function (agent, target, message, interrupt) {
            target = target.trim();
            if (target !== '*' && !serverProxy.isOtherAgent(target)) {
                const bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
                return `${target} is not a bot. ` + (bots.length ? `Bots in the game: ${bots.join(', ')}.` : 'There are no other bots in the game.');
            }
            const res = await serverProxy.sendBotMessage(target, message, interrupt);
            if (res.error) return `Message not sent: ${res.error}`;
            if (res.recipients.length === 0) return 'Message not sent: there are no other bots in the game.';
            if (res.recipients.length > 1) {
                // to several bots: one short line for each state they are in, not a sentence for each bot
                const groups = new Map();
                for (const { name, status, action, refused } of res.recipients) {
                    let state;
                    if (status === 'offline' || status === 'no answer') state = 'Not in the game, did not get it';
                    else if (interrupt && !refused) state = 'Reading it now';
                    else if (refused === 'quiet') state = 'Not interrupted (told to be quiet)';
                    else if (refused === 'turn') state = 'Not interrupted (no turn taken since your last interrupt)';
                    else if (refused === 'cooldown') state = 'Not interrupted (you interrupted them a moment ago)';
                    else if (status === 'acting' && action !== 'its goal') state = 'Busy, will see it when done';
                    else if (status === 'idle') state = "Idle, won't see it until woken";
                    else state = 'Will see it with their next prompt';
                    groups.set(state, [...(groups.get(state) ?? []), name]);
                }
                const names = (list) => list.length > 6 ? `${list.slice(0, 6).join(', ')} and ${list.length - 6} more` : list.join(', ');
                return `Message sent to ${res.recipients.length} bots${interrupt ? ' with interrupt' : ''}. `
                    + [...groups].map(([state, list]) => `${state}: ${names(list)}.`).join(' ');
            }
            const told = res.recipients.map(({ name, status, action, refused, wait }) => {
                if (status === 'offline' || status === 'no answer') return `${name} is not in the game and did not get it`;
                const doing = status === 'acting' ? `busy (${action})` : status;
                if (interrupt && !refused) return `${name} was ${doing} and is reading it now`;
                // an interrupt the bot refused is delivered like a message without one, and the sender is told why
                let not_woken = '';
                if (refused === 'quiet') not_woken = `${name} was not interrupted: they have been told to be quiet and take no interrupts. `;
                else if (refused === 'turn') not_woken = `${name} was not interrupted, since they have not taken a turn since your last interrupt. `;
                else if (refused === 'cooldown') not_woken = `${name} was not interrupted, since you interrupted them a moment ago (${wait} s until you can again). `;
                if (status === 'acting' && action === 'its goal') return `${not_woken}${name} is working on a goal, they will see your message with their next prompt`;
                if (status === 'acting') return `${not_woken}${name} is ${doing}, they will see your message when done`;
                if (status === 'thinking') return `${not_woken}${name} is mid-turn, they will see your message with their next prompt, if they take one`;
                return `${not_woken}${name} is idle, they won't see your message until woken`;
            });
            return `Message sent${interrupt ? ' with interrupt' : ''}. ${told.join('. ')}.`;
        }
    },
    {
        name: '!setTimer',
        description: 'Start a timer. When it runs out you are prompted with your message, whatever you are doing then. Use it to come back to something later: to check on a furnace or a crop, to wait for another bot, to do something at a set time. Up to 3 timers can run at once.',
        params: {
            'seconds': { type: 'int', description: 'How many seconds until the timer runs out.', domain: [1, 86400, '[]'] },
            'message': { type: 'string', description: 'What to be reminded of when it runs out.' },
        },
        perform: async function (agent, seconds, message) {
            const res = agent.setTimer(seconds, message);
            const list = res.running.map(t => `"${t.message}" in ${t.left} s`).join(', ');
            if (res.error) return `Timer not set. ${res.error} Running: ${list}.`;
            return `Timer set for ${seconds} seconds. Running (${res.running.length} of 3): ${list}.`;
        }
    },
    {
        name: '!lookAt',
        description: 'Look at a target and get a description of what you see.',
        params: { 'target': LOOKED_AT },
        perform: async function(agent, target) {
            let result = "";
            const actionFn = async () => {
                const found = resolveTarget(agent.bot, target, LOOKED_AT);
                result = found.error ?? await agent.vision_interpreter.lookAt(found);
            };
            await agent.actions.runAction('action:lookAt', actionFn);
            return result;
        }
    },
    {
        name: '!digDown',
        description: 'Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.',
        params: {'distance': { type: 'int', description: 'Distance to dig down', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.digDown(agent.bot, distance)
        })
    },
    {
        name: '!goToSurface',
        description: 'Moves the bot to the highest block above it (usually the surface).',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.goToSurface(agent.bot);
        })
    },
    {
        name: '!buildSchematic',
        description: 'Design a structure or build a saved schematic with inventory items. Checks every requested block state.',
        params: {
            'prompt': { type: 'string', description: 'What to design and build, e.g. "cozy medieval timber house", "irrigated wheat and carrot farm", "stone watchtower with spiral stairs", or "arched stone bridge".' },
            'schematic_file': { type: 'string', description: 'Optional saved schematic filename (.json, .schem, .litematic, .schematic, .mcfunction) to build directly.', optional: true, default: '' }
        },
        perform: runAsAction(async (agent, prompt, schematic_file) => {
            const bot = agent.bot;
            let schematic;
            let savedPath = '';
            if (schematic_file && schematic_file.trim()) {
                schematic = await loadSchematicFromFile(schematic_file.trim(), bot.version || '1.21.11', agent.name);
            } else {
                const preferredEntrance = chooseSiteOrientation(bot);
                agent.taskPolicy?.spend();
                const designed = await designHouseSchematic(prompt, {
                    agentName: agent.name,
                    model: agent.prompter?.code_model,
                    version: bot.version || '1.21.11',
                    biome: world.getBiomeName(bot),
                    gamemode: bot.game?.gameMode,
                    preferredEntrance,
                    forceEntrance: preferredEntrance,
                });
                if (designed.usedFallback) {
                    skills.log(bot, 'The model could not design this build. Review the saved fallback in Schematics before building.');
                    return;
                }
                schematic = designed.schematic;
                savedPath = designed.filePath;
                skills.log(bot, `Designed schematic "${schematic.meta.title}" (${schematic.meta.category}, ${schematic.meta.style}, ${schematic.totalPlacedBlocks} blocks)${savedPath ? ` -> ${savedPath}` : ''}.`);
            }
            if (!bot.interrupt_code) await constructSchematicInWorld(bot, schematic);
        }, false, 10)
    },
    {
        name: '!useOn',
        description: 'Use (right click) the given tool on a target, or on nothing.',
        params: {
            'tool_name': { type: 'string', description: 'Name of the tool to use, or "hand" for no tool.' },
            'target': USED_ON,
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            // the nearest of a type is found by the skill, which knows to take a liquid from its source
            const type = target?.entity_type ?? target?.block_type;
            if (!target || type) return await skills.useToolOn(agent.bot, tool_name, type ?? 'nothing');
            const found = findTarget(agent, target, USED_ON);
            if (!found) return;
            await skills.useToolOn(agent.bot, tool_name, '', found);
        })
    },
];
