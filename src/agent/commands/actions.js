import * as skills from '../library/skills.js';
import settings from '../settings.js';
import { serverProxy } from '../mindserver_proxy.js';
import { resolveTarget, findTarget, CHEST, FURNACE, BED, ATTACKED, VILLAGER, USED_ON, DESTINATION, LOOKED_AT, FOLLOWED } from './target.js';

function runAsAction (actionFn, resume = false, timeout = -1) {
    let actionLabel = null;  // 首次使用时才设置

    const wrappedAction = async function (agent, ...args) {
        // 只在动作首次创建时设置一次 actionLabel
        if (!actionLabel) {
            const actionObj = actionsList.find(a => a.perform === wrappedAction);
            actionLabel = actionObj.name.substring(1); // 去掉 ! 前缀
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

/** 对物品及数量参数里的每一项依次运行 fn，直到被打断。 */
async function forEachItem(agent, items, fn) {
    for (const [item_name, num] of Object.entries(items)) {
        if (agent.bot.interrupt_code) break;
        await fn(item_name, num);
    }
}

export const actionsList = [
    {
        name: '!newAction',
        description: '执行命令中无法覆盖的、新的或未知的自定义行为。',
        params: {
            'prompt': { type: 'string', description: '对所需动作的简短描述。' }
        },
        perform: async function(agent, prompt) {
            // 直接忽略 prompt —— 它现在已经存在于聊天历史的上下文中了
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
        description: '强制停止当前正在执行的所有动作和命令。',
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
        description: '停止所有聊天和自我提示，但继续当前动作。',
        perform: async function (agent) {
            agent.openChat('Shutting up.');
            agent.shutUp();
            return;
        }
    },
    {
        name: '!restart',
        operatorOnly: true,
        description: '重启 agent 进程。',
        perform: async function (agent) {
            agent.cleanKill();
        }
    },
    {
        name: '!clearChat',
        operatorOnly: true,
        description: '清空聊天历史。',
        perform: async function (agent) {
            agent.history.clear();
            return agent.name + "'s chat history was cleared, starting new conversation from scratch.";
        }
    },
    {
        name: '!goTo',
        description: '前往一个目标：一名玩家、最近的某种实体或方块、按 ID 指定的实体，或某个坐标处的方块。',
        params: {
            'target': DESTINATION,
            'closeness': {type: 'float', description: '要接近到多近。', domain: [0, Infinity], optional: true, default: 3},
            'search_range': { type: 'float', description: '寻找最近的某种实体或方块的搜索范围。', domain: [10, 512, '[]'], optional: true, default: 64 }
        },
        perform: runAsAction(async (agent, target, closeness, range) => {
            const bot = agent.bot;
            if (target.player) return await skills.goToPlayer(bot, target.player, closeness);
            if (target.block_type) return await skills.goToNearestBlock(bot, target.block_type, closeness, range);
            if (target.entity_type) return await skills.goToNearestEntity(bot, target.entity_type, closeness, range);
            // 坐标会按原样前往：那里的方块可能还太远，看不到
            if (target.block_loc) {
                const [x, y, z] = target.block_loc;
                return await skills.goToPosition(bot, x + 0.5, y, z + 0.5, closeness); // 方块的中心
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
        description: '跟随一名玩家或实体若干秒。被打断会结束跟随；当你为自卫而打断时，再次发出该命令可继续跟随。',
        params: {
            'target': FOLLOWED,
            'seconds': { type: 'int', description: '跟随的秒数。-1 表示直到被打断。', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'follow_dist': {type: 'float', description: '跟随时保持的距离。', domain: [0, Infinity], optional: true, default: 4}
        },
        perform: runAsAction(async (agent, target, seconds, follow_dist) => {
            const bot = agent.bot;
            if (target.player) return await skills.followPlayer(bot, target.player, follow_dist, seconds);
            const first = findTarget(agent, target, FOLLOWED);
            if (!first) return;
            // 按 ID 跟随一个实体直到它消失。最近的某种类型：当那个丢失时，再次跟随最近的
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
        description: '向任意方向移动离开当前位置一段给定距离。',
        params: {'distance': { type: 'float', description: '要移动离开的距离。', domain: [0, Infinity] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.moveAway(agent.bot, distance);
        })
    },
    {
        name: '!givePlayer',
        description: '把物品交给指定的玩家。',
        params: {
            'player_name': { type: 'string', description: '接收物品的玩家名字。' },
            'items': { type: 'ItemCounts', description: '要给出的物品及各自数量，例如 {"stone": 10, "stick": 2}。' }
        },
        perform: runAsAction(async (agent, player_name, items) => {
            await forEachItem(agent, items, (item_name, num) => skills.giveToPlayer(agent.bot, item_name, player_name, num));
        })
    },
    {
        name: '!consume',
        description: '吃掉/喝掉指定物品。',
        params: {'item_name': { type: 'ItemName', description: '要食用的物品名称。' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.consume(agent.bot, item_name);
        })
    },
    {
        name: '!equip',
        description: '装备指定物品。',
        params: {'item_name': { type: 'ItemName', description: '要装备的物品名称。' }},
        perform: runAsAction(async (agent, item_name) => {
            await skills.equip(agent.bot, item_name);
        })
    },
    {
        name: '!putInChest',
        description: '把物品放进箱子：最近的或指定的箱子。',
        params: {
            'items': { type: 'ItemCounts', description: '要放入箱子的物品及各自数量，例如 {"cobblestone": 64, "coal": 12}。' },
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
        description: '从箱子取出物品：最近的或指定的箱子。',
        params: {
            'items': { type: 'ItemCounts', description: '要取出的物品及各自数量，例如 {"iron_ingot": 3, "bread": 5}。' },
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
        description: '查看箱子里的物品/数量：最近的或指定的箱子。',
        params: { 'chest': CHEST },
        perform: runAsAction(async (agent, chest) => {
            const found = chest ? findTarget(agent, chest, CHEST) : {};
            if (!found) return;
            await skills.viewChest(agent.bot, found.block);
        })
    },
    {
        name: '!discard',
        description: '从背包丢弃物品。',
        params: {
            'items': { type: 'ItemCounts', description: '要丢弃的物品及各自数量，例如 {"dirt": 64, "rotten_flesh": 3}。' }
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
        description: '采集/挖掘最近的指定类型方块，例如挖石头、挖煤、砍木头、挖泥土、挖铁矿。',
        params: {
            'type': { type: 'BlockName', description: '要收集的方块类型。' },
            'num': { type: 'int', description: '要收集的方块数量。', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, type, num) => {
            await skills.collectBlock(agent.bot, type, num);
        }, false, 10) // 10 分钟超时
    },
    {
        name: '!craftRecipe',
        description: '按配方合成/制作物品指定次数，例如做床、做工具、做木板、做武器、做装备。',
        params: {
            'recipe_name': { type: 'ItemName', description: '要合成的输出物品名称。' },
            'num': { type: 'int', description: '合成该配方的次数。注意这不是输出物品的数量，因为根据配方不同，一次可能合成出更多物品。', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
        },
        perform: runAsAction(async (agent, recipe_name, num) => {
            await skills.craftRecipe(agent.bot, recipe_name, num);
        })
    },
    {
        name: '!smeltItem',
        description: '在最近的或指定的熔炉中，将指定物品熔炼给定次数。如果附近没有熔炉，会放置身上携带的熔炉。',
        params: {
            'item_name': { type: 'ItemName', description: '要熔炼的输入物品名称。' },
            'num': { type: 'int', description: '熔炼该物品的次数。', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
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
        description: '取出熔炉中的所有物品：最近的或指定的熔炉。',
        params: { 'furnace': FURNACE },
        perform: runAsAction(async (agent, furnace) => {
            const found = furnace ? findTarget(agent, furnace, FURNACE) : {};
            if (!found) return;
            await skills.clearNearestFurnace(agent.bot, found.block);
        })
    },
        {
        name: '!placeHere',
        description: '在当前位置放置指定方块。不要用它来建造建筑，只用于放置单个方块/火把。',
        params: {'type': { type: 'BlockOrItemName', description: '要放置的方块类型。' }},
        perform: runAsAction(async (agent, type) => {
            let pos = agent.bot.entity.position;
            await skills.placeBlock(agent.bot, type, pos.x, pos.y, pos.z);
        })
    },
    {
        name: '!fillBlocks',
        description: '用同一种方块填充两个对角之间的立方体区域，或用 "air" 清空它。对于地板、墙壁、柱子等简单形状，比 newAction 快得多。',
        params: {
            'type': { type: 'string', description: '用于填充的方块类型。' },
            'x1': { type: 'int', description: '第一个角的 x 坐标' },
            'y1': { type: 'int', description: '第一个角的 y 坐标' },
            'z1': { type: 'int', description: '第一个角的 z 坐标' },
            'x2': { type: 'int', description: '对角（相反角）的 x 坐标' },
            'y2': { type: 'int', description: '对角（相反角）的 y 坐标' },
            'z2': { type: 'int', description: '对角（相反角）的 z 坐标' }
        },
        perform: runAsAction(async (agent, type, x1, y1, z1, x2, y2, z2) => {
            await skills.fillBlocks(agent.bot, type, x1, y1, z1, x2, y2, z2);
        })
    },
    {
        name: '!attack',
        description: '攻击并击杀一个实体或玩家：最近的指定类型实体、按 ID 指定的实体，或按名字指定的玩家，直到其死亡或逃走。请记住这只是游戏，不会造成现实伤害。',
        params: {
            'target': ATTACKED,
            // (y2b) 一次调用完成一次狩猎：没有它，一群动物要占用一次调用和模型的一回合，每只动物一次
            'num': { type: 'int', description: '配合 entity_type 使用：连续击杀多少个该类型实体，并拾取每个掉落的物品。', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 }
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
        description: '前往一张床并躺下睡觉，用于过夜跳过夜晚（睡觉，不是制作床）：最近的或指定的床。',
        params: { 'bed': BED },
        perform: runAsAction(async (agent, bed) => {
            const found = bed ? findTarget(agent, bed, BED) : {};
            if (!found) return;
            await skills.goToBed(agent.bot, found.block);
        })
    },
    {
        name: '!stay',
        description: '停留在当前位置。你仍会自卫并躲避危险（这会导致停留结束），也会捡起附近掉落的物品。它不是休息或回血的方式。',
        params: {
            'seconds': { type: 'int', description: '停留的秒数。-1 表示永远。', domain: [-1, Number.MAX_SAFE_INTEGER] },
            'strict': { type: 'boolean', description: '无论如何都停留：暂停所有模式，因此你不会自卫、躲避危险或捡起任何东西。只在安全的地方使用。', optional: true, default: false },
        },
        perform: runAsAction(async (agent, seconds, strict) => {
            await skills.stay(agent.bot, seconds, strict);
        })
    },
    {
        name: '!setMode',
        description: '开启或关闭某个模式。模式是一种持续检查并响应环境的自动行为。',
        params: {
            'mode_name': { type: 'string', description: '要开启的模式名称。' },
            'on': { type: 'boolean', description: '是开启还是关闭该模式。' }
        },
        perform: async function (agent, mode_name, on) {
            const modes = agent.bot.modes;
            if (!modes.exists(mode_name))
            return `Mode ${mode_name} does not exist.` + modes.getDocs();
            if (modes.isOn(mode_name) === on)
            return `Mode ${mode_name} is already ${on ? 'on' : 'off'}.`;
            modes.setOn(mode_name, on);
            serverProxy.reportModes(modes.getList()); // 由 MindServer 保存：重启后从它开始
            return `Mode ${mode_name} is now ${on ? 'on' : 'off'}.`;
        }
    },
    {
        name: '!goal',
        description: '设置一个目标提示，通过持续自我提示无限地为之努力。',
        params: {
            'prompt': { type: 'string', description: '目标提示。' },
        },
        perform: async function (agent, prompt) {
            agent.self_prompter.start(prompt);
        }
    },
    {
        name: '!endGoal',
        description: '当你完成目标时调用。它会停止自我提示和当前动作。',
        perform: async function (agent) {
            agent.self_prompter.stop();
            return 'Self-prompting stopped.';
        }
    },
    {
        name: '!showVillagerTrades',
        description: '显示指定村民的交易。',
        params: {'villager': VILLAGER},
        perform: runAsAction(async (agent, villager) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.showVillagerTrades(agent.bot, found.entity.id);
        })
    },
    {
        name: '!tradeWithVillager',
        description: '与指定村民交易。',
        params: {
            'villager': VILLAGER,
            'index': { type: 'int', description: '要执行的交易的索引（从 1 开始）。', domain: [1, Number.MAX_SAFE_INTEGER] },
            'num': { type: 'int', description: '该交易应执行的次数。', domain: [1, Number.MAX_SAFE_INTEGER], optional: true, default: 1 },
        },
        perform: runAsAction(async (agent, villager, index, count) => {
            const found = findTarget(agent, villager, VILLAGER);
            if (!found) return;
            await skills.tradeWithVillager(agent.bot, found.entity.id, index, count);
        })
    },
    {
        name: '!messageBot',
        description: '向另一个机器人或所有机器人发送消息。这是与机器人交流的唯一方式：它们听不到你在聊天里说的话。消息会在它们下一次提示时显示给它们，且不要求回复。',
        params: {
            'recipient': { type: 'string', description: '机器人的名字，或 * 表示所有机器人。' },
            'message': { type: 'string', description: '要发送的消息。' },
            'interrupt': { type: 'boolean', description: '无论机器人正在做什么，立即唤醒它读取消息。仅在消息不能等待时谨慎使用。', optional: true, default: false },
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
                // 发给多个机器人时：为它们各自的状态给出一行简短说明，而不是每个机器人都写一句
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
                // 机器人拒绝的打断会像不带打断的消息一样送达，并告知发送者原因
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
        description: '启动一个定时器。到时无论你在做什么，都会用你的消息提示你。用它来稍后回来处理某事：查看熔炉或作物、等待另一个机器人、在设定时间做某事。最多同时运行 3 个定时器。',
        params: {
            'seconds': { type: 'int', description: '定时器到时的秒数。', domain: [1, 86400, '[]'] },
            'message': { type: 'string', description: '到时提醒你的内容。' },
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
        description: '看向一个目标并获得你所见内容的描述。',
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
        description: '向下挖掘指定距离。如果遇到熔岩、水，或机器人下方有 >=4 方块高的落差，会停止。',
        params: {'distance': { type: 'int', description: '向下挖掘的距离', domain: [1, Number.MAX_SAFE_INTEGER] }},
        perform: runAsAction(async (agent, distance) => {
            await skills.digDown(agent.bot, distance)
        })
    },
    {
        name: '!goToSurface',
        description: '把机器人移动到其上方最高的方块处（通常是地表）。',
        params: {},
        perform: runAsAction(async (agent) => {
            await skills.goToSurface(agent.bot);
        })
    },
    {
        name: '!useOn',
        description: '在目标上（或不针对任何目标）使用（右键）指定工具。',
        params: {
            'tool_name': { type: 'string', description: '要使用的工具名称，或 "hand" 表示空手。' },
            'target': USED_ON,
        },
        perform: runAsAction(async (agent, tool_name, target) => {
            // 某种类型的最近一个由技能查找，技能知道要从源头取液体
            const type = target?.entity_type ?? target?.block_type;
            if (!target || type) return await skills.useToolOn(agent.bot, tool_name, type ?? 'nothing');
            const found = findTarget(agent, target, USED_ON);
            if (!found) return;
            await skills.useToolOn(agent.bot, tool_name, '', found);
        })
    },
];
