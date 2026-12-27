import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import { serverProxy } from '../mindserver_proxy.js';
import { Vec3 } from 'vec3';
import { resolveTarget, LOCATED } from './target.js';


const pad = (str) => {
    return '\n' + str + '\n';
}

// 查询类命令只返回字符串，不会对世界产生任何影响
export const queryList = [
    {
        name: "!stats",
        description: "获取机器人的位置、生命值、饥饿值和一天中的时间。",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'STATS';
            let pos = bot.entity.position;
            // 将位置显示到小数点后 2 位
            res += `\n- Position: x: ${pos.x.toFixed(2)}, y: ${pos.y.toFixed(2)}, z: ${pos.z.toFixed(2)}`;
            // 游戏玩法
            res += `\n- Gamemode: ${bot.game.gameMode}`;
            res += `\n- Health: ${Math.round(bot.health)} / 20`;
            res += `\n- Hunger: ${Math.round(bot.food)} / 20`;
            res += `\n- Biome: ${world.getBiomeName(bot)}`;
            let weather = "Clear";
            if (bot.rainState > 0)
                weather = "Rain";
            if (bot.thunderState > 0)
                weather = "Thunderstorm";
            res += `\n- Weather: ${weather}`;
            // let block = bot.blockAt(pos);
            // res += `\n- Artficial light: ${block.skyLight}`;
            // res += `\n- Sky light: ${block.light}`;
            // 光照属性有 bug，数值不准确


            // 时钟，其中一天的 tick 0 是早上 6:00，之后是当天剩余的时间
            const ticks = bot.time.timeOfDay;
            const minutes = Math.floor(((ticks + 6000) % 24000) * 0.06);
            const hour = Math.floor(minutes / 60);
            const clock = `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
            res += `\n- Time: ${clock} (${ticks < 6000 ? 'Morning' : ticks < 12000 ? 'Afternoon' : 'Night'})`;

            // 获取机器人当前的动作
            let action = agent.actions.currentActionLabel;
            if (agent.isIdle())
                action = 'Idle';
            res += `\n- Current Action: ${action}`;


            let players = world.getNearbyPlayerNames(bot);
            let bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
            players = players.filter(p => !bots.includes(p));

            res += '\n- Nearby Human Players: ' + (players.length > 0 ? players.join(', ') : 'None.');
            res += '\n- Nearby Bot Players: ' + (bots.length > 0 ? bots.join(', ') : 'None.');

            res += '\n' + agent.bot.modes.getMiniDocs() + '\n';
            return pad(res);
        }
    },
    {
        name: "!inventory",
        description: "获取机器人的背包。",
        perform: function (agent) {
            let bot = agent.bot;
            let inventory = world.getInventoryCounts(bot);
            let res = 'INVENTORY';
            for (const item in inventory) {
                if (inventory[item] && inventory[item] > 0)
                    res += `\n- ${item}: ${inventory[item]}`;
            }
            if (res === 'INVENTORY') {
                res += ': Nothing';
            }
            if (agent.bot.game.gameMode === 'creative') {
                res += '\n(You have infinite items in creative mode. You do not need to gather resources, and placing a block does not need it in your inventory!!)';
            }

            let helmet = bot.inventory.slots[5];
            let chestplate = bot.inventory.slots[6];
            let leggings = bot.inventory.slots[7];
            let boots = bot.inventory.slots[8];
            res += '\nWEARING: ';
            if (helmet)
                res += `\nHead: ${helmet.name}`;
            if (chestplate)
                res += `\nTorso: ${chestplate.name}`;
            if (leggings)
                res += `\nLegs: ${leggings.name}`;
            if (boots)
                res += `\nFeet: ${boots.name}`;
            if (!helmet && !chestplate && !leggings && !boots)
                res += 'Nothing';

            // 这些也包含在上面的数量里：此处说明其中哪些在手上
            let off_hand = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')];
            if (bot.heldItem || off_hand) {
                res += '\nHOLDING: ';
                if (bot.heldItem)
                    res += `\nMain hand: ${bot.heldItem.name}`;
                if (off_hand)
                    res += `\nOff hand: ${off_hand.name}`;
            }

            return pad(res);
        }
    },
    {
        name: "!nearbyBlocks",
        description: "获取机器人附近的方块。",
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'NEARBY_BLOCKS';
            let blocks = world.getNearestBlocks(bot);
            let block_details = new Set();
            
            for (let block of blocks) {
                let details = block.name;
                if (block.name === 'water' || block.name === 'lava') {
                    details += block.metadata === 0 ? ' (source)' : ' (flowing)';
                }
                block_details.add(details);
            }
            for (let details of block_details) {
                res += `\n- ${details}`;
            }
            if (block_details.size === 0) {
                res += ': none';
            } 
            else {
                res += '\n- ' + world.getSurroundingBlocks(bot).join('\n- ');
                res += `\n- First Solid Block Above Head: ${world.getFirstBlockAboveHead(bot, null, 32)}`;
            }
            return pad(res);
        }
    },
    {
        name: "!blockAt",
        description: "获取指定坐标处的方块，包括其状态（如朝向、半边）。",
        params: {
            'x': { type: 'int', description: 'x 坐标' },
            'y': { type: 'int', description: 'y 坐标' },
            'z': { type: 'int', description: 'z 坐标' }
        },
        perform: function (agent, x, y, z) {
            const block = agent.bot.blockAt(new Vec3(x, y, z));
            if (!block) return pad(`The block at (${x}, ${y}, ${z}) is too far away to read.`);
            const state = Object.entries(block.getProperties()).map(([key, value]) => `${key}=${value}`).join(',');
            return pad(`Block at (${x}, ${y}, ${z}): ${block.name}${state ? `[${state}]` : ''}`);
        }
    },
    {
        name: "!locate",
        description: '不前往就能找到目标的位置：一名玩家、最近的某种实体或方块，或按 ID 指定的实体。',
        params: {
            'target': LOCATED,
            'search_range': { type: 'float', description: '寻找最近的某种实体或方块的搜索范围。', domain: [10, 512, '[]'], optional: true, default: 64 }
        },
        perform: function (agent, target, range) {
            const bot = agent.bot;
            const found = resolveTarget(bot, target, { ...LOCATED, range });
            if (found.error) return pad(found.error);
            const entity = found.entity;
            const position = found.block ? found.block.position : entity.position.floored();
            const what = found.block ? found.block.name : entity.type === 'player' ? `Player ${entity.username}` : `${entity.name} (entity ${entity.id})`;
            const away = Math.round(bot.entity.position.distanceTo(found.block ? position.offset(0.5, 0.5, 0.5) : entity.position));
            return pad(`${what} is at (${position.x}, ${position.y}, ${position.z}), ${away} blocks away.`);
        }
    },
    {
        name: "!describeBlocks",
        description: '列出最近的某种方块的位置，由近到远。',
        params: {
            'type': { type: 'BlockName', description: '要寻找的方块类型。' },
            'num': { type: 'int', description: '列出最近的多少个，最多 10 个。', domain: [1, 10, '[]'], optional: true, default: 5 }
        },
        perform: function (agent, type, num) {
            const bot = agent.bot;
            const RANGE = 64;
            const blocks = world.getNearestBlocks(bot, type, RANGE, num);
            if (blocks.length === 0) return pad(`There is no ${type} within ${RANGE} blocks.`);
            let res = `NEAREST ${type}`;
            for (const block of blocks) {
                const { x, y, z } = block.position;
                res += `\n- (${x}, ${y}, ${z}), ${Math.round(bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)))} blocks away`;
            }
            return pad(res);
        }
    },
    {
        name: "!scanBlocks",
        description: "列出两个对角之间立方体内的方块。最多 2048 个方块的盒子还会附带每一层的俯视地图。仅方块，不含实体。",
        params: {
            'x1': { type: 'int', description: '第一个角的 x 坐标' },
            'y1': { type: 'int', description: '第一个角的 y 坐标' },
            'z1': { type: 'int', description: '第一个角的 z 坐标' },
            'x2': { type: 'int', description: '对角（相反角）的 x 坐标' },
            'y2': { type: 'int', description: '对角（相反角）的 y 坐标' },
            'z2': { type: 'int', description: '对角（相反角）的 z 坐标' }
        },
        perform: function (agent, x1, y1, z1, x2, y2, z2) {
            return pad(world.scanBlocks(agent.bot, x1, y1, z1, x2, y2, z2));
        }
    },
    {
        name: "!craftable",
        description: "获取机器人背包当前可合成的物品。",
        perform: function (agent) {
            let craftable = world.getCraftableItems(agent.bot);
            let res = 'CRAFTABLE_ITEMS';
            for (const item of craftable) {
                res += `\n- ${item}`;
            }
            if (res == 'CRAFTABLE_ITEMS') {
                res += ': none';
            }
            return pad(res);
        }
    },
    {
        name: "!entities",
        description: "获取附近的玩家和实体，以及每个实体的 ID。",
        params: {
            'range': { type: 'int', description: '寻找实体的范围，以方块计。', domain: [1, 128], optional: true, default: 32 }
        },
        perform: async function (agent, range = 32) {
            let bot = agent.bot;
            let res = 'NEARBY_ENTITIES';
            let players = world.getNearbyPlayerNames(bot);
            let bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
            // 机器人被看到时算作附近，和玩家一样。其余的位于世界某处，可能在另一个维度，
            // 单独列出：所谓"附近"，是在它们并不在的地方寻找它们
            const seen = players;
            players = players.filter(p => !bots.includes(p));

            for (const player of players) {
                res += `\n- Human player: ${player}`;
            }
            // 每个机器人在做什么，以便判断发给它的消息：这是向 MindServer 询问的
            const statuses = bots.length ? await serverProxy.getAgentStatuses() : [];
            const botLine = (name) => {
                const state = statuses.find(s => s.name === name);
                const doing = !state || state.status === 'no answer' ? '' : state.status === 'acting' ? ` (busy: ${state.action})` : ` (${state.status})`;
                return `\n- Bot player: ${name}${doing}`;
            };
            for (const name of bots.filter(b => seen.includes(b))) res += botLine(name);
            const others = bots.filter(b => !seen.includes(b));

            // 按类型列出每个实体，最近的在前，每个都带有命令可作为目标的 ID 和其位置
            const MAX_LISTED = 6; // 同一类型的：不会把整群都列出
            const byType = new Map();
            const dropped = []; // 地面上的物品只计数：数量可能非常多
            for (const entity of world.getNearbyEntities(bot, range)) {
                if (entity.name === 'item') dropped.push(entity);
                if (entity.type === 'player' || entity.name === 'item' || entity === bot.entity)
                    continue;
                if (!byType.has(entity.name)) byType.set(entity.name, []);
                byType.get(entity.name).push(entity);
            }
            for (const [entityType, entities] of byType) {
                const listed = entities.slice(0, MAX_LISTED).map(entity => {
                    const { x, y, z } = entity.position.floored();
                    let note = '';
                    if (entityType === 'villager')
                        note = entity.metadata && entity.metadata[16] === 1 ? ' (baby, cannot trade)' : ` (${world.getVillagerProfession(entity)})`;
                    return `id ${entity.id}${note} at (${x}, ${y}, ${z}), ${Math.round(entity.position.distanceTo(bot.entity.position))} away`;
                });
                const more = entities.length > MAX_LISTED ? `, and ${entities.length - MAX_LISTED} more further away` : '';
                res += `\n- entities: ${entities.length} ${entityType}(s): ${listed.join('; ')}${more}`;
            }

            if (dropped.length) {
                const { x, y, z } = dropped[0].position.floored();
                res += `\n- dropped items: ${dropped.length}, nearest at (${x}, ${y}, ${z})`;
            }

            if (res == 'NEARBY_ENTITIES') {
                res += ': none';
            }
            if (others.length) res += '\nOther bots in world:' + others.map(botLine).join('');
            return pad(res);
        }
    },
    {
        name: "!modes",
        description: "获取所有可用模式及其文档，并查看哪些已开启/关闭。",
        perform: function (agent) {
            return agent.bot.modes.getDocs();
        }
    },
    {
        name: '!getCraftingPlan',
        description: "为指定物品提供完整的合成计划。包括所需原料的分解、确切数量，以及基于机器人当前背包对缺少的原料或需要额外获取的物品的分析。",
        params: {
            item_name: { 
                type: 'string', 
                description: '我们想要合成的物品' 
            },
            num: { 
                type: 'int',
                description: '我们想要合成的物品数量',
                optional: true,
                domain: [1, Infinity, '[)'], // 数量必须至少为 1,
                default: 1
            }
        },
        perform: function (agent, targetItem, quantity = 1) {
            let bot = agent.bot;

            // 获取机器人的背包
            const curr_inventory = world.getInventoryCounts(bot); 
            const target_item = targetItem;
            let existingCount = curr_inventory[target_item] || 0;
            let prefixMessage = '';
            if (existingCount > 0) {
                curr_inventory[target_item] -= existingCount;
                prefixMessage = `You already have ${existingCount} ${target_item} in your inventory. If you need to craft more,\n`;
            }

            // 生成合成计划
            try {
                let craftingPlan = mc.getDetailedCraftingPlan(target_item, quantity, curr_inventory);
                craftingPlan = prefixMessage + craftingPlan;
                return pad(craftingPlan);
            } catch (error) {
                console.error("Error generating crafting plan:", error);
                return `An error occurred while generating the crafting plan: ${error.message}`;
            }


        },
    },
    {
        name: "!routingTraces",
        description: "获取语义路由日志：最近的路由决策，包含识别出的意图、匹配到的技能和执行结果。日志为空说明路由已启用但还没有请求经过它。",
        params: {
            'num': { type: 'int', description: '显示最近多少条决策，最多 20 条。', domain: [1, 20, '[]'], optional: true, default: 5 }
        },
        perform: function (agent, num) {
            if (!agent.semantic_router)
                return pad('Semantic routing is not enabled.');
            return pad(agent.semantic_router.getRecentTraces(num));
        }
    },
];
