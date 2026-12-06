import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import * as mc from '../../utils/mcdata.js';


export function getNearestFreeSpace(bot, size=1, distance=8) {
    /**
     * Get the nearest empty space with solid blocks beneath it of the given size.
     * @param {Bot} bot - The bot to get the nearest free space for.
     * @param {number} size - The (size x size) of the space to find, default 1.
     * @param {number} distance - The maximum distance to search, default 8.
     * @returns {Vec3} - The south west corner position of the nearest free space.
     * @example
     * let position = world.getNearestFreeSpace(bot, 1, 8);
     **/
    let empty_pos = bot.findBlocks({
        matching: (block) => {
            return block && block.name == 'air';
        },
        maxDistance: distance,
        count: 1000
    });
    for (let i = 0; i < empty_pos.length; i++) {
        let empty = true;
        for (let x = 0; x < size; x++) {
            for (let z = 0; z < size; z++) {
                let top = bot.blockAt(empty_pos[i].offset(x, 0, z));
                let bottom = bot.blockAt(empty_pos[i].offset(x, -1, z));
                if (!top || !top.name == 'air' || !bottom || bottom.drops.length == 0 || !bottom.diggable) {
                    empty = false;
                    break;
                }
            }
            if (!empty) break;
        }
        if (empty) {
            return empty_pos[i];
        }
    }
}


export function getBlockAtPosition(bot, x=0, y=0, z=0) {
     /**
     * Get the block at an offset from the bot's own position. For world coordinates use bot.blockAt(new Vec3(x, y, z)) instead.
     * @param {Bot} bot - The bot to get the block for.
     * @param {number} x - The relative x offset to serach, default 0.
     * @param {number} y - The relative y offset to serach, default 0.
     * @param {number} y - The relative z offset to serach, default 0. 
     * @returns {Block} - The nearest block.
     * @example
     * let blockBelow = world.getBlockAtPosition(bot, 0, -1, 0);
     * let blockAbove = world.getBlockAtPosition(bot, 0, 2, 0); since minecraft position is at the feet
     **/
    let block = bot.blockAt(bot.entity.position.offset(x, y, z));
    if (!block) block = {name: 'air'};
       
    return block;
}


