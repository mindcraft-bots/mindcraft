import * as world from '../library/world.js';
import * as mc from '../../utils/mcdata.js';
import { serverProxy } from '../mindserver_proxy.js';
import { Vec3 } from 'vec3';
import { resolveTarget, LOCATED } from './target.js';
import { discoverCommandSchematics } from './actions.js';


const pad = (str) => {
    return '\n' + str + '\n';
};

// queries are commands that just return strings and don't affect anything in the world
export const queryList = [
    {
        name: '!listSchematics',
        description: 'List compiled schematics available in SCHEMATICS_DIR. Only exact versioned catalogue entries are shown; no compiler or bundled pack is used.',
        perform: async function (agent, options = {}) {
            const catalog = await discoverCommandSchematics(options);
            const lines = [`COMPILED SCHEMATICS (${catalog.directory})`];
            for (const entry of catalog.entries) {
                const { width, height, depth } = entry.dimensions;
                lines.push(`- ${entry.pack}/${entry.name}@${entry.version} (${entry.format}; ${width}x${height}x${depth}; ${entry.path})`);
            }
            if (catalog.entries.length === 0) lines.push('- none');
            for (const warning of catalog.warnings) {
                lines.push(`Warning [${warning.code}]: ${warning.message} (${warning.directory})`);
            }
            return pad(lines.join('\n'));
        },
    },
    {
        name: "!stats",
        description: "Get your bot's location, health, hunger, and time of day.", 
        perform: function (agent) {
            let bot = agent.bot;
            let res = 'STATS';
            let pos = bot.entity.position;
            // display position to 2 decimal places
            res += `\n- Position: x: ${pos.x.toFixed(2)}, y: ${pos.y.toFixed(2)}, z: ${pos.z.toFixed(2)}`;
            // Gameplay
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
            // light properties are bugged, they are not accurate


            // the clock, where tick 0 of the day is 6:00 am, and the part of the day after it
            const ticks = bot.time.timeOfDay;
            const minutes = Math.floor(((ticks + 6000) % 24000) * 0.06);
            const hour = Math.floor(minutes / 60);
            const clock = `${hour % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${hour < 12 ? 'am' : 'pm'}`;
            res += `\n- Time: ${clock} (${ticks < 6000 ? 'Morning' : ticks < 12000 ? 'Afternoon' : 'Night'})`;

            // get the bot's current action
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
        description: "Get your bot's inventory.",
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

            // these are in the counts above too: this says which of them are in the hands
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
        description: "Get the blocks near the bot.",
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
        description: "Get the block at the given coordinates, including its state like facing or half.",
        params: {
            'x': { type: 'int', description: 'x coordinate' },
            'y': { type: 'int', description: 'y coordinate' },
            'z': { type: 'int', description: 'z coordinate' }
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
        description: 'Find where a target is, without going there: a player, the nearest entity or block of a type, or one entity by its id.',
        params: {
            'target': LOCATED,
            'search_range': { type: 'float', description: 'How far to look for the nearest entity or block of a type.', domain: [10, 512, '[]'], optional: true, default: 64 }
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
        description: 'List where the nearest blocks of a type are, nearest first.',
        params: {
            'type': { type: 'BlockName', description: 'The block type to look for.' },
            'num': { type: 'int', description: 'How many of the nearest to list, 10 at most.', domain: [1, 10, '[]'], optional: true, default: 5 }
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
        description: "List the blocks inside a box between two corners. Boxes of up to 2048 blocks also get a top-down map of every layer. Blocks only, no entities.",
        params: {
            'x1': { type: 'int', description: 'x coordinate of the first corner' },
            'y1': { type: 'int', description: 'y coordinate of the first corner' },
            'z1': { type: 'int', description: 'z coordinate of the first corner' },
            'x2': { type: 'int', description: 'x coordinate of the opposite corner' },
            'y2': { type: 'int', description: 'y coordinate of the opposite corner' },
            'z2': { type: 'int', description: 'z coordinate of the opposite corner' }
        },
        perform: function (agent, x1, y1, z1, x2, y2, z2) {
            return pad(world.scanBlocks(agent.bot, x1, y1, z1, x2, y2, z2));
        }
    },
    {
        name: "!craftable",
        description: "Get the craftable items with the bot's inventory.",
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
        description: "Get the nearby players and entities, with the id of each entity.",
        params: {
            'range': { type: 'int', description: 'How far to look for entities, in blocks.', domain: [1, 128], optional: true, default: 32 }
        },
        perform: async function (agent, range = 32) {
            let bot = agent.bot;
            let res = 'NEARBY_ENTITIES';
            let players = world.getNearbyPlayerNames(bot);
            let bots = serverProxy.getInGameAgents().filter(b => b !== agent.name);
            // a bot is nearby when it is seen, like a player. The rest are in the world somewhere, another dimension
            // perhaps, and are listed apart: called nearby, they were looked for where they were not
            const seen = players;
            players = players.filter(p => !bots.includes(p));

            for (const player of players) {
                res += `\n- Human player: ${player}`;
            }
            // what each bot is doing, so that a message to it can be judged: it is asked of the MindServer
            const statuses = bots.length ? await serverProxy.getAgentStatuses() : [];
            const botLine = (name) => {
                const state = statuses.find(s => s.name === name);
                const doing = !state || state.status === 'no answer' ? '' : state.status === 'acting' ? ` (busy: ${state.action})` : ` (${state.status})`;
                return `\n- Bot player: ${name}${doing}`;
            };
            for (const name of bots.filter(b => seen.includes(b))) res += botLine(name);
            const others = bots.filter(b => !seen.includes(b));

            // every entity by type, nearest first, each with the id a command can take as a target and where it is
            const MAX_LISTED = 6; // of one type: a herd is not listed whole
            const byType = new Map();
            const dropped = []; // items on the ground are only counted: there can be a great many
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
        description: "Get all available modes and their docs and see which are on/off.",
        perform: function (agent) {
            return agent.bot.modes.getDocs();
        }
    },
    {
        name: '!getCraftingPlan',
        description: "Provides a comprehensive crafting plan for a specified item. This includes a breakdown of required ingredients, the exact quantities needed, and an analysis of missing ingredients or extra items needed based on the bot's current inventory.",
        params: {
            item_name: { 
                type: 'string', 
                description: 'The item that we are trying to craft' 
            },
            num: { 
                type: 'int',
                description: 'The quantity of the item that we are trying to craft',
                optional: true,
                domain: [1, Infinity, '[)'], // Quantity must be at least 1,
                default: 1
            }
        },
        perform: function (agent, targetItem, quantity = 1) {
            let bot = agent.bot;

            // Fetch the bot's inventory
            const curr_inventory = world.getInventoryCounts(bot); 
            const target_item = targetItem;
            let existingCount = curr_inventory[target_item] || 0;
            let prefixMessage = '';
            if (existingCount > 0) {
                curr_inventory[target_item] -= existingCount;
                prefixMessage = `You already have ${existingCount} ${target_item} in your inventory. If you need to craft more,\n`;
            }

            // Generate crafting plan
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
];