export function scanBlocks(bot, x1, y1, z1, x2, y2, z2) {
    /**
     * Describe every block inside a box as text. Gives a count of each block type, and for boxes of up to 2048 blocks a top-down map of every layer. Use it to check what was actually built.
     * @param {Bot} bot - The bot to scan with. Only loaded chunks near the bot can be read.
     * @param {number} x1 - The x coordinate of one corner of the box.
     * @param {number} y1 - The y coordinate of one corner of the box.
     * @param {number} z1 - The z coordinate of one corner of the box.
     * @param {number} x2 - The x coordinate of the opposite corner.
     * @param {number} y2 - The y coordinate of the opposite corner.
     * @param {number} z2 - The z coordinate of the opposite corner.
     * @returns {string} - The description of the region.
     * @example
     * let p = world.getPosition(bot);
     * log(bot, world.scanBlocks(bot, p.x - 3, p.y, p.z - 3, p.x + 3, p.y + 4, p.z + 3));
     **/
    const max_map_blocks = 2048;
    const symbols = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    const [min_x, max_x] = [Math.floor(Math.min(x1, x2)), Math.floor(Math.max(x1, x2))];
    const [min_y, max_y] = [Math.floor(Math.min(y1, y2)), Math.floor(Math.max(y1, y2))];
    const [min_z, max_z] = [Math.floor(Math.min(z1, z2)), Math.floor(Math.max(z1, z2))];
    const volume = (max_x - min_x + 1) * (max_y - min_y + 1) * (max_z - min_z + 1);
    if (volume > 100000) {
        return `Region is too large to scan (${volume} blocks, the limit is 100000).`;
    }

    // the parts of a block's state that say how it was placed, shown in the map legend
    const shown_properties = ['facing', 'half', 'type', 'axis', 'hanging', 'part', 'face'];
    const withState = (block) => {
        const properties = block.getProperties();
        const state = shown_properties.filter(p => properties[p] !== undefined).map(p => `${p}=${properties[p]}`).join(',');
        return state ? `${block.name}[${state}]` : block.name;
    };

    const counts = {};
    const state_counts = {};
    const layers = [];
    for (let y = min_y; y <= max_y; y++) {
        const rows = [];
        for (let z = min_z; z <= max_z; z++) {
            const row = [];
            for (let x = min_x; x <= max_x; x++) {
                const block = bot.blockAt(Vec3(x, y, z));
                const name = block ? block.name : 'unloaded';
                const state = block ? withState(block) : 'unloaded';
                counts[name] = (counts[name] || 0) + 1;
                state_counts[state] = (state_counts[state] || 0) + 1;
                row.push({ name, state });
            }
            rows.push(row);
        }
        layers.push(rows);
    }

    const sorted = (tally) => Object.keys(tally).filter(key => key !== 'air' && key !== 'unloaded').sort((a, b) => tally[b] - tally[a]);
    const names = sorted(counts);
    let res = `Blocks from (${min_x}, ${min_y}, ${min_z}) to (${max_x}, ${max_y}, ${max_z}):`;
    for (const name of names) res += `\n- ${name}: ${counts[name]}`;
    if (counts['air']) res += `\n- air: ${counts['air']}`;
    if (counts['unloaded']) res += `\n- unloaded (too far away to read): ${counts['unloaded']}`;
    if (names.length === 0 || volume > max_map_blocks || names.length > symbols.length) {
        if (names.length > 0) res += `\nNo map, the region is too ${volume > max_map_blocks ? 'large' : 'varied'}. Scan a smaller box for one.`;
        return res;
    }

    // one symbol per block state if there are enough symbols, otherwise one per block type
    const use_states = sorted(state_counts).length <= symbols.length;
    const keys = use_states ? sorted(state_counts) : names;
    const symbol_of = { air: '.', unloaded: '?' };
    keys.forEach((key, i) => symbol_of[key] = symbols[i]);
    res += `\nMap legend: .=air${counts['unloaded'] ? ' ?=unloaded' : ''} ` + keys.map(key => `${symbol_of[key]}=${key}`).join(' ');
    res += `\nEach layer is seen from above. Columns are x=${min_x} to ${max_x} (west to east), rows are z=${min_z} to ${max_z} (north to south).`;
    let prev_map = null;
    let prev_y = null;
    for (let i = 0; i < layers.length; i++) {
        const y = min_y + i;
        const map = layers[i].map(row => row.map(cell => symbol_of[use_states ? cell.state : cell.name]).join('')).join('\n');
        if (/^[.\n]*$/.test(map)) res += `\ny=${y}: all air`;
        else if (map === prev_map) res += `\ny=${y}: same as y=${prev_y}`;
        else {
            res += `\ny=${y}:\n${map}`;
            prev_map = map;
            prev_y = y;
        }
    }
    return res;
}


export function getSurroundingBlocks(bot) {
    /**
     * Get the surrounding blocks from the bot's environment.
     * @param {Bot} bot - The bot to get the block for.
     * @returns {string[]} - A list of block results as strings.
     * @example
     **/
    // Create a list of block position results that can be unpacked.
    let res = [];
    res.push(`Block Below: ${getBlockAtPosition(bot, 0, -1, 0).name}`);
    res.push(`Block at Legs: ${getBlockAtPosition(bot, 0, 0, 0).name}`);
    res.push(`Block at Head: ${getBlockAtPosition(bot, 0, 1, 0).name}`);

    return res;
}


export function getFirstBlockAboveHead(bot, ignore_types=null, distance=32) {
     /**
     * Searches a column from the bot's position for the first solid block above its head
     * @param {Bot} bot - The bot to get the block for.
     * @param {string[]} ignore_types - The names of the blocks to ignore.
     * @param {number} distance - The maximum distance to search, default 32.
     * @returns {string} - The fist block above head.
     * @example
     * let firstBlockAboveHead = world.getFirstBlockAboveHead(bot, null, 32);
     **/
    // if ignore_types is not a list, make it a list.
    let ignore_blocks = []; 
    if (ignore_types === null) ignore_blocks = ['air', 'cave_air'];
    else {
        if (!Array.isArray(ignore_types))
            ignore_types = [ignore_types];
        for(let ignore_type of ignore_types) {
            if (mc.getBlockId(ignore_type)) ignore_blocks.push(ignore_type);
        }
    }
    // The block above, stops when it finds a solid block .
    let block_above = {name: 'air'};
    let height = 0
    for (let i = 0; i < distance; i++) {
        let block = bot.blockAt(bot.entity.position.offset(0, i+2, 0));
        if (!block) block = {name: 'air'};
        // Ignore and continue
        if (ignore_blocks.includes(block.name)) continue;
        // Defaults to any block
        block_above = block;
        height = i;
        break;
    }

    if (ignore_blocks.includes(block_above.name)) return 'none';
    
    return `${block_above.name} (${height} blocks up)`;
}


export function getNearestBlocks(bot, block_types=null, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks of the given types.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string[]} block_types - The names of the blocks to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks of the given type.
     * @example
     * let woodBlocks = world.getNearestBlocks(bot, ['oak_log', 'birch_log'], 16, 1);
     **/
    // if blocktypes is not a list, make it a list
    let block_ids = [];
    if (block_types === null) {
        block_ids = mc.getAllBlockIds(['air']);
    }
    else {
        if (!Array.isArray(block_types))
            block_types = [block_types];
        for(let block_type of block_types) {
            block_ids.push(mc.getBlockId(block_type));
        }
    }
    return getNearestBlocksWhere(bot, block_ids, distance, count);  
}

export function getNearestBlocksWhere(bot, predicate, distance=8, count=10000) {
    /**
     * Get a list of the nearest blocks that satisfy the given predicate.
     * @param {Bot} bot - The bot to get the nearest blocks for.
     * @param {function} predicate - The predicate to filter the blocks.
     * @param {number} distance - The maximum distance to search, default 16.
     * @param {number} count - The maximum number of blocks to find, default 10000.
     * @returns {Block[]} - The nearest blocks that satisfy the given predicate.
     * @example
     * let waterBlocks = world.getNearestBlocksWhere(bot, block => block.name === 'water', 16, 10);
     **/
    let positions = bot.findBlocks({matching: predicate, maxDistance: distance, count: count});
    let blocks = positions.map(position => bot.blockAt(position));
    return blocks;
}


export function getNearestBlock(bot, block_type, distance=16) {
     /**
     * Get the nearest block of the given type.
     * @param {Bot} bot - The bot to get the nearest block for.
     * @param {string} block_type - The name of the block to search for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {Block} - The nearest block of the given type.
     * @example
     * let coalBlock = world.getNearestBlock(bot, 'coal_ore', 16);
     **/
    let blocks = getNearestBlocks(bot, block_type, distance, 1);
    if (blocks.length > 0) {
        return blocks[0];
    }
    return null;
}


export function getNearbyEntities(bot, maxDistance=16) {
    let entities = [];
    for (const entity of Object.values(bot.entities)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        entities.push({ entity: entity, distance: distance });
    }
    entities.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < entities.length; i++) {
        res.push(entities[i].entity);
    }
    return res;
}

export function getNearestEntityWhere(bot, predicate, maxDistance=16) {
    return bot.nearestEntity(entity => predicate(entity) && bot.entity.position.distanceTo(entity.position) < maxDistance);
}


export function getNearbyPlayers(bot, maxDistance) {
    if (maxDistance == null) maxDistance = 16;
    let players = [];
    for (const entity of Object.values(bot.entities)) {
        const distance = entity.position.distanceTo(bot.entity.position);
        if (distance > maxDistance) continue;
        if (entity.type == 'player' && entity.username != bot.username) {
            players.push({ entity: entity, distance: distance });
        } 
    }
    players.sort((a, b) => a.distance - b.distance);
    let res = [];
    for (let i = 0; i < players.length; i++) {
        res.push(players[i].entity);
    }
    return res;
}

// Helper function to get villager profession from metadata
export function getVillagerProfession(entity) {
    // Villager profession mapping based on metadata
    const professions = {
        0: 'Unemployed',
        1: 'Armorer',
        2: 'Butcher', 
        3: 'Cartographer',
        4: 'Cleric',
        5: 'Farmer',
        6: 'Fisherman',
        7: 'Fletcher',
        8: 'Leatherworker',
        9: 'Librarian',
        10: 'Mason',
        11: 'Nitwit',
        12: 'Shepherd',
        13: 'Toolsmith',
        14: 'Weaponsmith'
    };
    
    if (entity.metadata && entity.metadata[18]) {
        // Check if metadata[18] is an object with villagerProfession property
        if (typeof entity.metadata[18] === 'object' && entity.metadata[18].villagerProfession !== undefined) {
            const professionId = entity.metadata[18].villagerProfession;
            const level = entity.metadata[18].level || 1;
            const professionName = professions[professionId] || 'Unknown';
            return `${professionName} L${level}`;
        }
        // Fallback for direct profession ID
        else if (typeof entity.metadata[18] === 'number') {
            const professionId = entity.metadata[18];
            return professions[professionId] || 'Unknown';
        }
    }
    
    // If we can't determine profession but it's an adult villager
    if (entity.metadata && entity.metadata[16] !== 1) { // Not a baby
        return 'Adult';
    }
    
    return 'Unknown';
}


export function getInventoryCounts(bot) {
    /**
     * Get an object representing the bot's inventory.
     * @param {Bot} bot - The bot to get the inventory for.
     * @returns {object} - An object with item names as keys and counts as values.
     * @example
     * let inventory = world.getInventoryCounts(bot);
     * let oakLogCount = inventory['oak_log'];
     * let hasWoodenPickaxe = inventory['wooden_pickaxe'] > 0;
     **/
    let inventory = {};
    for (const slot of bot.inventory.slots) {
        if (slot != null && slot.name) {
            if (inventory[slot.name] == null) {
                inventory[slot.name] = 0;
            }
            inventory[slot.name] += slot.count;
        }
    }
    return inventory;
}


export function getCraftableItems(bot) {
    /**
     * Get a list of all items that can be crafted with the bot's current inventory.
     * @param {Bot} bot - The bot to get the craftable items for.
     * @returns {string[]} - A list of all items that can be crafted.
     * @example
     * let craftableItems = world.getCraftableItems(bot);
     **/
    let table = getNearestBlock(bot, 'crafting_table');
    if (!table) {
        for (const item of bot.inventory.items()) {
            if (item != null && item.name === 'crafting_table') {
                table = item;
                break;
            }
        }
    }
    let res = [];
    for (const item of mc.getAllItems()) {
        let recipes = bot.recipesFor(item.id, null, 1, table);
        if (recipes.length > 0)
            res.push(item.name);
    }
    return res;
}


export function getPosition(bot) {
    /**
     * Get your position in the world (Note that y is vertical).
     * @param {Bot} bot - The bot to get the position for.
     * @returns {Vec3} - An object with x, y, and x attributes representing the position of the bot.
     * @example
     * let position = world.getPosition(bot);
     * let x = position.x;
     **/
    return bot.entity.position;
}


export function getNearbyEntityTypes(bot) {
    /**
     * Get a list of all nearby mob types.
     * @param {Bot} bot - The bot to get nearby mobs for.
     * @returns {string[]} - A list of all nearby mobs.
     * @example
     * let mobs = world.getNearbyEntityTypes(bot);
     **/
    let mobs = getNearbyEntities(bot, 16);
    let found = [];
    for (let i = 0; i < mobs.length; i++) {
        if (!found.includes(mobs[i].name)) {
            found.push(mobs[i].name);
        }
    }
    return found;
}

export function isEntityType(name) {
    /**
     * Check if a given name is a valid entity type.
     * @param {string} name - The name of the entity type to check.
     * @returns {boolean} - True if the name is a valid entity type, false otherwise.
     */
    return mc.getEntityId(name) !== null;
}

export function getNearbyPlayerNames(bot) {
    /**
     * Get a list of all nearby player names.
     * @param {Bot} bot - The bot to get nearby players for.
     * @returns {string[]} - A list of all nearby players.
     * @example
     * let players = world.getNearbyPlayerNames(bot);
     **/
    let players = getNearbyPlayers(bot, 64);
    let found = [];
    for (let i = 0; i < players.length; i++) {
        if (!found.includes(players[i].username) && players[i].username != bot.username) {
            found.push(players[i].username);
        }
    }
    return found;
}


export function getNearbyBlockTypes(bot, distance=16) {
    /**
     * Get a list of all nearby block names.
     * @param {Bot} bot - The bot to get nearby blocks for.
     * @param {number} distance - The maximum distance to search, default 16.
     * @returns {string[]} - A list of all nearby blocks.
     * @example
     * let blocks = world.getNearbyBlockTypes(bot);
     **/
    let blocks = getNearestBlocks(bot, null, distance);
    let found = [];
    for (let i = 0; i < blocks.length; i++) {
        if (!found.includes(blocks[i].name)) {
            found.push(blocks[i].name);
        }
    }
    return found;
}

export async function isClearPath(bot, target) {
    /**
     * Check if there is a path to the target that requires no digging or placing blocks.
     * @param {Bot} bot - The bot to get the path for.
     * @param {Entity} target - The target to path to.
     * @returns {boolean} - True if there is a clear path, false otherwise.
     */
    let movements = new pf.Movements(bot)
    movements.canDig = false;
    // (z1) `canPlaceOn` is not an option of the pathfinder, and set to false did nothing: a way that bridged or
    // pillared with the blocks carried was called clear. These are the two that stop it placing
    movements.scafoldingBlocks = [];
    movements.allow1by1towers = false;
    movements.canOpenDoors = false;
    let goal = new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 1);
    let path = await bot.pathfinder.getPathTo(movements, goal, 100);
    return path.status === 'success';
}

export async function isEasyPath(bot, target, max_drop = 1) {
    /**
     * (z1) Check if there is a way to the target that is a short walk, and one the bot could walk back: no digging
     * or placing, no door, no jump over a gap, no drop of more than max_drop, nothing climbed or dropped straight
     * down (a ladder, a vine, a hole), and not much longer than the straight line. This is the test for going to
     * an enemy: by any other way the bot arrives among them with no way out, and they can come to it instead.
     * @param {Bot} bot - The bot to get the path for.
     * @param {Entity} target - The target to path to.
     * @param {number} max_drop - The furthest drop a step of the way may have. Defaults to 1.
     * @returns {boolean} - True if there is such a way, false otherwise.
     */
    const movements = new pf.Movements(bot);
    movements.canDig = false;
    movements.scafoldingBlocks = [];
    movements.allow1by1towers = false;
    movements.canOpenDoors = false;
    movements.allowParkour = false;
    movements.maxDropDown = max_drop;
    const goal = new pf.goals.GoalNear(target.position.x, target.position.y, target.position.z, 1);
    const path = await bot.pathfinder.getPathTo(movements, goal, 100);
    if (path.status !== 'success') return false;
    const straight = bot.entity.position.distanceTo(target.position);
    if (path.path.length > straight * 1.5 + 6) return false;
    let last = bot.entity.position.floored();
    for (const node of path.path) {
        const dy = node.y - last.y;
        if (dy !== 0 && Math.floor(node.x) === Math.floor(last.x) && Math.floor(node.z) === Math.floor(last.z)) return false;
        if (dy < -max_drop) return false;
        last = node;
    }
    return true;
}

export function shouldPlaceTorch(bot) {
    if (!bot.modes.isOn('torch_placing') || bot.interrupt_code) return false;
    const pos = getPosition(bot);
    // a spot where placing has already failed is not tried again (skills.placeTorchHere)
    if (bot.torch_failed?.has(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`)) return false;
    // TODO: check light level instead of nearby torches, block.light is broken
    let nearest_torch = getNearestBlock(bot, 'torch', 6);
    if (!nearest_torch)
        nearest_torch = getNearestBlock(bot, 'wall_torch', 6);
    if (!nearest_torch) {
        const block = bot.blockAt(pos);
        let has_torch = bot.inventory.findInventoryItem('torch');
        return has_torch && block?.name === 'air';
    }
    return false;
}

export function getBiomeName(bot) {
    /**
     * Get the name of the biome the bot is in.
     * @param {Bot} bot - The bot to get the biome for.
     * @returns {string} - The name of the biome.
     * @example
     * let biome = world.getBiomeName(bot);
     **/
    const biomeId = bot.world.getBiome(bot.entity.position);
    return mc.getAllBiomes()[biomeId].name;
}
