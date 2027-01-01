import { openMerchant } from '../modules/trade.js';
import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import settings from "../../../settings.js";

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;

// below this health, out of 20, the bot gets away from mobs instead of fighting them
export const RETREAT_HEALTH = 8;

export function log(bot, message) {
    bot.output += message + '\n';
}

async function syncInventory(bot) {
    /**
     * Ask the server for the bot's real inventory. The bot's own copy can drift, most often after crafting,
     * and then it holds items that don't exist, so later crafts and placements fail for no visible reason.
     **/
    if (!bot._syncWindow || bot.currentWindow) return;
    // closing the inventory makes the server put back anything left on the cursor or in the crafting grid,
    // which is where items end up when a craft goes wrong
    bot.closeWindow(bot.inventory);
    await new Promise(resolve => setTimeout(resolve, 100));
    const sync = bot._syncWindow(bot.inventory);
    sync.catch(() => {});
    await Promise.race([sync, new Promise(resolve => setTimeout(resolve, 2000))]);
}

async function autoLight(bot) {
    if (bot.entity.isInWater || !bot.entity.onGround) return false;
    const pos = world.getPosition(bot);
    if (bot.blockAt(pos)?.name !== 'air') return false;
    const below = bot.blockAt(pos.offset(0, -1, 0));
    const s = below?.shapes;
    if (!below || below.boundingBox !== 'block' || !s || s.length !== 1 ||
        s[0][0] !== 0 || s[0][2] !== 0 || s[0][3] !== 1 || s[0][4] !== 1 || s[0][5] !== 1) return false;
    if (world.shouldPlaceTorch(bot)) return await placeTorchHere(bot);
    return false;
}

/** Place a torch where the bot stands. A spot where that fails (on leaves, say) is remembered, and
 *  world.shouldPlaceTorch refuses it from then on, so a torch that cannot go there is tried once and not forever. */
export async function placeTorchHere(bot) {
    const pos = world.getPosition(bot);
    let placed = false;
    try {
        placed = await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
    } catch (err) { /* counts as a failure */ }
    if (!placed && !bot.interrupt_code) {
        bot.torch_failed ??= new Set();
        if (bot.torch_failed.size >= 500) bot.torch_failed.clear();
        bot.torch_failed.add(`${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`);
    }
    return placed;
}

// What a weapon is worth: the damage it does in a second of full strength swings. An item carries no damage of
// its own to sort by, so the best was whichever came first in the inventory: a stone sword before a diamond one.
const TIERS = ['wooden', 'golden', 'stone', 'iron', 'diamond', 'netherite'];
const WEAPON_WORTH = { sword: [6.4, 6.4, 8, 9.6, 11.2, 12.8], axe: [5.6, 7, 7.2, 8.1, 9, 10], pickaxe: [2.4, 2.4, 3.6, 4.8, 6, 7.2], shovel: [2.5, 2.5, 3.5, 4.5, 5.5, 6.5] };
function weaponWorth(item) {
    const [tier, kind] = [item.name.split('_')[0], item.name.split('_').pop()];
    return WEAPON_WORTH[kind]?.[TIERS.indexOf(tier)] ?? 0;
}

/** The best thing in the inventory to hit with: a sword or an axe if there is one (tools is false), or else a pickaxe or shovel. */
export function bestWeapon(bot, tools = true) {
    const best = (kinds) => bot.inventory.items().filter(item => kinds.includes(item.name.split('_').pop()) && weaponWorth(item) > 0)
        .sort((a, b) => weaponWorth(b) - weaponWorth(a))[0];
    return best(['sword', 'axe']) ?? (tools ? best(['pickaxe', 'shovel']) : undefined) ?? null;
}

async function equipHighestAttack(bot) {
    const weapon = bestWeapon(bot);
    if (weapon && bot.heldItem !== weapon)
        await bot.equip(weapon, 'hand');
}

// ---- windows: chests, furnaces, crafting tables (y1d) ----

/**
 * Runs something that opens a window, and calls the wait off the moment the action is interrupted. A server
 * that will not open a window says nothing, so the wait is all there is; uninterruptible, it got the agent
 * killed for not stopping. A window that turns up after the wait was given up is closed again.
 */
async function opening(bot, open) {
    const watch = setInterval(() => { if (bot.interrupt_code) bot.cancelWindowOpen?.(); }, 100);
    try {
        return await open();
    } catch (err) {
        const late = (window) => { try { bot.closeWindow(window); } catch (e) { /* gone already */ } };
        bot.once('windowOpen', late);
        setTimeout(() => bot.removeListener('windowOpen', late), 3000);
        throw err;
    } finally {
        clearInterval(watch);
    }
}

/** Whether a block is within a hand's reach of the bot's eyes, measured to the nearest point of the block. */
function withinReach(bot, block, reach = 4.5) {
    const eye = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const p = block.position;
    const near = (v, low) => Math.max(low, Math.min(low + 1, v));
    return eye.distanceTo(new Vec3(near(eye.x, p.x), near(eye.y, p.y), near(eye.z, p.z))) <= reach;
}

/**
 * Makes a crafting table in the inventory grid from planks the bot holds, if what is left after will still make
 * what the table is wanted for. recipes are the ones for that item which need a table.
 */
async function craftOwnTable(bot, recipes) {
    const table_recipes = bot.recipesFor(mc.getItemId('crafting_table'), null, 1, null) ?? [];
    const have = world.getInventoryCounts(bot);
    for (const table_recipe of table_recipes) {
        const table_needs = mc.ingredientsFromPrismarineRecipe(table_recipe);
        const enough = recipes.some(recipe => Object.entries(mc.ingredientsFromPrismarineRecipe(recipe))
            .every(([name, count]) => (have[name] ?? 0) - (table_needs[name] ?? 0) >= count));
        if (!enough) continue;
        try {
            await bot.craft(table_recipe, 1, null);
        } catch (err) {
            await syncInventory(bot);
            return false;
        }
        await syncInventory(bot);
        if (!(world.getInventoryCounts(bot)['crafting_table'] > 0)) return false;
        log(bot, `Crafted a crafting table from ${Object.keys(table_needs).join(', ')}, since there is none to use here.`);
        return true;
    }
    return false;
}

export async function craftRecipe(bot, itemName, num=1) {
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    let placedTable = false;

    if (mc.getItemCraftingRecipes(itemName).length == 0) {
        log(bot, `${itemName} is either not an item, or it does not have a crafting recipe!`);
        return false;
    }

    // get recipes that don't require a crafting table
    let recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, null); 
    let craftingTable = null;
    const craftingTableRange = 16;
    placeTable: if (!recipes || recipes.length === 0) {
        recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, true);
        if(!recipes || recipes.length === 0) break placeTable; //Don't bother going to the table if we don't have the required resources.

        // Look for crafting table
        craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
        // (y1d) a table the bot cannot get its hands on is no table: seen through a wall, across lava, far below.
        // It is walked to here, and given up for one of the bot's own when the walk ends out of reach
        if (craftingTable && !withinReach(bot, craftingTable)) {
            await goToNearestBlock(bot, 'crafting_table', 4, craftingTableRange);
            if (bot.interrupt_code) return false;
            if (!withinReach(bot, craftingTable)) {
                log(bot, `Could not get to the crafting table at ${craftingTable.position}.`);
                craftingTable = null;
            }
        }
        if (craftingTable === null){

            // Try to place crafting table
            let hasTable = world.getInventoryCounts(bot)['crafting_table'] > 0;
            // (y1d) with none to place, one is made from the planks in hand, when enough are left for the recipe after
            if (!hasTable) hasTable = await craftOwnTable(bot, recipes);
            if (hasTable) {
                let pos = world.getNearestFreeSpace(bot, 1, 6);
                if (pos) await placeBlock(bot, 'crafting_table', pos.x, pos.y, pos.z);
                // the one just placed, not the nearest: that may be the one that could not be reached
                craftingTable = pos && bot.blockAt(pos)?.name === 'crafting_table' ? bot.blockAt(pos) : null;
                if (!craftingTable) {
                    log(bot, `Could not place the crafting table to craft ${itemName}. Move to open ground and try again.`);
                    return false;
                }
                recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
                placedTable = true;
            }
            else {
                log(bot, `Crafting ${itemName} requires a crafting table.`)
                return false;
            }
        }
        else {
            recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
        }
    }
    if (!recipes || recipes.length === 0) {
        log(bot, `You do not have the resources to craft a ${itemName}. It requires: ${Object.entries(mc.getItemCraftingRecipes(itemName)[0][0]).map(([key, value]) => `${key}: ${value}`).join(', ')}.`);
        if (placedTable) {
            await collectBlock(bot, 'crafting_table', 1);
        }
        return false;
    }
    
    if (craftingTable && !withinReach(bot, craftingTable)) {
        const at = craftingTable.position;
        await goToPosition(bot, at.x, at.y, at.z, 3);
    }

    const recipe = recipes[0];
    console.log('crafting...');
    //Check that the agent has sufficient items to use the recipe `num` times.
    const inventory = world.getInventoryCounts(bot); //Items in the agents inventory
    const requiredIngredients = mc.ingredientsFromPrismarineRecipe(recipe); //Items required to use the recipe once.
    const craftLimit = mc.calculateLimitingResource(inventory, requiredIngredients);
    
    try {
        // One craft at a time, with a resync in between. mineflayer sends the clicks of the next craft before the
        // server's replies to the last one have arrived, the server answers clicks made on an old view with a full
        // inventory update, and mineflayer then takes that old view as current. From the second craft on it put
        // items in the wrong slots, crafted fewer than asked, or crafted something else entirely.
        const times = Math.min(craftLimit.num, num);
        for (let i = 0; i < times; i++) {
            if (bot.interrupt_code) break; // (y1d) a long run of crafts stops when told
            await opening(bot, () => bot.craft(recipe, 1, craftingTable));
            if (i < times - 1) await syncInventory(bot);
        }
    } catch (err) {
        await syncInventory(bot);
        log(bot, `Crafting ${itemName} failed: ${err.message}. You have ${world.getInventoryCounts(bot)[itemName] || 0} ${itemName}.`);
        if (placedTable) {
            await collectBlock(bot, 'crafting_table', 1);
        }
        return false;
    }
    await syncInventory(bot);
    if(craftLimit.num<num) log(bot, `Not enough ${craftLimit.limitingResource} to craft ${num}, crafted ${craftLimit.num}. You now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    else log(bot, `Successfully crafted ${itemName}, you now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    if (placedTable) {
        await collectBlock(bot, 'crafting_table', 1);
    }

    //Equip any armor the bot may have crafted.
    //There is probablly a more efficient method than checking the entire inventory but this is all mineflayer-armor-manager provides. :P
    bot.armorManager.equipAll(); 

    return true;
}

export async function wait(bot, milliseconds) {
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

export async function runCommand(bot, command) {
    /**
     * Run a server command like /fill, /setblock or /tp and get the server's reply. Needs cheats or operator permission. Prefer this over bot.chat for commands, since the reply says why a command failed. Errors are always reported. Success messages are too, unless the server has command feedback turned off, so an empty reply means the command did not fail.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} command, the command to run, with or without the leading slash.
     * @returns {Promise<string>} the server's reply, or an empty string if it did not reply.
     * @example
     * let reply = await skills.runCommand(bot, '/fill 10 64 10 14 64 14 oak_planks');
     * log(bot, reply); // "Successfully filled 25 block(s)"
     **/
    if (!command.startsWith('/')) command = '/' + command;
    const replies = [];
    const onMessage = (message, position) => {
        // command replies are system messages, but so are things like players joining and leaving
        if (position === 'chat' || /(joined|left) the game$/.test(message)) return;
        replies.push(message);
    };
    bot.on('messagestr', onMessage);
    bot.chat(command);
    // a reply arrives within a tick or two, then allow a moment for any extra lines
    const start = Date.now();
    while (replies.length === 0 && Date.now() - start < 300 && !bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    if (replies.length > 0) await new Promise(resolve => setTimeout(resolve, 50));
    bot.removeListener('messagestr', onMessage);
    const reply = replies.join('\n');
    if (reply) log(bot, `${command} -> ${reply}`);
    return reply;
}

export async function fillBlocks(bot, blockType, x1, y1, z1, x2, y2, z2) {
    /**
     * Fill a box with one block type. With cheats this is a single /fill, otherwise every block is placed by hand from the bottom layer up. Use "air" to clear a box.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to fill with. In cheat mode it can include a block state, like "oak_stairs[facing=north]".
     * @param {number} x1, the x coordinate of one corner of the box.
     * @param {number} y1, the y coordinate of one corner of the box.
     * @param {number} z1, the z coordinate of one corner of the box.
     * @param {number} x2, the x coordinate of the opposite corner.
     * @param {number} y2, the y coordinate of the opposite corner.
     * @param {number} z2, the z coordinate of the opposite corner.
     * @returns {Promise<boolean>} true if every block in the box was filled, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.fillBlocks(bot, "stone_bricks", p.x + 2, p.y, p.z, p.x + 6, p.y + 3, p.z);
     **/
    const [min_x, max_x] = [Math.floor(Math.min(x1, x2)), Math.floor(Math.max(x1, x2))];
    const [min_y, max_y] = [Math.floor(Math.min(y1, y2)), Math.floor(Math.max(y1, y2))];
    const [min_z, max_z] = [Math.floor(Math.min(z1, z2)), Math.floor(Math.max(z1, z2))];
    const volume = (max_x - min_x + 1) * (max_y - min_y + 1) * (max_z - min_z + 1);
    const block_name = blockType.split('[')[0];
    if (block_name !== 'air' && mc.getBlockId(block_name) == null && mc.getItemId(block_name) == null) {
        log(bot, `Cannot fill, ${block_name} is not a block type.`);
        return false;
    }

    if (bot.modes.isOn('cheat')) {
        const reply = await runCommand(bot, `/fill ${min_x} ${min_y} ${min_z} ${max_x} ${max_y} ${max_z} ${blockType}`);
        // the reply can't be relied on, so check the corners that are close enough to read
        await new Promise(resolve => setTimeout(resolve, 150));
        const corners = [bot.blockAt(Vec3(min_x, min_y, min_z)), bot.blockAt(Vec3(max_x, max_y, max_z))].filter(block => block);
        const filled = corners.every(block => block.name === block_name);
        if (!filled) log(bot, `Fill failed, the block at ${corners.find(block => block.name !== block_name).position} is not ${block_name}.`);
        else if (/no blocks were filled/i.test(reply)) log(bot, `That is not an error, the box was already ${block_name}.`);
        else log(bot, `Filled (${min_x}, ${min_y}, ${min_z}) to (${max_x}, ${max_y}, ${max_z}) with ${blockType}.`);
        return filled;
    }

    const max_volume = 1000;
    if (volume > max_volume) {
        log(bot, `Cannot fill ${volume} blocks by hand, the limit is ${max_volume}. Fill a smaller box.`);
        return false;
    }
    let placed = 0;
    let already = 0;
    let failed = [];
    for (let y = min_y; y <= max_y; y++) {
        for (let x = min_x; x <= max_x; x++) {
            for (let z = min_z; z <= max_z; z++) {
                if (bot.interrupt_code) return false;
                const existing = bot.blockAt(Vec3(x, y, z));
                if (existing && existing.name === block_name) {
                    already++;
                    continue;
                }
                const success = await placeBlock(bot, blockType, x, y, z);
                if (success) placed++;
                else if (bot.blockAt(Vec3(x, y, z))?.name === block_name) already++; // something else placed it first
                else failed.push(`(${x}, ${y}, ${z})`);
            }
        }
    }
    log(bot, `Filled ${placed} of ${volume} blocks with ${block_name}.`
        + (already > 0 ? ` ${already} were already ${block_name}.` : '')
        + (failed.length > 0 ? ` Failed at ${failed.length} positions: ${failed.slice(0, 20).join(' ')}` : ''));
    return failed.length === 0;
}

/** Opens a furnace, or says why not and returns null. (y1d) */
async function openFurnaceAt(bot, furnaceBlock) {
    if (!withinReach(bot, furnaceBlock, 5)) {
        log(bot, `Could not get to the furnace at ${furnaceBlock.position}.`);
        return null;
    }
    try {
        return await opening(bot, () => bot.openFurnace(furnaceBlock));
    } catch (err) {
        if (!bot.interrupt_code) log(bot, `The furnace at ${furnaceBlock.position} did not open.`);
        return null;
    }
}

export async function smeltItem(bot, itemName, num=1, furnace_block=null) {
    /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to smelt. Ores must contain "raw" like raw_iron.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @param {Block} furnace_block, the furnace to smelt in. Defaults to the nearest one, or one placed from the inventory.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/

    if (!mc.isSmeltable(itemName)) {
        log(bot, `Cannot smelt ${itemName}. Hint: make sure you are smelting the 'raw' item.`);
        return false;
    }

    let placedFurnace = false;
    let furnaceBlock = undefined;
    const furnaceRange = 16;
    furnaceBlock = furnace_block ?? world.getNearestBlock(bot, 'furnace', furnaceRange);
    if (!furnaceBlock){
        // Try to place furnace
        let hasFurnace = world.getInventoryCounts(bot)['furnace'] > 0;
        if (hasFurnace) {
            let pos = world.getNearestFreeSpace(bot, 1, furnaceRange);
            await placeBlock(bot, 'furnace', pos.x, pos.y, pos.z);
            furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
            placedFurnace = true;
        }
    }
    if (!furnaceBlock){
        log(bot, `There is no furnace nearby and you have no furnace.`)
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        if (furnace_block) await goToPosition(bot, furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 3);
        else await goToNearestBlock(bot, 'furnace', 4, furnaceRange);
    }
    bot.modes.pause('unstuck');
    // (y1d) asked before the furnace is opened: no window is opened for nothing
    let inv_counts = world.getInventoryCounts(bot);
    if (!inv_counts[itemName] || inv_counts[itemName] < num) {
        log(bot, `You do not have enough ${itemName} to smelt.`);
        if (placedFurnace)
            await collectBlock(bot, 'furnace', 1);
        return false;
    }
    await bot.lookAt(furnaceBlock.position);

    console.log('smelting...');
    const furnace = await openFurnaceAt(bot, furnaceBlock);
    if (!furnace) return false;
    // (y1d) every way out of here closes the furnace: an open window keeps the inventory from being read again
    const leave = async () => {
        try { await bot.closeWindow(furnace); } catch (err) { /* closed already */ }
        if (placedFurnace) await collectBlock(bot, 'furnace', 1);
        return false;
    };
    // what the last one to use the furnace left in its output is taken out: of another kind it stops the
    // furnace, and of the same kind it would be counted as smelted here
    if (furnace.outputItem()) {
        const left = await furnace.takeOutput();
        if (left) log(bot, `Took ${left.count} ${left.name} that was already in the furnace's output.`);
    }
    // check if the furnace is already smelting something
    let input_item = furnace.inputItem();
    if (input_item && input_item.type !== mc.getItemId(itemName) && input_item.count > 0) {
        // a furnace that burns is somebody's work. A cold one only has leftovers in it
        const lit = bot.blockAt(furnaceBlock.position)?.getProperties?.().lit;
        if (lit === true || lit === 'true') {
            log(bot, `The furnace is currently smelting ${mc.getItemName(input_item.type)}. Wait for it, use another furnace, or empty this one with clearFurnace.`);
            return await leave();
        }
        const left = await furnace.takeInput();
        log(bot, `Took ${left?.count ?? input_item.count} ${mc.getItemName(input_item.type)} that was left in the cold furnace's input.`);
    }

    // fuel the furnace
    if (!furnace.fuelItem()) {
        let fuel = mc.getSmeltingFuel(bot);
        if (!fuel) {
            log(bot, `You have no fuel to smelt ${itemName}, you need coal, charcoal, or wood.`);
            return await leave();
        }
        log(bot, `Using ${fuel.name} as fuel.`);

        const put_fuel = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));

        if (fuel.count < put_fuel) {
            log(bot, `You don't have enough ${fuel.name} to smelt ${num} ${itemName}; you need ${put_fuel}.`);
            return await leave();
        }
        await furnace.putFuel(fuel.type, null, put_fuel);
        log(bot, `Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`);
        console.log(`Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`)
    }
    // put the items in the furnace
    await furnace.putInput(mc.getItemId(itemName), null, num);
    // wait for the items to smelt
    let total = 0;
    let smelted_item = null;
    await new Promise(resolve => setTimeout(resolve, 200));
    let last_collected = Date.now();
    while (total < num) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (furnace.outputItem()) {
            smelted_item = await furnace.takeOutput();
            if (smelted_item) {
                total += smelted_item.count;
                last_collected = Date.now();
            }
        }
        if (Date.now() - last_collected > 11000) {
            break; // if nothing has been collected in 11 seconds, stop
        }
        if (bot.interrupt_code) {
            break;
        }
    }
    // take all remaining in input/fuel slots
    if (furnace.inputItem()) {
        await furnace.takeInput();
    }
    if (furnace.fuelItem()) {
        await furnace.takeFuel();
    }

    await bot.closeWindow(furnace);
    await syncInventory(bot);

    if (placedFurnace) {
        await collectBlock(bot, 'furnace', 1);
    }
    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}.`);
        return false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smelted_item.type)}.`);
        return false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smelted_item.type)}.`);
    return true;
}

export async function clearNearestFurnace(bot, furnace_block=null) {
    /**
     * Clears the nearest furnace of all items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Block} furnace_block, the furnace to clear. Defaults to the nearest one.
     * @returns {Promise<boolean>} true if the furnace was cleared, false otherwise.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    let furnaceBlock = furnace_block ?? world.getNearestBlock(bot, 'furnace', 32);
    if (!furnaceBlock) {
        log(bot, `No furnace nearby to clear.`);
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        if (furnace_block) await goToPosition(bot, furnaceBlock.position.x, furnaceBlock.position.y, furnaceBlock.position.z, 3);
        else await goToNearestBlock(bot, 'furnace', 4, 32);
    }

    console.log('clearing furnace...');
    const furnace = await openFurnaceAt(bot, furnaceBlock);
    if (!furnace) return false;
    // take the items out of the furnace
    let smelted_item, intput_item, fuel_item;
    if (furnace.outputItem())
        smelted_item = await furnace.takeOutput();
    if (furnace.inputItem())
        intput_item = await furnace.takeInput();
    if (furnace.fuelItem())
        fuel_item = await furnace.takeFuel();
    try { await bot.closeWindow(furnace); } catch (err) { /* closed already */ } // (y1d) it was left open
    await syncInventory(bot);
    let smelted_name = smelted_item ? `${smelted_item.count} ${smelted_item.name}` : `0 smelted items`;
    let input_name = intput_item ? `${intput_item.count} ${intput_item.name}` : `0 input items`;
    let fuel_name = fuel_item ? `${fuel_item.count} ${fuel_item.name}` : `0 fuel items`;
    log(bot, `Cleared furnace, received ${smelted_name}, ${input_name}, and ${fuel_name}.`);
    return true;

}


// ---- ranged fighting -------------------------------------------------------------------------------------------

function hasBow(bot) {
    const items = bot.inventory.items();
    const off = bot.inventory.slots[45];
    return items.some(i => i.name === 'bow') && (items.some(i => i.name.includes('arrow')) || (off && off.name.includes('arrow')));
}

export function hasMeleeWeapon(bot) {
    return bot.inventory.items().some(i => i.name.includes('sword') || (i.name.includes('axe') && !i.name.includes('pickaxe')));
}

function entityAlive(bot, entity) {
    if (!entity || bot.entities[entity.id] !== entity || entity.isValid === false) return false;
    // (y1b) a mob is dead at the blow that takes its health to nothing, and has dropped what it drops. The server
    // takes it away a second later, when it has fallen over: a second that used to be spent swinging at it
    const health = entity.type === 'player' ? null : entity.metadata?.[9];
    return !(typeof health === 'number' && health <= 0);
}

/** The look direction that lands a fully drawn arrow on a point, or null when it is out of reach. */
function bowAim(bot, point, speed = 3, from = null) {
    const eye = (from ?? bot.entity.position).offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const dx = point.x - eye.x, dz = point.z - eye.z, dy = point.y - eye.y;
    const dist = Math.hypot(dx, dz);
    const yaw = Math.atan2(-dx, -dz);
    let best = null;
    // (y1a) a target more than 40 degrees up (a phantom circling overhead) is out of the flat shots looked through
    // for everything else: for it, the steep ones from the line to it upward, in finer steps, since up there a
    // quarter of a degree is most of a block
    const up = Math.atan2(dy, dist) * 180 / Math.PI;
    const [low, high, by] = up > 40 ? [Math.floor(up), 89, 0.1] : [-80, 45, 0.25];
    for (let deg = low; deg <= high; deg += by) {
        const pitch = deg * Math.PI / 180;
        let vx = speed * Math.cos(pitch), vy = speed * Math.sin(pitch), x = 0, y = 0, px = 0, py = 0, t = 0;
        while (x < dist && t < 100) { px = x; py = y; x += vx; y += vy; vx *= 0.99; vy = vy * 0.99 - 0.05; t++; }
        if (x < dist) continue;
        const f = x === px ? 0 : (dist - px) / (x - px);
        const miss = Math.abs(py + (y - py) * f - dy);
        if (!best || miss < best.miss) best = { yaw, pitch, ticks: t, miss };
    }
    return best && best.miss < 0.75 ? best : null;
}

/** True when nothing solid is on the straight line from the bot's eyes to the point. */
function clearShot(bot, point, over_fences = false, from = null) {
    const eye = (from ?? bot.entity.position).offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    const delta = point.minus(eye);
    const len = delta.norm();
    const steps = Math.ceil(len / 0.4);
    for (let i = 1; i < steps; i++) {
        const p = eye.plus(delta.scaled(i / steps));
        const block = bot.blockAt(p);
        if (block && block.boundingBox === 'block' && !(over_fences && /fence|wall|pane|bars/.test(block.name))) return false;
    }
    return true;
}

/** True when an arrow fired at (yaw, pitch, speed) reaches target_pos without hitting a solid block along its arc. */
function clearArc(bot, yaw, pitch, speed, ticks, target_pos, over_fences = true, from = null) {
    const eye = (from ?? bot.entity.position).offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    let vx = -Math.sin(yaw) * Math.cos(pitch) * speed;
    let vy = Math.sin(pitch) * speed;
    let vz = -Math.cos(yaw) * Math.cos(pitch) * speed;
    let x = eye.x, y = eye.y, z = eye.z;
    const max_t = Math.min(ticks + 1, 80);
    for (let t = 0; t < max_t; t++) {
        for (let s = 1; s <= 3; s++) {
            const px = x + vx * (s / 3);
            const py = y + vy * (s / 3);
            const pz = z + vz * (s / 3);
            // stop once near the target so its own ledge/pen lip never causes a false block
            if (target_pos && Math.hypot(px - target_pos.x, pz - target_pos.z) < 1.5 && Math.abs(py - target_pos.y) < 1.8) {
                return true;
            }
            const block = bot.blockAt(new Vec3(px, py, pz));
            if (block && block.boundingBox === 'block' && !(over_fences && /fence|wall|pane|bars/.test(block.name))) {
                return false;
            }
        }
        x += vx; y += vy; z += vz;
        vx *= 0.99; vy = vy * 0.99 - 0.05; vz *= 0.99;
    }
    return true;
}

/** Returns bowAim when the arrow's ballistic arc also clears blocks (ceilings, overhangs, posts), else null. */
function canHitWithBow(bot, point, speed = 3, over_fences = true, from = null) {
    const aim = bowAim(bot, point, speed, from);
    if (!aim) return null;
    return clearArc(bot, aim.yaw, aim.pitch, speed, aim.ticks, point, over_fences, from) ? aim : null;
}

function aimPoint(entity) {
    return entity.position.offset(0, (entity.height ?? 1.8) * 0.65, 0);
}

/**
 * Draws the bow fully and shoots one arrow at the entity, leading it by how it moved while the bow was drawn.
 * Returns false when no shot could be made.
 */
async function shootArrow(bot, entity) {
    const bow_item = bot.inventory.items().find(i => i.name === 'bow');
    if (!bow_item) return false;
    if (bot.heldItem?.name !== 'bow') await bot.equip(bow_item, 'hand');
    if (!bowAim(bot, aimPoint(entity))) return false;
    bot.activateItem();
    const start = Date.now();
    let from = entity.position.clone(), from_t = start, vel = new Vec3(0, 0, 0);
    let aim = null;
    while (Date.now() - start < 1150) {
        if (!entityAlive(bot, entity) || bot.interrupt_code) break;
        const now = Date.now();
        // (y2e) what will be on the bot in half a second is shot at now, half drawn: at that range the arrow does not
        // miss, and a full draw is let go with the thing already there. A phantom comes down at 12 blocks a second
        if (now - start >= 400) {
            const to_bot = bot.entity.position.minus(entity.position);
            const dist = to_bot.norm();
            const nearing = dist > 0.1 ? vel.dot(to_bot) / dist * 20 : 0; // blocks a second
            if (dist < 3.5 || (nearing > 1 && (dist - 3) / nearing < 0.5)) break;
        }
        if (now - from_t >= 300) {
            vel = entity.position.minus(from).scaled(50 / (now - from_t)); // blocks a tick
            if (entity.name !== 'phantom') vel.y = 0; // (y1a) a phantom comes down at the bot: its height is most of its movement
            from = entity.position.clone(); from_t = now;
        }
        let point = aimPoint(entity);
        aim = bowAim(bot, point);
        if (aim) aim = bowAim(bot, point.plus(vel.scaled(aim.ticks))) ?? aim;
        if (aim) await bot.look(aim.yaw, aim.pitch, true);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (aim) await bot.look(aim.yaw, aim.pitch, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    bot.deactivateItem();
    await new Promise(resolve => setTimeout(resolve, 150));
    return !!aim;
}

/**
 * Fights an entity with the bow until it is dead, it comes into sword reach, the arrows run out or no shot can be made.
 * Returns 'dead', 'close', 'interrupted' or 'blocked'.
 */
async function shootUntilDead(bot, entity, melee_range = 0, look_for_shot = true) {
    let blocked = 0;
    while (entityAlive(bot, entity)) {
        if (bot.interrupt_code) return 'interrupted';
        if (!hasBow(bot)) return 'blocked';
        if (melee_range && bot.entity.position.distanceTo(entity.position) < melee_range) return 'close';
        if (!clearShot(bot, aimPoint(entity)) || !bowAim(bot, aimPoint(entity))) {
            // step to another spot nearby and look again
            if (!look_for_shot || ++blocked > 8) return 'blocked';
            const p = bot.entity.position;
            const movements = new pf.Movements(bot);
            movements.canDig = false; movements.allow1by1towers = false; movements.scafoldingBlocks = [];
            bot.pathfinder.setMovements(movements);
            const goal = new pf.goals.GoalNear(p.x + Math.round(Math.random() * 6 - 3), p.y, p.z + Math.round(Math.random() * 6 - 3), 0);
            try { await Promise.race([bot.pathfinder.goto(goal), new Promise(resolve => setTimeout(resolve, 3000))]); } catch (err) {/* no way there */}
            bot.pathfinder.stop();
            continue;
        }
        blocked = 0;
        await shootArrow(bot, entity);
    }
    return 'dead';
}

// ---- fighting archers ------------------------------------------------------------------------------------------

const ARCHERS = ['skeleton', 'stray', 'bogged'];

function headPoint(entity) {
    return entity.position.offset(0, (entity.height ?? 1.8) * 0.9, 0);
}

/** Where to aim at an archer: the body if both straight line and arc clear, else the head. */
function duelPoint(bot, entity, from = null) {
    const body = aimPoint(entity);
    return clearShot(bot, body, false, from) && canHitWithBow(bot, body, 3, true, from) ? body : headPoint(entity);
}

/** True when the bot has a bow and arrows for it. */
export function canShoot(bot) {
    return hasBow(bot);
}

// ---- what flies and shoots: ghasts and blazes ----
// A sword does not reach them and they need no path to the bot, so the bow is the only answer. Before this the
// bow was drawn for skeletons only, and a bot with a bow stood under a ghast until it died.
// (y1a) and phantoms: nothing shot at them, and a bot with a bow stood under one until the arena ended.
const FLYERS = ['ghast', 'blaze', 'phantom'];

/**
 * True for a slime or a magma cube the bot has no quarrel with. It hops slowly and harms only by touch, and going
 * at one took a bot out of a safe spot, down a cave or across a lava shore, into a fight it could not win. So
 * self_defense swipes at one in reach without stopping, and it is fought when the bot has just been hit with it at
 * its side. With aggression on, one within 8 blocks is an enemy like any other: aggression goes only to what there
 * is a short plain walk to (world.isEasyPath), which is what keeps the bot out of the cave and off the shore now.
 */
export function farCube(bot, entity) {
    if (entity?.name !== 'slime' && entity?.name !== 'magma_cube') return false;
    const distance = entity.position.distanceTo(bot.entity.position);
    const hit_by_it = Date.now() - bot.lastDamageTime < 3000 && distance < 3.5;
    const sought = distance < 8 && !!bot.modes?.isOn('aggression');
    return !hit_by_it && !sought;
}

/**
 * (y1a) True for a ghast or a phantom that is not within a sword's reach: there is no walking up to it, and a path
 * "to" it is a bridge or a tower built toward where it hangs. Without a bow such a one is not fought and not run
 * from: the reflexes hit its fireball back, or hit it when it swoops.
 */
export function aloft(bot, entity) {
    if (entity?.name !== 'ghast' && entity?.name !== 'phantom') return false;
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const half = (entity.height ?? 1) / 2;
    return entity.position.offset(0, half, 0).distanceTo(eye) > 3.5 + half;
}

/** (y2a) True for a mob with no floor within three blocks under it: there is no walking up to where it is. */
export function inMidAir(bot, entity) {
    for (let dy = 0; dy <= 3; dy++) {
        const block = bot.blockAt(entity.position.offset(0, -0.1 - dy, 0));
        if (!block || block.boundingBox === 'block') return false;
    }
    return true;
}

export function isFlyer(entity) {
    return FLYERS.includes(entity?.name);
}

/** The ghasts and blazes the bot has a line to within the range, nearest first. */
export function flyersInSight(bot, range = 48) {
    const me = bot.entity.position;
    return Object.values(bot.entities)
        .filter(e => FLYERS.includes(e.name) && e.isValid !== false && mc.isHostile(e) && e.position.distanceTo(me) <= range && clearShot(bot, aimPoint(e), true))
        .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/**
 * (y2e) What walks at the bot and can be shot on its way: hostile, in sight, further off than a few steps, with a
 * creeper first (it is the one that must not arrive) and then the nearest. Archers are not among them: they are
 * duelled from behind the shield (fightArchers). Nothing when the arrows are few: those are for what only an
 * arrow reaches.
 */
const SHOOT_WALKERS_TO = 26, SHOOT_WALKERS_FROM = 7;
// An arrow takes 1.3 s to draw and the sword 0.4 s more to have in hand, and a blow lands from 3 blocks: what will
// be that near by then is met with the sword, not shot at. How fast each comes is measured, since kinds differ (a
// zombie 2.3 blocks a second, a vindicator 5.3): never taken for slower than a zombie, and for fast until measured.
const ARROW_S = 1.7, COMES_AT_LEAST = 2.5, COMES_UNKNOWN = 5.5;
const nearing = new Map(); // entity id -> { d, t, speed }
function comingSpeed(bot, e) {
    const now = Date.now(), d = e.position.distanceTo(bot.entity.position);
    let seen = nearing.get(e.id);
    if (!seen) {
        if (nearing.size > 300) nearing.clear();
        nearing.set(e.id, seen = { d, t: now, speed: null });
    }
    else if (now - seen.t >= 300) {
        const speed = (seen.d - d) / ((now - seen.t) / 1000);
        // the fastest of the last few seconds: one that stood for a moment has not become slow
        seen.speed = now - seen.t > 4000 || seen.speed === null ? speed : Math.max(speed, seen.speed * 0.85);
        seen.d = d; seen.t = now;
    }
    return seen.speed === null ? COMES_UNKNOWN : Math.max(seen.speed, COMES_AT_LEAST);
}
function arrivesSoon(bot, e) {
    return e.position.distanceTo(bot.entity.position) < 3.5 + comingSpeed(bot, e) * ARROW_S;
}
/**
 * (y2e) True when something that hits by hand will be on the bot before an arrow could be let go and the sword
 * taken, or a witch or a pillager has the bot inside its own reach: standing there with a bow is a duel they win,
 * and the bot with a sword runs at them (meleeFight) as it does at an archer when it has no shield.
 */
export function walkerArrives(bot) {
    const me = bot.entity.position;
    const armed = hasMeleeWeapon(bot);
    for (const e of Object.values(bot.entities)) {
        if (e === bot.entity || e.position.distanceTo(me) > 16 || !mc.isHostile(e) || FLYERS.includes(e.name) || ARCHERS.includes(e.name) || !entityAlive(bot, e)) continue;
        if (RANGED_MOBS.includes(e.name)) { if (armed && e.position.distanceTo(me) < 11 && Math.abs(e.position.y - me.y) < 3) return true; }
        else if (arrivesSoon(bot, e)) return true;
    }
    return false;
}
export function walkersToShoot(bot) {
    const arrows = bot.inventory.items().filter(i => i.name.includes('arrow')).reduce((sum, i) => sum + i.count, 0) + (bot.inventory.slots[45]?.name.includes('arrow') ? bot.inventory.slots[45].count : 0);
    if (arrows < 12) return [];
    const me = bot.entity.position;
    const rank = (e) => e.position.distanceTo(me) - (e.name === 'creeper' ? 100 : 0);
    return Object.values(bot.entities)
        .filter(e => e !== bot.entity && mc.isHostile(e) && !FLYERS.includes(e.name) && !ARCHERS.includes(e.name) && e.name !== 'enderman' && !farCube(bot, e) && entityAlive(bot, e)
            && e.position.distanceTo(me) <= SHOOT_WALKERS_TO && e.position.distanceTo(me) >= SHOOT_WALKERS_FROM && Math.abs(e.position.y - me.y) < 8
            && (RANGED_MOBS.includes(e.name) ? e.position.distanceTo(me) >= 11 || !hasMeleeWeapon(bot) : !arrivesSoon(bot, e))
            && clearShot(bot, aimPoint(e), true) && !!bowAim(bot, aimPoint(e)))
        .sort((a, b) => rank(a) - rank(b));
}

/**
 * (y2e) True when a creeper is on its way and can be shot, and the bot is whole enough to take an arrow for it:
 * the creeper comes before an archer then. An arrow costs a few hearts, and the creeper arriving costs the
 * ground the bot stands on, and the bot with no shield.
 */
export function creeperComing(bot) {
    return bot.health >= 12 && walkersToShoot(bot)[0]?.name === 'creeper';
}

/**
 * Shoots the ghasts and blazes in sight, the nearest first, until none is left in sight, the arrows are gone, or
 * something walks into sword reach. Between arrows it steps aside: a ghast's fireball flies straight at where the
 * bot stood when it was fired.
 * (y2e) With `walkers`, what walks at the bot is shot first, while it is still on its way (walkersToShoot).
 * Returns 'done', 'close', 'blocked', 'hurt' or 'interrupted'.
 */
export async function shootFlyers(bot, retreat_health = 0, walkers = false) {
    const began = Date.now();
    let side = 1, dry = 0;
    const stop = (outcome) => { bot.setControlState('left', false); bot.setControlState('right', false); return outcome; };
    bot.modes.pause('unstuck');
    while (Date.now() - began < 90000) {
        if (bot.interrupt_code) return stop('interrupted');
        if (!hasBow(bot)) return stop('blocked');
        if (retreat_health && bot.health < retreat_health) return stop('hurt');
        if (world.getNearestEntityWhere(bot, e => e.name === 'creeper', 6.5)) return stop('close');
        if (world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !FLYERS.includes(e.name), 5)) return stop('close');
        // (y2e) what will be here before the next arrow is met with the sword in hand
        if (walkers && walkerArrives(bot)) { await weaponInHand(bot); return stop('close'); }
        // (y2e) an archer that has the bot in sight is answered from behind the shield, not with the back to it
        if (walkers && archersInSight(bot, 32).length && !creeperComing(bot)) return stop('close');
        const target = (walkers ? walkersToShoot(bot)[0] : null) ?? flyersInSight(bot, 56)[0];
        if (!target) return stop('done');
        if (!bowAim(bot, aimPoint(target))) {
            // out of the bow's reach: wait a moment for it to come nearer, and give up if it does not
            if (++dry > 10) return stop('blocked');
            await new Promise(resolve => setTimeout(resolve, 500));
            continue;
        }
        dry = 0;
        await shootArrow(bot, target);
        // a short step to one side, when there is ground to step on
        const yaw = bot.entity.yaw + side * Math.PI / 2;
        const to = bot.entity.position.offset(-Math.sin(yaw) * 1.5, 0, -Math.cos(yaw) * 1.5);
        if (safeToStand(bot, to.floored().offset(0.5, 0, 0.5))) {
            const key = side > 0 ? 'left' : 'right';
            bot.setControlState(key, true);
            await new Promise(resolve => setTimeout(resolve, 350));
            bot.setControlState(key, false);
        }
        side = -side;
    }
    return stop('done');
}

// ---- eating to heal ----
/** True when eating now would bring health back: hurt, not full, and something good to eat. */
export function shouldEatToHeal(bot) {
    return bot.health <= 12 && bot.food < 18 && !!foodItem(bot);
}

/** Eats until the stomach is full enough for health to come back, or the food is gone. Whatever is wasted. */
export async function eatToHeal(bot) {
    for (let i = 0; i < 4 && bot.food < 18 && !bot.interrupt_code; i++)
        if (!await eatNow(bot)) return false;
    return true;
}

/** The archers that have a clear line to the bot, and so can shoot it and be shot, nearest first. */
export function archersInSight(bot, range = 40) {
    const me = bot.entity.position;
    return Object.values(bot.entities)
        .filter(e => ARCHERS.includes(e.name) && e.isValid !== false && e.position.distanceTo(me) <= range && clearShot(bot, headPoint(e), true))
        .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me));
}

/**
 * Where a shield should face to have every one of the archers in front of it: the middle of the arc they are spread
 * over. `spread` is half that arc in radians: a shield stops what comes from less than a quarter turn off its facing.
 */
function shieldFacing(bot, archers) {
    const me = bot.entity.position;
    const bearings = archers.map(e => Math.atan2(e.position.x - me.x, e.position.z - me.z)).sort((a, b) => a - b);
    let gap = -1, mid = 0;
    for (let i = 0; i < bearings.length; i++) {
        const a = bearings[i], b = i + 1 < bearings.length ? bearings[i + 1] : bearings[0] + 2 * Math.PI;
        if (b - a > gap) { gap = b - a; mid = (a + b) / 2; }
    }
    const centre = mid + Math.PI;
    const dir = new Vec3(Math.sin(centre), 0, Math.cos(centre));
    return { dir, yaw: Math.atan2(-dir.x, -dir.z), spread: (2 * Math.PI - gap) / 2 };
}

/**
 * Fights the archers in sight with the bow from behind the shield. A skeleton shoots one second after it starts to
 * draw, and the draw shows on it, so the bot knows when the next arrow is due. It keeps the shield up, facing so that
 * every archer is in front of it (backing off until they are), and draws its own bow only in the gaps, letting go part
 * drawn when an arrow is due. Without a shield it just shoots.
 * Returns 'done' (no archer in sight any more), 'close' (something came into sword reach), 'blocked' or 'interrupted'.
 */
async function archerDuel(bot, wanted = null, range = 40, retreat_health = 0, allow_reposition = true) {
    const GUARD = 500; // ms a raised shield takes to start stopping arrows, and a little for the trip to the server
    const shield = shieldInOffhand(bot);
    const seen = new Map();
    const bad_targets = new Set(); // archers whose shots from this spot keep missing or hitting obstacles
    let health = bot.health, face_was = null, last_eat = 0;
    let hand = 'none', draw_start = 0, last_shot = Date.now(), target = null, shots = 0, draws_seen = 0;
    let target_shots = 0, target_misses = 0, last_shot_target = null;
    const onHurt = (e) => {
        if (e && (e === target || e === last_shot_target)) target_misses = 0;
    };
    bot.on('entityHurt', onHurt);
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const lower = () => { if (hand !== 'none') { bot.deactivateItem(); hand = 'none'; } };
    const finish = (outcome) => {
        bot.off('entityHurt', onHurt);
        lower();
        bot.in_duel = false;
        bot.setControlState('back', false);
        return outcome;
    };
    try {
        const bow_item = bot.inventory.items().find(i => i.name === 'bow');
        if (!bow_item) return finish('blocked');
        if (bot.heldItem?.name !== 'bow') await bot.equip(bow_item, 'hand');
        bot.modes.pause('unstuck'); // standing behind a shield is not being stuck
        bot.in_duel = shield; // self_preservation does not run from arrows a shield is stopping
        while (true) {
            if (bot.interrupt_code) return finish('interrupted');
            if (!hasBow(bot)) return finish('blocked');
            if (retreat_health && !shield && bot.health < retreat_health) return finish('hurt');
            const now = Date.now();
            const me = bot.entity.position;
            const archers = archersInSight(bot, range);
            if (!archers.length) return finish('done');
            // what walks up is the sword's business, and sooner so than an archer: a creeper at 5 blocks is too late
            if (world.getNearestEntityWhere(bot, e => e.name === 'creeper', 6.5)) return finish('close');
            if (hasMeleeWeapon(bot) && (world.getNearestEntityWhere(bot, e => mc.isHostile(e), 5)
                || world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name), 8)
                || world.getNearestEntityWhere(bot, e => (WALKERS[e.name] ?? 0) >= 2 && mc.isHostile(e) && arrivesSoon(bot, e), 16))) return finish('close'); // (y2e) 8 blocks is a second and a half of a vindicator
            if (now - last_shot > 20000) return finish('blocked');

            // when the next arrow is due, in ms from now
            const waited = now - last_shot;
            const hold_range = bot.health > 10 && waited > 3000 ? (waited > 6000 ? 10 : 15) : 22;
            let due = Infinity;
            for (const e of archers) {
                let s = seen.get(e.id);
                const seen_before = !!s;
                if (!s) seen.set(e.id, s = { drawing: false, draw_start: 0, shot_at: 0, from: e.position.clone(), from_t: now, vel: new Vec3(0, 0, 0) });
                const drawing = !!((e.metadata?.[8] ?? 0) & 1);
                const first = !seen_before;
                // one already drawing when first seen may be about to let go
                if (drawing && !s.drawing) { s.draw_start = first ? now - 700 : now; draws_seen++; }
                if (!drawing && s.drawing) s.shot_at = now;
                s.drawing = drawing;
                if (now - s.from_t >= 300) {
                    s.vel = e.position.minus(s.from).scaled(50 / (now - s.from_t)); // blocks a tick
                    s.vel.y = 0;
                    s.from = e.position.clone(); s.from_t = now;
                }
                const flight = e.position.distanceTo(me) / 1.6 * 50;
                let t = drawing ? s.draw_start + 1000 + flight - now : 1000 + flight;
                if (now < s.shot_at + flight + 150) t = 0; // its arrow is in the air
                // arrows from far off mostly miss: they do not hold the bow back. with many archers there may never
                // be a gap between all their arrows, so a bot in good health that has waited takes its shot under
                // the far ones' fire, and later under all but the nearest's: behind the shield for ever wins nothing
                if (e.position.distanceTo(me) <= hold_range) due = Math.min(due, Math.max(0, t));
            }
            health = bot.health;
            if (!shield) due = Infinity;
            const face = shieldFacing(bot, archers);

            // hurt, with few archers left near: eating costs an arrow or two and gives back more than that
            if (hand !== 'draw' && bot.health <= 10 && bot.food < 20 && now - last_eat > 10000 && foodItem(bot)
                && archers.filter(e => e.position.distanceTo(me) <= 22).length <= 2) {
                lower();
                bot.setControlState('back', false);
                await eatNow(bot);
                last_eat = Date.now();
                const bow = bot.inventory.items().find(i => i.name === 'bow');
                if (bow && bot.heldItem?.name !== 'bow') await bot.equip(bow, 'hand');
                health = bot.health;
                continue;
            }
            face_was = face;

            if (hand === 'draw') {
                const held = now - draw_start;
                const t = Math.max(0, held - 50) / 1000;
                const speed = 3 * Math.min(1, (t * t + 2 * t) / 3);
                let aim = null;
                if (entityAlive(bot, target) && speed > 0.3) {
                    const point = duelPoint(bot, target);
                    aim = bowAim(bot, point, speed);
                    const vel = seen.get(target.id)?.vel;
                    if (aim && vel) aim = bowAim(bot, point.plus(vel.scaled(aim.ticks)), speed) ?? aim;
                }
                if (aim) await bot.look(aim.yaw, aim.pitch, true);
                if (held >= 1100 || due <= GUARD || !entityAlive(bot, target)) {
                    bot.deactivateItem(); hand = 'none';
                    if (aim) {
                        shots++; last_shot = now;
                        // only count full-power shots toward miss detection; interrupted partial draws under fire are expected
                        if (target && held >= 800) {
                            last_shot_target = target;
                            target_shots++;
                            target_misses++;
                            if (allow_reposition && (target_misses >= 5 || target_shots >= 10)) {
                                bad_targets.add(target.id);
                                target = null;
                                target_shots = 0;
                                target_misses = 0;
                            }
                        }
                    }
                    await sleep(50);
                    if (shield) { await bot.look(face.yaw, 0, true); bot.activateItem(true); hand = 'shield'; }
                    continue;
                }
            }
            else {
                // with archers to more than one side, back off until the shield has them all in front of it
                const uncovered = shield && face.spread > 1.2;
                const room = uncovered && safeToStand(bot, me.minus(face.dir.scaled(0.8))) && safeToStand(bot, me.minus(face.dir.scaled(0.4)));
                if (room && due > 450) {
                    lower();
                    await bot.look(face.yaw, 0, true);
                    bot.setControlState('back', true);
                }
                else {
                    bot.setControlState('back', false);
                    let hittable = archers.filter(e => !bad_targets.has(e.id) && canHitWithBow(bot, duelPoint(bot, e), 3, true));
                    if (!hittable.length) {
                        if (allow_reposition) return finish('reposition');
                        // nowhere better to reposition: fall back to any bowAim target instead of dropping the shield in a loop
                        hittable = archers.filter(e => bowAim(bot, duelPoint(bot, e)));
                    }
                    if (!target || !hittable.includes(target)) {
                        target = wanted && hittable.includes(wanted) ? wanted : hittable[0] ?? null;
                        target_shots = 0;
                        target_misses = 0;
                    }
                    if (target && !room && due - GUARD >= 500 && bowAim(bot, duelPoint(bot, target))) {
                        lower();
                        bot.activateItem();
                        hand = 'draw'; draw_start = Date.now();
                    }
                    else if (shield) {
                        await bot.look(face.yaw, 0, true);
                        if (hand !== 'shield') { bot.activateItem(true); hand = 'shield'; }
                    }
                }
            }
            await sleep(50);
        }
    } catch (err) {
        console.log('archerDuel error:', err?.message ?? err);
        return finish(bot.interrupt_code ? 'interrupted' : 'blocked');
    }
}

export async function fightArchers(bot, stay = false) {
    /**
     * Fight the skeletons that have the bot in sight, with the bow and from behind the shield if there is one.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if no archer is left in sight.
     **/
    bot.modes.pause('self_defense');
    bot.modes.pause('aggression');
    bot.modes.pause('cowardice');
    const outcome = await duelRounds(bot, null, stay);
    if (outcome === 'done') log(bot, 'Dealt with the archers in sight.');
    return outcome === 'done';
}

/**
 * archerDuel, and when it has nobody left in sight or shots are blocked by ceiling/obstacles, steps to a spot with a
 * clear arc (moving closer when shots missed or arc was obstructed). Returns 'done' when there is none left,
 * 'no_shot' when one is left that no spot near has a line to, or what archerDuel returned when it did not finish.
 */
async function duelRounds(bot, wanted = null, stay = false) {
    const tried = new Set(); // spots that looked to have a line and had none: each is gone to once
    let allow_reposition = !stay;
    for (let round = 0; round < 16; round++) {
        const outcome = await archerDuel(bot, wanted, 40, 0, allow_reposition);
        if (bot.interrupt_code) return 'interrupted';
        if (outcome !== 'done' && outcome !== 'reposition') return outcome;
        // (z1) for a bot that is not to go after its enemies: it shoots from where it stands, and what it has no
        // line to from there is left
        if (stay) return archersInSight(bot, 40).length ? 'no_shot' : 'done';
        const me = bot.entity.position;
        const hidden = wanted && entityAlive(bot, wanted) ? wanted : Object.values(bot.entities)
            .filter(e => ARCHERS.includes(e.name) && e.isValid !== false && e.position.distanceTo(me) <= 44)
            .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me))[0];
        if (!hidden) return 'done';
        const cur_dist = me.distanceTo(hidden.position);
        const closer = outcome === 'reposition';
        let spot = null, best_score = Infinity;
        let advance = null, advance_dist = cur_dist - 2.5;
        for (let dx = -10; dx <= 10; dx++) {
            for (let dz = -10; dz <= 10; dz++) {
                if (dx === 0 && dz === 0) continue;
                for (const dy of [0, 1, -1]) {
                    const pos = new Vec3(Math.floor(me.x) + dx + 0.5, Math.floor(me.y) + dy, Math.floor(me.z) + dz + 0.5);
                    if (tried.has(`${pos.x},${pos.y},${pos.z}`) || !safeToStand(bot, pos)) continue;
                    const dist_to_target = pos.distanceTo(hidden.position);
                    const dist_from_me = pos.distanceTo(me);
                    // track a closer safe spot as fallback when the target is too far / under a low ceiling
                    if (dist_to_target < advance_dist) {
                        advance_dist = dist_to_target;
                        advance = pos;
                    }
                    if (!clearShot(bot, headPoint(hidden), true, pos)) continue;
                    if (!canHitWithBow(bot, headPoint(hidden), 3, true, pos)) continue;
                    if (closer && dist_to_target > cur_dist - 1.5 && dist_from_me < 3) continue;
                    const score = closer ? dist_to_target + dist_from_me * 0.25 : dist_from_me;
                    if (score < best_score) { best_score = score; spot = pos; }
                    break;
                }
            }
        }
        if (!spot) spot = advance;
        if (!spot) {
            // if we're stuck on a small platform with archers still in sight, fight from here rather than dropping shield
            if (closer && allow_reposition && archersInSight(bot, 40).length > 0) {
                allow_reposition = false;
                continue;
            }
            return 'no_shot';
        }
        allow_reposition = true;
        tried.add(`${spot.x},${spot.y},${spot.z}`);
        const movements = new pf.Movements(bot);
        movements.canDig = false; movements.allow1by1towers = false; movements.scafoldingBlocks = [];
        bot.pathfinder.setMovements(movements);
        // the walk is called off when the archer is gone or the bot is no longer where it set out from (moved by
        // the server, or dead and back at its spawn point): the spot was worked out for that place
        let walking = true;
        const walk = bot.pathfinder.goto(new pf.goals.GoalNear(spot.x, spot.y, spot.z, 1)).catch(() => {/* no way there */}).then(() => { walking = false; });
        const walk_start = Date.now();
        while (walking && Date.now() - walk_start < 4500 && !bot.interrupt_code && entityAlive(bot, hidden)
            && bot.entity.position.distanceTo(me) < 16 && Math.abs(bot.entity.position.y - me.y) < 3) {
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (walking) { bot.pathfinder.stop(); await Promise.race([walk, new Promise(resolve => setTimeout(resolve, 500))]); }
        if (bot.entity.position.distanceTo(me) >= 16 || Math.abs(bot.entity.position.y - me.y) >= 3) return 'interrupted';
        if (!archersInSight(bot).length) await new Promise(resolve => setTimeout(resolve, 400));
    }
    return 'no_shot';
}

// ---- melee fighting --------------------------------------------------------------------------------------------

const RANGED_MOBS = ['skeleton', 'stray', 'bogged', 'pillager', 'blaze', 'ghast', 'witch', 'drowned'];
const RUSH_FROM = 20;           // an archer is rushed under direct control from this far, with no shield
const RUSH_WEAVE_OUTSIDE = 5;   // further than this from it, the rush slants to one side and the other
const RUSH_WEAVE_MS = 900;
const SPRINT_OUTSIDE = 3.6;     // the last blocks into any melee are sprinted down to this distance
const CHASE_FROM = 12;          // (y1b) an animal that can do no harm is run at under direct control from this far

/** Milliseconds between swings that hit at full strength with what is held. */
function swingCooldown(bot) {
    const name = bot.heldItem?.name ?? '';
    if (name.includes('sword')) return 650;
    if (name.includes('pickaxe')) return 850;
    if (name.includes('axe')) return name.includes('wooden') || name.includes('stone') ? 1270 : 1130;
    if (name.includes('shovel') || name.includes('hoe')) return 1020;
    if (name.includes('trident') || name.includes('mace')) return 950;
    return 270; // a fist
}

/** True when the bot could stand at a spot: floor under it, nothing solid or harmful in it. */
function safeToStand(bot, pos) {
    const below = bot.blockAt(pos.offset(0, -1, 0)), feet = bot.blockAt(pos), head = bot.blockAt(pos.offset(0, 1, 0));
    if (!below || !feet || !head) return false;
    if (below.boundingBox !== 'block' || /magma|campfire|cactus/.test(below.name)) return false;
    for (const b of [feet, head]) {
        if (b.boundingBox === 'block') return false;
        if (/lava|water|fire|cactus|berry|wither_rose|powder_snow|cobweb/.test(b.name)) return false;
    }
    return true;
}

/** True when the bot can walk straight to the entity over level safe ground and hit it on the way. */
function clearWalk(bot, entity) {
    const from = bot.entity.position, to = entity.position;
    if (Math.abs(to.y - from.y) > 1.2) return false;
    const delta = to.minus(from);
    const steps = Math.max(1, Math.ceil(delta.norm() / 0.5));
    for (let i = 1; i < steps; i++) {
        const p = from.plus(delta.scaled(i / steps));
        p.y = from.y + 0.01;
        if (!safeToStand(bot, p)) return false;
    }
    return true;
}

/** True when nothing solid is on the straight line between two points. Unloaded blocks count as nothing. */
function clearLine(bot, from, to) {
    const delta = to.minus(from);
    const steps = Math.ceil(delta.norm() / 0.45);
    for (let i = 1; i < steps; i++) {
        const block = bot.blockAt(from.plus(delta.scaled(i / steps)));
        if (block && block.boundingBox === 'block') return false;
    }
    return true;
}

/** True when the archer has a line from its eyes to someone standing at the spot (feet position). */
function archerSees(bot, archer, spot) {
    const eye = archer.position.offset(0, (archer.height ?? 1.9) * 0.85, 0);
    return clearLine(bot, eye, spot.offset(0, 1.5, 0)) || clearLine(bot, eye, spot.offset(0, 0.4, 0));
}

/** The nearest mob that shoots and has a line to the bot within the range, or null. except: one to leave out. */
export function archerInSight(bot, range = 16, except = null) {
    const me = bot.entity.position;
    let best = null, best_dist = range;
    for (const e of Object.values(bot.entities)) {
        if (e === except || !RANGED_MOBS.includes(e.name) || !mc.isHostile(e) || aloft(bot, e)) continue; // (y1a) not a ghast in the air
        const d = e.position.distanceTo(me);
        if (d >= best_dist || !archerSees(bot, e, me)) continue;
        best = e; best_dist = d;
    }
    return best;
}

/**
 * (y2a) True when something that shoots has the bot in sight and there is nowhere within a few blocks to stand out
 * of sight of all that shoot: then getting away is a run across the open, shot at all the way, and no better than
 * going on with what the bot was doing. Kept for a second: it is asked on every update of a mode.
 */
export function nowhereToHide(bot, radius = 8) {
    const now = Date.now();
    if (bot._no_cover && now - bot._no_cover.at < 1000) return bot._no_cover.value;
    const me = bot.entity.position;
    const shooters = Object.values(bot.entities).filter(e => RANGED_MOBS.includes(e.name) && e.isValid !== false && mc.isHostile(e) && e.position.distanceTo(me) < 40);
    let value = shooters.some(e => archerSees(bot, e, me));
    if (value) {
        const feet = me.floored();
        search: for (let r = 1; r <= radius; r++) for (let dx = -r; dx <= r; dx++) for (let dz = -r; dz <= r; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
            for (const dy of [0, 1, -1, -2]) {
                const spot = new Vec3(feet.x + dx + 0.5, feet.y + dy, feet.z + dz + 0.5);
                if (!safeToStand(bot, spot)) continue;
                if (!shooters.some(e => archerSees(bot, e, spot))) { value = false; break search; }
                break;
            }
        }
    }
    bot._no_cover = { at: now, value };
    return value;
}

/**
 * True when fighting this enemy with what the bot has is a losing trade: with no sword or axe, an archer takes
 * twenty blows while it shoots, and a creeper has to be hit from inside its blast.
 */
export function outmatched(bot, enemy) {
    if (!enemy || hasMeleeWeapon(bot)) return false;
    if (enemy.name === 'creeper') return !shieldInOffhand(bot);
    if (hasBow(bot)) return false;
    // and whatever else is fought with fists in an archer's sight is fought under its arrows
    return RANGED_MOBS.includes(enemy.name) || !!archerInSight(bot, 16);
}

// ---- too many to fight on the ground: up a pillar, and fight from the top ----
// What walks and hits, and how much one of them counts for. Three blocks up none of them reaches the bot, and
// the ones that crowd the foot of the pillar are within its reach. Nothing here climbs, shoots, blows up or
// stands taller than two blocks: against those a pillar is a place to be hit on.
const WALKERS = { zombie: 0.75, husk: 0.75, zombie_villager: 0.75, zombified_piglin: 1, piglin: 1.5, piglin_brute: 3, hoglin: 2, zoglin: 2, wither_skeleton: 2, vindicator: 2 };
const ARMOUR = { leather: [1, 3, 2, 1], golden: [2, 5, 3, 1], chainmail: [2, 5, 4, 1], iron: [2, 6, 5, 2], diamond: [3, 8, 6, 3], netherite: [3, 8, 6, 3], turtle: [2, 0, 0, 0] };

export function armourPoints(bot) {
    let points = 0;
    for (let slot = 5; slot <= 8; slot++) {
        const name = bot.inventory.slots[slot]?.name;
        if (name) points += ARMOUR[name.split('_')[0]]?.[slot - 5] ?? 0;
    }
    return points;
}

/** The hostile mobs within range: how much the walkers among them count for, and whether there is anything else. */
export function packThreat(bot, range = 12) {
    const me = bot.entity.position;
    const near = Object.values(bot.entities).filter(e => e !== bot.entity && e.isValid !== false && mc.isHostile(e)
        && e.position.distanceTo(me) <= range + (WALKERS[e.name] >= 1.5 ? 4 : 0) && Math.abs(e.position.y - me.y) < 6); // (y2a) the fast ones from further: a piglin covers 12 blocks in the time three blocks take to place
    let threat = 0, other = false;
    for (const e of near) {
        const weight = WALKERS[e.name];
        if (!weight || e.heldItem?.name === 'crossbow') other = true;
        else threat += weight;
    }
    return { threat, other, near };
}

function onPillar(bot) {
    const under = bot.entity.position.floored().offset(0, -1, 0);
    const open = (pos) => { const b = bot.blockAt(pos); return !!b && b.boundingBox !== 'block'; };
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].every(([x, z]) => open(under.offset(x, 0, z)) && open(under.offset(x, -1, z)) && open(under.offset(x, -2, z)));
}

/** True when the walkers closing in are more than the bot should fight on the ground, and it can build up. */
export function shouldTower(bot) {
    if (!bot.entity.onGround || bot.entity.isInWater) return false;
    const { threat, other } = packThreat(bot, 12);
    if (other || threat < 3 || (threat < 4.5 && armourPoints(bot) >= 12)) return false;
    if (onPillar(bot)) return true;
    if (new pf.Movements(bot).countScaffoldingItems() < 3) return false;
    const feet = bot.entity.position.floored();
    for (let dy = 0; dy <= 5; dy++) {
        const block = bot.blockAt(feet.offset(0, dy, 0));
        if (!block || block.boundingBox === 'block' || /lava|fire|water/.test(block.name)) return false;
    }
    return true;
}

/**
 * Builds three blocks up under itself and fights what comes to the foot of the pillar from the top, until
 * nothing hostile is near. Returns 'done', 'failed' (never got up), 'fell', 'hurt' (something reaches or shoots
 * the bot up there) or 'interrupted'.
 */
export async function towerFight(bot) {
    const base = bot.entity.position.floored();
    bot.modes.pause('unstuck');
    if (!onPillar(bot)) {
        const movements = new pf.Movements(bot);
        movements.canDig = false;
        movements.allowParkour = false;
        movements.allowSprinting = false;
        bot.pathfinder.setMovements(movements);
        try {
            await Promise.race([
                bot.pathfinder.goto(new pf.goals.GoalBlock(base.x, base.y + 3, base.z)),
                new Promise((resolve, reject) => setTimeout(() => reject(new Error('slow')), 6000)),
            ]);
        } catch (err) {
            bot.pathfinder.setGoal(null);
        }
        if (bot.entity.position.y < base.y + 2.9) {
            log(bot, 'Could not build up out of reach.');
            return 'failed';
        }
        log(bot, 'Built up out of reach, fighting from the top.');
    }
    const top = bot.entity.position.y;
    await equipHighestAttack(bot);
    const cooldown = bot.heldItem?.name?.endsWith('_axe') ? 1050 : 650;
    const began = Date.now();
    let quiet_since = 0, last_swing = 0, last_health = bot.health, hits = 0, last_eat = 0;
    while (Date.now() - began < 90000) {
        if (bot.interrupt_code) return 'interrupted';
        if (bot.entity.position.y < top - 0.5) return 'fell';
        const now = Date.now();
        if (bot.health < last_health - 0.5) hits++;
        last_health = bot.health;
        if (hits >= 2) return 'hurt';
        const { near } = packThreat(bot, 10);
        if (near.length === 0) {
            if (!quiet_since) quiet_since = now;
            if (now - quiet_since > 3000) { log(bot, 'Nothing left around the pillar.'); return 'done'; }
        } else quiet_since = 0;
        const eye = bot.entity.position.offset(0, 1.62, 0);
        const reach = (e) => e.position.offset(0, e.height ?? 1.8, 0).distanceTo(eye);
        const target = near.filter(e => reach(e) <= 3.8).sort((a, b) => reach(a) - reach(b))[0];
        if (target && now - last_swing >= cooldown) {
            await bot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.9, 0), true);
            try { bot.attack(target); } catch (err) { /* gone */ }
            last_swing = now;
        } else if (!target && now - last_eat > 3000 && shouldEatToHeal(bot)) {
            await eatNow(bot);
            await equipHighestAttack(bot);
            last_eat = Date.now();
        }
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return 'done';
}

function shieldInOffhand(bot) {
    if (bot.supportFeature('doesntHaveOffHandSlot')) return false;
    const item = bot.inventory.slots[bot.getEquipmentDestSlot('off-hand')];
    return !!item && item.name.includes('shield');
}

/**
 * Fights with what is in hand until pick() gives no more enemies. Far or awkward enemies are walked to with the
 * pathfinder. Close ones are fought under direct control: the bot faces its enemy, keeps it at the far end of its own
 * reach (further than most monsters can hit from), steps back over ground it has checked when the enemy closes in,
 * and swings only when the weapon has recovered, since a swing before that does a fraction of the damage.
 * Returns 'done', 'interrupted' or 'hurt' (health under retreat_health).
 */
const BAD_FOOD = ['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chicken'];

/** Something in the inventory that is good to eat, or null. */
function foodItem(bot) {
    const foods = bot.registry?.foodsByName ?? {};
    return bot.inventory.items().find(i => foods[i.name] && !BAD_FOOD.includes(i.name)) ?? null;
}

/** Eats once, then takes the weapon in hand again. Health only comes back with a nearly full stomach. */
async function eatNow(bot) {
    const food = foodItem(bot);
    if (!food) return false;
    try {
        await bot.equip(food, 'hand');
        await bot.consume();
    } catch (err) {/* hit while eating, or the item is gone */}
    await equipHighestAttack(bot);
    return true;
}

/**
 * (from m5c) The archer near the bot whose next arrow is due soonest, and in how many ms that is. A skeleton
 * shoots a second after it starts to draw, and the draw shows on it. Call it every tick of a fight: it keeps what it
 * saw of each archer on the bot.
 */
function nextArrow(bot, range = 16) {
    const seen = bot._archer_seen ?? (bot._archer_seen = new Map());
    const now = Date.now(), me = bot.entity.position;
    let nearest = null;
    // the two nearest, in sight or not: with more than two the bot would never come out from behind its shield
    const archers = Object.values(bot.entities)
        .filter(e => ARCHERS.includes(e.name) && e.isValid !== false && e.position.distanceTo(me) <= range)
        .sort((a, b) => a.position.distanceTo(me) - b.position.distanceTo(me)).slice(0, 2);
    for (const e of archers) {
        let s = seen.get(e.id);
        const fresh = !s || now - s.at > 300; // not watched lately: a draw seen now may be nearly done
        if (!s) seen.set(e.id, s = { drawing: false, draw_start: 0, shot_at: 0, at: now });
        const drawing = !!((e.metadata?.[8] ?? 0) & 1);
        if (drawing && (!s.drawing || fresh)) s.draw_start = fresh ? now - 700 : now;
        if (!drawing && s.drawing && !fresh) s.shot_at = now;
        s.drawing = drawing; s.at = now;
        const flight = e.position.distanceTo(me) / 1.6 * 50;
        let due = drawing ? s.draw_start + 1000 + flight - now : 1000 + flight;
        if (now < s.shot_at + flight + 150) due = 0; // its arrow is in the air
        due = Math.max(0, due);
        if (!nearest || due < nearest.due) nearest = { archer: e, due };
    }
    return nearest;
}

/** (from m5c) The pathfinder leaves the block it built with in the hand, and a swing with a block is a swing with a fist. */
async function weaponInHand(bot) {
    const held = bot.heldItem?.name ?? '';
    if (/sword|_axe/.test(held) || !hasMeleeWeapon(bot) || bot.targetDigBlock || bot.pathfinder.isBuilding()) return;
    try { await equipHighestAttack(bot); } catch (err) {/* the hand is busy: next swing */}
}

async function meleeFight(bot, pick, retreat_health = 0) {
    let last_eat = 0;
    let last_swing = bot._last_swing ?? 0;
    let following = null, shield_up = false, last_pos = bot.entity.position.clone(), stuck_since = 0;
    const lowerShield = () => { if (shield_up) { bot.deactivateItem(); shield_up = false; } };
    const release = () => {
        for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(c, false);
    };
    const finish = (outcome) => {
        release(); lowerShield();
        bot.shielding_creeper = false;
        if (following) { bot.pathfinder.setGoal(null); following = null; }
        return outcome;
    };
    try {
        while (true) {
            if (bot.interrupt_code) return finish('interrupted');
            if (retreat_health && bot.health < retreat_health) return finish('hurt');
            const target = pick();
            if (!target) return finish('done');
            const me = bot.entity.position;
            const dist = Math.hypot(target.position.x - me.x, target.position.z - me.z);
            const dy = target.position.y - me.y;
            const ranged = RANGED_MOBS.includes(target.name);
            // (y1b) an animal that never hits back: no spacing to hold, nothing to back off from
            const harmless = mc.isHarmless(target);
            const now = Date.now();
            bot.shielding_creeper = false;

            // eat in the gaps of a fight: hungry with the enemy still far off, or hurt with it just out of reach
            // never in an archer's sight: a meal is 1.6 s standing still, which is two arrows
            if (bot.food < 20 && now - last_eat > 2500 && ((bot.food <= 17 && dist > 7) || (bot.health <= 9 && dist > 4.5)) && foodItem(bot) && !archerInSight(bot, 24)) {
                release(); lowerShield();
                if (following) { bot.pathfinder.setGoal(null); following = null; }
                await eatNow(bot);
                last_eat = Date.now();
                continue;
            }

            // a creeper is not fought with a shield in the other hand: it is faced with the shield up until it has
            // blown itself up, which the shield takes whole. hitting it means standing in its blast with the shield down
            // (y2e) that is for a fuse the bot can not get away from: no room behind, or lit for most of a second and
            // the creeper still within 5 blocks (the fuse burns a second and a half).
            // Otherwise a creeper is fought with a shield as without one, below: hit and stepped back from. Standing
            // behind the shield until it blew up left a crater every time, and the creeper was never killed
            const fuse_lit = target.name === 'creeper' && (target.metadata?.[16] ?? -1) > 0;
            if (!fuse_lit) target.lit_since = null;
            else target.lit_since ??= now;
            const room_behind = () => {
                const away = new Vec3(me.x - target.position.x, 0, me.z - target.position.z);
                const length = away.norm();
                if (length < 0.1) return false;
                return safeToStand(bot, me.plus(away.scaled(0.7 / length))) && safeToStand(bot, me.plus(away.scaled(1.4 / length)));
            };
            if (target.name === 'creeper' && dist <= 5 && Math.abs(dy) <= 2 && shieldInOffhand(bot) && fuse_lit && (now - target.lit_since > 800 || !room_behind())) {
                if (following) { bot.pathfinder.setGoal(null); following = null; }
                release();
                bot.shielding_creeper = true;
                await bot.lookAt(target.position.offset(0, (target.height ?? 1.7) * 0.8, 0), true);
                if (!shield_up) { bot.activateItem(true); shield_up = true; }
                // it only lights its fuse within 3 blocks, so step up to one that hangs back
                bot.setControlState('forward', dist > 3.2 && safeToStand(bot, me.plus(new Vec3(-Math.sin(bot.entity.yaw), 0, -Math.cos(bot.entity.yaw)).scaled(0.8))));
                last_pos = me.clone();
                await new Promise(resolve => setTimeout(resolve, 50));
                continue;
            }

            // without a shield a creeper is hit and stepped back from. its fuse is lit within 3 blocks, burns a
            // second and a half, and goes out past 7: so with the fuse lit the bot backs off until it is out, and
            // between swings it stands off beyond 4 blocks, coming in only for the blow
            if (target.name === 'creeper' && Math.abs(dy) <= 3) { // (y2e) with a shield too
                lowerShield();
                const lit = (target.metadata?.[16] ?? -1) > 0;
                const waiting = last_swing > 0 && now - last_swing < swingCooldown(bot) - 200;
                if ((lit && dist < 7.5) || (waiting && dist < 4.2)) {
                    if (following) { bot.pathfinder.setGoal(null); following = null; }
                    await bot.lookAt(target.position.offset(0, (target.height ?? 1.7) * 0.8, 0), true);
                    const yaw = bot.entity.yaw;
                    const ahead = new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
                    const side = new Vec3(-ahead.z, 0, ahead.x);
                    const can = (dir) => safeToStand(bot, me.plus(dir.scaled(0.7))) && safeToStand(bot, me.plus(dir.scaled(1.4)));
                    const back = can(ahead.scaled(-1));
                    const right = !back && can(side), left = !back && !right && can(side.scaled(-1));
                    bot.setControlState('forward', false); bot.setControlState('sprint', false); bot.setControlState('jump', false);
                    bot.setControlState('back', back); bot.setControlState('right', right); bot.setControlState('left', left);
                    // nowhere to go: the only thing left is to kill it before it goes off
                    if (dist <= 3.1 && now - last_swing >= swingCooldown(bot) && (!lit || (!back && !right && !left))) {
                        await weaponInHand(bot);
                        bot.attack(target);
                        last_swing = bot._last_swing = Date.now();
                    }
                    last_pos = me.clone();
                    await new Promise(resolve => setTimeout(resolve, 50));
                    continue;
                }
            }

            // (from m5c) an arrow is about to be let go at the bot from near: it is faced with the shield up until it
            // has come. the shield is not held up otherwise: behind it the bot walks at a crawl, and the pathfinder
            // does not face the archer
            const arrow = shieldInOffhand(bot) ? nextArrow(bot) : null;
            // with a walker in the bot's face as well, the shield is turned between the two so that it stops both; when
            // they are to opposite sides the walker is fought on and the arrow taken: standing still lets the rest in
            let shield_look = arrow ? headPoint(arrow.archer) : null;
            const walker = arrow ? world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name) && e.name !== 'creeper', 3.5) : null;
            if (walker) {
                const a = Math.atan2(arrow.archer.position.x - me.x, arrow.archer.position.z - me.z);
                let turn = Math.atan2(walker.position.x - me.x, walker.position.z - me.z) - a;
                while (turn > Math.PI) turn -= 2 * Math.PI;
                while (turn < -Math.PI) turn += 2 * Math.PI;
                if (Math.abs(turn) > 2.4) shield_look = null;
                else shield_look = me.offset(Math.sin(a + turn / 2) * 3, 1.6, Math.cos(a + turn / 2) * 3);
            }
            if (arrow && shield_look && arrow.due <= 700) {
                if (following) { bot.pathfinder.setGoal(null); following = null; }
                release();
                await bot.lookAt(shield_look, true);
                if (!shield_up) { bot.activateItem(true); shield_up = true; }
                last_pos = me.clone();
                await new Promise(resolve => setTimeout(resolve, 50));
                continue;
            }

            // with nothing to stop an arrow, speed is the only defence against an archer: it is rushed under direct
            // control from as far as the ground between is open, not walked up to
            const exposed = ranged && !shieldInOffhand(bot);
            if (dist > (exposed ? RUSH_FROM : harmless ? CHASE_FROM : 5) || !clearWalk(bot, target)) {
                // too far or no straight way: let the pathfinder bring the bot in. swing anyway when something is in reach
                // (y1b) the keys are let go once, when the pathfinder takes over, and are its own from then on. They
                // used to be let go on every pass of this loop, 20 times a second and between two physics ticks: the
                // pathfinder pressed forward after a tick, this let it go before the next, and the bot moved on the
                // few ticks the two fell out of step, at under a block a second
                if (following !== target) {
                    release();
                    bot.pathfinder.setMovements(new pf.Movements(bot));
                    bot.pathfinder.setGoal(new pf.goals.GoalFollow(target, 2), true);
                    following = target;
                }
                lowerShield();
                if (dist <= 3.2 && Math.abs(dy) <= 2.5 && now - last_swing >= swingCooldown(bot)) {
                    await weaponInHand(bot);
                    await bot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.8, 0), true);
                    bot.attack(target);
                    last_swing = bot._last_swing = Date.now();
                }
            }
            else {
                if (following) { bot.pathfinder.setGoal(null); following = null; }
                lowerShield();
                await bot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.8, 0), true);
                // hold the enemy between 2.4 and 2.9 blocks: inside the bot's reach of 3, outside a zombie's
                const yaw = bot.entity.yaw;
                const ahead = new Vec3(-Math.sin(yaw), 0, -Math.cos(yaw));
                const side = new Vec3(-ahead.z, 0, ahead.x);
                const can = (dir, d) => safeToStand(bot, me.plus(dir.scaled(d))) ;
                let forward = false, back = false, left = false, right = false, sprint = false;
                if (exposed) {
                    // an archer backs off from whoever comes close and does not hit back by hand, so there is no
                    // spacing to hold: stay on it. far off, run in at a slant that changes side, since it shoots at
                    // where the bot is. close, with a second archer in sight, get behind the one being fought
                    forward = dist > 1.8 && can(ahead, 0.8);
                    sprint = dist > 3.2;
                    let want = 0; // 1 is to the bot's right
                    if (dist > RUSH_WEAVE_OUTSIDE) want = Math.floor(now / RUSH_WEAVE_MS) % 2 ? 1 : -1;
                    else {
                        const other = archerInSight(bot, 24, target);
                        if (other) {
                            const away = target.position.minus(other.position); away.y = 0;
                            if (away.norm() > 0.5) {
                                const shadow = target.position.plus(away.normalize().scaled(2.2));
                                const across = shadow.minus(me).dot(side);
                                if (Math.abs(across) > 0.4) want = across > 0 ? 1 : -1;
                            }
                        }
                    }
                    if (want > 0) right = can(side, 0.8);
                    else if (want < 0) left = can(side.scaled(-1), 0.8);
                }
                else if (harmless) {
                    // (y1b) run it down and stay on it: an animal that is hit bolts, faster than a walk, and comes
                    // to a stop a few blocks on. The sprint is let go inside reach, since a blow struck at a
                    // sprint throws it twice as far
                    forward = dist > 1.7 && can(ahead, 0.8);
                    sprint = dist > 2.8;
                }
                else if (dist > 2.9) { forward = can(ahead, 0.8); sprint = dist > SPRINT_OUTSIDE; }
                else if (dist < 2.4) {
                    if (can(ahead.scaled(-1), 0.7) && can(ahead.scaled(-1), 1.4)) back = true;
                    else if (can(side, 0.7) && can(side, 1.4)) right = true;         // side is to the bot's right
                    else if (can(side.scaled(-1), 0.7) && can(side.scaled(-1), 1.4)) left = true;
                }
                bot.setControlState('forward', forward); bot.setControlState('back', back);
                bot.setControlState('left', left); bot.setControlState('right', right);
                bot.setControlState('sprint', sprint && forward);
                // hop over a low step in the way
                const moved = me.distanceTo(last_pos) > 0.05;
                if (forward && !moved) { if (!stuck_since) stuck_since = now; } else stuck_since = 0;
                bot.setControlState('jump', !!(forward && stuck_since && now - stuck_since > 250));
                if (dist <= 3.1 && now - last_swing >= swingCooldown(bot)) {
                    await weaponInHand(bot);
                    bot.attack(target);
                    last_swing = bot._last_swing = Date.now();
                }
            }
            last_pos = me.clone();
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    } catch (err) {
        console.log('meleeFight error:', err?.message ?? err);
        return finish(bot.interrupt_code ? 'interrupted' : 'done');
    }
}

function archersAbout(bot, range = 36) {
    const me = bot.entity.position;
    return Object.values(bot.entities)
        .filter(e => ARCHERS.includes(e.name) && e.isValid !== false && e.position.distanceTo(me) <= range);
}

/**
 * The nearest spot the bot could stand on where no archer has a line to it, nor to the cells beside it (archers move,
 * and so does a bot that fights). Looks up to `radius` blocks to each side, up to 2 up and 8 down. Null when there is none.
 */
function coverSpot(bot, archers, radius = 16) {
    const me = bot.entity.position.floored();
    const around = [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3]];
    const seen = (pos) => archers.some(e => e.position.distanceTo(pos) <= 24 && around.some(([ax, az]) => clearShot(bot, headPoint(e).offset(ax, 0, az), true, pos)));
    let best = null, best_cost = Infinity;
    for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (let dy = 2; dy >= -8; dy--) {
        const pos = new Vec3(me.x + dx + 0.5, me.y + dy, me.z + dz + 0.5);
        const cost = Math.hypot(dx, dz) + (dy > 0 ? dy * 3 : -dy * 0.5);
        if (cost >= best_cost || !safeToStand(bot, pos)) continue;
        if (seen(pos)) continue;
        let open = 0;
        for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) if (seen(pos.offset(sx, 0, sz))) open++;
        if (open > 0) continue;
        best = pos; best_cost = cost;
    }
    return best;
}

/**
 * Goes to the nearest spot out of every archer's sight, for a fight with what comes after the bot there. A drop of up
 * to 7 blocks is taken on the way: it costs less than the arrows do.
 * @returns {Promise<boolean>} true when the bot is out of their sight.
 */
async function takeCover(bot) {
    const archers = archersAbout(bot);
    const spot = coverSpot(bot, archers);
    if (!spot) return false;
    const movements = new pf.Movements(bot);
    movements.canDig = false; movements.allow1by1towers = false; movements.scafoldingBlocks = [];
    movements.maxDropDown = 7;
    bot.pathfinder.setMovements(movements);
    let timer = null;
    try {
        await Promise.race([
            bot.pathfinder.goto(new pf.goals.GoalBlock(Math.floor(spot.x), Math.floor(spot.y), Math.floor(spot.z))),
            new Promise(resolve => { timer = setTimeout(resolve, 9000); }),
        ]);
    } catch (err) {/* no way there */}
    clearTimeout(timer);
    bot.pathfinder.setGoal(null);
    const hidden = archersInSight(bot, 22).length === 0;
    if (hidden) bot._cover = bot.entity.position.clone();
    return hidden;
}

export async function attackNearest(bot, mobType, kill=true, entity=null) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @param {Entity} entity, the one mob to attack. Defaults to the nearest of the type.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    bot.modes.pause('cowardice');
    // (z1) self_preservation used to be paused here for a drowned, a fish or a squid, "so it can go underwater".
    // It no longer takes a bot out of the water for being in it, only for running out of air, and with it paused
    // nothing watched the air: bots hunting cod twenty blocks down drowned at it. It stays on
    // a baby piglin is never the one picked: it does no harm
    const mob = entity ?? world.getNearbyEntities(bot, hasBow(bot) ? 48 : 40).find(entity => entity.name === mobType && !mc.isBabyPiglin(entity));
    if (mob) {
        // a neutral mob that is attacked on purpose is an enemy from here on, so the fight is seen through
        mc.noteAggro(mob, 60000);
        return await attackEntity(bot, mob, kill);
    }
    log(bot, 'Could not find any '+mobType+' to attack.');
    return false;
}

export async function attackEntity(bot, entity, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            await goToPosition(bot, pos.x, pos.y, pos.z);
        }
        console.log('attacking mob...')
        await bot.attack(entity);
    }
    else {
        // this fight deals with whatever else comes close by itself, so self_defense need not break in on it
        bot.modes.pause('self_defense');
        bot.modes.pause('aggression');
        const walker_about = () => world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name), 32);
        const window_blocks = shelterItems(bot).reduce((sum, i) => sum + i.count, 0) >= 12;
        const creeper_near = world.getNearestEntityWhere(bot, e => e.name === 'creeper', 7);
        // archers on every side, walkers on their way and the blocks for it: hold the fight from a window
        if (inCrossfire(bot) && window_blocks && walker_about() && !creeper_near) {
            const held = await doorFight(bot);
            if (held === 'interrupted' || bot.interrupt_code) return false;
            if (!entityAlive(bot, entity)) {
                log(bot, `Successfully killed ${entity.name}.`);
                return true;
            }
            await equipHighestAttack(bot);
        }
        // crossfire fallback when no soft blocks are available for a window: find terrain cover
        if (!ARCHERS.includes(entity.name) && hasMeleeWeapon(bot) && !window_blocks) {
            let covered = false;
            if (archersInSight(bot, 32).length >= 3) covered = await takeCover(bot);
            else covered = !!bot._cover && bot._cover.distanceTo(bot.entity.position) < 8 && archersAbout(bot).length >= 3 && archersInSight(bot, 22).length === 0;
            if (bot.interrupt_code) return false;
            if (covered) {
                await equipHighestAttack(bot);
                const level = (e) => Math.abs(e.position.y - bot.entity.position.y) < 3;
                const local = () => world.getNearestEntityWhere(bot, e => e.name === 'creeper' && level(e), 6)
                    ?? world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name) && level(e), 7);
                const start = Date.now();
                let fought = false, last_meal = 0;
                while (!bot.interrupt_code && entityAlive(bot, entity) && Date.now() - start < 12000) {
                    if (local()) {
                        fought = true;
                        const outcome = await meleeFight(bot, local, foodItem(bot) ? RETREAT_HEALTH : 0);
                        if (outcome === 'hurt' && !bot.interrupt_code) {
                            await avoidEnemies(bot, 16, 10);
                            if (isSheltered(bot)) { bot.modes.pause('unstuck'); await healInShelter(bot); }
                            await equipHighestAttack(bot);
                        }
                    }
                    else if (bot.food < 20 && (bot.food <= 17 || bot.health < 16) && Date.now() - last_meal > 2000 && foodItem(bot)) {
                        await eatNow(bot);
                        last_meal = Date.now();
                    }
                    else await new Promise(resolve => setTimeout(resolve, 200));
                }
                if (bot.interrupt_code) return false;
                if (!entityAlive(bot, entity)) {
                    log(bot, `Successfully killed ${entity.name}.`);
                    return true;
                }
                log(bot, `The ${entity.name} has not come to where I am out of the archers' sight.`);
                return fought;
            }
        }
        // an enemy that can't be walked up to is shot when there is a bow, and so is any enemy when there is nothing else
        // (y2b) not an animal that does no harm, with a sword or an axe to hand: it is run down and hit
        if (hasBow(bot) && !(mc.isHarmless(entity) && hasMeleeWeapon(bot))) {
            // with a sword as well, the bow is only for a shot that is there to take: no walking about to find one,
            // and an enemy that can be neither shot nor walked up to is dug out and fought, not given up on
            const melee = hasMeleeWeapon(bot);
            // (from m5c) archers are fought from behind the shield, shooting in the gaps between their arrows
            if (ARCHERS.includes(entity.name)) {
                const duel = await duelRounds(bot, entity);
                if (duel === 'interrupted' || bot.interrupt_code) return false;
                if (!entityAlive(bot, entity)) {
                    log(bot, `Successfully killed ${entity.name}.`);
                    return true;
                }
                // an archer that can be neither shot nor walked up to is left: walking at it sword in hand, along
                // the edge of whatever is between, only gets the bot shot
                let no_way = false;
                if (duel !== 'close') {
                    const goal = new pf.goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2);
                    try { no_way = (await bot.pathfinder.getPathTo(new pf.Movements(bot), goal, 800)).status === 'noPath'; } catch (err) {/* as if there were a way */}
                }
                if (no_way) {
                    log(bot, `Could not get a shot at the ${entity.name}, and there is no way to it.`);
                    return false;
                }
            }
            const reachable = melee && await world.isClearPath(bot, entity);
            const outcome = await shootUntilDead(bot, entity, reachable ? 7 : 0, !melee);
            if (outcome === 'interrupted') return false;
            if (outcome === 'dead') {
                log(bot, `Successfully killed ${entity.name}.`);
                // (y2b) an animal shot from afar lies where it fell: what it dropped is the reason it was shot
                if (mc.isHarmless(entity) && !world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !mc.isHarmless(e), 16)) {
                    await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, 2);
                    if (!bot.interrupt_code) await pickupNearbyItems(bot);
                }
                return true;
            }
            if (!melee) {
                log(bot, `Could not get a shot at the ${entity.name}.`);
                return false;
            }
            await equipHighestAttack(bot);
        }
        // creepers within 6 blocks first, then whatever hostile thing is in reach, then a near archer on the same level, then the one asked for
        const pick = () => {
            const creeper = world.getNearestEntityWhere(bot, e => e.name === 'creeper' && Math.abs(e.position.y - bot.entity.position.y) < 3, 6);
            if (creeper) return creeper;
            const near = world.getNearestEntityWhere(bot, e => mc.isHostile(e) && Math.abs(e.position.y - bot.entity.position.y) < 2.5, 4.5);
            if (near) return near;
            const archer = archersInSight(bot, 10).find(e => Math.abs(e.position.y - bot.entity.position.y) < 3);
            if (archer) return archer;
            // of several archers the nearer is fought first: running past one to reach another is two lines of fire
            if (entityAlive(bot, entity) && RANGED_MOBS.includes(entity.name)) {
                const nearer = archerInSight(bot, bot.entity.position.distanceTo(entity.position) - 3, entity);
                if (nearer) return nearer;
            }
            return entityAlive(bot, entity) && bot.entity.position.distanceTo(entity.position) < 48 ? entity : null;
        };
        // badly hurt with food on hand: break off, get safe (or wall in), heal up, and return to finish the fight.
        // only break off when we have a shield, shelter blocks, or no archer in sight: running in open fire with neither is worse than finishing the rush
        let outcome = 'done';
        for (let breaks = 0; ; breaks++) {
            const can_break = breaks < 5 && foodItem(bot) && (shieldInOffhand(bot) || shelterItems(bot).reduce((s, i) => s + i.count, 0) >= 6 || !archerInSight(bot, 24));
            // (y2a) and what holds for this fight holds for self_preservation: with arrows coming and neither shield nor
            // blocks, "I'm dying" took a bot at 7 health out of a rush it was winning and across the open, shot in the back
            bot.no_break = !can_break && !shieldInOffhand(bot) && !!archerInSight(bot, 24);
            try { outcome = await meleeFight(bot, pick, can_break ? RETREAT_HEALTH : 0); } finally { bot.no_break = false; }
            if (outcome !== 'hurt' || bot.interrupt_code) break;
            await avoidEnemies(bot, 16, 10);
            if (isSheltered(bot)) {
                bot.modes.pause('unstuck');
                await healInShelter(bot);
            }
            else if (bot.food < 20 && !world.getNearestEntityWhere(bot, e => mc.isHostile(e), 6) && !archerInSight(bot, 24)) await eatNow(bot);
            if (bot.interrupt_code) return false;
            await equipHighestAttack(bot);
        }
        if (outcome !== 'done' || bot.interrupt_code) return false;
        log(bot, `Successfully killed ${entity.name}.`);
        // (y1b) an animal the bot was told to attack counts as an enemy for a minute, and one that got away may be
        // standing by: what keeps the bot from its meal and the drops is something that can hurt it
        if (!world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !mc.isHarmless(e), 10)) {
            if (bot.food <= 17) await eatNow(bot);
            // (y1b) what it dropped reaches the client a moment after the blow that killed it
            const fell_at = entity.position.clone();
            const dropped = () => world.getNearestEntityWhere(bot, e => e.name === 'item' && e.position.distanceTo(fell_at) < 4, 12);
            for (let i = 0; i < 8 && !dropped() && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 50));
            await pickupNearbyItems(bot);
        }
        return true;
    }
}

export async function defendSelf(bot, range=9, retreat_health=0) {
    /**
     * Defend yourself from all nearby hostile mobs until there are no more.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range to look for mobs. Defaults to 8.
     * @param {number} retreat_health, stop fighting if health, out of 20, drops below this. Defaults to 0, which fights to the end.
     * @returns {Promise<boolean>} true if the bot found any enemies and has killed them, false if no entities were found.
     * @example
     * await skills.defendSelf(bot);
     * **/
    bot.modes.pause('self_defense');
    bot.modes.pause('aggression');
    bot.modes.pause('cowardice');
    let attacked = false;
    // creepers within 6 blocks first, then nearest hostile, then an archer with a line to the bot
    // (y2e) then what is about to hit, and of those first the one whose blow the bot can not take twice (a
    // vindicator, a brute: the heavy ones of WALKERS): a walker within a few steps comes before a nearer witch or
    // archer, which does its harm from where it is whether the bot is at it or not (only with a sword or an axe:
    // with bare hands the nearest decides, as it did, whether the bot is outmatched). The bot used to chase a witch,
    // or fight a spider, with its back to a vindicator
    const level = (e) => Math.abs(e.position.y - bot.entity.position.y) < 2.5;
    const pickEnemy = () => world.getNearestEntityWhere(bot, e => e.name === 'creeper' && Math.abs(e.position.y - bot.entity.position.y) < 3, 6)
        ?? world.getNearestEntityWhere(bot, entity => hasMeleeWeapon(bot) && (WALKERS[entity.name] ?? 0) >= 2 && mc.isHostile(entity) && level(entity)
            && (entity.position.distanceTo(bot.entity.position) < 6.5 || arrivesSoon(bot, entity)), 14)
        ?? world.getNearestEntityWhere(bot, entity => hasMeleeWeapon(bot) && mc.isHostile(entity) && !aloft(bot, entity) && !farCube(bot, entity) && !RANGED_MOBS.includes(entity.name) && level(entity), 5.5)
        ?? world.getNearestEntityWhere(bot, entity => mc.isHostile(entity) && !aloft(bot, entity) && !farCube(bot, entity) && (entity.name !== 'creeper' || entity.position.distanceTo(bot.entity.position) < 9), range) // (y1a) (y2e) a creeper is not walked up to
        ?? archerInSight(bot, Math.max(range, 16));
    const meleePick = () => {
        const e = pickEnemy();
        if (!e) return null;
        // if we have a bow and no close non-archer, let the outer loop handle archers with the bow instead of charging with a pickaxe
        if (hasBow(bot) && ARCHERS.includes(e.name) && (!hasMeleeWeapon(bot) || e.position.distanceTo(bot.entity.position) > 6) && clearShot(bot, headPoint(e), true)) {
            if (!world.getNearestEntityWhere(bot, m => mc.isHostile(m) && !ARCHERS.includes(m.name), 7)) return null;
        }
        return e;
    };
    for (let iter = 0; iter < 6 && !bot.interrupt_code; iter++) {
        // with a bow and archers in sight (and no non-archer in melee range), duel with the bow instead of meleeing with a pickaxe
        const close_non_archer = world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name), 7);
        const close_any = world.getNearestEntityWhere(bot, e => mc.isHostile(e), 4.5);
        const archers_vis = hasBow(bot) ? archersInSight(bot, Math.max(range, 32)) : [];
        if (archers_vis.length && !close_non_archer && (!close_any || !hasMeleeWeapon(bot))) {
            if (retreat_health && !shieldInOffhand(bot) && bot.health < retreat_health) {
                log(bot, `Stopped fighting the ${archers_vis[0].name} at ${Math.round(bot.health)} health, too hurt to go on.`);
                return false;
            }
            attacked = true;
            const duel = await archerDuel(bot, null, Math.max(range, 32), shieldInOffhand(bot) ? 0 : retreat_health);
            if (duel === 'interrupted' || bot.interrupt_code) return false;
            if (duel === 'hurt') {
                log(bot, `Stopped fighting at ${Math.round(bot.health)} health, too hurt to go on.`);
                return false;
            }
            if (duel === 'done') continue;
            if (duel === 'reposition' && hasBow(bot)) {
                const rounds = await duelRounds(bot, archers_vis[0]);
                if (rounds === 'interrupted' || bot.interrupt_code) return false;
                if (rounds === 'done') continue;
            }
            if (!hasMeleeWeapon(bot) && !close_non_archer) {
                log(bot, `Could not shoot the ${archers_vis[0].name}.`);
                return false;
            }
        }
        const enemy = pickEnemy();
        if (!enemy) break;
        if (retreat_health && bot.health < retreat_health) {
            log(bot, `Stopped fighting the ${enemy.name} at ${Math.round(bot.health)} health, too hurt to go on.`);
            return false;
        }
        // with a bow and no melee weapon, shoot non-archer ranged mobs too rather than charging in with a pickaxe
        if (!hasMeleeWeapon(bot) && hasBow(bot) && RANGED_MOBS.includes(enemy.name) && clearShot(bot, aimPoint(enemy))) {
            attacked = true;
            const res = await shootUntilDead(bot, enemy, 0, false);
            if (res === 'interrupted' || bot.interrupt_code) return false;
            if (res === 'dead') continue;
            return false;
        }
        if (!hasMeleeWeapon(bot) && outmatched(bot, enemy)) {
            log(bot, `Outmatched by ${enemy.name}, stopping defense.`);
            return false;
        }
        await equipHighestAttack(bot);
        attacked = true;
        const outcome = await meleeFight(bot, meleePick, retreat_health);
        if (outcome === 'hurt') {
            log(bot, `Stopped fighting at ${Math.round(bot.health)} health, too hurt to go on.`);
            return false;
        }
        if (outcome === 'interrupted' || bot.interrupt_code) return false;
        if (!pickEnemy()) break;
    }
    if (attacked)
        log(bot, `Successfully defended self.`);
    else
        log(bot, `No enemies nearby to defend self from.`);
    return attacked;
}



// (y1b) Crops: the age at which each is ripe, and what it is grown for. A young plant gives a seed back and nothing
// else, so harvesting one is a loss: only ripe ones are collected, and only the crop itself is counted, not seeds.
const CROPS = { wheat: [7, 'wheat'], carrots: [7, 'carrot'], potatoes: [7, 'potato'], beetroots: [3, 'beetroot'], nether_wart: [3, 'nether_wart'], cocoa: [2, 'cocoa_beans'] };

// (y2b) what each is sown with, the ground it stands on, and the least a ripe plant gives
const CROP_SEED = { wheat: ['wheat_seeds', 'farmland', 1], carrots: ['carrot', 'farmland', 2], potatoes: ['potato', 'farmland', 2], beetroots: ['beetroot_seeds', 'farmland', 1], nether_wart: ['nether_wart', 'soul_sand', 2] };

function isRipe(block) {
    const crop = CROPS[block.name];
    if (!crop) return true;
    const age = block.getProperties?.().age;
    return age === undefined || Number(age) >= crop[0];
}

function reserveBlocks(bot, names, minutes = 5) {
    /**
     * Keep these items out of the pathfinder's building blocks for a while: the bot is collecting them, or
     * looking for them. Asked for again, the time starts again. Kinds of one thing (logs) are kept together.
     **/
    if (!bot.reserved_blocks) bot.reserved_blocks = new Map();
    const until = Date.now() + minutes * 60000;
    for (const name of names) {
        bot.reserved_blocks.set(name, until);
        const family = name.match(/_(log|stem|planks)$/)?.[0];
        if (!family) continue;
        for (const item of bot.registry.itemsArray)
            if (item.name.endsWith(family)) bot.reserved_blocks.set(item.name, until);
    }
}

export async function collectBlock(bot, blockType, num=1, exclude=null) {
    /**
     * Collect one of the given block type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to collect.
     * @param {number} num, the number of blocks to collect. Defaults to 1.
     * @param {list} exclude, a list of positions to exclude from the search. Defaults to null.
     * @returns {Promise<boolean>} true if the block was collected, false if the block type was not found.
     * @example
     * await skills.collectBlock(bot, "oak_log");
     **/
    return await collectFromTarget(bot, blockType, num, exclude);
}

export async function collectFromTarget(bot, blockType, num, exclude, preferred=null) {
    if (num < 1) {
        log(bot, `Invalid number of blocks to collect: ${num}.`);
        return false;
    }
    let blocktypes = [blockType];
    if (blockType === 'coal' || blockType === 'diamond' || blockType === 'emerald' || blockType === 'iron' || blockType === 'gold' || blockType === 'lapis_lazuli' || blockType === 'redstone')
        blocktypes.push(blockType+'_ore');
    if (blockType.endsWith('ore'))
        blocktypes.push('deepslate_'+blockType);
    if (blockType === 'dirt')
        blocktypes.push('grass_block');
    if (blockType === 'cobblestone')
        blocktypes.push('stone');
    const isLiquid = blockType === 'lava' || blockType === 'water';

    let collected = 0;
    const inventory_before = world.getInventoryCounts(bot);
    // what counts is what ends up in the inventory, not what was mined: a drop can fall into lava or water and be lost.
    // these are the items the wanted blocks drop, like cobblestone for stone
    const crop = CROPS[blockType];
    let unripe = 0; // (y1b) young plants of the crop that were seen and left to grow
    const drop_names = new Set([crop ? crop[1] : blockType]);
    for (const name of crop ? [] : blocktypes) {
        for (const drop of bot.registry.blocksByName[name]?.drops ?? []) {
            const id = typeof drop === 'number' ? drop : (drop.drop?.id ?? drop.drop);
            if (bot.registry.items[id]) drop_names.add(bot.registry.items[id].name);
        }
    }
    const have = () => {
        const counts = world.getInventoryCounts(bot);
        return [...drop_names].reduce((sum, name) => sum + (counts[name] || 0), 0);
    };
    const have_before = have();
    // the pathfinder is not to build with what is being collected (see reservedItem in its movements)
    reserveBlocks(bot, [...drop_names, ...blocktypes]);
    const gained = () => isLiquid ? collected : have() - have_before;
    let lost = 0; // mined, but the drop never reached the inventory

    const movements = new pf.Movements(bot);
    movements.dontMineUnderFallingBlock = false;
    // a block that would let water run, or that touches lava, is only taken if the liquid can be walled off or the hole
    // plugged, with a building block the bot carries that isn't the kind it is collecting. see liquidRisk in the pathfinder's movements
    const plugItem = (position) => {
        const item = movements.getScaffoldingItem(position);
        return item && !blocktypes.includes(item.name) ? item : null;
    };
    const plugged = new Set(); // where holes were plugged, so the plugs are not collected in turn
    let air_trips = 0, had_at_breath = 0, last_tried = null; // trips for air since something was last gained
    const left_for_death = new Set(); // blocks left alone because the bot died near them a short while ago

    // a block that can't be collected is tried once more, then skipped, so one bad block doesn't use up the whole request.
    // remembered across calls for 3 minutes so a re-issued request doesn't keep retrying the same unreachable block
    const max_failures = Math.max(5, num);
    const failed_before = bot.collect_failed ?? (bot.collect_failed = new Map());
    const failures_at = {};
    for (const [key, entry] of failed_before) {
        if (Date.now() - entry.at > 180000) failed_before.delete(key);
        else failures_at[key] = entry.count;
    }
    const noteFailure = (position) => {
        const key = position.toString();
        failures_at[key] = (failures_at[key] || 0) + 1;
        failed_before.set(key, { count: failures_at[key], at: Date.now() });
    };
    let failures = 0;

    // how dangerous a block is to take: 0 no liquid gets out, 1 water that has to be walled off or plugged, 2 lava
    // beside it, 3 lava under it, where the drop burns and so can the bot
    const danger = (block) => {
        const risk = movements.liquidRisk(block);
        // lava under it is the worst whatever is beside it: liquidRisk looks up and to the sides only, and a
        // crust of obsidian over a lava lake has none there. mined as a dry block, its drop burns and the
        // bot walks into the hole after it
        if (bot.blockAt(block.position.offset(0, -1, 0))?.name === 'lava') return 3;
        if (risk === 'none' || risk === 'contained') return 0;
        if (risk === 'flows') return 1;
        return 2;
    };
    const wanted = (block) => {
        if (!block || !blocktypes.includes(block.name)) return false;
        if (!block.position) return true; // the search first asks about each kind of block, then about each block
        if (crop && !isRipe(block)) { unripe++; return false; }
        if (failures_at[block.position.toString()] >= 2) return false;
        if (exclude?.some(position => block.position.x === position.x && block.position.y === position.y && block.position.z === position.z)) return false;
        if (isLiquid) return block.metadata === 0; // collect only source blocks
        if (plugged.has(block.position.toString())) return false;
        if (nearRecentDeath(bot, block.position)) { left_for_death.add(block.position.toString()); return false; }
        if (danger(block) > 0 && !plugItem(block.position)) return false;
        return movements.safeToBreak(block, true);
    };
    // searching 64 blocks around takes half a second when there are few of the blocks, so the nearest are looked up
    // once and used up, each judged again as the world is when its turn comes
    let found = [];

    // (y2b) a field is not walked plant by plant. From where the first plant was taken, the ripe ones within reach
    // are broken one after another (a crop breaks at a touch), as many as are still asked for, and what they
    // dropped is fetched in one round. Then each place is sown again, when there is seed for it: a harvest
    // that leaves the field bare is half the job, and sowing is otherwise a command a block
    const bare = []; // where a plant was taken and nothing sown yet: the seed may still lie on the ground
    const eye = () => bot.entity.position.offset(0, 1.62, 0);
    const sowBare = async () => {
        const sown = CROP_SEED[blockType];
        while (sown && bare.length > 0 && !bot.interrupt_code) {
            const seed = bot.inventory.items().find(item => item.name === sown[0]);
            if (!seed) return;
            // a crop that is its own seed (a carrot) is sown only from what is over: what was asked for is kept
            if (sown[0] === crop[1] && gained() <= num) return;
            const position = bare.shift();
            const soil = bot.blockAt(position.offset(0, -1, 0));
            if (soil?.name !== sown[1] || bot.blockAt(position)?.name !== 'air') continue;
            try {
                if (eye().distanceTo(position.offset(0.5, 0, 0.5)) > 4) await goToGoal(bot, new pf.goals.GoalNear(position.x, position.y, position.z, 2));
                await bot.equip(seed, 'hand');
                await bot.activateBlock(soil);
            } catch (err) { /* this one stays bare */ }
        }
    };
    const sweepCrop = async (first) => {
        const sown = CROP_SEED[blockType];
        if (!sown) return;
        const taken = bare;
        taken.push(first.position);
        const more = Math.ceil((num - gained()) / sown[2]);
        const near = more > 0 ? world.getNearestBlocksWhere(bot, b => wanted(b) && (!b.position || eye().distanceTo(b.position.offset(0.5, 0.3, 0.5)) <= 4), 6, more) : [];
        for (const b of near) {
            if (bot.interrupt_code) return;
            try { await bot.dig(b, true); taken.push(b.position); } catch (err) { /* left for its own turn */ }
        }
        if (near.length > 0) {
            await new Promise(resolve => setTimeout(resolve, 150));
            try { await pickupNearbyItems(bot); } catch (err) { /* out of reach, leave them */ }
        }
        await sowBare();
    };

    // (y2c) Walking to each drop and waiting for it to be picked up was a third of the time of a collect
    // (16 logs: 8 s of 30; 16 sand: 7 s of 12.5). A drop that will lie on dry ground is left lying and
    // fetched with the others: when six lie, when the next block is somewhere else, and at the end
    let pending = [];
    const lying = () => (pending = pending.filter(entity => entity.isValid)).length;
    const liesSafe = (block) => {
        const p = block.position;
        let floor = 0;
        for (let down = 1; down <= 8 && !floor; down++)
            if (bot.blockAt(p.offset(0, -down, 0))?.boundingBox === 'block') floor = down;
        if (!floor) return false;
        for (let dy = 1 - floor; dy <= 1; dy++)
            for (let dx = -2; dx <= 2; dx++)
                for (let dz = -2; dz <= 2; dz++) {
                    const near = bot.blockAt(p.offset(dx, dy, dz));
                    if (!near || isWaterBlock(near) || /lava|fire|magma|cactus|powder_snow/.test(near.name)) return false;
                }
        return true;
    };
    const fetchLying = async () => {
        const drops = pending.filter(entity => entity.isValid);
        pending = [];
        if (drops.length === 0 || bot.interrupt_code) return;
        const had = have();
        try {
            await bot.collectBlock.collect(drops);
        } catch (err) { /* one out of reach: the rest of the request goes on */ }
        // the plugin gives up at once on a drop it finds no path to, and it finds none to one that is still
        // falling or that the bot stands right beside. Such a drop is not lost: it is walked to where it lies now
        if (drops.some(entity => entity.isValid) && !bot.interrupt_code) {
            try { await pickupNearbyItems(bot); } catch (err) { /* out of reach after all */ }
        }
        const missing = drops.filter(entity => entity.isValid).length;
        if (missing > 0 && !bot.interrupt_code) {
            lost += missing;
            log(bot, `Left ${missing} dropped ${blockType} lying: could not get to ${missing === 1 ? 'it' : 'them'}.`);
        }
        return have() - had;
    };
    // what a request that was cut short left lying is fetched with this one's (each drop once: one that
    // could not be got to is not walked at again by every request)
    const drops_tried = bot.collect_drops_tried ?? (bot.collect_drops_tried = new Set());
    if (drops_tried.size > 200) drops_tried.clear();
    for (const entity of isLiquid ? [] : Object.values(bot.entities)) {
        if (entity.name !== 'item' || drops_tried.has(entity.id) || entity.position.distanceTo(bot.entity.position) > 8) continue;
        if (!drop_names.has(entity.getDroppedItem?.()?.name)) continue;
        if ([0, -1].some(dy => bot.blockAt(entity.position.offset(0, dy, 0))?.name === 'lava')) continue;
        drops_tried.add(entity.id);
        pending.push(entity);
    }
    const cprof = process.env.COLLECT_PROF ? (bot._cprof = { blocks: 0 }) : null; // (y2c) see cprof in the collect plugin
    const cprof_start = Date.now();
    let cprof_t = Date.now();
    const cmark = (key) => { if (cprof) { cprof[key] = (cprof[key] || 0) + Date.now() - cprof_t; cprof_t = Date.now(); } };

    while (failures < max_failures) {
        cmark('after');
        if (gained() + lying() >= num) {
            if (lying() === 0) break;
            await fetchLying();
            cmark('fetch');
            if (bot.interrupt_code) break;
            continue;
        }
        let blocks = found.map(position => bot.blockAt(position)).filter(wanted);
        if (blocks.length === 0) {
            blocks = world.getNearestBlocksWhere(bot, wanted, 64, 24);
            // blocks that let no liquid out come before any that do, however near those are
            if (blocks.length > 0 && !isLiquid && blocks.every(block => danger(block) > 0))
                blocks.push(...world.getNearestBlocksWhere(bot, block => wanted(block) && (!block.position || danger(block) === 0), 64, 24));
        }
        if (preferred && !isLiquid) {
            const target = bot.blockAt(preferred);
            if (wanted(target) && danger(target) === 0) blocks = [target];
            preferred = null;
        }
        found = blocks.map(block => block.position);
        const distance = (block) => block.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position);
        blocks = blocks.map(block => ({ block, danger: isLiquid ? 0 : danger(block), distance: distance(block) }))
            .sort((a, b) => a.danger - b.danger || a.distance - b.distance).map(entry => entry.block);

        if (blocks.length === 0 && failed_before.size > 0) {
            // nothing is left but what failed before: try them once more before giving up. not the ones
            // that failed in the last minute: a bot under glowstone it could not get up to tried it without end
            let again = 0;
            for (const [key, entry] of failed_before) {
                if (Date.now() - entry.at <= 60000) continue;
                failed_before.delete(key);
                delete failures_at[key];
                again++;
            }
            if (again > 0) continue;
        }
        if (blocks.length === 0 && lying() > 0) await fetchLying();
        if (blocks.length === 0) {
            // before giving up, pick up any dropped wanted items left behind (e.g. after surfacing for air)
            if (!isLiquid && gained() < num && !bot.interrupt_code) {
                const triedDrops = new Set();
                const droppedName = (e) => {
                    const dropped = e.getDroppedItem?.();
                    if (dropped?.name) return dropped.name;
                    const itemId = e.metadata?.find(m => m && typeof m === 'object' && typeof m.itemId === 'number')?.itemId;
                    return itemId !== undefined ? bot.registry.items[itemId]?.name : null;
                };
                while (gained() < num && !bot.interrupt_code) {
                    const drop = bot.nearestEntity(e => e.name === 'item' && !triedDrops.has(e.id) &&
                        bot.entity.position.distanceTo(e.position) <= 32 &&
                        drop_names.has(droppedName(e)) &&
                        !nearRecentDeath(bot, e.position) &&
                        bot.blockAt(e.position)?.name !== 'lava' &&
                        bot.blockAt(e.position.offset(0, -1, 0))?.name !== 'lava');
                    if (!drop) break;
                    triedDrops.add(drop.id);
                    try {
                        await bot.collectBlock.collect(drop);
                    } catch (err) {
                        if (bot.interrupt_code) break;
                    }
                }
            }
            if (gained() >= num) break;
            if (left_for_death.size > 0)
                log(bot, `Left ${left_for_death.size} ${blockType} alone: you died or twice ran out of air near there a short while ago. Look somewhere else.`);
            if (crop && unripe > 0)
                log(bot, `No ${gained() === 0 ? '' : 'more '}ripe ${blockType} nearby: what is left is still growing, and was left to.`);
            else if (gained() === 0)
                log(bot, `No ${blockType} nearby to collect.`);
            else
                log(bot, `No more ${blockType} nearby to collect.`);
            break;
        }
        const block = blocks[0];
        cmark('find');
        if (lying() >= 6 || (lying() > 0 && pending[0].position.distanceTo(block.position) > 6)) {
            await fetchLying();
            cmark('fetch');
            if (bot.interrupt_code) break;
            continue;
        }
        if (cprof) cprof.blocks++;
        headFor(bot, block.position);
        const must_plug = !isLiquid && danger(block) > 0;
        const had = have();
        // counts a block that is gone as mined, and as lost if nothing came of it
        const lay = pending.length;
        const settle = () => {
            if (bot.blockAt(block.position)?.name === block.name) return false; // still there: it was never mined
            if (have() > had || pending.length > lay) return true;
            lost++;
            log(bot, `Mined ${block.name} at ${block.position} but lost what it dropped.`);
            return false;
        };
        // a block under water is walked to and dug without coming up, and a dig there is slow. with the air half
        // gone the bot would run out in the middle of it, and self_preservation ends the whole request to save it.
        // so breathe between blocks, where nothing is lost by it
        if (bot.oxygenLevel !== undefined && bot.oxygenLevel < 16 && !bot.interrupt_code) {
            // two trips for air with nothing gained between them: what the bot is after down there can not be had
            // on one breath (a dig afloat takes five times as long). it would go up and down for it until the
            // request's failures ran out, so that block and those beside it are given up for a while
            if (have() > had_at_breath) air_trips = 0;
            had_at_breath = have();
            if (last_tried && !isLiquid && ++air_trips >= 2) {
                air_trips = 0;
                log(bot, `Came up for air twice without getting the ${blockType} at ${last_tried}: it is too far under water, leaving it.`);
                noteFailure(last_tried);
                noteFailure(last_tried);
            }
            await swimToSurface(bot);
            // stay afloat until the air is back: swimToSurface only waits for that when it was nearly gone
            const in_water = bot.entity.isInWater;
            if (in_water) bot.setControlState('jump', true);
            const breath_start = Date.now();
            while (bot.oxygenLevel < 19 && Date.now() - breath_start < 4000 && !bot.interrupt_code &&
                !isWaterBlock(bot.blockAt(bot.entity.position.offset(0, 1.62, 0)))) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (in_water) bot.setControlState('jump', false);
            if (nearRecentDeath(bot, block.position) || failures_at[block.position.toString()] >= 2) continue; // just given up
        }
        last_tried = block.position;
        await bot.tool.equipForBlock(block);
        cmark('equip');
        if (isLiquid) {
            const bucket = bot.inventory.findInventoryItem('bucket');
            if (!bucket) {
                log(bot, `Don't have bucket to harvest ${blockType}.`);
                return false;
            }
            await bot.equip(bucket, 'hand');
        }
        const itemId = bot.heldItem ? bot.heldItem.type : null
        if (!block.canHarvest(itemId)) {
            log(bot, `Don't have right tools to harvest ${blockType}.`);
            return false;
        }
        // a walk to a block that neither moves 1.5 blocks nor digs nor picks up for 12s, or gets no closer
        // for 30s, is called off so the next block gets its turn instead of waiting for unstuck to end the request
        const itemTotal = () => bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
        let still_since = Date.now();
        let still_at = bot.entity.position.clone();
        let still_items = itemTotal();
        const toBlock = () => bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5));
        let nearest = toBlock();
        let nearer_since = Date.now();
        const stall_watch = setInterval(() => {
            if (bot.surfacing) {
                still_since = Date.now();
                nearer_since = Date.now();
                return;
            }
            if (bot.targetDigBlock?.position.toString() === block.position.toString() ||
                bot.blockAt(block.position)?.name !== block.name ||
                toBlock() < nearest - 0.75 || have() !== had) {
                nearest = Math.min(nearest, toBlock());
                nearer_since = Date.now();
            }
            else if (Date.now() - nearer_since > 30000) {
                nearer_since = Date.now();
                noteFailure(block.position);
                if (bot.collectBlock.collecting) bot.collectBlock.cancelTask().catch(() => {});
                else bot.pathfinder.stop();
                return;
            }
            if (bot.targetDigBlock || bot.entity.position.distanceTo(still_at) > 1.5 || itemTotal() !== still_items) {
                still_since = Date.now();
                still_at = bot.entity.position.clone();
                still_items = itemTotal();
            }
            else if (Date.now() - still_since > 12000) {
                still_since = Date.now();
                noteFailure(block.position); // or it is the first block tried again, every time
                if (bot.collectBlock.collecting) bot.collectBlock.cancelTask().catch(() => {});
                else bot.pathfinder.stop();
            }
        }, 500);
        try {
            let success = false;
            if (isLiquid) {
                success = await useToolOnBlock(bot, 'bucket', block);
            }
            else if (must_plug) {
                // from beside, never from on top of it or from inside the liquid
                const { x, z } = block.position;
                const liquidAt = (position) => ['water', 'lava'].includes(bot.blockAt(position)?.name);
                const wet = [new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)]
                    .filter(face => liquidAt(block.position.plus(face)));
                await goToGoal(bot, new pf.goals.GoalCompositeAll([
                    new pf.goals.GoalNear(x, block.position.y, z, 3),
                    new pf.goals.GoalInvert(new pf.goals.GoalXZ(x, z)),
                    ...wet.map(face => new pf.goals.GoalInvert(new pf.goals.GoalXZ(x + face.x, z + face.z))),
                ]));
                const feet = bot.entity.position.floored();
                const in_column = feet.x === x && feet.z === z;
                // keep the liquid from moving at all: a block against each wet face, and then it is a dry block like
                // any other. no liquid gets out, and the drop stays in the hole. plugging the hole after the dig
                // pushes the drop out of it, into the liquid or off the edge of a dam, so that is the last resort:
                // for a block with liquid under it, and for one with liquid all round, which is out in a pool
                // where the bot would have to walk on its own walls to fetch the drop
                let walled = !in_column && wet.length <= 3 && !liquidAt(block.position.offset(0, -1, 0));
                for (const face of walled ? wet : []) {
                    const cell = block.position.plus(face);
                    if (!liquidAt(cell)) continue;
                    walled = await placeAgainst(bot, block, face, plugItem(cell));
                    if (!walled) break;
                    plugged.add(cell.toString());
                }
                if (walled) {
                    await bot.collectBlock.collect(block);
                    success = true;
                }
                else if (in_column || !plugItem(block.position)) {
                    log(bot, `Could not find a safe way to mine ${block.name} at ${block.position}.`);
                }
                else {
                    await bot.tool.equipForBlock(block);
                    bot.pathfinder.stop();
                    await bot.collectBlock.landFirst(block);
                    await bot.dig(block, true);
                    if (await plugHole(bot, block.position, plugItem(block.position))) {
                        plugged.add(block.position.toString());
                    } else {
                        log(bot, `Could not plug the hole at ${block.position}, liquid may run from it.`);
                    }
                    await pickupNearbyItems(bot);
                    success = true;
                }
            }
            else if (mc.mustCollectManually(blockType)) {
                await goToPosition(bot, block.position.x, block.position.y, block.position.z, 2);
                await bot.dig(block);
                await pickupNearbyItems(bot);
                success = true;
                if (crop && !bot.interrupt_code) await sweepCrop(block);
            }
            else {
                await bot.collectBlock.collect(block, liesSafe(block) ? { leaveDrops: pending } : {});
                success = true;
            }
            clearInterval(stall_watch);
            cmark('collect');
            if (success && isLiquid)
                collected++;
            else if (!(success && settle())) { // a block that settled is counted by gained()
                failures++;
                if (!bot.interrupt_code) noteFailure(block.position); // (main agent) cut short by a mode or a stop is not the block failing: two such and the block was left standing for three minutes, the bot beside it saying there was none
            }
            await autoLight(bot);
        }
        catch (err) {
            clearInterval(stall_watch);
            if (err.name === 'NoChests') {
                log(bot, `Failed to collect ${blockType}: Inventory full, no place to deposit.`);
                break;
            }
            else if (!isLiquid && bot.blockAt(block.position)?.name !== block.name) {
                // the block was mined and the error came afterwards, usually from walking to the dropped item
                try {
                    await pickupNearbyItems(bot);
                } catch (pickup_err) {
                    log(bot, `Mined ${blockType} at ${block.position} but could not reach what it dropped.`);
                }
                if (!settle()) failures++;
                if (bot.interrupt_code)
                    break;
                continue;
            }
            else {
                log(bot, `Failed to collect ${blockType} at ${block.position}: ${err}.`);
                failures++;
                if (!bot.interrupt_code) noteFailure(block.position); // (main agent) as above
                if (bot.interrupt_code)
                    break;
                // a block far below that no path was found to: get down toward it, and it is tried once more from there
                if ((err.name === 'Timeout' || err.name === 'NoPath') && block.position.y < bot.entity.position.y - 8) {
                    await digDownToward(bot, block.position.x, block.position.y, block.position.z);
                    if (bot.interrupt_code)
                        break;
                }
                continue;
            }
        }
        
        if (bot.interrupt_code)
            break;  
    }
    if (!bot.interrupt_code && lying() > 0) await fetchLying(); // (y2c) the loop ended on its failures
    // getting to a block can mean mining others on the way. pick up what those dropped,
    // and say what actually ended up in the inventory
    if (!bot.interrupt_code && bot.nearestEntity(entity => entity.name === 'item' && bot.entity.position.distanceTo(entity.position) < 8)) {
        try {
            await pickupNearbyItems(bot);
        } catch (err) { /* out of reach, leave them */ }
    }
    if (!bot.interrupt_code) await sowBare(); // (y2b) with the seed the last round brought in
    // the request is over: the reserve lasts a minute more, for the next request, and not the five
    // minutes a long request may need. a bot with nothing but what it collected can then build with it again
    reserveBlocks(bot, [...drop_names, ...blocktypes], 1);
    const inventory_after = world.getInventoryCounts(bot);
    const gained_items = Object.keys(inventory_after)
        .map(item => [item, inventory_after[item] - (inventory_before[item] || 0)])
        .filter(([item, count]) => count > 0)
        .map(([item, count]) => `${count} ${item}`);
    collected = gained();
    if (cprof) {
        console.log(`[cprof] ${bot.username} ${blockType} got=${collected} total=${Date.now() - cprof_start}ms ${JSON.stringify(cprof)}`);
        bot._cprof = null;
    }
    log(bot, `Collected ${collected} ${blockType}.` + (lost > 0 ? ` Mined ${lost} more but lost what they dropped.` : '') +
        (gained_items.length > 0 ? ` Gained ${gained_items.join(', ')}.` : ''));
    return collected > 0;
}

/**
 * Fills a hole the bot just dug, at once and without walking: against whichever block beside the hole is solid.
 * @returns {Promise<boolean>} true if the hole is filled.
 */
async function plugHole(bot, position, item) {
    for (const face of [new Vec3(0, 1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1), new Vec3(0, -1, 0)]) {
        // the block the plug is placed against is on the other side of this face
        const against = bot.blockAt(position.minus(face));
        if (!against || against.boundingBox !== 'block') continue;
        if (await placeAgainst(bot, against, face, item)) return true;
    }
    return bot.blockAt(position)?.boundingBox === 'block';
}

/**
 * Puts a block against one face of another, from where the bot stands, without walking.
 * @returns {Promise<boolean>} true if there is a solid block there now.
 */
async function placeAgainst(bot, against, face, item) {
    const cell = against.position.plus(face);
    const feet = bot.entity.position.floored();
    const on_bot = cell.x === feet.x && cell.z === feet.z && (cell.y === feet.y || cell.y === feet.y + 1);
    if (item && !on_bot) {
        try {
            await bot.equip(item, 'hand');
            await bot.placeBlock(against, face);
        } catch (err) { /* refused, out of reach from here, or could not hold the block */ }
    }
    return bot.blockAt(cell)?.boundingBox === 'block';
}

export async function pickupNearbyItems(bot) {
    /**
     * Pick up all nearby items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the items were picked up, false otherwise.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    const distance = 8;
    const out_of_reach = new Set();
    const inOrOverLava = (pos) => [0, -1].some(dy => bot.blockAt(pos.offset(0, dy, 0))?.name === 'lava');
    const getNearestItem = bot => bot.nearestEntity(entity => entity.name === 'item' && !out_of_reach.has(entity.id) &&
        bot.entity.position.distanceTo(entity.position) < distance && !inOrOverLava(entity.position));
    let nearestItem = getNearestItem(bot);
    let pickedUp = 0;
    while (nearestItem && !bot.interrupt_code) {
        // only what can be walked to: goToGoal digs when there is no other way, and a drop is not worth a hole
        if (!await world.isClearPath(bot, nearestItem)) {
            out_of_reach.add(nearestItem.id);
            nearestItem = getNearestItem(bot);
            continue;
        }
        await goToGoal(bot, new pf.goals.GoalFollow(nearestItem, 1));
        await new Promise(resolve => setTimeout(resolve, 200));
        let prev = nearestItem;
        nearestItem = getNearestItem(bot);
        if (prev === nearestItem) {
            // (y2b) within a block of it and it is still there: it lies a step up or down, on a bump or in a
            // ditch. Stand where it lies, if that can be walked to. One that still does not come is left and the
            // others are fetched: this used to end the whole round, and item_collecting never tried again
            const at = prev.position.floored();
            const no_dig = new pf.Movements(bot);
            no_dig.canDig = false;
            no_dig.canPlaceOn = false;
            const onto = new pf.goals.GoalBlock(at.x, at.y, at.z);
            let reachable = false;
            try { reachable = (await bot.pathfinder.getPathTo(no_dig, onto, 300)).status === 'success'; } catch (err) { /* as if not */ }
            if (reachable && !bot.interrupt_code) {
                await goToGoal(bot, onto);
                await new Promise(resolve => setTimeout(resolve, 200));
            }
            if (bot.entities[prev.id] === prev) out_of_reach.add(prev.id);
            else pickedUp++;
            nearestItem = getNearestItem(bot);
            continue;
        }
        pickedUp++;
    }
    log(bot, `Picked up ${pickedUp} items.`);
    return true;
}


export async function breakBlockAt(bot, x, y, z) {
    /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.x);
     **/
    if (x == null || y == null || z == null) throw new Error('Invalid position to break block at.');
    let block = bot.blockAt(Vec3(x, y, z));
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        if (bot.entity.position.distanceTo(block.position) > 4.5) {
            let pos = block.position;
            let movements = new pf.Movements(bot);
            movements.canPlaceOn = false;
            movements.allow1by1towers = false;
            bot.pathfinder.setMovements(movements);
            await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
        }
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                log(bot, `Don't have right tools to break ${block.name}.`);
                return false;
            }
        }
        await bot.collectBlock.landFirst();
        await bot.dig(block, true);
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else {
        log(bot, `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
        return false;
    }
    return true;
}


export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false) {
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of. In creative mode the item is supplied automatically, it does not need to be in your inventory.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name. In cheat mode it can include a block state to control orientation, like "oak_stairs[facing=north,half=top]". Doors and beds are placed as both halves.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     **/
    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (blockType === 'air') {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        // a block state given by the caller, like oak_stairs[facing=north], is used as is
        const has_state = blockType.includes('[');
        const withState = (state) => has_state ? blockType.replace(']', `,${state}]`) : `${blockType}[${state}]`;
        if (!has_state) {
            if (blockType.includes('torch') && placeOn !== 'bottom') {
                // insert wall_ before torch
                blockType = blockType.replace('torch', 'wall_torch');
                if (placeOn !== 'side' && placeOn !== 'top') {
                    blockType += `[facing=${face}]`;
                }
            }
            if (blockType.includes('button') || blockType === 'lever') {
                if (placeOn === 'top') {
                    blockType += `[face=ceiling]`;
                }
                else if (placeOn === 'bottom') {
                    blockType += `[face=floor]`;
                }
                else {
                    blockType += `[facing=${face}]`;
                }
            }
            if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
                blockType += `[facing=${face}]`;
            }
            if (blockType.includes('stairs')) {
                blockType += `[facing=${face}]`;
            }
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.includes('door') && !blockType.includes('trapdoor') && !blockType.includes('half=')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + withState('half=upper'));
        }
        if (blockType.includes('bed') && !blockType.includes('bedrock') && !blockType.includes('part=')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            // the head goes one block over in the direction the bed faces, which is north unless given
            const facing = blockType.match(/facing=(\w+)/)?.[1] ?? 'north';
            const head = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[facing] ?? [0, -1];
            bot.chat('/setblock ' + Math.floor(x + head[0]) + ' ' + Math.floor(y) + ' ' + Math.floor(z + head[1]) + ' ' + withState('part=head'));
        }
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    // block states can only be set with cheats, placing by hand uses the plain block
    if (blockType.includes('[')) {
        blockType = blockType.substring(0, blockType.indexOf('['));
    }
    let item_name = blockType;
    if (item_name == "redstone_wire")
        item_name = "redstone";
    else if (item_name === 'water') {
        item_name = 'water_bucket';
    }
    else if (item_name === 'lava') {
        item_name = 'lava_bucket';
    }
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative') {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        log(bot, `Don't have any ${item_name} to place.`);
        return false;
    }

    const targetBlock = bot.blockAt(target_dest);
    if (targetBlock.name === blockType || (targetBlock.name === 'grass_block' && blockType === 'dirt')) {
        log(bot, `${blockType} already at ${targetBlock.position}.`);
        return false;
    }
    const empty_blocks = ['air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow', 'dead_bush', 'fern'];
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));

    for (let d of dirs) {
        const block = bot.blockAt(target_dest.plus(d));
        // not against a vine: a click on a cave vine picks its berries, and none of them holds a block up
        if (!empty_blocks.includes(block.name) && !block.name.includes('vine')) {
            buildOffBlock = block;
            faceVec = new Vec3(-d.x, -d.y, -d.z); // invert
            break;
        }
    }
    if (!buildOffBlock) {
        log(bot, `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on.`);
        return false;
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        let goal = new pf.goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2);
        let inverted_goal = new pf.goals.GoalInvert(goal);
        // (y1d) a step back that digs nothing first. In a shaft or a pit there is none, and the walls were dug
        // through for it, or the place threw "no path": there the block goes under the feet from a jump
        const careful = new pf.Movements(bot);
        careful.canDig = false;
        careful.allow1by1towers = false;
        careful.scafoldingBlocks = [];
        bot.pathfinder.setMovements(careful);
        let stepped_back = false;
        try {
            await bot.pathfinder.goto(inverted_goal);
            stepped_back = true;
        } catch (err) {
            if (bot.interrupt_code) return false;
        }
        if (!stepped_back) {
            const feet = bot.entity.position.floored();
            const under = bot.blockAt(target_dest.offset(0, -1, 0));
            const headroom = [2, 3].every(dy => bot.blockAt(feet.offset(0, dy, 0))?.boundingBox !== 'block');
            if (feet.equals(target_dest) && headroom && under && !empty_blocks.includes(under.name)) {
                await bot.equip(block_item, 'hand');
                await bot.lookAt(under.position.offset(0.5, 1, 0.5), true);
                bot.setControlState('jump', true);
                let placed_under = false;
                for (let tick = 0; tick < 12 && !placed_under; tick++) {
                    await bot.waitForTicks(1);
                    if (bot.entity.position.y < target_dest.y + 1) continue;
                    bot.setControlState('jump', false);
                    try {
                        await bot.placeBlock(under, new Vec3(0, 1, 0));
                        placed_under = true;
                    } catch (err) { break; }
                }
                bot.setControlState('jump', false);
                if (placed_under || bot.blockAt(target_dest)?.name === blockType) {
                    log(bot, `Placed ${blockType} at ${target_dest}, under your feet: there was no room to step back.`);
                    await new Promise(resolve => setTimeout(resolve, 200));
                    return true;
                }
            }
            // as before: a way back that may dig
            bot.pathfinder.setMovements(new pf.Movements(bot));
            try {
                await bot.pathfinder.goto(inverted_goal);
            } catch (err) {
                log(bot, `Cannot place ${blockType} at ${target_dest}: you are standing in that place and there is nowhere to step back to.`);
                return false;
            }
        }
    }
    // reach is measured from the eyes, so blocks overhead are closer than they are to the feet
    const reach = 4.5;
    const eye_pos = bot.entity.position.offset(0, bot.entity.eyeHeight ?? 1.62, 0);
    if (eye_pos.distanceTo(target_dest.offset(0.5, 0.5, 0.5)) > reach) {
        // too far
        try {
            await goToGoal(bot, new pf.goals.GoalPlaceBlock(target_dest, bot.world, { range: reach, LOS: false }));
        } catch (err) {
            throw new Error(`Could not get within reach to place ${blockType} at ${target_dest}: ${err.message}`);
        }
    }

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            await useToolOnBlock(bot, item_name, buildOffBlock);
        }
        else {
            await bot.equip(block_item, 'hand');
            await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            await bot.placeBlock(buildOffBlock, faceVec);
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        // a refusal can mean the item in hand is not really there, so check with the server before the next try
        await syncInventory(bot);
        const left = bot.inventory.findInventoryItem(item_name) ? '' : ` You have no ${item_name} left.`;
        log(bot, `Failed to place ${blockType} at ${target_dest}: ${err.message}.${left}`);
        return false;
    }
}

export async function equip(bot, itemName) {
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            log(bot, `You do not have any ${itemName} to equip.`);
            return false;
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

export async function discard(bot, itemName, num=-1) {
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    let discarded = 0;
    while (true) {
        let item = bot.inventory.findInventoryItem(itemName);
        if (!item) {
            break;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.toss(item.type, null, to_discard);
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    if (discarded === 0) {
        log(bot, `You do not have any ${itemName} to discard.`);
        return false;
    }
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

// ---- chests (y1d) ----

/** The cells a chest takes up: its own, and its other half's when it is a double chest. */
function chestCells(bot, chest) {
    const props = chest.getProperties?.() ?? {};
    const cells = [chest.position];
    if (props.type === 'left' || props.type === 'right') {
        // the other half is to the right of a left half, as seen from the front, and the other way round
        const clockwise = { north: [1, 0], east: [0, 1], south: [-1, 0], west: [0, -1] }[props.facing];
        if (clockwise) {
            const sign = props.type === 'left' ? 1 : -1;
            cells.push(chest.position.offset(clockwise[0] * sign, 0, clockwise[1] * sign));
        }
    }
    return cells;
}

/** The block that keeps a chest shut, if any: a whole solid block on top of either half. */
function chestBlocker(bot, chest) {
    for (const cell of chestCells(bot, chest)) {
        const above = bot.blockAt(cell.offset(0, 1, 0));
        const s = above?.shapes;
        if (above && above.boundingBox === 'block' && !above.transparent && s?.length === 1 &&
            s[0][0] === 0 && s[0][1] === 0 && s[0][2] === 0 && s[0][3] === 1 && s[0][4] === 1 && s[0][5] === 1) return above;
    }
    return null;
}

/** The chests about, nearest first, a double chest once. */
function nearbyChests(bot, range = 32, count = 8) {
    const found = bot.findBlocks({ matching: (block) => block.name === 'chest' || block.name === 'trapped_chest' || block.name === 'barrel', maxDistance: range, count: count * 2 });
    const taken = new Set();
    const chests = [];
    for (const pos of found) {
        if (taken.has(pos.toString())) continue;
        const chest = bot.blockAt(pos);
        if (!chest) continue;
        for (const cell of chestCells(bot, chest)) taken.add(cell.toString());
        chests.push(chest);
        if (chests.length >= count) break;
    }
    return chests;
}

/** Goes to a chest and opens it. Says why and returns null when it will not open: shut by a block, or out of reach. */
async function openChest(bot, chest) {
    const blocker = chestBlocker(bot, chest);
    if (blocker) {
        log(bot, `The chest at ${chest.position} cannot be opened: the ${blocker.name} on top of it keeps it shut.`);
        return null;
    }
    await goToPosition(bot, chest.position.x, chest.position.y, chest.position.z, 2);
    if (bot.interrupt_code) return null;
    if (!withinReach(bot, chest, 5)) {
        log(bot, `Could not get to the chest at ${chest.position}.`);
        return null;
    }
    try {
        return await opening(bot, () => bot.openContainer(chest));
    } catch (err) {
        if (!bot.interrupt_code) log(bot, `The chest at ${chest.position} did not open.`);
        return null;
    }
}

/** The nearest chest that can be opened, for putting in and looking: one shut by a block is passed over. */
function nearestOpenableChest(bot) {
    const chests = nearbyChests(bot);
    return chests.find(chest => !chestBlocker(bot, chest)) ?? chests[0] ?? null;
}

/** (y2d) How many more of an item fit: on the stacks of it that are not whole, and in the empty slots. */
function roomFor(stacks, empty_slots, itemName, stackSize) {
    return empty_slots * stackSize + stacks.filter(stack => stack.name === itemName).reduce((sum, stack) => sum + Math.max(0, stackSize - stack.count), 0);
}

export async function putInChest(bot, itemName, num=-1, chest_block=null) {
    /**
     * Put the given item in the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to put in the chest.
     * @param {number} num, the number of items to put in the chest. Defaults to -1, which puts all items.
     * @param {Block} chest_block, the chest to use. Defaults to the nearest one.
     * @returns {Promise<boolean>} true if the item was put in the chest, false otherwise.
     * @example
     * await skills.putInChest(bot, "oak_log");
     **/
    let chest = chest_block ?? nearestOpenableChest(bot);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item) {
        log(bot, `You do not have any ${itemName} to put in the chest.`);
        return false;
    }
    // every stack of it counts, not the first one found
    const held = () => bot.inventory.items().filter(stack => stack.name === itemName).reduce((sum, stack) => sum + stack.count, 0);
    const before = held();
    let to_put = num === -1 ? before : Math.min(num, before);
    let chestContainer = await openChest(bot, chest);
    if (!chestContainer) return false;
    let problem = '';
    // (y2d) with no chest named, what does not fit in the nearest goes into the next ones
    const others = chest_block ? [] : nearbyChests(bot).filter(other => !other.position.equals(chest.position) && !chestBlocker(bot, other));
    while (true) {
        problem = '';
        // only what fits is moved: a deposit into a full chest leaves the stack on the cursor, neither here nor there
        const want = to_put - (before - held());
        const room = roomFor(chestContainer.containerItems(), chestContainer.inventoryStart - chestContainer.containerItems().length, itemName, item.stackSize);
        try {
            if (Math.min(want, room) > 0) await chestContainer.deposit(item.type, null, Math.min(want, room));
        } catch (err) {
            problem = String(err.message ?? err);
        }
        if (room < want && !problem) problem = 'full';
        await chestContainer.close();
        if (problem) await bot.waitForTicks(4);
        if (before - held() >= to_put || !/full/i.test(problem) || others.length === 0 || bot.interrupt_code) break;
        log(bot, `The chest at ${chest.position} is full after ${before - held()} of ${to_put} ${itemName}, trying the next chest.`);
        chest = others.shift();
        chestContainer = await openChest(bot, chest);
        if (!chestContainer) break;
    }
    const put = before - held();
    if (put < to_put) {
        log(bot, `Put ${put} of ${to_put} ${itemName} in the chest at ${chest.position}${/full/i.test(problem) ? ': the chest is full' : problem ? `: ${problem}` : ''}. You still have ${held()}.`);
        return false;
    }
    log(bot, `Successfully put ${to_put} ${itemName} in the chest.`);
    return true;
}

export async function takeFromChest(bot, itemName, num=-1, chest_block=null) {
    /**
     * Take the given item from the nearest chest, potentially from multiple slots. With no chest given, the chests near by are looked through, nearest first, until the item is found.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to take from the chest.
     * @param {number} num, the number of items to take from the chest. Defaults to -1, which takes all items.
     * @param {Block} chest_block, the chest to use. Defaults to the nearest one.
     * @returns {Promise<boolean>} true if the item was taken from the chest, false otherwise.
     * @example
     * await skills.takeFromChest(bot, "oak_log");
     * **/
    const chests = chest_block ? [chest_block] : nearbyChests(bot, 32, 6);
    if (chests.length === 0) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    let totalTaken = 0;
    let looked_in = 0;
    let inventory_full = false;
    for (const chest of chests) {
        if (bot.interrupt_code) break;
        const chestContainer = await openChest(bot, chest);
        if (!chestContainer) continue;
        looked_in++;

        // Find all matching items in the chest
        let matchingItems = chestContainer.containerItems().filter(item => item.name === itemName);
        let totalAvailable = matchingItems.reduce((sum, item) => sum + item.count, 0);
        let remaining = num === -1 ? totalAvailable : Math.min(num - totalTaken, totalAvailable);
        let taken_here = 0;
        let problem = '';
        const heldCount = () => bot.inventory.items().filter(stack => stack.name === itemName).reduce((sum, stack) => sum + stack.count, 0);
        const held_before = heldCount();

        // Take items from each slot until we've taken enough or run out
        try {
            for (const item of matchingItems) {
                if (remaining <= 0) break;
                // (y2d) only what there is room for: on a stack of it already held too, not only in an empty slot
                const room = roomFor(bot.inventory.items(), bot.inventory.emptySlotCount(), itemName, item.stackSize) - taken_here;
                if (room <= 0) throw new Error('inventory is full');
                let toTakeFromSlot = Math.min(remaining, item.count, room);
                await chestContainer.withdraw(item.type, null, toTakeFromSlot);
                taken_here += toTakeFromSlot;
                remaining -= toTakeFromSlot;
            }
        } catch (err) {
            problem = String(err.message ?? err);
        }
        await chestContainer.close();
        // (y2d) what counts is what arrived: a withdraw that fails half way has still moved some
        if (problem) { await bot.waitForTicks(4); taken_here = Math.max(0, heldCount() - held_before); }
        totalTaken += taken_here;
        if (taken_here > 0) log(bot, `Successfully took ${taken_here} ${itemName} from the chest${chests.length > 1 ? ` at ${chest.position}` : ''}.`);
        if (problem) {
            log(bot, `Could not take ${taken_here > 0 ? 'more' : `any ${itemName}`}: ${/full/i.test(problem) ? `your inventory is full (the chest${chests.length > 1 ? ` at ${chest.position}` : ''} has ${totalAvailable - taken_here} ${itemName})` : problem}.`);
            inventory_full = true;
            break;
        }
        // all of it was asked for: the first chest that has any is the one. A number is made up from the next ones
        if (num === -1 ? taken_here > 0 : totalTaken >= num) break;
    }
    if (inventory_full) return totalTaken > 0;
    if (totalTaken === 0 && looked_in > 0 && !bot.interrupt_code)
        log(bot, looked_in > 1 ? `Could not find any ${itemName} in the ${looked_in} chests looked in.` : `Could not find any ${itemName} in the chest.`);
    else if (num !== -1 && totalTaken > 0 && totalTaken < num && !bot.interrupt_code)
        log(bot, `Found only ${totalTaken} of the ${num} ${itemName} asked for.`);
    return totalTaken > 0;
}

export async function viewChest(bot, chest_block=null) {
    /**
     * View the contents of the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Block} chest_block, the chest to use. Defaults to the nearest one.
     * @returns {Promise<boolean>} true if the chest was viewed, false otherwise.
     * @example
     * await skills.viewChest(bot);
     * **/
    let chest = chest_block ?? nearestOpenableChest(bot);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    const chestContainer = await openChest(bot, chest);
    if (!chestContainer) return false;
    let items = chestContainer.containerItems();
    if (items.length === 0) {
        log(bot, `The chest is empty.`);
    }
    else {
        log(bot, `The chest contains:`);
        for (let item of items) {
            log(bot, `${item.count} ${item.name}`);
        }
    }
    await chestContainer.close();
    return true;
}

export async function consume(bot, itemName="") {
    /**
     * Eat/drink the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.eat(bot, "apple");
     **/
    let item, name;
    if (itemName) {
        item = bot.inventory.findInventoryItem(itemName);
        name = itemName;
    }
    if (!item) {
        log(bot, `You do not have any ${name} to eat.`);
        return false;
    }
    await bot.equip(item, 'hand');
    try {
        await bot.consume();
    } catch (err) {
        // (y2d) said in a line, not thrown with a stack trace
        if (!/food is full|consuming cancelled/i.test(String(err.message))) throw err;
        log(bot, /full/i.test(err.message) ? `Did not eat the ${item.name}: you are not hungry (food ${bot.food}/20).` : `Did not finish the ${item.name}: interrupted.`);
        return false;
    }
    log(bot, `Consumed ${item.name}.`);
    return true;
}


// ---- handing an item to somebody (x1a) ----
//
// A tossed item is a small box thrown from 0.3 under the eyes, at 0.3 a tick along the look, plus 0.1 upward, plus a
// random part of up to 0.1 either way upward and 0.02 sideways. Where it comes to rest is worked out before it is
// thrown, for the two ends of that random part and the middle, so that a toss is only made where every one of
// them ends within the other's reach and none of them touches lava, fire or cactus on the way.

const TOSS_DESTROYS = new Set(['lava', 'fire', 'soul_fire', 'cactus']);
const TOSS_BAD_FLOOR = new Set(['lava', 'fire', 'soul_fire', 'cactus', 'magma_block', 'campfire', 'soul_campfire']);

/** The blocks a toss can meet, looked up once each: null where the world is not loaded. */
function tossCells(bot) {
    const cells = new Map();
    return (x, y, z) => {
        const key = x + ',' + y + ',' + z;
        let cell = cells.get(key);
        if (cell === undefined) {
            const block = bot.blockAt(new Vec3(x, y, z), false);
            cell = !block ? null : {
                destroys: TOSS_DESTROYS.has(block.name),
                wet: isWaterBlock(block),
                shapes: block.boundingBox === 'block' ? (block.shapes ?? [[0, 0, 0, 1, 1, 1]]) : [],
            };
            cells.set(key, cell);
        }
        return cell;
    };
}

/** What an item with its foot at this point is touching. An item is a quarter of a block each way. */
function tossTouch(cell, x, y, z) {
    const touch = { solid: false, destroyed: false, wet: false, unknown: false };
    for (let bx = Math.floor(x - 0.125); bx <= Math.floor(x + 0.125); bx++) {
        for (let bz = Math.floor(z - 0.125); bz <= Math.floor(z + 0.125); bz++) {
            // a fence stands half a block over its own cell, so the cell under is asked too
            for (let by = Math.floor(y) - 1; by <= Math.floor(y + 0.25); by++) {
                const c = cell(bx, by, bz);
                if (c === null) { touch.unknown = true; continue; }
                if (by >= Math.floor(y)) {
                    if (c.destroys) touch.destroyed = true;
                    if (c.wet) touch.wet = true;
                }
                for (const s of c.shapes) {
                    if (x - 0.125 < bx + s[3] && x + 0.125 > bx + s[0] && y < by + s[4] && y + 0.25 > by + s[1] &&
                        z - 0.125 < bz + s[5] && z + 0.125 > bz + s[2]) touch.solid = true;
                }
            }
        }
    }
    return touch;
}

/**
 * Where one toss ends: { x, y, z } at rest, with lost: true if it met something that destroys it or left the
 * loaded world, and caught: true if it came within reach of the one it is for (a box: reach) once it can be
 * picked up, which is two seconds after the toss. dir is the level direction of the look, pitch is up for
 * positive, as mineflayer has it. In water an item does not sink: it rises to the top and glides on, far.
 */
function simulateToss(cell, from, dir_x, dir_z, pitch, speed, up_extra, side_x, side_z, reach) {
    let { x, y, z } = from;
    let vx = dir_x * Math.cos(pitch) * speed + side_x, vy = Math.sin(pitch) * speed + 0.1 + up_extra, vz = dir_z * Math.cos(pitch) * speed + side_z;
    let wet = false;
    for (let tick = 0; tick < 400; tick++) {
        if (wet) { vx *= 0.99; vz *= 0.99; if (vy < 0.06) vy += 0.0005; }
        else vy -= 0.04;
        let on_ground = false;
        let ny = y + vy;
        if (tossTouch(cell, x, ny, z).solid) {
            // down to where it touches: halfway steps between the last free height and the first blocked one
            let free = y;
            for (let i = 0; i < 6; i++) { const mid = (free + ny) / 2; if (tossTouch(cell, x, mid, z).solid) ny = mid; else free = mid; }
            on_ground = vy < 0;
            ny = free;
            vy = 0;
        }
        y = ny;
        if (tossTouch(cell, x + vx, y, z).solid) vx = 0; else x += vx;
        if (tossTouch(cell, x, y, z + vz).solid) vz = 0; else z += vz;
        const at = tossTouch(cell, x, y, z);
        if (at.destroyed || at.unknown || y < -80) return { x, y, z, lost: true };
        wet = at.wet;
        if (tick >= 40 && Math.abs(x - reach.x) <= reach.side && Math.abs(z - reach.z) <= reach.side && y >= reach.low && y <= reach.high)
            return { x, y, z, caught: true };
        const drag = on_ground ? 0.588 : 0.98;
        vx *= drag; vz *= drag; vy *= 0.98;
        if ((on_ground || wet) && tick >= 40 && Math.hypot(vx, vz) < 0.003) return { x, y, z };
    }
    return { x, y, z };
}

/**
 * The best way to toss an item to somebody from where the bot stands: { yaw, pitch, rest, in_reach, near }, or
 * null when every pitch has a way to lose the item. in_reach is the share of the tosses tried that end where the
 * other picks them up without moving, near the share that end within a few blocks of them at about their height.
 * Each pitch is tried with the chance the game puts into a toss, and a little faster and slower than the game
 * should make it: a pitch that is safe only if nothing is a hair off is not safe.
 */
function planToss(bot, target) {
    const cell = tossCells(bot);
    const me = bot.entity.position;
    const from = { x: me.x, y: me.y + 1.62 - 0.3, z: me.z };
    const to = target.position;
    // a player takes what touches its box widened by one block each way, and half a block up and down
    const reach = { x: to.x, z: to.z, side: 1.2, low: to.y - 0.6, high: to.y + 2.1 };
    let dir_x = to.x - me.x, dir_z = to.z - me.z;
    const flat = Math.hypot(dir_x, dir_z);
    if (flat < 0.05) { dir_x = 1; dir_z = 0; } else { dir_x /= flat; dir_z /= flat; }
    let best = null;
    for (let degrees = -85; degrees <= 60; degrees += 5) {
        const pitch = degrees * Math.PI / 180;
        let lost = false, in_reach = 0, near = 0, tried = 0;
        const rest = { x: 0, y: 0, z: 0 };
        for (const side of [0, 0.02, -0.02]) {
            for (const up_extra of [-0.1, 0, 0.1]) {
                for (const speed of [0.27, 0.33]) {
                    const end = simulateToss(cell, from, dir_x, dir_z, pitch, speed, up_extra, -dir_z * side, dir_x * side, reach);
                    if (end.lost) { lost = true; break; }
                    tried++;
                    if (end.caught) in_reach++;
                    if (end.caught || Math.hypot(end.x - to.x, end.z - to.z) <= 3.5 && Math.abs(end.y - to.y) <= 1.6) near++;
                    rest.x += end.x; rest.y += end.y; rest.z += end.z;
                }
                if (lost) break;
            }
            if (lost) break;
        }
        if (lost) continue;
        rest.x /= tried; rest.y /= tried; rest.z /= tried;
        // of two that are as sure: the one that lands out of the thrower's own reach, then the one nearer the other
        const score = in_reach / tried * 100 + near / tried * 10
            + Math.min(2, Math.hypot(rest.x - me.x, rest.z - me.z)) - 0.3 * Math.hypot(rest.x - to.x, rest.z - to.z);
        if (!best || score > best.score) best = { yaw: Math.atan2(-dir_x, -dir_z), pitch, rest, in_reach: in_reach / tried, near: near / tried, score };
    }
    return best;
}

/**
 * Whether a step to this point is one to take: nothing there that burns or pricks, and no floor that does.
 * 'floor' if there is ground to stand on there, at this height or one block down; 'edge' if there is none,
 * which is a step to take only sneaking, when it is not taken at all.
 */
function tossFooting(bot, x, y, z) {
    for (const up of [0.1, 1.1]) {
        const block = bot.blockAt(new Vec3(x, y + up, z), false);
        if (!block || TOSS_BAD_FLOOR.has(block.name)) return false;
    }
    for (const down of [0.5, 1.5]) {
        const block = bot.blockAt(new Vec3(x, y - down, z), false);
        if (!block) return false;
        if (block.boundingBox === 'block') return TOSS_BAD_FLOOR.has(block.name) ? (down < 1 ? false : 'edge') : 'floor';
        if (TOSS_BAD_FLOOR.has(block.name) || isWaterBlock(block)) return 'edge';
    }
    return 'edge';
}

/**
 * Walks by the keys, sneaking, in a straight level line until done() says so, time is up, or it gets no further.
 * Sneaking, a player does not step off an edge: so this is the way to the very edge of a drop, where no path
 * goes, and the way to step back from a toss. Not in water, where there is no edge to hold it.
 */
async function sidleAlong(bot, dir_x, dir_z, done, ms) {
    const began = Date.now();
    if (!bot.entity.onGround || bot.entity.isInWater) return;
    await bot.look(Math.atan2(-dir_x, -dir_z), 0, true);
    let last = bot.entity.position.clone(), last_moved = Date.now();
    try {
        while (Date.now() - began < ms && !bot.interrupt_code && !done()) {
            const pos = bot.entity.position;
            const ahead = tossFooting(bot, pos.x + dir_x * 0.5, pos.y, pos.z + dir_z * 0.5);
            if (bot.entity.isInWater || !ahead) break;
            // sneaking wherever the ground ends within half a block: begun standing still, so that it holds
            if (ahead === 'edge' && !bot.getControlState('sneak')) {
                bot.setControlState('forward', false);
                bot.setControlState('sneak', true);
                await bot.waitForTicks(3);
            }
            if (pos.distanceTo(last) > 0.03) { last = pos.clone(); last_moved = Date.now(); }
            else if (Date.now() - last_moved > 400) break;
            bot.setControlState('forward', true);
            await new Promise(resolve => setTimeout(resolve, 50));
        }
    } finally {
        bot.setControlState('forward', false);
        await new Promise(resolve => setTimeout(resolve, 150));
        bot.setControlState('sneak', false);
    }
}

/**
 * Gets two blocks away from a point by a path that breaks and builds nothing, if there is one, in the time given.
 * For stepping back from a toss where walking by the keys is held back: beside lava the bot's own reflex keeps
 * it half a block off the edge, on a bridge as well.
 */
async function stepClear(bot, point, kept_item, ms) {
    const usual = bot.pathfinder.movements;
    const careful = Object.assign(Object.create(Object.getPrototypeOf(usual)), usual);
    careful.canDig = false;
    careful.scafoldingBlocks = [];
    careful.allow1by1towers = false;
    careful.allowParkour = false;
    let timer;
    try {
        bot.pathfinder.setMovements(careful);
        const walk = bot.pathfinder.goto(new pf.goals.GoalInvert(new pf.goals.GoalNear(point.x, point.y, point.z, 2)));
        walk.catch(() => {});
        await Promise.race([walk, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
    } catch (err) {
        // no such place, or no way to it: the bot stays where it is
    } finally {
        clearTimeout(timer);
        bot.pathfinder.setGoal(null);
        bot.pathfinder.setMovements(usual);
    }
}

export async function giveToPlayer(bot, itemType, username, num=1) {
    /**
     * Give one of the specified item to the specified player
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was given, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    if (bot.username === username) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    const player = bot.players[username]?.entity;
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }
    if (!bot.inventory.findInventoryItem(itemType)) {
        log(bot, `You do not have any ${itemType} to give.`);
        return false;
    }
    // (x1a) The toss is planned before it is made (see planToss). From where the bot stands if that is sure to
    // reach; else from nearer, a step at a time: three blocks off, two, one, and after each the few steps
    // straight at the other, sneaking, as far as an edge that no path goes to. Walking up is not tried when it
    // is not needed: the pathfinder digs and builds its way to somebody it has no path to, out of a room it
    // shares with them too. What is being given is kept out of what the pathfinder builds with on the way.
    const sure = (plan) => !!plan && plan.in_reach === 1;
    const flatGap = () => Math.hypot(player.position.x - bot.entity.position.x, player.position.z - bot.entity.position.z);
    if (!bot.reserved_blocks) bot.reserved_blocks = new Map();
    const kept_before = bot.reserved_blocks.get(itemType);
    bot.reserved_blocks.set(itemType, Date.now() + 120000);
    let plan = planToss(bot, player);
    try {
        let no_way = false;
        for (const closeness of [3, 2, 1]) {
            if (sure(plan) || bot.interrupt_code) break;
            if (!no_way && bot.entity.position.distanceTo(player.position) > closeness + 0.3) {
                try {
                    await goToPlayer(bot, username, closeness);
                } catch (err) {
                    log(bot, `There is no way to walk up to ${username}.`);
                    no_way = true;
                }
                plan = planToss(bot, player);
                if (sure(plan) || bot.interrupt_code) break;
            }
            const gap = flatGap();
            if (gap > 1.2 && gap < 6) {
                const me = bot.entity.position;
                let asked = 0;
                await sidleAlong(bot, (player.position.x - me.x) / gap, (player.position.z - me.z) / gap, () => {
                    if (flatGap() < 1.2) return true;
                    if (Date.now() - asked < 250) return false;
                    asked = Date.now();
                    return sure(planToss(bot, player));
                }, 4000);
                plan = planToss(bot, player);
            }
            if (no_way) break;
        }
    } finally {
        if (kept_before) bot.reserved_blocks.set(itemType, kept_before); else bot.reserved_blocks.delete(itemType);
    }
    if (bot.interrupt_code) return false;
    if (!plan || plan.near < 1) {
        log(bot, `Did not give ${itemType} to ${username}: from here every way to toss it would lose it, or leave it where they can not get it. You still have it. Get next to them first.`);
        return false;
    }

    // the look is forced and given three ticks to reach the server. A look that is only awaited ends when the
    // turn is done, with the tilt still on its way, and the toss went off level: over the other's head
    bot.pathfinder.setGoal(null);
    // (y2d) the server does not always take the first turn of the head of a bot that has just stopped walking (seen
    // with its own Rotation asked over RCON: the packet goes out and the pitch stays 0), and the toss then goes off
    // level, into whatever is behind the other. So the head is turned twice: beside the aim first, then, a tick
    // later, onto it. One tick and no more: a bot on the last block of its own bridge is not left there for long
    await bot.look(plan.yaw, plan.pitch + (plan.pitch > 0 ? -0.3 : 0.3), true);
    await bot.waitForTicks(1);
    await bot.look(plan.yaw, plan.pitch, true);
    // and it is held until the item is out of the hand: whatever else turns the head in between, turns it back
    const holdAim = () => {
        if (Math.abs(bot.entity.pitch - plan.pitch) > 0.02 || Math.abs(Math.sin((bot.entity.yaw - plan.yaw) / 2)) > 0.01) bot.look(plan.yaw, plan.pitch, true);
    };
    bot.on('physicsTick', holdAim);
    let given = false, taken_back = false;
    const onCollect = (collector) => {
        if (collector?.username === username) given = true;
        else if (collector === bot.entity) taken_back = true;
    };
    bot.on('playerCollect', onCollect);
    try {
        await bot.waitForTicks(3);
        if (bot.interrupt_code) return false;
        const tossed = await discard(bot, itemType, num);
        await bot.waitForTicks(1);
        bot.removeListener('physicsTick', holdAim);
        if (!tossed) return false;
        // nobody can pick it up for two seconds. In that time the bot gets out of its reach, if it is in it, so
        // that it is the other who takes it. Reach is a box, so one block and a half along one axis is enough:
        // the axis it is furthest along already, then the other
        const apart = () => Math.max(Math.abs(plan.rest.x - bot.entity.position.x), Math.abs(plan.rest.z - bot.entity.position.z));
        if (apart() < 2.1) {
            const dx = bot.entity.position.x - plan.rest.x, dz = bot.entity.position.z - plan.rest.z;
            const along_x = [Math.sign(dx) || Math.sign(Math.sin(plan.yaw)) || 1, 0], along_z = [0, Math.sign(dz) || Math.sign(Math.cos(plan.yaw)) || 1];
            // (y2d) Half a block further than reach (2.2, was 1.7), and 1.9 s for the two directions together (was
            // 1.2 s each). The item does not lie just where it was planned to, a toss made at the end of a jump
            // least of all, and a bot 1.7 from the planned place took the item back from a place 0.3 nearer
            const retreat_from = Date.now();
            for (const [away_x, away_z] of Math.abs(dx) >= Math.abs(dz) ? [along_x, along_z] : [along_z, along_x]) {
                if (apart() >= 2.1 || given || bot.interrupt_code) break;
                await sidleAlong(bot, away_x, away_z, () => apart() >= 2.2 || given, Math.max(300, 1900 - (Date.now() - retreat_from)));
            }
        }
        if (apart() < 1.5 && !given && !bot.interrupt_code) await stepClear(bot, plan.rest, itemType, 2500);
        const tossed_at = Date.now();
        while (!given && !taken_back && !bot.interrupt_code && Date.now() - tossed_at < 6000)
            await new Promise(resolve => setTimeout(resolve, 100));
    } finally {
        bot.removeListener('playerCollect', onCollect);
        bot.removeListener('physicsTick', holdAim);
    }
    if (given) {
        log(bot, `${username} received ${itemType}.`);
        return true;
    }
    if (taken_back) log(bot, `Failed to give ${itemType} to ${username}: you picked it up again before they did.`);
    else log(bot, `Tossed ${itemType} to ${username}, but they have not picked it up yet${plan.in_reach < 1 ? ': it lies near them, where they have to walk to it' : ''}.`);
    return false;
}

// A place that just killed the bot kills it again: it respawns, is asked for the same block, and goes straight
// back. So the place of a death, and the block the bot was on its way to, are remembered for a while, and blocks
// near either are left alone. Any cause of death. A second death near a remembered one doubles the time.
const DEATH_MEMORY_MS = 2 * 60 * 1000;
const DEATH_RADIUS = 10;

export function rememberDeaths(bot) {
    /**
     * Start keeping the places of the bot's deaths. Called once, by the self_preservation mode.
     **/
    if (bot.deathPlaces) return;
    bot.deathPlaces = [];
    bot.on('death', () => {
        const now = Date.now();
        bot.deathPlaces = bot.deathPlaces.filter(place => now < place.until);
        const places = [bot.entity.position.clone()];
        // what it was after when it died, or just before: a bot pulled off its command by a mode dies with none running
        if (bot.lastTarget && now - bot.lastTarget.time < 60000) places.push(bot.lastTarget.position.clone());
        for (const position of places) {
            const known = bot.deathPlaces.find(place => !place.radius && place.position.distanceTo(position) <= DEATH_RADIUS);
            const lasts = known ? Math.min(known.lasts * 2, 8 * DEATH_MEMORY_MS) : DEATH_MEMORY_MS;
            if (known) bot.deathPlaces.splice(bot.deathPlaces.indexOf(known), 1);
            bot.deathPlaces.push({ position, lasts, until: now + lasts });
        }
        bot.lastTarget = null;
        if (bot.deathPlaces.length > 16) bot.deathPlaces.splice(0, bot.deathPlaces.length - 16);
    });
}

export function nearRecentDeath(bot, position) {
    /**
     * Whether a position is near where the bot died a short while ago, or near what it was after when it died.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} position, the position to ask about.
     * @returns {boolean} true if it is.
     **/
    if (!bot.deathPlaces || bot.deathPlaces.length === 0 || !position) return false;
    const now = Date.now();
    return bot.deathPlaces.some(place => now < place.until && place.position.distanceTo(position) <= (place.radius || DEATH_RADIUS));
}

export function nearlyDrowned(bot) {
    /**
     * Called by the self_preservation mode when it has to end an action to get the bot to air. The second time
     * that happens near the same block (within 1.5 blocks of it, while the bot is within 12 blocks of that target),
     * that block is given up for 1 minute with a narrow radius (1.5) so reachable veins aren't locked out.
     **/
    const now = Date.now();
    if (!bot.deathPlaces || !bot.lastTarget || now - bot.lastTarget.time > 60000) return;
    const position = bot.lastTarget.position.clone();
    if (bot.entity.position.distanceTo(position) > 12) return; // ran out of air far from the target on the way there
    bot.airStrikes = (bot.airStrikes || []).filter(strike => now - strike.time < DEATH_MEMORY_MS);
    if (bot.airStrikes.some(strike => now - strike.time < 15000)) return; // the same time under water
    const earlier = bot.airStrikes.some(strike => strike.position.distanceTo(position) <= 1.5);
    bot.airStrikes.push({ position, time: now });
    if (earlier) bot.deathPlaces.push({ position, radius: 1.5, airOnly: true, lasts: 60000, until: now + 60000 });
}

function headFor(bot, position) {
    // what the bot is on its way to, for rememberDeaths
    bot.lastTarget = { position: new Vec3(position.x, position.y, position.z), time: Date.now() };
}

export function ownAir(bot) {
    /**
     * Make bot.oxygenLevel the bot's own air. mineflayer sets it from the metadata of ANY entity that reports an
     * air supply (lib/plugins/entities.js: no test that the entity is the bot), so beside another bot, or a mob
     * in water, a drowning bot reads 20 and does nothing, and a dry one reads 0 and stops what it is doing.
     * The bot's own value is kept with its entity, so read it from there. Called once, by the self_preservation mode.
     **/
    if (bot.ownAirSet) return;
    bot.ownAirSet = true;
    const keys = bot.registry.entitiesByName?.player?.metadataKeys;
    const found = keys ? keys.indexOf('air_supply') : -1;
    const key = found >= 0 ? found : 1;
    const read = () => {
        const ticks = bot.entity?.metadata?.[key];
        return typeof ticks === 'number' ? Math.round(ticks / 15) : 20;
    };
    try {
        Object.defineProperty(bot, 'oxygenLevel', { get: read, set: () => {}, configurable: true, enumerable: true });
    } catch (err) { /* left as it was */ }
    // mineflayer's digTime treats any water block at eye level as submerged (5x slower), even thin flowing water
    // whose surface is below eye height (e.g. level 4..7 while standing in a 1-block-deep hole). Match the server's
    // actual fluid-height check so digs in shallow flowing water run at true 1x speed instead of 5x (47s obsidian).
    const origEyeBlock = bot._getBlockAtEyeLevel;
    if (origEyeBlock) {
        bot._getBlockAtEyeLevel = () => {
            const b = origEyeBlock();
            if (!b || (b.name !== 'water' && b.name !== 'flowing_water')) return b;
            const level = Number(b._properties?.level ?? b.metadata ?? 0);
            if (level >= 1 && level <= 7) {
                const above = bot.blockAt(b.position.offset(0, 1, 0));
                if (!isWaterBlock(above)) {
                    const eyeY = bot.entity.position.y + (bot.entity.eyeHeight || 1.62);
                    const fluidTop = b.position.y + (8 - level) / 9;
                    if (eyeY - 0.11111111 >= fluidTop + 0.05) return null;
                }
            }
            return b;
        };
    }
    // the server sends a full air supply after a respawn only if it differs from the default, so start full
    bot.on('death', () => { if (bot.entity?.metadata) bot.entity.metadata[key] = 300; });
    bot.on('spawn', () => { if (bot.entity?.metadata && !(bot.entity.metadata[key] > 0)) bot.entity.metadata[key] = 300; });
}

export function isWaterBlock(block) {
    /**
     * Whether a block has water in it: water itself, the plants that only grow in it, and any waterlogged block.
     * A flooded cave is full of waterlogged glow lichen, and a head in one of those is a head under water.
     **/
    if (!block) return false;
    if (block.name === 'water' || block.name === 'bubble_column' || /seagrass|kelp/.test(block.name)) return true;
    if (block.boundingBox === 'block' || block.name === 'air' || block.name === 'cave_air') return false;
    try {
        const waterlogged = block.getProperties?.().waterlogged;
        return waterlogged === true || waterlogged === 'true';
    } catch (err) {
        return false;
    }
}

export async function swimToSurface(bot, max_seconds=20) {
    /**
     * Get your head out of the water to breathe: straight up when the water is open above, otherwise
     * to the nearest air pocket. Stays until the air is back up when it was running low.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} max_seconds, how long to keep trying. Defaults to 20.
     * @returns {Promise<boolean>} true if the bot's head is above water.
     * @example
     * await skills.swimToSurface(bot);
     **/
    const headInWater = () => isWaterBlock(bot.blockAt(bot.entity.position.offset(0, 1.62, 0)));
    if (!headInWater()) return true;
    // tells the self_preservation mode that the bot is on its way to air already, so it does not cut in
    bot.surfacing = Date.now();
    try {
        return await surface(bot, max_seconds, headInWater);
    } finally {
        bot.surfacing = 0;
    }
}

async function surface(bot, max_seconds, headInWater) {
    const start = Date.now();
    const low_on_air = bot.oxygenLevel !== undefined && bot.oxygenLevel < 10;
    if (!waterOpensAbove(bot)) {
        // straight up is a ceiling. jumping into it only wastes the air that is left.
        // the nearest pocket by swimming, and failing that where the bot last had its head in the air: a bot that
        // swam down into a flooded cave is further from any air than a search of the water round it goes
        let air = findAirPocket(bot, 40);
        if (!air && bot.lastAirPlace && bot.lastAirPlace.distanceTo(bot.entity.position) < 80) air = bot.lastAirPlace;
        if (!air) {
            log(bot, `No air to swim up to.`);
            // higher up there may be some: rise as far as the water lets it, and whoever called looks again from there
            bot.setControlState('jump', true);
            const rise_start = Date.now();
            while (headInWater() && Date.now() - rise_start < 1500 && !bot.interrupt_code) {
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            bot.setControlState('jump', false);
            return !headInWater();
        }
        const movements = new pf.Movements(bot);
        movements.canDig = false;
        movements.allow1by1towers = false;
        const goal = new pf.goals.GoalBlock(air.x, air.y, air.z);
        // not goto: it waits on a goal that others take away. the action this swim cut in on was told to stop its
        // pathfinder, and that request is carried out on the next goal set, which is this one: the bot then hung
        // under water with no goal and no key held until it drowned. so the goal is watched, and given again
        let no_path = false;
        const onPath = (result) => { if (result.status === 'noPath') no_path = true; };
        bot.on('path_update', onPath);
        let given = 0;
        // the path executor can stand a block from the air and not get there (seen: on the floor under a stone
        // roof, the pocket in the next column, no key held for the twelve seconds the bot had left). a bot that
        // has not moved for a second is steered by hand: face the pocket, swim forward and up
        let moved_from = bot.entity.position.clone();
        let moved_at = Date.now();
        try {
            // a bot whose head is out of the water has what it came for, however that happened (carried up by a
            // current, a block dug away, moved by the server). going on to the pocket it chose from under water is
            // then a walk to a place it has no reason to be at, from wherever it is now
            while (headInWater() && Date.now() - start < max_seconds * 1000 && !bot.interrupt_code) {
                if (no_path) {
                    // no way there by swimming alone: once more, digging allowed
                    if (movements.canDig) break;
                    movements.canDig = true;
                    no_path = false;
                    bot.pathfinder.setGoal(null);
                }
                if (bot.entity.position.distanceTo(moved_from) > 0.4) {
                    moved_from = bot.entity.position.clone();
                    moved_at = Date.now();
                } else if (Date.now() - moved_at > 1000) {
                    bot.pathfinder.setGoal(null);
                    const by_hand = Date.now();
                    while (headInWater() && Date.now() - by_hand < 2000 && !bot.interrupt_code) {
                        await bot.lookAt(new Vec3(air.x + 0.5, bot.entity.position.y + 1.62, air.z + 0.5), true);
                        const off = Math.hypot(air.x + 0.5 - bot.entity.position.x, air.z + 0.5 - bot.entity.position.z);
                        bot.setControlState('forward', off > 0.3);
                        bot.setControlState('jump', true);
                        await new Promise(resolve => setTimeout(resolve, 50));
                    }
                    bot.setControlState('forward', false);
                    moved_from = bot.entity.position.clone();
                    moved_at = Date.now();
                    continue;
                }
                if (!bot.pathfinder.goal) {
                    if (goal.isEnd(bot.entity.position.floored()) || ++given > 10) break;
                    bot.pathfinder.setMovements(movements);
                    bot.pathfinder.setGoal(goal);
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        } finally {
            bot.removeListener('path_update', onPath);
            bot.pathfinder.setGoal(null);
        }
    }
    // whatever got it closest, try to surface from there. the key is pressed again every time round: an action
    // that was ended lets go of every key as it finishes
    while (headInWater() && Date.now() - start < max_seconds * 1000 && !bot.interrupt_code) {
        bot.setControlState('jump', true);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    bot.setControlState('jump', true);
    // air comes back in a few seconds. going under again with little of it is how bots drown
    const refill_start = Date.now();
    while (low_on_air && !headInWater() && bot.oxygenLevel < 20 && Date.now() - refill_start < 5000 && !bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    bot.setControlState('jump', false);
    return !headInWater();
}

export function waterOpensAbove(bot) {
    /**
     * Whether the water above the bot leads straight up to air, so swimming up reaches the surface.
     **/
    const feet = bot.entity.position.floored();
    for (let dy = 1; dy <= 20; dy++) {
        const block = bot.blockAt(feet.offset(0, dy, 0));
        if (!block || block.boundingBox !== 'empty') return false;
        if (!isWaterBlock(block)) return true;
    }
    return false;
}

export function waterDepthAbove(bot) {
    /**
     * (z1) How many blocks of water are over the bot's head when it leads straight up to air, as far as 40 up.
     * -1 when it does not: something solid is in the way, or it is deeper than that.
     **/
    const feet = bot.entity.position.floored();
    for (let dy = 1; dy <= 40; dy++) {
        const block = bot.blockAt(feet.offset(0, dy, 0));
        if (!block || block.boundingBox !== 'empty') return -1;
        if (!isWaterBlock(block)) return dy - 1;
    }
    return -1;
}

function findAirPocket(bot, max_distance) {
    /**
     * The nearest place, by swimming through water, where a bot floats with its head in the air.
     * @returns {Vec3|null} the water block the bot's feet would be in.
     **/
    const isWater = isWaterBlock;
    const isAir = (block) => block && block.boundingBox === 'empty' && !isWater(block) && block.name !== 'lava';
    const start = bot.entity.position.floored();
    const seen = new Set([`${start.x},${start.y},${start.z}`]);
    const queue = [start];
    let head = 0;
    const directions = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]];
    while (head < queue.length && seen.size < 12000) {
        const pos = queue[head++];
        if (isAir(bot.blockAt(pos.offset(0, 1, 0)))) return pos;
        for (const [dx, dy, dz] of directions) {
            const next = pos.offset(dx, dy, dz);
            const key = `${next.x},${next.y},${next.z}`;
            if (seen.has(key) || next.manhattanDistanceTo(start) > max_distance) continue;
            seen.add(key);
            if (isWater(bot.blockAt(next))) queue.push(next);
        }
    }
    return null;
}

export async function swimToShore(bot) {
    /**
     * Swim straight to the nearest dry place to stand and climb out. For water with sides too steep for the pathfinder.
     * @returns {Promise<boolean>} true if the bot is standing out of the water.
     **/
    const feet = bot.entity.position.floored();
    const isFree = (block) => block && block.boundingBox !== 'block' && !isWaterBlock(block) && block.name !== 'lava';
    const spots = [];
    for (let dx = -6; dx <= 6; dx++) {
        for (let dz = -6; dz <= 6; dz++) {
            for (let dy = -1; dy <= 2; dy++) {
                const spot = feet.offset(dx, dy, dz);
                if (bot.blockAt(spot.offset(0, -1, 0))?.boundingBox === 'block' && isFree(bot.blockAt(spot)) && isFree(bot.blockAt(spot.offset(0, 1, 0)))) {
                    spots.push(spot);
                }
            }
        }
    }
    spots.sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet));
    for (const spot of spots.slice(0, 2)) {
        const start = Date.now();
        let out = false;
        while (!out && Date.now() - start < 5000 && !bot.interrupt_code) {
            await bot.lookAt(spot.offset(0.5, 1.6, 0.5), true);
            bot.setControlState('forward', true);
            bot.setControlState('jump', true);
            await new Promise(resolve => setTimeout(resolve, 100));
            out = !bot.entity.isInWater && bot.entity.onGround;
        }
        bot.clearControlStates();
        if (out) return true;
    }
    return false;
}

async function getFree(bot) {
    /**
     * Deal with what keeps the bot from moving at all, which the pathfinder can't plan around:
     * sitting in a boat or minecart, lying in bed, or being inside a block like fallen gravel or a cobweb.
     **/
    if (bot.vehicle) {
        // sneaking is what gets a player out of a vehicle. bot.dismount() sends a jump, which newer servers ignore
        bot.setControlState('sneak', true);
        await new Promise(resolve => setTimeout(resolve, 500));
        bot.setControlState('sneak', false);
        bot.vehicle = null; // not always cleared when the server lets the bot out
    }
    if (bot.isSleeping) {
        try { await bot.wake(); } catch (err) { /* already awake */ }
    }
    // a block counts as around the bot if it fills the point at the bot's eyes or shins,
    // which leaves out the slab or path block it may be standing on
    const blockAround = (height) => {
        const point = bot.entity.position.offset(0, height, 0);
        const block = bot.blockAt(point);
        if (!block || !block.diggable) return null;
        if (block.name === 'cobweb') return block;
        const local = point.minus(block.position);
        const inside = (block.shapes || []).some(([x1, y1, z1, x2, y2, z2]) =>
            local.x >= x1 && local.x <= x2 && local.y >= y1 && local.y <= y2 && local.z >= z1 && local.z <= z2);
        return inside ? block : null;
    };
    // head first, to stop suffocating. sand and gravel above drop into the gap, so after digging
    // give them a moment to land and look again
    let dug = false;
    let clear_checks = 0;
    // at the feet only dig what can land on or tangle a bot. digging anything else there risks digging away what it stands on
    const canBury = (block) => /sand$|gravel|concrete_powder|cobweb|powder_snow/.test(block.name);
    for (let i = 0; i < 20 && !bot.interrupt_code; i++) {
        const at_feet = blockAround(0.2);
        const block = blockAround(1.5) || (at_feet && canBury(at_feet) ? at_feet : null);
        if (!block) {
            if (!dug || ++clear_checks >= 2) break;
            await new Promise(resolve => setTimeout(resolve, 400));
            continue;
        }
        clear_checks = 0;
        dug = true;
        try {
            await bot.tool.equipForBlock(block);
            await bot.dig(block, true);
        } catch (err) {
            break;
        }
    }
}

export async function goToGoal(bot, goal) {
    /**
     * Navigate to the given goal. Use doors and attempt minimally destructive movements.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     **/
    // (y1c) where the time of a walk goes, for the log: see pfProfile
    const prof_t0 = Date.now();
    const prof_from = bot.entity.position.clone();
    const prof_before = pfSnapshot(bot);
    let prof_t1 = prof_t0;
    await getFree(bot);
    // the path itself stops to breathe where it can, so only surface first when the air is running out
    if (bot.oxygenLevel === undefined || bot.oxygenLevel < 10)
        await swimToSurface(bot);

    const nonDestructiveMovements = new pf.Movements(bot);
    const dontBreakBlocks = ['glass', 'glass_pane'];
    for (let block of dontBreakBlocks) {
        nonDestructiveMovements.blocksCantBreak.add(mc.getBlockId(block));
    }
    nonDestructiveMovements.placeCost = 2;
    nonDestructiveMovements.digCost = 10;

    const destructiveMovements = new pf.Movements(bot);
    // the blocks a search wanted to dig and could not, for want of a tool, and how often: said when no path is found
    const no_tool = new Map();

    // don't plan to dig through blocks the bot has no tool to harvest, it would only stop in front of them
    if (bot.game.gameMode !== 'creative') {
        const held_types = bot.inventory.items().map(item => item.type);
        const canHarvest = (block) => {
            if (!block.harvestTools || held_types.some(type => block.harvestTools[type])) return true;
            no_tool.set(block.name, (no_tool.get(block.name) ?? 0) + 1);
            return false;
        };
        for (const movements of [nonDestructiveMovements, destructiveMovements]) {
            const safeToBreak = movements.safeToBreak.bind(movements);
            movements.safeToBreak = (block, ...rest) => safeToBreak(block, ...rest) && canHarvest(block);
        }
    }

    let final_movements = destructiveMovements;

    const pathfind_timeout = 1000;
    // a full search takes a while. under water that is breath, so look only briefly there
    const search_ms = bot.entity.isInWater ? 100 : pathfind_timeout;
    // first a way that breaks nothing at all: through the doors, up the ladders. a dig costs the search only 10,
    // so it would go through the wall of a house rather than walk round to its door
    const intactMovements = new pf.Movements(bot);
    intactMovements.canDig = false;
    intactMovements.placeCost = 2;
    // this search is the scout: it only marks its landings on farmland. Charging for them here makes it look
    // all over a field for a cheaper way and run out of its half second, and then the next search digs
    intactMovements.trampleCost = 0;
    // and where that way comes down on farmland, which breaks it and its crop, a way that leaves no trace:
    // nothing dug, nothing placed, no landing on farmland. Such a way is often a long one, round by a gate or
    // a ladder, where one bed jumped off would be shorter. Asked for only by a path that would trample:
    // looking round for farmland before every walk held the bot up long enough for lava to reach it
    const traceless = new pf.Movements(bot);
    traceless.canDig = false;
    traceless.neverTrample = true;
    traceless.scafoldingBlocks = [];
    traceless.allow1by1towers = false;
    const intact = bot.entity.isInWater ? null : await searchPath(bot, intactMovements, goal, pathfind_timeout / 2);
    // (or by one that crosses farmland at all: the search may have put a block down in the field to step on)
    const over_farmland = intact?.status === 'success' && intact.path.some(move => move.trampling ||
        bot.blockAt(new Vec3(move.x, move.y - 1, move.z), false)?.name === 'farmland');
    if (over_farmland &&
        (await searchPath(bot, traceless, goal, pathfind_timeout)).status === 'success') {
        final_movements = traceless;
        log(bot, `Found a path that leaves everything as it is.`);
    }
    else if (intact?.status === 'success') {
        final_movements = intactMovements;
        log(bot, `Found a path that breaks no blocks.`);
    }
    else if ((await searchPath(bot, nonDestructiveMovements, goal, search_ms)).status === 'success') {
        final_movements = nonDestructiveMovements;
        log(bot, `Found non-destructive path.`);
    }
    else if (bot.pathfinder.getPathTo(destructiveMovements, goal, pathfind_timeout).status === 'success') {
        log(bot, `Found destructive path.`);
    }
    else {
        const blocked = [...no_tool].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name]) => name);
        log(bot, `Path not found, but attempting to navigate anyway using destructive movements.` +
            (blocked.length ? ` You have no tool that can mine ${blocked.join(', ')}, so no path digs through ${blocked.length > 1 ? 'them' : 'it'}.` : ''));
    }

    const doorCheckInterval = startDoorInterval(bot);

    // the pathfinder retries forever when the bot can't physically follow its path, so give up after a few tries in one spot
    const max_stuck_resets = 4;
    let stuck_resets = 0;
    let stuck_pos = null;
    let stuck_error = null;
    const onPathReset = (reason) => {
        if (reason !== 'stuck') return;
        const pos = bot.entity.position;
        stuck_resets = stuck_pos && stuck_pos.distanceTo(pos) < 1 ? stuck_resets + 1 : 1;
        stuck_pos = pos.clone();
        if (stuck_resets >= max_stuck_resets) {
            stuck_error = new Error(`Got stuck at ${pos.floored()} and could not move along the path`);
            bot.pathfinder.setGoal(null);
        }
    };
    bot.on('path_reset', onPathReset);

    // whatever the reason, a bot that has neither moved nor dug for this long is not going to arrive.
    // this also catches the cases where the pathfinder goes quiet and never reports being stuck.
    // progress is getting somewhere, finishing a dig, or placing or picking up a block. jumping on the spot is not,
    // and neither is the pathfinder saying it is mining or building, since it can say so forever.
    const max_stalled_ms = 30000;
    const max_dig_ms = 60000; // one block can take a while, obsidian under water for example
    const itemCount = () => bot.inventory.items().reduce((sum, item) => sum + item.count, 0);
    let last_progress = Date.now();
    let last_pos = bot.entity.position.clone();
    let last_item_count = itemCount();
    let dig_block = null;
    let dig_start = 0;
    const onDigCompleted = () => { last_progress = Date.now(); };
    bot.on('diggingCompleted', onDigCompleted);
    const stallInterval = setInterval(() => {
        const now = Date.now();
        const digging = bot.targetDigBlock?.position.toString() ?? null;
        if (digging !== dig_block) {
            dig_block = digging;
            dig_start = now;
        }
        const item_count = itemCount();
        if ((digging && now - dig_start < max_dig_ms) || item_count !== last_item_count || bot.entity.position.distanceTo(last_pos) > 2) {
            last_progress = now;
            last_pos = bot.entity.position.clone();
            last_item_count = item_count;
        }
        else if (now - last_progress > max_stalled_ms && !goal.isEnd(bot.entity.position.floored())) {
            stuck_error = new Error(`Stopped making progress at ${bot.entity.position.floored()}`);
            last_progress = now;
            bot.pathfinder.setGoal(null);
        }
    }, 1000);

    prof_t1 = Date.now();
    bot.pathfinder.setMovements(final_movements);
    const remaining = () => goal.heuristic(bot.entity.position.floored());
    let closest = remaining();
    let swam_to_shore = false;
    let drains = 0;
    try {
        for (let attempt = 0; ; attempt++) {
            try {
                await bot.pathfinder.goto(goal);
                return true;
            } catch (err) {
                // goto gives up as soon as no full path is found, but leaves the pathfinder walking the best path it has.
                // stop it, or it goes on steering the bot while this skill has returned and the next one is running
                bot.pathfinder.setGoal(null);
                if (bot.interrupt_code || stuck_error) throw err;
                if (bot.entity.isInWater && !swam_to_shore) {
                    // the pathfinder can't climb out of water with steep sides, so swim to the bank and try once more from there
                    swam_to_shore = true;
                    if (await swimToShore(bot)) continue;
                }
                // when the search ran out of time the bot was already following the start of the path.
                // if that got it closer, search again from where it is now
                if (err.name === 'Timeout' && attempt < 12 && remaining() < closest - 2) {
                    closest = remaining();
                    stuck_resets = 0;
                    continue;
                }
                // (y1d) no way up from under sand or gravel: nothing over the bot's head may be dug, and it has
                // nothing to build with. A column beside it is let run out, which is the way through and the
                // blocks to climb it with
                if (err.name === 'NoPath' && drains < 4 && goal.y !== undefined && goal.y > bot.entity.position.y + 1) {
                    drains++;
                    if (await drainFallingColumn(bot)) {
                        stuck_resets = 0;
                        last_progress = Date.now();
                        continue;
                    }
                }
                throw err;
            }
        }
    } catch (err) {
        // we need to catch so we can clean up, then rethrow the error
        throw stuck_error ?? err;
    } finally {
        clearInterval(doorCheckInterval);
        clearInterval(stallInterval);
        bot.removeListener('diggingCompleted', onDigCompleted);
        bot.removeListener('path_reset', onPathReset);
        pfProfile(bot, 'goToGoal', prof_t0, prof_t1, prof_from, prof_before);
    }
}

// (y1c) One line in the log for each walk when PF_PROF is set: seconds before the first step (the searches that
// choose the movements), seconds in all, blocks moved, and the executor's ticks by what each was spent on.
function pfSnapshot(bot) {
    const prof = bot.pathfinder?.prof;
    return prof ? JSON.parse(JSON.stringify(prof)) : null;
}
function pfProfile(bot, what, t0, t1, from, before) {
    const prof = bot.pathfinder?.prof;
    if (!prof || !before || !process.env.PF_PROF) return;
    const diff = (now, was) => Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v - (was[k] ?? 0)]).filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1]));
    const to = bot.entity.position;
    console.log(`[pfprof] ${bot.username} ${what} pre=${t1 - t0}ms total=${Date.now() - t0}ms moved=${from.distanceTo(to).toFixed(1)} dy=${(to.y - from.y).toFixed(1)}` +
        ` searches=${prof.searches - before.searches} searchMs=${Math.round(prof.searchMs - before.searchMs)}` +
        ` ticks=${JSON.stringify(diff(prof.ticks, before.ticks))} resets=${JSON.stringify(diff(prof.resets, before.resets))}`);
}

const FALLING_BLOCKS = new Set(['sand', 'red_sand', 'gravel']);

/**
 * (y1d) Lets a column of sand or gravel beside the bot run out: the lowest block of the column is dug, what was on
 * it comes down, and that is dug again until nothing more comes. The column is then open as far up as the loose
 * stuff went, and the bot holds what fell, to climb with. Only a column that stands on a floor, so that what falls
 * stays within reach, and none with a liquid on top of it. Returns whether anything was gained.
 */
async function drainFallingColumn(bot) {
    const feet = bot.entity.position.floored();
    const solid = (block) => block && block.boundingBox === 'block';
    const carried = () => bot.inventory.items().reduce((sum, stack) => sum + stack.count, 0);
    // the lowest block of a column within reach: at the feet, the head, or one or two over the head
    const lowest = (base) => {
        for (let dy = 0; dy <= 3; dy++) {
            const block = bot.blockAt(base.offset(0, dy, 0));
            if (!block) return null;
            if (block.name === 'water' || block.name === 'lava') return null;
            if (solid(block)) return block;
        }
        return null;
    };
    let column = null;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const base = feet.offset(dx, 0, dz);
        if (!solid(bot.blockAt(base.offset(0, -1, 0)))) continue;
        const first = lowest(base);
        if (!first || !first.diggable) continue;
        // loose stuff in it, or resting on its one hard block
        const over = bot.blockAt(first.position.offset(0, 1, 0));
        if (!FALLING_BLOCKS.has(first.name) && !FALLING_BLOCKS.has(over?.name)) continue;
        // what is on top of the loose stuff: a liquid would come down after it
        let top = first.position.offset(0, 1, 0);
        while (FALLING_BLOCKS.has(bot.blockAt(top)?.name)) top = top.offset(0, 1, 0);
        const cap = bot.blockAt(top);
        if (!cap || cap.name === 'water' || cap.name === 'lava' || isWaterBlock(cap)) continue;
        column = base;
        break;
    }
    if (!column) return false;
    const before = carried();
    log(bot, `No way up from under sand or gravel: letting the column at ${column.x}, ${column.z} run out.`);
    let empty_since = 0;
    for (let digs = 0; digs < 48 && !bot.interrupt_code; ) {
        const block = lowest(column);
        if (!block) {
            // nothing in reach: wait a moment for what is still coming down
            if (!empty_since) empty_since = Date.now();
            if (Date.now() - empty_since > 900) break;
            await new Promise(resolve => setTimeout(resolve, 100));
            continue;
        }
        empty_since = 0;
        if (!block.diggable) break;
        try {
            await bot.tool.equipForBlock(block);
            await bot.dig(block, true);
        } catch (err) {
            if (bot.interrupt_code) return false;
            await new Promise(resolve => setTimeout(resolve, 150));
        }
        digs++;
    }
    if (bot.interrupt_code) return false;
    // into the column, for what dropped there
    const movements = bot.pathfinder.movements;
    try {
        const careful = new pf.Movements(bot);
        careful.canDig = false;
        careful.allow1by1towers = false;
        careful.scafoldingBlocks = [];
        bot.pathfinder.setMovements(careful);
        await bot.pathfinder.goto(new pf.goals.GoalBlock(column.x, column.y, column.z));
    } catch (err) {
        /* what lies in reach is picked up from here */
    } finally {
        bot.pathfinder.setMovements(movements);
    }
    if (bot.interrupt_code) return false;
    await new Promise(resolve => setTimeout(resolve, 400));
    return carried() > before;
}

async function searchPath(bot, movements, goal, timeout) {
    /**
     * Search for a whole path, a slice of time per tick, for up to timeout ms.
     * pathfinder.getPathTo returns after the first slice, so anything but a short path came back 'partial'.
     **/
    movements.updateLavaAvoidance?.();
    let result = null;
    for (const step of bot.pathfinder.getPathFromTo(movements, bot.entity.position, goal, { timeout })) {
        result = step.result;
        if (result.status !== 'partial' || bot.interrupt_code) break;
        await new Promise(resolve => setTimeout(resolve, 0));
    }
    return result;
}

let _doorInterval = null;
function startDoorInterval(bot) {
    /**
     * Start helper interval that opens nearby doors if the bot is stuck.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {number} the interval id.
     **/
    if (_doorInterval) {
        clearInterval(_doorInterval);
    }
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            // includes diagonals and a step up, since the bot can end up beside a door that is one block higher
            const positions = [];
            for (let dx = -1; dx <= 1; dx++) {
                for (let dz = -1; dz <= 1; dz++) {
                    for (let dy = 0; dy <= 2; dy++) {
                        positions.push(bot.entity.position.offset(dx, dy, dz));
                    }
                }
            }
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                // only open, never close: the bot may be standing in the doorway, or about to walk through it
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    block.getProperties().open === false &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor'))) 
                {
                    bot.activateBlock(block);
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    _doorInterval = doorCheckInterval;
    return doorCheckInterval;
}

export async function goToPosition(bot, x, y, z, min_distance=2) {
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/
    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }
    
    const checkDigProgress = () => {
        // only the pathfinder's own digging. a bot digging itself out of a cobweb or of the gravel that
        // buried it (getFree) has to get through whatever it is in, tool or no tool
        if (bot.targetDigBlock && bot.pathfinder.isMining()) {
            const targetBlock = bot.targetDigBlock;
            const itemId = bot.heldItem ? bot.heldItem.type : null;
            if (!targetBlock.canHarvest(itemId)) {
                log(bot, `Pathfinding stopped: Cannot break ${targetBlock.name} with current tools.`);
                bot.pathfinder.stop();
                bot.stopDigging();
            }
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    const target = new Vec3(x, y, z);
    const whereAmI = () => {
        const pos = bot.entity.position;
        const horizontal = Math.round(Math.hypot(x - pos.x, z - pos.z));
        const vertical = Math.round(y - pos.y);
        const height = vertical === 0 ? 'level with you' : `${Math.abs(vertical)} blocks ${vertical > 0 ? 'above' : 'below'} you`;
        return `You are at ${pos.floored()}, the goal is ${horizontal} blocks away horizontally and ${height}`;
    };
    
    try {
        const horizontal = () => Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z);
        const above = () => bot.entity.position.y - y;
        const inLiquid = () => [0, 1].some(dy => {
            const b = bot.blockAt(bot.entity.position.offset(0, dy, 0));
            return isWaterBlock(b) || b?.name === 'lava';
        });
        const isDryHere = () => {
            if (inLiquid() || !bot.entity.onGround) return false;
            const f = bot.entity.position.floored();
            for (let dx = -1; dx <= 1; dx++)
                for (let dz = -1; dz <= 1; dz++)
                    for (let dy = -1; dy <= 1; dy++) {
                        const b = bot.blockAt(f.offset(dx, dy, dz));
                        if (isWaterBlock(b) || b?.name === 'lava') return false;
                    }
            return true;
        };
        const isUnderground = () => {
            const f = bot.entity.position.floored();
            for (let dy = 2; dy <= 12; dy++) {
                const b = bot.blockAt(f.offset(0, dy, 0));
                if (b && b.boundingBox === 'block' && !/leaves|_log$|_stem$/.test(b.name)) return true;
            }
            return false;
        };
        const waterBelow = (pos) => {
            const f = pos.floored();
            for (let dx = -2; dx <= 2; dx++)
                for (let dz = -2; dz <= 2; dz++)
                    for (let dy = -1; dy >= -5; dy--)
                        if (isWaterBlock(bot.blockAt(f.offset(dx, dy, dz)))) return true;
            return false;
        };
        // the way to a goal far below, when the search finds none: down by shaft where that is safe, and where
        // it is not (a cave, lava, water) by shifting past flooded caves or stepping down through dry caves.
        // as long as either gets lower or bypasses a wet roof. then the search has only the last blocks to do
        const pathSubmergedRun = (nodes) => {
            if (!Array.isArray(nodes)) return 0;
            let run = 0, worst = 0;
            for (const n of nodes) {
                const head = bot.blockAt(new Vec3(Math.floor(n.x), Math.floor(n.y) + 1, Math.floor(n.z)));
                if (isWaterBlock(head)) { if (++run > worst) worst = run; }
                else run = 0;
            }
            return worst;
        };
        const descend = async () => {
            if (inLiquid() && !bot.entity.isInLava) {
                await swimToSurface(bot, 10);
            }
            // the shaft starts on dry ground: the column over the goal is often a lake, and there the bot
            // would only float, or dive for a path under water. if already underground on dry ground near the
            // column, dig down right from here instead of climbing up to another ledge
            const dryNow = isDryHere();
            if (!dryNow || !isUnderground() || horizontal() > 24) {
                const spot = dryGroundToward(bot, x, z, 40, dryNow ? 4 : 16);
                if (spot && spot.distanceTo(bot.entity.position) > 2) {
                    try {
                        await goToGoal(bot, new pf.goals.GoalNear(spot.x, spot.y, spot.z, 0));
                    } catch (spot_err) {
                        if (bot.interrupt_code) throw spot_err;
                    }
                }
            }
            // a bot in cave water is not left there: digDownToward takes it out to dry ground itself, once a call
            let bypasses = 0;
            for (let round = 0; round < 10 && above() > 8 && !bot.interrupt_code; round++) {
                const y_before = bot.entity.position.y;
                const pos_before = bot.entity.position.clone();
                await digDownToward(bot, x, y, z);
                if (above() <= 8 || bot.interrupt_code || inLiquid()) break;
                const pos = bot.entity.position;
                if (waterBelow(pos)) {
                    // flooded cave directly below: do NOT dive into it. shift horizontally to a dry column
                    // at the current level and resume digging down beside the flooded cave
                    if (bypasses >= 2) break;
                    bypasses++;
                    const f = pos.floored();
                    const candidates = [
                        [14, 0], [-14, 0], [0, 14], [0, -14],
                        [12, 12], [12, -12], [-12, 12], [-12, -12]
                    ].map(([dx, dz]) => {
                        const tx = f.x + dx, tz = f.z + dz;
                        let wetCount = 0;
                        for (let ox = -1; ox <= 1; ox++)
                            for (let oz = -1; oz <= 1; oz++)
                                for (let oy = -1; oy >= -5; oy--)
                                    if (isWaterBlock(bot.blockAt(new Vec3(tx + ox, f.y + oy, tz + oz)))) wetCount++;
                        const distGoal = Math.hypot(tx - x, tz - z);
                        return { tx, tz, wetCount, distGoal };
                    }).sort((a, b) => a.wetCount - b.wetCount || a.distGoal - b.distGoal);
                    let shifted = false;
                    for (const c of candidates.slice(0, 3)) {
                        if (bot.interrupt_code) break;
                        const beforeShift = bot.entity.position.clone();
                        try {
                            await goToGoal(bot, new pf.goals.GoalNear(c.tx, f.y, c.tz, 2));
                        } catch (shift_err) {
                            if (bot.interrupt_code) throw shift_err;
                        }
                        if (!inLiquid() && bot.entity.position.xzDistanceTo(beforeShift) >= 6) {
                            shifted = true;
                            break;
                        }
                    }
                    if (!shifted) break;
                    continue;
                }
                const reach = Math.min(1, 8 / Math.max(horizontal(), 1));
                const step_down = Math.min(10, above());
                try {
                    await goToGoal(bot, new pf.goals.GoalNear(pos.x + (x - pos.x) * reach, pos.y - step_down, pos.z + (z - pos.z) * reach, 3));
                } catch (step_err) {
                    if (bot.interrupt_code) throw step_err;
                }
                if (bot.entity.position.y > y_before - 3 && bot.entity.position.xzDistanceTo(pos_before) < 6) break;
            }
        };
        let descended = false;
        try {
            // far below and not far off: ask the search once, briefly. with no path, or a path that dives
            // further under water than one breath can cover, dig down in dry rock instead of diving into a flooded cave
            if (above() > 16 && horizontal() <= 48 && bot.game.gameMode !== 'creative') {
                const quick = await searchPath(bot, new pf.Movements(bot), new pf.goals.GoalNear(x, y, z, min_distance), 1500);
                const tooWet = quick?.status === 'success' && pathSubmergedRun(quick.path) > 12;
                if ((quick?.status !== 'success' || tooWet) && !bot.interrupt_code) {
                    log(bot, tooWet ? `The way down dives too far under water, digging down in dry rock instead.` : `No path all the way down, digging down toward it in steps.`);
                    descended = true;
                    await descend();
                }
            }
            await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance));
        } catch (err) {
            // a far away goal, especially one underground, can be too much for a single path search.
            // cover the distance in shorter hops that only aim for the right x and z, then try for the exact spot again.
            const far = horizontal() > 32;
            // a goal far below is the same: the search does not get through that much rock in its time
            const deep = above() > 8 && bot.game.gameMode !== 'creative' && !descended;
            if ((!far && !deep) || bot.interrupt_code) throw err;
            if (far) {
                log(bot, `No path all the way there yet (${err.message}), traveling closer in shorter hops.`);
                try {
                    await travelInHops(bot, x, z, 16);
                } catch (hop_err) {
                    if (!deep || bot.interrupt_code) throw hop_err;
                }
            }
            if (deep && above() > 8) {
                log(bot, `No path all the way down yet (${err.message}), digging down toward it in steps.`);
                await descend();
            }
            await goToGoal(bot, new pf.goals.GoalNear(x, y, z, min_distance));
        }
        const distance = bot.entity.position.distanceTo(target);
        if (distance <= min_distance+1) {
            log(bot, `You have reached at ${x}, ${y}, ${z}.`);
            return true;
        }
        else {
            log(bot, `Unable to reach ${x}, ${y}, ${z}. ${whereAmI()}.`);
            return false;
        }
    } catch (err) {
        log(bot, `Pathfinding stopped: ${err.message}. ${whereAmI()}.`);
        return false;
    } finally {
        clearInterval(progressInterval);
    }
}

async function travelInHops(bot, x, z, stop_within) {
    /**
     * Walk toward the given x and z in hops of a few dozen blocks, at whatever height the terrain allows.
     * Tries going around when the way straight ahead is blocked. Throws if it stops making progress.
     **/
    const hop_length = 40;
    const distanceLeft = () => Math.hypot(x - bot.entity.position.x, z - bot.entity.position.z);
    let best = distanceLeft();
    let hops_without_progress = 0;
    while (distanceLeft() > stop_within) {
        const start = bot.entity.position.clone();
        const heading = Math.atan2(z - start.z, x - start.x);
        const length = Math.min(hop_length, distanceLeft());
        let moved = false;
        for (const turn of [0, 45, -45, 90, -90]) {
            const angle = heading + turn * Math.PI / 180;
            const goal = new pf.goals.GoalNearXZ(start.x + Math.cos(angle) * length, start.z + Math.sin(angle) * length, 3);
            try {
                await goToGoal(bot, goal);
            } catch (err) {
                if (bot.interrupt_code) throw err;
            }
            // getting most of the way counts, the next hop starts from wherever this one ended
            if (bot.entity.position.xzDistanceTo(start) > length / 2) {
                moved = true;
                break;
            }
        }
        if (bot.interrupt_code) throw new Error('Interrupted');
        hops_without_progress = distanceLeft() < best - 8 ? 0 : hops_without_progress + 1;
        best = Math.min(best, distanceLeft());
        if (!moved || hops_without_progress >= 3) {
            throw new Error(`Could not find a way past ${bot.entity.position.floored()}`);
        }
    }
}

function dryGroundToward(bot, x, z, radius = 40, max_up = 12) {
    /**
     * A place to start digging down toward x, z: the standing spot nearest to that column, on ground with no
     * water or lava in it or around it. The column itself is often under a lake (obsidian, ore under a river).
     * @returns {Vec3|null} the block the feet would be in, or null when no such ground is loaded near there.
     **/
    const here = bot.entity.position.floored();
    const wet = (block) => !block || block.name === 'lava' || isWaterBlock(block);
    const noGround = (block) => !block || block.boundingBox !== 'block' || /leaves|_log$|_stem$|mushroom_block|bamboo/.test(block.name);
    let best = null;
    let best_distance = Infinity;
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            const px = Math.floor(x) + dx, pz = Math.floor(z) + dz;
            const distance = Math.hypot(dx, dz) + 0.25 * Math.hypot(px - here.x, pz - here.z);
            if (distance >= best_distance || Math.hypot(px - here.x, pz - here.z) > 64) continue;
            for (let py = here.y + max_up; py >= here.y - 12; py--) {
                const ground = bot.blockAt(new Vec3(px, py, pz));
                if (!ground) break;
                if (wet(ground)) break; // water or lava on top: not here
                if (noGround(ground)) continue;
                const feet = bot.blockAt(new Vec3(px, py + 1, pz));
                const head = bot.blockAt(new Vec3(px, py + 2, pz));
                if (!feet || !head || feet.boundingBox === 'block' || head.boundingBox === 'block') break;
                let dry = true;
                for (let ox = -2; ox <= 2 && dry; ox++)
                    for (let oz = -2; oz <= 2 && dry; oz++)
                        for (let oy = -2; oy <= 1 && dry; oy++)
                            if (wet(bot.blockAt(new Vec3(px + ox, py + oy, pz + oz)))) dry = false;
                if (dry) {
                    best = new Vec3(px, py + 1, pz);
                    best_distance = distance;
                }
                break;
            }
        }
    }
    return best;
}

async function digDownToward(bot, x, y, z, stop_above = 3) {
    /**
     * Get down toward a place far below when no path to it can be found: a shaft dug one block at a time, each
     * block looked at before it is opened. A block is only dug when nothing liquid touches it and what is under
     * it is ground, or a safe drop onto ground. Where the shaft can not go on (lava or water beside it, a cave
     * under it) it moves over one block, preferring columns that can go down immediately and never revisiting
     * columns at the same level. Ends stop_above blocks over the place, or where it can get no further.
     * Throws nothing but interrupts.
     * @returns {Promise<number>} how many blocks lower the bot is.
     **/
    const start_y = bot.entity.position.y;
    const held_types = () => bot.inventory.items().map(item => item.type);
    const isLiquid = (block) => !block || block.name === 'lava' || isWaterBlock(block);
    const isEmpty = (block) => block && block.boundingBox !== 'block' && !isLiquid(block);
    const isGround = (block) => block && block.boundingBox === 'block' && !['magma_block', 'cactus', 'campfire', 'soul_campfire', 'pointed_dripstone'].includes(block.name);
    const isGravity = (block) => !!block && /sand$|gravel|concrete_powder/.test(block.name);
    const sides = [new Vec3(0, 1, 0), new Vec3(0, -1, 0), new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
    const horizSides = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];
    // may this cell be opened: nothing liquid against it, and a block the bot's tools can take in reasonable time
    const no_tool = new Set(); // what this step could not open for want of a tool
    const canOpen = (position) => {
        const block = bot.blockAt(position);
        if (!block || isLiquid(block)) return false;
        if (sides.some(side => isLiquid(bot.blockAt(position.plus(side))))) return false;
        if (block.boundingBox !== 'block') return true;
        if (!block.diggable || block.hardness < 0 || block.hardness > 10) return false; // bedrock, obsidian in the way
        const types = held_types();
        if (!block.harvestTools || types.some(type => block.harvestTools[type])) return true;
        no_tool.add(block.name);
        return false;
    };
    // what is under a cell: how far a bot standing in it would fall, or -1 when that is not onto safe ground
    const dropUnder = (position, max_drop) => {
        for (let drop = 0; drop <= max_drop; drop++) {
            const block = bot.blockAt(position.offset(0, -drop - 1, 0));
            if (isGround(block)) {
                // ensure the landing cell itself does not have lava right beside it
                const land = position.offset(0, -drop, 0);
                if (horizSides.some(s => bot.blockAt(land.plus(s))?.name === 'lava')) return -1;
                return drop;
            }
            if (!isEmpty(block)) return -1;
        }
        return -1;
    };
    const open = async (position) => {
        for (let tries = 0; tries < 8; tries++) { // gravel and sand fall into the cell again
            const block = bot.blockAt(position);
            if (!block || bot.interrupt_code) return false;
            if (block.boundingBox !== 'block') return true;
            if (!canOpen(position)) return false;
            const gravityAbove = isGravity(bot.blockAt(position.offset(0, 1, 0)));
            try {
                await bot.tool.equipForBlock(block);
                await bot.dig(block, true);
            } catch (err) {
                return false;
            }
            // falling gravel/sand takes ~250-350ms to drop 1 block and solidify; wait long enough so it doesn't bury us
            // (y1c) nothing over it that falls: no wait. It was 60 ms a block, a tenth of a shaft's time
            if (gravityAbove) await new Promise(resolve => setTimeout(resolve, 350));
        }
        return bot.blockAt(position)?.boundingBox !== 'block';
    };
    // walk to the middle of a cell beside or under the bot, by the controls: a path search for one step costs seconds
    const moveInto = async (cell, max_ms = 2500) => {
        const centre = cell.offset(0.5, 0, 0.5);
        const begin = Date.now();
        while (Date.now() - begin < max_ms && !bot.interrupt_code) {
            const pos = bot.entity.position;
            const off = Math.hypot(centre.x - pos.x, centre.z - pos.z);
            if (off < 0.2) break;
            await bot.lookAt(new Vec3(centre.x, pos.y + 1.62, centre.z), true);
            bot.setControlState('forward', true);
            bot.setControlState('sneak', off < 0.6); // slowly at the end, so it does not run past
            await new Promise(resolve => setTimeout(resolve, 50));
        }
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
        // let it land
        const land = Date.now();
        while (!bot.entity.onGround && Date.now() - land < 3000 && !bot.interrupt_code)
            await new Promise(resolve => setTimeout(resolve, 50));
        const feet = bot.entity.position.floored();
        return feet.x === cell.x && feet.z === cell.z;
    };
    // escape a flooded 1-wide shaft by digging a dry 2-high alcove into a side wall 1 block above the water surface
    const digOutOfFloodedShaft = async () => {
        const f = bot.entity.position.floored();
        if (isLiquid(bot.blockAt(f.offset(0, 1, 0)))) return false; // head is still underwater
        const dirs = [...horizSides].sort((a, b) => Math.hypot(f.x + a.x - x, f.z + a.z - z) - Math.hypot(f.x + b.x - x, f.z + b.z - z));
        for (const dir of dirs) {
            const ledge = f.plus(dir).offset(0, 1, 0);
            const head = ledge.offset(0, 1, 0);
            const floor = f.plus(dir);
            if (!isGround(bot.blockAt(floor)) || !canOpen(ledge) || !canOpen(head)) continue;
            if (!await open(head) || !await open(ledge)) continue;
            // swim-jump onto the newly dug dry ledge above the water
            const centre = ledge.offset(0.5, 0.5, 0.5);
            const begin = Date.now();
            while (Date.now() - begin < 2500 && !bot.interrupt_code) {
                if (!bot.entity.isInWater && bot.entity.onGround && bot.entity.position.y >= ledge.y - 0.1) break;
                await bot.lookAt(centre, true);
                bot.setControlState('forward', true);
                bot.setControlState('jump', true);
                await new Promise(resolve => setTimeout(resolve, 80));
            }
            bot.setControlState('forward', false);
            bot.setControlState('jump', false);
            if (!bot.entity.isInWater && bot.entity.onGround) return true;
        }
        return false;
    };

    bot.pathfinder.stop();
    let left_water = false; // the bot was taken out of water to dry ground, which is tried once
    let sidesteps = 0; // in a row, without getting lower
    let visited = new Set(); // columns already visited at this y level
    let visited_y = null;
    let reason = 'reached the level of the goal';
    while (!bot.interrupt_code) {
        const feet = bot.entity.position.floored();
        if (feet.y <= y + stop_above) break;
        no_tool.clear();
        if (isLiquid(bot.blockAt(feet)) || isLiquid(bot.blockAt(feet.offset(0, 1, 0)))) {
            // in cave water or a flooded shaft, a shaft can not be dug. get out of the water first:
            // surface -> dry ground -> bank -> dig a dry alcove above the water surface
            const in_lava = [0, 1].some(dy => bot.blockAt(feet.offset(0, dy, 0))?.name === 'lava');
            if (!left_water && !in_lava) {
                left_water = true;
                await swimToSurface(bot, 10);
                const dry = dryGroundToward(bot, x, z, 28, 24);
                if (dry && !bot.interrupt_code) {
                    try {
                        await goToGoal(bot, new pf.goals.GoalNear(dry.x, dry.y, dry.z, 0));
                    } catch (dry_err) { /* the bank and alcove are tried next */ }
                }
                if (bot.entity.isInWater && !bot.interrupt_code) await swimToShore(bot);
                if ((bot.entity.isInWater || isLiquid(bot.blockAt(bot.entity.position.floored()))) && !bot.interrupt_code) {
                    await digOutOfFloodedShaft();
                }
                const nowFeet = bot.entity.position.floored();
                if (!bot.entity.isInWater && !isLiquid(bot.blockAt(nowFeet)) && !bot.interrupt_code) {
                    visited.clear();
                    visited_y = null;
                    continue;
                }
            }
            reason = 'the bot is in liquid';
            break;
        }
        if (!bot.entity.onGround) {
            await new Promise(resolve => setTimeout(resolve, 25)); // (y1c) was 100: looked at every half tick, the next block starts as the bot lands
            continue;
        }
        if (visited_y !== feet.y) {
            visited.clear();
            visited_y = feet.y;
        }
        visited.add(`${feet.x},${feet.z}`);
        const under = feet.offset(0, -1, 0);
        // straight down: the block under the feet, when it and what is under it are safe (drop 2 from under = 3 total = 0 dmg)
        const maxUnderDrop = (sidesteps >= 6 && bot.health > 14) ? 3 : 2;
        if (canOpen(under) && dropUnder(under, maxUnderDrop) >= 0) {
            await moveInto(feet, 1000);
            const y_before = bot.entity.position.y;
            if (await open(under)) {
                const begin = Date.now();
                while (bot.entity.position.y > y_before - 0.9 && Date.now() - begin < 2000 && !bot.interrupt_code)
                    await new Promise(resolve => setTimeout(resolve, 25));
                if (bot.entity.position.y <= y_before - 0.9) {
                    sidesteps = 0;
                    visited.clear();
                    continue;
                }
                // standing on the edge of the hole: step into it
                if (await moveInto(under, 1500) && bot.entity.position.y <= y_before - 0.9) {
                    sidesteps = 0;
                    visited.clear();
                    continue;
                }
            }
            if (bot.interrupt_code) break;
        }
        // not here: one block over, preferring a column that can go down right away, avoiding wet roofs and visited cells
        if (sidesteps >= 24) {
            reason = 'no safe way further down was found from here';
            if (no_tool.size) reason += `, and you have no tool that can mine ${[...no_tool].join(', ')}`;
            break;
        }
        const scoreDir = (dir) => {
            const cell = feet.plus(dir);
            const canGoDown = canOpen(cell.offset(0, -1, 0)) && dropUnder(cell.offset(0, -1, 0), 2) >= 0;
            const wetUnder = isLiquid(bot.blockAt(cell.offset(0, -1, 0))) || isLiquid(bot.blockAt(cell.offset(0, -2, 0)));
            const dist = Math.hypot(cell.x - x, cell.z - z);
            return (canGoDown ? 0 : 1000) + (wetUnder ? 500 : 0) + dist;
        };
        const directions = horizSides
            .filter(dir => !visited.has(`${feet.x + dir.x},${feet.z + dir.z}`))
            .sort((a, b) => scoreDir(a) - scoreDir(b));
        let moved = false;
        for (const dir of directions) {
            const cell = feet.plus(dir);
            // the cell and the one over it are opened, and the bot must end on ground: level, or a safe drop (<=3 = 0 dmg)
            if (!canOpen(cell) || !canOpen(cell.offset(0, 1, 0)) || dropUnder(cell, 3) < 0) continue;
            if (!await open(cell.offset(0, 1, 0)) || !await open(cell)) continue;
            if (dropUnder(cell, 3) < 0) continue; // what was opened showed something else
            if (await moveInto(cell)) {
                moved = true;
                break;
            }
            if (bot.interrupt_code) break;
        }
        if (!moved) {
            reason = no_tool.size ? `you have no tool that can mine ${[...no_tool].join(', ')}` : 'lava, water or a drop is on every side';
            break;
        }
        sidesteps = bot.entity.position.y < feet.y ? 0 : sidesteps + 1;
    }
    if (bot.interrupt_code) reason = 'interrupted';
    const lower = Math.round(start_y - bot.entity.position.y);
    log(bot, `Dug down ${lower} blocks to ${bot.entity.position.floored()} (${reason}).`);
    console.log(`${bot.username}: dug down ${lower} blocks to ${bot.entity.position.floored()} toward (${x}, ${y}, ${z}): ${reason}`);
    return lower;
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 64, 2);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else {
        // not one beside where the bot died a short while ago: it would walk into the same trap
        let left = 0;
        // nor one beside a block that collecting has just failed on: the search led back to the same
        // cluster out of reach, time after time
        const failed = [...(bot.collect_failed ?? new Map())].filter(([, entry]) => Date.now() - entry.at < 180000)
            .map(([key]) => key.match(/-?\d+/g)?.map(Number)).filter(Boolean);
        const nearFailed = (pos) => failed.some(([x, y, z]) => Math.abs(pos.x - x) <= 4 && Math.abs(pos.y - y) <= 4 && Math.abs(pos.z - z) <= 4);
        const pick = (skip_failed) => world.getNearestBlocksWhere(bot, candidate => {
            if (candidate.name !== blockType) return false;
            if (candidate.position && nearRecentDeath(bot, candidate.position)) { left++; return false; }
            if (skip_failed && candidate.position && nearFailed(candidate.position)) return false;
            return true;
        }, range, 1)[0];
        block = (failed.length ? pick(true) : null) ?? pick(false);
        if (!block && left > 0) {
            log(bot, `The only ${blockType} in ${range} blocks is near where you died or twice ran out of air a short while ago, and was left alone.`);
            return false;
        }
    }
    if (!block) {
        log(bot, `Could not find any ${blockType} in ${range} blocks.`);
        return false;
    }
    headFor(bot, block.position);
    reserveBlocks(bot, [blockType]);
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
    reserveBlocks(bot, [blockType], 1);
    return true;
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    let entity = world.getNearestEntityWhere(bot, entity => entity.name === entityType, range);
    if (!entity) {
        log(bot, `Could not find any ${entityType} in ${range} blocks.`);
        return false;
    }
    let distance = bot.entity.position.distanceTo(entity.position);
    log(bot, `Found ${entityType} ${distance} blocks away.`);
    await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
    return true;
}

export async function goToPlayer(bot, username, distance=3) {
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('aggression');
    bot.modes.pause('cowardice');
    let player = bot.players[username].entity
    if (!player) {
        log(bot, `Could not find ${username}.`);
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    await goToGoal(bot, goal, true);

    log(bot, `You have reached ${username}.`);
}


export async function followPlayer(bot, username, distance=4, seconds=-1) {
    /**
     * Follow the given player, for a number of seconds or until interrupted.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @param {number} distance, the distance to keep from the player. Defaults to 4.
     * @param {number} seconds, how long to follow for. Defaults to -1, which is until interrupted.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     * await skills.followPlayer(bot, "player", 3, 60);
     **/
    // (y2d) a name nobody on the server has threw a TypeError here, and a player out of sight ended the command
    // with nothing said at all
    if (!bot.players[username]?.entity) {
        log(bot, bot.players[username] ? `Could not find ${username}: they are too far away to see. Go to where they are first.` : `Could not find ${username}: there is no player of that name.`);
        return false;
    }
    return await followEntity(bot, () => bot.players[username]?.entity, distance, seconds, username);
}

/**
 * The rule for picking up what lies near, kept in one place for the item_collecting mode and for following:
 * the nearest item within 8 blocks, with a clear way to it and room in the inventory, once it has been noticed
 * for `wait` seconds. Returns that item when it is time to go for it, or null. `memory` is the caller's own
 * object, and holds what has been noticed and tried.
 * (y2b) not one that was gone for in the last two minutes: when the nearest could not be had (it lay on a
 * ledge), it was the nearest for ever and the others beside it were never looked at
 */
export async function itemToCollect(bot, memory, wait = 2) {
    const tried = memory.tried ?? (memory.tried = new Map());
    if (tried.size > 200) tried.clear();
    const item = world.getNearestEntityWhere(bot, entity => entity.name === 'item' && Date.now() - (tried.get(entity.id) ?? 0) > 120000, 8);
    if (item && item !== memory.prev_item && await world.isClearPath(bot, item) && bot.inventory.emptySlotCount() > 1) {
        if (memory.noticed_at === undefined || memory.noticed_at === -1) memory.noticed_at = Date.now();
        if (Date.now() - memory.noticed_at > wait * 1000) {
            memory.prev_item = item;
            tried.set(item.id, Date.now());
            memory.noticed_at = -1;
            return item;
        }
    }
    else memory.noticed_at = -1;
    return null;
}

export async function followEntity(bot, target, distance=4, seconds=-1, label=null) {
    /**
     * Follow an entity, a mob or a player, for a number of seconds or until interrupted. It ends when interrupted:
     * it does not take itself up again.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity|Function} target, the entity to follow, or a function that returns it each time it is asked:
     * an entity that goes out of sight is gone, and is a new entity when it is back.
     * @param {number} distance, the distance to keep from it. Defaults to 4.
     * @param {number} seconds, how long to follow for. Defaults to -1, which is until interrupted.
     * @param {string} label, what to call it in the log. Defaults to the entity's name.
     * @returns {Promise<boolean>} true if it was followed to the end, false if it was not there or was lost.
     * @example
     * await skills.followEntity(bot, world.getNearestEntityWhere(bot, entity => entity.name === 'cow', 32), 3, 60);
     **/
    const find = typeof target === 'function' ? target : () => (target && bot.entities[target.id] === target ? target : null);
    let entity = find();
    if (!entity) {
        log(bot, `Could not find ${label ?? 'that entity'} to follow.`);
        return false;
    }
    const name = label ?? `${entity.username ?? entity.name} (entity ${entity.id})`;
    const is_player = entity.type === 'player' && !!entity.username;

    const move = new pf.Movements(bot);
    move.digCost = 10;
    bot.pathfinder.setMovements(move);
    let doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setGoal(new pf.goals.GoalFollow(entity, distance), true);
    log(bot, `You are now actively following ${name}${seconds === -1 ? '' : ` for ${seconds} seconds`}.`);

    const start = Date.now();
    let lost_at = 0;
    let standing_far = 0;
    let found = true;
    // item_collecting only runs for an idle bot, so a following one picks up here, if that mode is switched on:
    // by the mode's own rule (itemToCollect), and only while it is up with the one it follows
    const collecting = {};
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds * 1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
        // interrupted while waiting: no new goal is set, or the bot would go on following under whatever interrupted it
        if (bot.interrupt_code) break;
        // (y2d) The one followed is an entity, and that entity is gone for good when it goes out of sight: when
        // it dies, is teleported, or gets far ahead. Back in sight it is a new one. The goal held the old one,
        // so the bot stood where it last saw it for as long as the command ran, and said it was following.
        const seen = find();
        if (seen && seen !== entity) {
            entity = seen;
            bot.pathfinder.setGoal(new pf.goals.GoalFollow(entity, distance), true);
        }
        if (seen) lost_at = 0;
        else {
            if (!lost_at) {
                // on to where it was last seen: from there it is often in sight again
                lost_at = Date.now();
                const last = entity.position;
                bot.pathfinder.setGoal(new pf.goals.GoalNear(last.x, last.y, last.z, 1));
            }
            else if (Date.now() - lost_at > 20000) {
                log(bot, `Lost sight of ${name} 20 seconds ago near ${entity.position.floored()} and stopped following: it is too far away to see, or gone.`);
                found = false;
                break;
            }
            continue;
        }
        const distance_from_entity = bot.entity.position.distanceTo(entity.position);
        // (y2d) GoalFollow asks for a new path only once the one followed is more than `distance` from where the
        // last path led. So a bot whose path ended, or failed, short of one who then stood still stayed where it
        // was: up to twice the distance away, or on the wrong side of a door. Standing a second too far away, it asks again
        if (distance_from_entity > distance + 1 && !bot.pathfinder.isMoving()) {
            if (++standing_far >= 2) {
                standing_far = 0;
                bot.pathfinder.setGoal(new pf.goals.GoalFollow(entity, distance), true);
            }
        }
        else standing_far = 0;

        const teleport_distance = 100;
        const nearby_distance = distance + 2;

        // what lies near is picked up, as the idle bot does it, when the one followed is close: not on the way to it
        if (!bot.modes.isOn('item_collecting') || distance_from_entity > nearby_distance) collecting.noticed_at = -1;
        else if (await itemToCollect(bot, collecting, 2)) {
            await pickupNearbyItems(bot);
            if (bot.interrupt_code) break;
            bot.pathfinder.setMovements(move);
            bot.pathfinder.setGoal(new pf.goals.GoalFollow(entity, distance), true);
        }

        if (is_player && distance_from_entity > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, entity.username);
        }

        if (distance_from_entity <= nearby_distance) {
            clearInterval(doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
    }
    clearInterval(doorCheckInterval);
    // the goal follows for as long as it is set: taken away here, whatever ended the following
    bot.pathfinder.setGoal(null);
    if (found && !bot.interrupt_code) log(bot, `Followed ${name} for ${Math.round((Date.now() - start) / 1000)} seconds.`);
    return found;
}


export async function escapeLava(bot, max_ms = 5000) {
    /**
     * Gets the bot out of lava it is standing or swimming in, by the controls and at once: a path search takes
     * longer than lava leaves. It swims up and makes for the nearest unobstructed dry block it can stand on,
     * preferring cardinal ledges over diagonal corners and switching targets if stuck against a wall.
     * @returns {Promise<boolean>} true when the bot is out of the lava.
     **/
    const inLava = () => {
        if (bot.entity?.isInLava) return true;
        const p = bot.entity.position;
        return [0, 1].some(dy => bot.blockAt(p.offset(0, dy, 0))?.name === 'lava');
    };
    if (!inLava()) return true;
    const hot = (block) => !block || block.name === 'lava' || block.name === 'fire' || block.name === 'magma_block';
    const open = (block) => block && block.boundingBox !== 'block' && !hot(block);
    const solid = (pos) => bot.blockAt(pos)?.boundingBox === 'block';
    const landing = (tried) => {
        const here = bot.entity.position.floored();
        let best = null, best_cost = Infinity;
        for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) for (let dy = 2; dy >= -2; dy--) {
            if (dx === 0 && dz === 0) continue;
            const spot = here.offset(dx, dy, dz);
            if (tried.has(spot.toString())) continue;
            const ground = bot.blockAt(spot.offset(0, -1, 0));
            if (!ground || ground.boundingBox !== 'block' || hot(ground)) continue;
            if (!open(bot.blockAt(spot)) || !open(bot.blockAt(spot.offset(0, 1, 0)))) continue;
            // diagonal corners where both cardinal neighbors are solid walls trap the bot in the corner
            let blocked = false;
            const checkY = Math.max(here.y, spot.y);
            if (dx !== 0 && dz !== 0 && Math.abs(dx) <= 1 && Math.abs(dz) <= 1) {
                const c1 = solid(new Vec3(here.x + dx, checkY, here.z)) || solid(new Vec3(here.x + dx, checkY + 1, here.z));
                const c2 = solid(new Vec3(here.x, checkY, here.z + dz)) || solid(new Vec3(here.x, checkY + 1, here.z + dz));
                if (c1 && c2) blocked = true;
            }
            // check intermediate cells along the line for solid walls
            const steps = Math.max(Math.abs(dx), Math.abs(dz));
            for (let s = 1; s < steps && !blocked; s++) {
                const mx = here.x + Math.round(dx * s / steps);
                const mz = here.z + Math.round(dz * s / steps);
                if (solid(new Vec3(mx, checkY, mz)) || solid(new Vec3(mx, checkY + 1, mz))) blocked = true;
            }
            // up is slow in lava, so a block higher counts as two further; prefer unobstructed cardinal ledges
            const cardinalBonus = (dx === 0 || dz === 0) ? -0.4 : 0;
            const cost = Math.hypot(dx, dz) + Math.max(0, dy) * 2 + Math.max(0, -dy) * 0.5 + (blocked ? 6 : 0) + cardinalBonus;
            if (cost < best_cost) { best_cost = cost; best = spot; }
        }
        return best;
    };
    bot.pathfinder.setGoal(null);
    const began = Date.now();
    const tried = new Set();
    try {
        let spot = landing(tried);
        let checkPos = bot.entity.position.clone();
        let checkTime = began;
        while (inLava() && Date.now() - began < max_ms && !bot.interrupt_code) {
            bot.setControlState('jump', true);
            if (spot) {
                await bot.lookAt(spot.offset(0.5, 0.5, 0.5), true);
                bot.setControlState('forward', true);
                bot.setControlState('sprint', true);
            }
            await new Promise(resolve => setTimeout(resolve, 100));
            const now = Date.now();
            if (now - checkTime >= 600) {
                if (spot && bot.entity.position.xzDistanceTo(checkPos) < 0.25) {
                    tried.add(spot.toString());
                    spot = landing(tried) ?? spot;
                } else {
                    spot = landing(tried) ?? spot;
                }
                checkPos = bot.entity.position.clone();
                checkTime = now;
            }
        }
        // a step more onto the ground, so the feet are not at the lava's edge
        if (spot && !inLava()) await new Promise(resolve => setTimeout(resolve, 300));
    } finally {
        for (const c of ['forward', 'sprint', 'jump']) bot.setControlState(c, false);
    }
    return !inLava();
}

export async function moveAway(bot, distance) {
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position;
    // getting far away with enemies about is fleeing, and that is done with an eye on where they all are
    if (distance >= 10 && world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), 12)) {
        return await avoidEnemies(bot, 16, 12);
    }
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(new pf.Movements(bot));

    if (bot.modes.isOn('cheat')) {
        const move = new pf.Movements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    const from = pos.clone();
    try {
        await goToGoal(bot, inverted_goal);
    } catch (err) {
        // (y2d) a closed room or an island has no place that far: said in a line, not thrown
        if (err.name !== 'NoPath' && err.name !== 'Timeout') throw err;
        log(bot, `Could not move ${distance} blocks away: there is no way that far from here. You are ${bot.entity.position.distanceTo(from).toFixed(1)} blocks from where you were.`);
        return false;
    }
    let new_pos = bot.entity.position;
    log(bot, `Moved away from ${from.floored()} to ${new_pos.floored()}.`);
    return true;
}

export async function moveAwayFromEntity(bot, entity, distance=16, others=[]) {
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @param {Entity[]} others, more entities to end up that far from as well. None by default.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    // Measured from where the entity is to the middle of a cell, not from the cell the entity's feet are in:
    // on a dirt path, farmland or a slab the feet are in the block's own cell and the search starts one above
    // it, so an inverted GoalFollow counted the bot as already away, and it never moved.
    const goal = new pf.goals.Goal();
    const from = [entity, ...others].map(one => one.position.clone());
    const apart = (node) => Math.min(...from.map(position => Math.hypot(node.x + 0.5 - position.x, node.z + 0.5 - position.z)));
    goal.isEnd = (node) => apart(node) > distance || Math.abs(node.y - entity.position.y) > distance + 1;
    goal.heuristic = (node) => Math.max(0, distance - apart(node));
    goal.hasChanged = () => false;
    bot.pathfinder.setMovements(new pf.Movements(bot));
    await bot.pathfinder.goto(goal);
    return true;
}

// ---- shelter (from m5c) -----------------------------------------------------------------------------------------------------

const SHELTER_BLOCKS = /^(dirt|coarse_dirt|cobblestone|stone|cobbled_deepslate|deepslate|netherrack|andesite|diorite|granite|tuff|sandstone|end_stone|.*_planks)$/;

/**
 * Blocks to wall in with, softest first. A bot with a weapon will want out again to fight on, and by hand a
 * cobblestone wall takes ten seconds a block to get through, so it only uses what breaks quickly.
 */
function shelterItems(bot) {
    const hardness = (i) => bot.registry.blocksByName[i.name]?.hardness ?? 2;
    const armed = hasMeleeWeapon(bot);
    // what the bot was sent to collect (C's reserve) is used last: a life is worth ten blocks, but not when others will do
    const kept = (i) => bot.reserved_blocks?.get(i.name) > Date.now() ? 1 : 0;
    return bot.inventory.items().filter(i => SHELTER_BLOCKS.test(i.name) && (!armed || hardness(i) <= 0.6)).sort((a, b) => kept(a) - kept(b) || hardness(a) - hardness(b));
}

function solidAt(bot, pos) {
    const b = bot.blockAt(pos);
    return !!b && b.boundingBox === 'block';
}

const SIDES = [new Vec3(1, 0, 0), new Vec3(-1, 0, 0), new Vec3(0, 0, 1), new Vec3(0, 0, -1)];

/** True when the bot stands in a cell one block wide with solid blocks on every side of it and over its head. */
export function isSheltered(bot) {
    const cell = bot.entity.position.offset(0, 0.01, 0).floored();
    if (!solidAt(bot, cell.offset(0, 2, 0)) || !solidAt(bot, cell.offset(0, -1, 0))) return false;
    for (const side of SIDES) for (const dy of [0, 1]) if (!solidAt(bot, cell.plus(side).offset(0, dy, 0))) return false;
    return true;
}

/** What walling in the bot at a cell would take: the cells to fill, lower ones first, the sides enemies are on first. */
function shelterPlan(bot, cell, hostiles) {
    const threat = (side) => {
        let worst = 0;
        for (const e of hostiles) {
            const d = e.position.minus(bot.entity.position);
            const len = Math.hypot(d.x, d.z) || 1;
            const weight = (RANGED_MOBS.includes(e.name) ? 3 : 1) / Math.max(2, len);
            worst = Math.max(worst, (d.x * side.x + d.z * side.z) / len * weight);
        }
        return worst;
    };
    const sides = [...SIDES].sort((a, b) => threat(b) - threat(a));
    const cells = [];
    for (const side of sides) for (const dy of [0, 1]) {
        const p = cell.plus(side).offset(0, dy, 0);
        if (!solidAt(bot, p)) cells.push(p);
    }
    const top = cell.offset(0, 2, 0);
    if (!solidAt(bot, top)) {
        // the roof needs something beside it to be put against
        if (!SIDES.some(side => solidAt(bot, top.plus(side)))) cells.push(top.plus(sides[sides.length - 1]));
        cells.push(top);
    }
    return cells;
}

/** True when the bot stands on 2-deep soft ground it can dig down into and cap over its head with zero starting blocks. */
function canDigBunker(bot) {
    const cell = bot.entity.position.offset(0, 0.01, 0).floored();
    const feet = bot.blockAt(cell), head = bot.blockAt(cell.offset(0, 1, 0));
    if (!feet || !head || /water|lava|fire/.test(feet.name) || /water|lava/.test(head.name)) return false;
    const d1 = cell.offset(0, -1, 0), d2 = cell.offset(0, -2, 0), d3 = cell.offset(0, -3, 0);
    const b1 = bot.blockAt(d1), b2 = bot.blockAt(d2);
    if (!b1 || !b2 || b1.boundingBox !== 'block' || b2.boundingBox !== 'block') return false;
    if (!b1.diggable || !b2.diggable || bot.digTime(b1) >= 1000 || bot.digTime(b2) >= 1000) return false;
    // avoid falling blocks (sand/gravel) that would suffocate when capped or collapse walls
    if (/sand|gravel|concrete_powder/.test(b1.name) || /sand|gravel|concrete_powder/.test(b2.name)) return false;
    if (!solidAt(bot, d3)) return false;
    for (const side of SIDES) {
        if (!solidAt(bot, d1.plus(side)) || !solidAt(bot, d2.plus(side))) return false;
        if (/water|lava/.test(bot.blockAt(cell.plus(side))?.name ?? '')) return false;
    }
    return true;
}

/**
 * Walls the bot in where it stands, with blocks from its inventory: a cell one wide and two high, closed on every
 * side and on top. Where the ground is soft it first digs one block down (saving four blocks), or two blocks down
 * when unarmed with no blocks on 2-deep soft ground (using the dug dirt to cap overhead).
 * @returns {Promise<boolean>} true when the bot is closed in.
 */
export async function digIn(bot) {
    if (isSheltered(bot)) return true;
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const count = () => shelterItems(bot).reduce((sum, i) => sum + i.count, 0);
    const hostiles = hostilesNear(bot, 32);
    bot.pathfinder.setGoal(null);
    for (const c of ['forward', 'back', 'left', 'right', 'jump', 'sprint']) bot.setControlState(c, false);
    for (let i = 0; i < 10 && !bot.entity.onGround; i++) await sleep(50);
    let cell = bot.entity.position.offset(0, 0.01, 0).floored();
    const feet = bot.blockAt(cell), head = bot.blockAt(cell.offset(0, 1, 0));
    if (!feet || !head || /water|lava|fire/.test(feet.name) || /water|lava/.test(head.name)) return false;
    // one block down, when that is quick and opens nothing (skipped at critical HP under arrow fire if we have enough blocks to wall immediately)
    const under = bot.blockAt(cell.offset(0, -1, 0));
    const down = cell.offset(0, -1, 0);
    const need_no_pit = shelterPlan(bot, cell, hostiles).length;
    const skip_pit = bot.health <= 7 && archersInSight(bot, 22).length > 0 && count() >= need_no_pit;
    let pit = !skip_pit && !!under && under.boundingBox === 'block' && under.diggable && bot.digTime(under) < 1500
        && solidAt(bot, down.offset(0, -1, 0)) && SIDES.every(side => solidAt(bot, down.plus(side)))
        && !SIDES.some(side => /water|lava/.test(bot.blockAt(cell.plus(side))?.name ?? ''));
    const need = shelterPlan(bot, pit ? down : cell, hostiles).length;
    const self_bunker = count() < need && !hasMeleeWeapon(bot) && !hasBow(bot) && canDigBunker(bot);
    if (count() < need && !self_bunker) return false;
    // stand in the middle of the cell, so that the bot is in the way of no block
    bot.setControlState('sneak', true);
    try {
        for (let i = 0; i < 30 && !bot.interrupt_code; i++) {
            const p = bot.entity.position;
            if (Math.hypot(cell.x + 0.5 - p.x, cell.z + 0.5 - p.z) < 0.12) break;
            await bot.lookAt(new Vec3(cell.x + 0.5, p.y + 1.62, cell.z + 0.5), true);
            bot.setControlState('forward', true);
            await sleep(50);
        }
    } finally {
        bot.setControlState('forward', false);
        bot.setControlState('sneak', false);
    }
    if (bot.interrupt_code) return false;
    if (self_bunker) {
        const d1 = cell.offset(0, -1, 0), d2 = cell.offset(0, -2, 0);
        try {
            await bot.dig(bot.blockAt(d1), true);
            for (let i = 0; i < 20 && bot.entity.position.y > d1.y + 0.1; i++) await sleep(50);
            if (bot.entity.position.y <= d1.y + 0.1 && !bot.interrupt_code) {
                await bot.dig(bot.blockAt(d2), true);
                for (let i = 0; i < 20 && bot.entity.position.y > d2.y + 0.1; i++) await sleep(50);
                if (bot.entity.position.y <= d2.y + 0.1) cell = d2;
            }
        } catch (err) { /* fall through */ }
        // brief wait to pick up the dug dirt item at our feet
        for (let i = 0; i < 8 && !shelterItems(bot).length && !bot.interrupt_code; i++) await sleep(80);
    }
    else if (pit) {
        try { await bot.dig(bot.blockAt(down), true); } catch (err) { pit = false; }
        if (pit) {
            for (let i = 0; i < 20 && bot.entity.position.y > down.y + 0.1; i++) await sleep(50);
            if (bot.entity.position.y > down.y + 0.1) pit = false; else cell = down;
        }
    }
    for (let pass = 0; pass < 3 && !bot.interrupt_code; pass++) {
        const cells = shelterPlan(bot, cell, hostiles);
        if (!cells.length) break;
        for (const p of cells) {
            if (bot.interrupt_code) return false;
            // abort if a creeper lights its fuse right outside our half-built shelter
            const lit_creeper = world.getNearestEntityWhere(bot, e => e.name === 'creeper' && (e.metadata?.[16] ?? -1) > 0, 5.5);
            if (lit_creeper) return false;
            if (solidAt(bot, p)) continue;
            const item = shelterItems(bot)[0];
            if (!item) return false;
            // whatever stands where the block goes is knocked out of the way first
            const near = world.getNearestEntityWhere(bot, e => mc.isHostile(e) && e.name !== 'creeper', 3);
            if (near && pass > 0) { try { bot.attack(near); } catch (err) {/* gone */} await sleep(150); }
            // (y2a) with a mob standing in the cell the server refuses the block, and the placement waits five seconds
            // for it: a bot in its pit was hit all that time by the zombie it was waiting on. Hit it out, come back later
            const inside = Object.values(bot.entities).find(e => e !== bot.entity && e.isValid !== false && (e.height ?? 0) >= 0.5 && !/item|arrow|orb/.test(e.name ?? '')
                && Math.abs(e.position.x - p.x - 0.5) < 0.5 + (e.width ?? 0.6) / 2 && Math.abs(e.position.z - p.z - 0.5) < 0.5 + (e.width ?? 0.6) / 2
                && e.position.y < p.y + 1 && e.position.y + e.height > p.y);
            // (main agent) switched off: survival_hard lost 11 of 38 runs with it, 0 of 14 without (y2_survival, y2a_bisect)
            if (false) { try { bot.attack(inside); } catch (err) {/* gone */} await sleep(150); continue; }
            await plugHole(bot, p, item);
        }
    }
    return isSheltered(bot);
}

/** Closed in, the bot eats until it is whole again, for up to a number of seconds. */
async function healInShelter(bot, seconds = 25, health = 17) {
    const start = Date.now();
    while (!bot.interrupt_code && bot.health < health && Date.now() - start < seconds * 1000 && isSheltered(bot)) {
        if (bot.food < 20 && foodItem(bot)) await eatNow(bot);
        else if (bot.food < 18) break; // nothing to eat, and no health comes back on this stomach
        else await new Promise(resolve => setTimeout(resolve, 400));
    }
}

/** True when archers have the bot in sight from more sides than a shield covers. */
function inCrossfire(bot) {
    const archers = archersInSight(bot, 32);
    if (archers.length < 3) return false;
    return !shieldInOffhand(bot) || shieldFacing(bot, archers).spread > 1.2;
}

/**
 * Creeper-safe window fight (from m5b, adapted for mob_griefing: true). Walls in when surrounded by archers on
 * multiple sides with walkers approaching, opens a 1-block window to fight through, shuts the window immediately
 * when a creeper lights its fuse (cancelling the fuse and preserving the shelter) or when low on health to heal.
 */
async function doorFight(bot) {
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    if (!(await digIn(bot))) return 'left';
    bot.modes.pause('unstuck');
    const cell = bot.entity.position.offset(0, 0.01, 0).floored();
    const near = (filter, range) => Object.values(bot.entities)
        .filter(e => mc.isHostile(e) && e.isValid !== false && filter(e) && e.position.distanceTo(bot.entity.position) <= range)
        .sort((a, b) => a.position.distanceTo(bot.entity.position) - b.position.distanceTo(bot.entity.position));
    const along = (side, e) => {
        const d = e.position.minus(bot.entity.position);
        return (d.x * side.x + d.z * side.z) / (Math.hypot(d.x, d.z) || 1);
    };
    let door = null, shield_up = false, last_swing = 0;
    const lower = () => { if (shield_up) { bot.deactivateItem(); shield_up = false; } bot.shielding_creeper = false; };
    const holds = () => solidAt(bot, cell.offset(0, 2, 0)) && SIDES.every(side => solidAt(bot, cell.plus(side)) && (side === door || solidAt(bot, cell.plus(side).offset(0, 1, 0))));
    const shut = async () => {
        lower();
        if (!door) return true;
        for (const dy of [0, 1]) {
            const p = cell.plus(door).offset(0, dy, 0);
            const item = shelterItems(bot)[0];
            if (!solidAt(bot, p) && item) await plugHole(bot, p, item);
        }
        if ([0, 1].every(dy => solidAt(bot, cell.plus(door).offset(0, dy, 0)))) door = null;
        return !door;
    };
    const open = async (side) => {
        for (const dy of [1]) {
            const block = bot.blockAt(cell.plus(side).offset(0, dy, 0));
            if (block && block.boundingBox === 'block') { try { await bot.dig(block, true); } catch (err) {/* next time round */} }
        }
        door = side;
    };
    const start = Date.now();
    let quiet_since = Date.now(), last_kill = Date.now(), prev_count = near(() => true, 40).length;
    let shut_failed = 0, in_line = 0, turned = 0, turn = 0;
    try {
        while (Date.now() - start < 150000) {
            if (bot.interrupt_code) return 'interrupted';
            if (!holds() || bot.entity.position.distanceTo(new Vec3(cell.x + 0.5, cell.y, cell.z + 0.5)) > 0.9) return 'left';
            const now = Date.now();
            const everyone = near(() => true, 40);
            if (!everyone.length) return 'done';
            if (everyone.length < prev_count) {
                prev_count = everyone.length;
                last_kill = now;
                quiet_since = now;
            }
            if (now - last_kill > 35000) {
                if (bot.health < 17 && bot.food < 20 && foodItem(bot) && (await shut())) await healInShelter(bot, 12, 18);
                return 'done';
            }

            // hurt: shut the window and eat
            if (bot.health < 11 && foodItem(bot) && now - shut_failed > 1500) {
                if (await shut()) {
                    await healInShelter(bot);
                    await weaponInHand(bot);
                    continue;
                }
                shut_failed = now;
                await weaponInHand(bot);
            }

            const me = bot.entity.position;
            const level = (e) => Math.abs(e.position.y - me.y) < 3;
            const close = everyone.filter(e => level(e) && e.position.distanceTo(me) <= 5);
            if (close.length) {
                quiet_since = now;
                // prioritize creeper at the walls so we control its line-of-sight and never let it blow up the shelter
                const creeper_any = close.find(e => e.name === 'creeper');
                const focus = creeper_any ?? close[0];
                const want = [...SIDES].sort((a, b) => along(b, focus) - along(a, focus))[0];
                if (!door) { await open(want); await weaponInHand(bot); in_line = now; continue; }
                const arrow = shieldInOffhand(bot) ? nextArrow(bot) : null;
                const creeper_vis = creeper_any && clearShot(bot, aimPoint(creeper_any));
                const creeper_lit = creeper_any && (creeper_any.metadata?.[16] ?? -1) > 0;
                const target = close.find(e => Math.hypot(e.position.x - me.x, e.position.z - me.z) <= 3.3 && Math.abs(e.position.y - me.y) < 2 && clearShot(bot, aimPoint(e)));
                if (target || creeper_vis) in_line = now;
                if (creeper_lit) {
                    // shut the window immediately to break line of sight and defuse the creeper before it destroys the shelter
                    const closed = await shut();
                    if (closed) {
                        await sleep(900); // let the fuse reset behind the closed wall
                        continue;
                    }
                    // could not close: raise shield facing the creeper to absorb the blast
                    if (shieldInOffhand(bot)) {
                        bot.shielding_creeper = true;
                        await bot.lookAt(creeper_any.position.offset(0, 1.3, 0), true);
                        if (!shield_up) { bot.activateItem(true); shield_up = true; }
                    }
                }
                else if (creeper_vis && Math.hypot(creeper_any.position.x - me.x, creeper_any.position.z - me.z) <= 3.3) {
                    // strike the unlit creeper to knock it back, then immediately shut if it stays close
                    lower();
                    await bot.lookAt(creeper_any.position.offset(0, 1.3, 0), true);
                    if (now - last_swing >= swingCooldown(bot)) {
                        await weaponInHand(bot);
                        try { bot.attack(creeper_any); } catch (err) {/* gone */}
                        last_swing = bot._last_swing = Date.now();
                    }
                }
                else if (arrow && arrow.due <= 700 && clearShot(bot, headPoint(arrow.archer), true)) {
                    await bot.lookAt(headPoint(arrow.archer), true);
                    if (!shield_up) { bot.activateItem(true); shield_up = true; }
                }
                else if (target) {
                    lower();
                    await bot.lookAt(target.position.offset(0, (target.height ?? 1.8) * 0.8, 0), true);
                    if (now - last_swing >= swingCooldown(bot)) {
                        await weaponInHand(bot);
                        try { bot.attack(target); } catch (err) {/* it is gone */}
                        last_swing = bot._last_swing = Date.now();
                    }
                }
                else {
                    lower();
                    if (now - in_line > 1500 && door !== want) {
                        if (await shut()) { await open(want); await weaponInHand(bot); }
                        in_line = Date.now();
                    }
                }
                await sleep(50);
                continue;
            }

            // nobody at the walls. archers further off are shot through the window, from behind the shield
            lower();
            const shooting = everyone.filter(e => ARCHERS.includes(e.name) && level(e));
            if (hasBow(bot) && door && archersInSight(bot, 40).length) {
                const before = everyone.length;
                const outcome = await archerDuel(bot);
                if (outcome === 'interrupted') return 'interrupted';
                const after = near(() => true, 40).length;
                if (after < before) { prev_count = after; last_kill = quiet_since = Date.now(); turned = 0; continue; }
                if (outcome === 'done' || outcome === 'reposition') turned = 0; // rotate window without resetting quiet timer
                else { await sleep(200); continue; }
            }
            const expected = everyone.some(e => level(e) && e.position.distanceTo(me) <= 32);
            if (now - quiet_since > (expected ? 12000 : 3500)) {
                // heal up behind closed walls before stepping out into the open
                if (bot.health < 17 && bot.food < 20 && foodItem(bot) && (await shut())) {
                    await healInShelter(bot, 15, 18);
                }
                return 'done';
            }
            if (hasBow(bot) && shooting.length && now - turned > 2500) {
                const archer = shooting[turn++ % shooting.length];
                const side = [...SIDES].sort((a, b) => along(b, archer) - along(a, archer))[0];
                if (door !== side && (await shut())) await open(side);
                turned = Date.now();
                continue;
            }
            if (bot.health < 17 && bot.food < 20 && foodItem(bot) && !door) await eatNow(bot); else await sleep(200);
        }
        return 'done';
    } finally {
        lower();
    }
}

/** Hostile mobs the bot knows of within a distance. */
function hostilesNear(bot, distance) {
    const me = bot.entity.position;
    return Object.values(bot.entities).filter(e => mc.isHostile(e) && e.position.distanceTo(me) < distance);
}

/**
 * How good a spot is to flee to: far from every enemy when there, not past an enemy on the way, not next to lava
 * or fire, and not further than it has to be. Higher is better.
 */
function fleeScore(bot, spot, hostiles) {
    const me = bot.entity.position;
    let at_spot = 24, on_way = 8;
    const travel = spot.distanceTo(me);
    const steps = Math.max(1, Math.ceil(travel / 2));
    for (const e of hostiles) {
        // an archer hits from far off, so it counts as nearer than it is,
        const reach = RANGED_MOBS.includes(e.name) || e.name === 'creeper' ? 0.6 : 1; // and a creeper's blast reaches further than a fist
        // but an archer with no line to the spot can do nothing to whoever stands there, even behind a nearby wall
        const hidden = RANGED_MOBS.includes(e.name) && e.position.distanceTo(spot) > 1.8 && !archerSees(bot, e, spot);
        at_spot = Math.min(at_spot, hidden ? Math.max(e.position.distanceTo(spot), 12) : e.position.distanceTo(spot) * reach);
        for (let i = 1; i <= steps; i++) {
            const p = me.plus(spot.minus(me).scaled(i / steps));
            on_way = Math.min(on_way, e.position.distanceTo(p));
        }
    }
    let score = at_spot + on_way * 0.75 - travel * 0.1;
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
        for (const dy of [-1, 0]) {
            const b = bot.blockAt(spot.offset(dx, dy, dz));
            if (b && /lava|fire|magma|cactus/.test(b.name)) { score -= 1.5; break; }
        }
    }
    return score;
}

/** The best place to flee to among spots around the bot, or null when where it stands is as good as any. */
function fleeSpot(bot, hostiles, keep, avoid) {
    const me = bot.entity.position;
    let best = null, best_score = fleeScore(bot, me, hostiles) + 1.5;
    if (!safeToStand(bot, me.offset(0, 0.01, 0))) best_score = -Infinity; // in lava, fire or water: anywhere else
    const has_archer = hostiles.some(e => RANGED_MOBS.includes(e.name));
    const radii = has_archer ? [3, 5, 9, 14] : [5, 9, 14];
    for (let a = 0; a < 16; a++) {
        const angle = a * Math.PI / 8;
        for (const r of radii) {
            const x = Math.floor(me.x + Math.cos(angle) * r) + 0.5, z = Math.floor(me.z + Math.sin(angle) * r) + 0.5;
            for (const dy of [0, 1, -1, 2, -2, 3, -3]) {
                const spot = new Vec3(x, Math.floor(me.y) + dy, z);
                if (!safeToStand(bot, spot)) continue;
                if (avoid.some(bad => bad.distanceTo(spot) < 2)) break;
                let score = fleeScore(bot, spot, hostiles);
                if (keep && keep.distanceTo(spot) < 2.5) score += 2.5; // stay with a choice unless another is clearly better
                if (score > best_score) { best_score = score; best = spot; }
                break;
            }
        }
    }
    return best;
}

/**
 * (after m5c) True when running is not enough and walling in is worth the two or three seconds it takes standing
 * still: the blocks are there (or 2-deep soft ground when unarmed), nothing that walks is near enough to stop it,
 * no creeper is near enough to come and blow the half built cell up, and either the bot has nothing to fight with
 * and an archer has a line to it or enemies are all about, or it is armed and badly hurt, or two archers are on it.
 */
function shouldDigIn(bot, hostiles) {
    const armed = hasMeleeWeapon(bot);
    const has_blocks = shelterItems(bot).reduce((sum, i) => sum + i.count, 0) >= 2;
    const can_bunker = !has_blocks && !armed && !hasBow(bot) && canDigBunker(bot);
    if (!has_blocks && !can_bunker) return false;
    if (shieldInOffhand(bot) && bot.health > 10) return false;
    const me = bot.entity.position;
    if (hostiles.some(e => !RANGED_MOBS.includes(e.name) && e.position.distanceTo(me) < (e.name === 'creeper' ? 12 : 9))) return false;
    const archers = hostiles.filter(e => RANGED_MOBS.includes(e.name) && e.position.distanceTo(me) < 24);
    const seen = archers.some(e => archerSees(bot, e, me));
    // at critical HP under open arrow fire, only dig in if we can put up walls immediately without digging a pit first
    if (bot.health <= 6 && seen && !can_bunker && shelterItems(bot).reduce((sum, i) => sum + i.count, 0) < 9) return false;
    if (armed && bot.health <= 10 && hostiles.some(e => e.position.distanceTo(me) < 16)) return true;
    if (!armed && !hasBow(bot)) return seen || hostiles.filter(e => e.position.distanceTo(me) < 20).length >= 3;
    return archers.length >= 2 && seen;
}

export async function avoidEnemies(bot, distance=16, max_seconds=-1) {
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @param {number} max_seconds, give up after this many seconds, for when there is nowhere to run. Defaults to -1 for no limit.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    bot.modes.pause('self_preservation'); // prevents damage-on-low-health from interrupting the bot
    const start = Date.now();
    // running is over open ground only: digging or building a way out takes longer than the enemy needs to arrive
    const movements = new pf.Movements(bot);
    movements.canDig = false;
    movements.allow1by1towers = false;
    movements.scafoldingBlocks = [];
    let heading = null, heading_since = 0, heading_from = null, last_strike = 0, last_eat = 0, settled_since = 0;
    const avoid = []; // spots that turned out not to be reachable
    let sheltered = false, shelter_tried = 0, shield_up = false, last_dodge = 0;
    const lowerShield = () => { if (shield_up) { bot.deactivateItem(); shield_up = false; } };
    const stop = () => { bot.pathfinder.setGoal(null); heading = null; };
    try {
        let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        while (enemy) {
            const now = Date.now();
            if (bot.interrupt_code) break;
            if (max_seconds > 0 && now - start > max_seconds * 1000) {
                stop();
                lowerShield();
                if (isSheltered(bot)) { log(bot, `Walled in, safe from the ${enemy.name}.`); return true; }
                log(bot, `Could not get ${distance} away from the ${enemy.name} in ${max_seconds} seconds.`);
                return false;
            }
            const me = bot.entity.position;
            const nearest = me.distanceTo(enemy.position);
            // (from m5c) walled in, nothing reaches the bot: it stays there, eats, and waits for them to go. a creeper
            // lights its fuse only at what it can see, so a closed cell is safe from one. a cell that a blast has
            // opened is no longer a shelter, and the bot runs from it like from anywhere else
            if (isSheltered(bot)) {
                lowerShield();
                if (!sheltered) { sheltered = true; stop(); bot.modes.pause('unstuck'); log(bot, `Walled myself in against the ${enemy.name}.`); }
                if (now - last_eat > 2000 && bot.food < 20 && (bot.food <= 17 || bot.health < 20) && foodItem(bot)) {
                    await eatNow(bot);
                    last_eat = Date.now();
                }
                await new Promise(resolve => setTimeout(resolve, 250));
                enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
                continue;
            }
            sheltered = false;
            if (now - shelter_tried > 4000 && shouldDigIn(bot, hostilesNear(bot, 32))) {
                stop();
                lowerShield();
                await digIn(bot);
                shelter_tried = Date.now();
                continue;
            }
            const has_shield = shieldInOffhand(bot);
            const arrow = nextArrow(bot, 24);
            const arrow_vis = arrow && clearShot(bot, headPoint(arrow.archer), true);
            const close_walker = world.getNearestEntityWhere(bot, e => mc.isHostile(e) && !ARCHERS.includes(e.name), 3.8);
            // with a shield under arrow fire, block incoming arrows instead of taking them in the back while running
            if (has_shield && arrow_vis && !close_walker && arrow.due <= 600) {
                stop();
                await bot.lookAt(headPoint(arrow.archer), true);
                if (!shield_up) { bot.activateItem(true); shield_up = true; }
                await new Promise(resolve => setTimeout(resolve, 80));
                enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
                continue;
            }
            lowerShield();
            // without a shield under arrow fire, sidestep perpendicular to the archer right as the arrow releases
            if (!has_shield && arrow_vis && arrow.due <= 320 && now - last_dodge > 750 && bot.entity.onGround) {
                const to_a = arrow.archer.position.minus(me); to_a.y = 0;
                const len = to_a.norm();
                if (len > 2) {
                    const perp1 = new Vec3(-to_a.z / len, 0, to_a.x / len);
                    const perp2 = perp1.scaled(-1);
                    const hostiles_now = hostilesNear(bot, 20);
                    const safeDir = (dir) => {
                        for (const d of [0.8, 1.6, 2.4]) {
                            const p = me.plus(dir.scaled(d));
                            if (!safeToStand(bot, p)) return false;
                            for (const [hx, hz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
                                const b = bot.blockAt(p.offset(hx, -1, hz));
                                if (b && /lava|fire|magma|cactus/.test(b.name)) return false;
                            }
                        }
                        return true;
                    };
                    const scoreDir = (dir) => {
                        const dest = me.plus(dir.scaled(2.2));
                        let s = hostiles_now.reduce((m, e) => Math.min(m, e.position.distanceTo(dest)), 20);
                        if (heading) s += (me.distanceTo(heading) - dest.distanceTo(heading)) * 0.5;
                        return s;
                    };
                    const cands = [perp1, perp2].filter(safeDir).sort((a, b) => scoreDir(b) - scoreDir(a));
                    if (cands.length) {
                        last_dodge = now;
                        const prev_heading = heading;
                        bot.pathfinder.setGoal(null);
                        const dir = cands[0];
                        await bot.lookAt(me.plus(dir.scaled(4)).offset(0, 1.62, 0), true);
                        bot.setControlState('forward', true);
                        bot.setControlState('sprint', true);
                        await new Promise(resolve => setTimeout(resolve, 260));
                        bot.setControlState('forward', false);
                        bot.setControlState('sprint', false);
                        if (prev_heading && !bot.interrupt_code) {
                            bot.pathfinder.setMovements(movements);
                            bot.pathfinder.setGoal(new pf.goals.GoalNear(prev_heading.x, prev_heading.y, prev_heading.z, 1));
                        }
                        enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
                        continue;
                    }
                }
            }
            // eat behind cover when hurt and no mob is right next to us
            if (nearest > 9 && now - last_eat > 2500 && bot.health < 14 && bot.food < 20 && foodItem(bot) && !archerInSight(bot, 24)) {
                stop();
                await eatNow(bot);
                last_eat = Date.now();
                enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
                continue;
            }
            // one that has caught up is hit, which knocks it back, without stopping (never hit a creeper in passing)
            if (nearest < 3.2 && enemy.name !== 'creeper' && now - last_strike > 600) {
                last_strike = now;
                try { bot.attack(enemy); } catch (err) {/* gone */}
            }
            // a heading the bot makes no way toward can't be reached: leave it out for a while
            if (heading && now - heading_since > 1500) {
                if (heading_from.distanceTo(me) < 0.7) { avoid.push(heading); if (avoid.length > 12) avoid.shift(); heading = null; bot.pathfinder.setGoal(null); }
                else { heading_since = now; heading_from = me.clone(); }
            }
            const hostiles = hostilesNear(bot, 40);
            const spot = fleeSpot(bot, hostiles, heading, avoid);
            if (spot) {
                settled_since = 0;
                if (!heading || heading.distanceTo(spot) > 2.5) {
                    heading = spot; heading_since = now; heading_from = me.clone();
                    bot.pathfinder.setMovements(movements);
                    bot.pathfinder.setGoal(new pf.goals.GoalNear(spot.x, spot.y, spot.z, 1));
                }
            }
            else {
                // nowhere better than here
                if (heading) stop();
                if (!settled_since) settled_since = now;
                if (nearest > 8 && now - last_eat > 2500 && (bot.food <= 17 || (bot.health < 14 && bot.food < 20)) && foodItem(bot) && !archerInSight(bot, 24)) {
                    await eatNow(bot);
                    last_eat = Date.now();
                }
                else if (now - settled_since > 3000) {
                    // an archer that has no line to the bot is no nearer than 12 for this, as in fleeScore
                    const threat = hostiles.reduce((least, e) => {
                        const d = e.position.distanceTo(me);
                        const hidden = RANGED_MOBS.includes(e.name) && d > 1.8 && !archerSees(bot, e, me);
                        const reach = RANGED_MOBS.includes(e.name) || e.name === 'creeper' ? 0.6 : 1;
                        return Math.min(least, hidden ? Math.max(d, 12.5) : d * reach);
                    }, Infinity);
                    if (threat > 12) {
                        log(bot, nearest > 12 ? `Got ${Math.round(nearest)} away from the ${enemy.name}, and nowhere near is safer.` : `Got out of sight of the ${enemy.name}, ${Math.round(nearest)} away.`);
                        return true;
                    }
                }
            }
            await new Promise(resolve => setTimeout(resolve, arrow_vis ? 80 : 250));
            enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        }
    } finally {
        lowerShield();
        bot.setControlState('forward', false);
        bot.setControlState('sprint', false);
        bot.pathfinder.setGoal(null);
    }
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30, strict=false) {
    /**
     * Stay in the current position until interrupted. The bot does not wander, but it still saves itself, defends
     * itself and flees, any of which ends the stay, and it picks up items dropped near it and comes back to its
     * place. With strict, every mode is paused and nothing moves it.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @param {boolean} strict, whether to pause every mode: no defending, no fleeing, no picking up. Defaults to false.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     * await skills.stay(bot, 60, true);
     **/
    // what would walk the bot off for no pressing reason is paused either way
    const paused = ['unstuck', 'hunting', 'torch_placing', 'item_collecting', 'elbow_room'];
    if (strict) paused.push('self_preservation', 'cowardice', 'self_defense', 'aggression');
    for (const mode of paused) bot.modes.pause(mode);
    // item_collecting only runs for an idle bot, so a staying one picks up here, if that mode is switched on
    const picks_up = !strict && bot.modes.isOn('item_collecting');
    const home = bot.entity.position.clone();
    let item_seen_at = -1;
    let picked_up = false;
    let start = Date.now();
    let floating = false;
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        if (picks_up) {
            const item = bot.nearestEntity(entity => entity.name === 'item' && entity.position.distanceTo(bot.entity.position) < 8);
            if (!item || bot.inventory.emptySlotCount() <= 1) {
                item_seen_at = -1;
            } else if (item_seen_at === -1) {
                item_seen_at = Date.now();
            } else if (Date.now() - item_seen_at > 1000) {
                // a second after it landed, so that whoever dropped it has stepped back
                item_seen_at = -1;
const carried = () => bot.inventory.items().reduce((sum, stack) => sum + stack.count, 0);
                const before = carried();
                await pickupNearbyItems(bot);
                if (carried() > before) picked_up = true;
                if (!bot.interrupt_code && bot.entity.position.distanceTo(home) > 1.5)
                    await goToPosition(bot, home.x, home.y, home.z, 1);
            }
        }
        // staying under water would drown the bot, so float even though self preservation is paused
        const head_in_water = isWaterBlock(bot.blockAt(bot.entity.position.offset(0, 1.62, 0)));
        if (head_in_water !== floating) {
            floating = head_in_water;
            bot.setControlState('jump', floating);
        }
        await new Promise(resolve => setTimeout(resolve, floating ? 100 : 500));
    }
    if (floating) bot.setControlState('jump', false);
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds${picked_up ? ', and picked up what was dropped nearby' : ''}.`);
    return true;
}

export async function useDoor(bot, door_pos=null) {
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!door_pos) {
        for (let door_type of ['oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door',
                               'mangrove_door', 'cherry_door', 'bamboo_door', 'crimson_door', 'warped_door']) {
            door_pos = world.getNearestBlock(bot, door_type, 16).position;
            if (door_pos) break;
        }
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, `Could not find a door to use.`);
        return false;
    }

    bot.pathfinder.setGoal(new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    while (bot.pathfinder.isMoving()) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    
    let door_block = bot.blockAt(door_pos);
    await bot.lookAt(door_pos);
    if (!door_block._properties.open)
        await bot.activateBlock(door_block);
    
    bot.setControlState("forward", true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    bot.setControlState("forward", false);
    await bot.activateBlock(door_block);

    log(bot, `Used door at ${door_pos}.`);
    return true;
}

export async function goToBed(bot, bed_block=null) {
    /**
     * Sleep in the nearest bed.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Block} bed_block, the bed to sleep in. Defaults to the nearest one.
     * @returns {Promise<boolean>} true if the bed was found, false otherwise.
     * @example
     * await skills.goToBed(bot);
     **/
    const beds = bed_block ? [bed_block.position] : bot.findBlocks({
        matching: (block) => {
            return block.name.includes('bed');
        },
        maxDistance: 32,
        count: 1
    });
    if (beds.length === 0) {
        log(bot, `Could not find a bed to sleep in.`);
        return false;
    }
    let loc = beds[0];
    await goToPosition(bot, loc.x, loc.y, loc.z);
    const bed = bot.blockAt(loc);
    try {
        await bot.sleep(bed);
    } catch (err) {
        // (y1d) said in a line, not thrown with a stack trace: not night, monsters near, somebody in it, too far
        log(bot, `Could not sleep in the bed at ${loc}: ${String(err.message ?? err).replace(/^Error: /, '')}.`);
        return false;
    }
    log(bot, `You are in bed.`);
    bot.modes.pause('unstuck');
    while (bot.isSleeping) {
        // told to stop: get up. A sleeper that waited for morning was killed for not stopping
        if (bot.interrupt_code) {
            try { await bot.wake(); } catch (err) { /* already up */ }
            break;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `You have woken up.`);
    return true;
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if the ground was tilled, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.x, "wheat");
     **/
    let pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    log(bot, `Planting ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        let to_remove = ['_seed', '_seeds'];
        for (let remove of to_remove) {
            if (seedType.endsWith(remove)) {
                seedType = seedType.replace(remove, '');
            }
        }
        placeBlock(bot, 'farmland', x, y, z);
        placeBlock(bot, seedType, x, y+1, z);
        return true;
    }

    if (block.name !== 'grass_block' && block.name !== 'dirt' && block.name !== 'farmland') {
        log(bot, `Cannot till ${block.name}, must be grass_block or dirt.`);
        return false;
    }
    let above = bot.blockAt(new Vec3(x, y+1, z));
    if (above.name !== 'air') {
        if (block.name === 'farmland') {
            log(bot, `Land is already farmed with ${above.name}.`);
            return true;
        }
        let broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            log(bot, `Cannot cannot break above block to till.`);
            return false;
        }
    }
    // if distance is too far, move to the block
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    if (block.name !== 'farmland') {
        let hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        let to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            log(bot, `Cannot till, no hoes.`);
            return false;
        }
        await bot.activateBlock(block);
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    
    if (seedType) {
        if (seedType.endsWith('seed') && !seedType.endsWith('seeds'))
            seedType += 's'; // fixes common mistake
        let equipped_seeds = await equip(bot, seedType);
        if (!equipped_seeds) {
            log(bot, `No ${seedType} to plant.`);
            return false;
        }

        await bot.activateBlock(block);
        log(bot, `Planted ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

export async function activateNearestBlock(bot, type) {
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = world.getNearestBlock(bot, type, 16);
    if (!block) {
        log(bot, `Could not find any ${type} to activate.`);
        return false;
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = bot.entities[id];
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === 1) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            log(bot, "No villagers found nearby.");
            return null;
        }
        log(bot, villager_list);
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        log(bot, 'Entity is not a villager');
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === 1) {
        log(bot, 'This is either a baby villager or a villager with no job - neither can trade');
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            bot.modes.pause('unstuck');
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            log(bot, 'Failed to reach villager - pathfinding error or villager moved');
            console.log(err);
            return null;
        } finally {
            bot.modes.unpause('unstuck');
        }
    }
    
    return entity;
}

/**
 * Show available trades for a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to show trades for
 * @returns {Promise<boolean>} true if trades were shown successfully, false otherwise
 * @example
 * await skills.showVillagerTrades(bot, "123");
 */
export async function showVillagerTrades(bot, id) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await openMerchant(bot, villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        villager.close();
        return true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return false;
    }
}

/**
 * Trade with a specified villager
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager to trade with
 * @param {number} index - the index (1-based) of the trade to execute
 * @param {number} count - how many times to execute the trade (optional)
 * @returns {Promise<boolean>} true if trade was successful, false otherwise
 * @example
 * await skills.tradeWithVillager(bot, "123", "1", "2");
 */
export async function tradeWithVillager(bot, id, index, count) {
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await openMerchant(bot, villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            log(bot, `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
            villager.close();
            return false;
        }
        
        if (trade.disabled) {
            log(bot, `Trade ${index} is currently disabled`);
            villager.close();
            return false;
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            log(bot, `Trade ${index} has been used to its maximum limit`);
            villager.close();
            return false;
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            log(bot, `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
            villager.close();
            return false;
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            log(bot, `Successfully traded ${actualCount} time(s)`);
            villager.close();
            return true;
        } catch (tradeErr) {
            log(bot, 'An error occurred while trying to execute the trade');
            console.log('Trade execution error:', tradeErr.message);
            villager.close();
            return false;
        }
    } catch (err) {
        log(bot, 'Failed to open villager trading interface');
        console.log('Villager interface error:', err.message);
        return false;
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return bot.registry.enchantments[id].displayName + ' ' + lvl;
            }).join(' ')}`;
        }
    }
    return text;
}

export async function digDown(bot, distance = 10) {
    /**
     * Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {int} distance, distance to dig down.
     * @returns {Promise<boolean>} true if successfully dug all the way down.
     * @example
     * await skills.digDown(bot, 10);
     **/

    let start_block_pos = bot.blockAt(bot.entity.position).position;
    const inWater = () => [0, 1].some(dy => bot.blockAt(bot.entity.position.offset(0, dy, 0))?.name === 'water');
    if (inWater()) {
        log(bot, `Cannot dig down while standing in water, the shaft would flood. Move to dry ground first.`);
        return false;
    }
    for (let i = 1; i <= distance; i++) {
        // water from above or the side follows the bot down
        if (inWater()) {
            log(bot, `Dug down ${i-1} blocks, then water flowed into the shaft. Swimming back up.`);
            await swimToSurface(bot);
            return false;
        }
        const targetBlock = bot.blockAt(start_block_pos.offset(0, -i, 0));
        let belowBlock = bot.blockAt(start_block_pos.offset(0, -i-1, 0));

        if (!targetBlock || !belowBlock) {
            log(bot, `Dug down ${i-1} blocks, but reached the end of the world.`);
            return true;
        }

        // Check for lava, water
        if (targetBlock.name === 'lava' || targetBlock.name === 'water' || 
            belowBlock.name === 'lava' || belowBlock.name === 'water') {
            log(bot, `Dug down ${i-1} blocks, but reached ${belowBlock ? belowBlock.name : '(lava/water)'}`)
            return false;
        }

        const MAX_FALL_BLOCKS = 2;
        let num_fall_blocks = 0;
        for (let j = 0; j <= MAX_FALL_BLOCKS; j++) {
            if (!belowBlock || (belowBlock.name !== 'air' && belowBlock.name !== 'cave_air')) {
                break;
            }
            num_fall_blocks++;
            belowBlock = bot.blockAt(belowBlock.position.offset(0, -1, 0));
        }
        if (num_fall_blocks > MAX_FALL_BLOCKS) {
            log(bot, `Dug down ${i-1} blocks, but reached a drop below the next block.`);
            return false;
        }

        if (targetBlock.name === 'air' || targetBlock.name === 'cave_air') {
            log(bot, 'Skipping air block');
            console.log(targetBlock.position);
            continue;
        }

        let dug = await breakBlockAt(bot, targetBlock.position.x, targetBlock.position.y, targetBlock.position.z);
        if (!dug) {
            log(bot, 'Failed to dig block at position:' + targetBlock.position);
            return false;
        }
    }
    log(bot, `Dug down ${distance} blocks.`);
    return true;
}

export async function goToSurface(bot) {
    /**
     * Navigate to the surface, the nearest open ground under the sky around the bot's position. Also gets the bot out of a shaft it dug.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the surface was reached, false otherwise.
     **/
    // the surface is where the ground is in the columns around the bot, not just its own,
    // so the bottom of a shaft that is open to the sky does not count
    const pos = bot.entity.position.floored();
    const radius = 4;
    const isSolid = (block) => block && block.boundingBox === 'block' && !block.name.includes('leaves');
    const standingSpots = [];
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dz = -radius; dz <= radius; dz++) {
            for (let y = 319; y > -64; y--) {
                if (!isSolid(bot.blockAt(new Vec3(pos.x + dx, y, pos.z + dz)))) continue;
                const feet = bot.blockAt(new Vec3(pos.x + dx, y + 1, pos.z + dz));
                const head = bot.blockAt(new Vec3(pos.x + dx, y + 2, pos.z + dz));
                // leaves are not ground, but they are in the way
                const isFree = (block) => block && block.boundingBox !== 'block' && block.name !== 'water' && block.name !== 'lava';
                if (isFree(feet) && isFree(head)) standingSpots.push(new Vec3(pos.x + dx, y + 1, pos.z + dz));
                break;
            }
        }
    }
    if (standingSpots.length === 0) {
        log(bot, 'Could not find the surface near here.');
        return false;
    }
    const heights = standingSpots.map(spot => spot.y).sort((a, b) => a - b);
    const surface_y = heights[Math.floor(heights.length / 2)];
    const spot = standingSpots
        .filter(spot => Math.abs(spot.y - surface_y) <= 2)
        .sort((a, b) => a.distanceTo(pos) - b.distanceTo(pos))[0];
    if (spot.distanceTo(pos) < 1) {
        log(bot, `Already on the surface at y=${pos.y}.`);
        return true;
    }
    const success = await goToPosition(bot, spot.x, spot.y, spot.z, 0);
    log(bot, success ? `Reached the surface at y=${spot.y}.` : `Could not reach the surface at ${spot}.`);
    return success;
}

// (y1b) what the animals themselves tell: a young one, and a sheep without its wool (bit 16 of its wool field).
// Where a field is in the metadata differs between versions of the game (wool is 17 up to 1.21, 18 in 26.1), so
// it is looked up by name
const MILKED = ['cow', 'mooshroom', 'goat'];
// (y2b) what is sown on farmland and the plant that then stands there, and what a hoe turns to farmland
const SOWN = { wheat_seeds: 'wheat', carrot: 'carrots', potato: 'potatoes', beetroot_seeds: 'beetroots', melon_seeds: 'melon_stem', pumpkin_seeds: 'pumpkin_stem', torchflower_seeds: 'torchflower_crop', pitcher_pod: 'pitcher_crop' };
const TILLED = ['dirt', 'grass_block', 'dirt_path'];
const farmUse = (toolName, blockName) => (!!SOWN[toolName] && blockName === 'farmland') || (toolName.endsWith('_hoe') && TILLED.includes(blockName));
function metaField(bot, entity, key, fallback) {
    const index = bot.registry.entitiesByName[entity.name]?.metadataKeys?.indexOf(key) ?? -1;
    return entity.metadata?.[index >= 0 ? index : fallback];
}

export async function useToolOn(bot, toolName, targetName, found=null) {
    /**
     * Equip a tool and use it on the nearest target.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @param {{block: Block} | {entity: Entity}} found - the one block or entity to use it on. Defaults to the nearest of targetName.
     * @returns {Promise<boolean>} true if action succeeded
     */
    if (found?.block) return await useToolOnBlock(bot, toolName, found.block);
    if (found?.entity) targetName = found.entity.name ?? found.entity.username ?? 'entity';
    if (!bot.inventory.slots.find(slot => slot && slot.name === toolName) && !bot.game.gameMode === 'creative') {
        log(bot, `You do not have any ${toolName} to use.`);
        return false;
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (found?.entity || world.isEntityType(targetName)) {
        // (y1b) of a type, the nearest one the tool does something to: shears to a grown sheep with its wool on,
        // a bucket to a grown cow. It used to be the nearest whatever it was, and a shorn sheep beside the bot
        // was shorn again and again
        const isShorn = (e) => (Number(metaField(bot, e, 'wool', 17) ?? 0) & 0x10) !== 0;
        const fits = (e) => {
            if (e.name !== targetName) return false;
            if (toolName === 'shears' && e.name === 'sheep') return !(metaField(bot, e, 'baby', 16) === true) && !isShorn(e);
            if (toolName === 'bucket' && MILKED.includes(e.name)) return !(metaField(bot, e, 'baby', 16) === true);
            return true;
        };
        // (y2b) an item that is given to an animal (wheat to a cow) goes to one that has not just had it: two fed
        // cows make a calf, and the nearest cow is the one fed a moment ago
        const given = !['shears', 'bucket', 'hand'].includes(toolName);
        const fed = bot._fed ?? (bot._fed = new Map());
        const justFed = (e) => Date.now() - (fed.get(e.id) ?? 0) < 45000;
        const entity = found?.entity ?? (given ? world.getNearestEntityWhere(bot, e => fits(e) && !justFed(e), 64) : null) ?? world.getNearestEntityWhere(bot, fits, 64);
        if (!entity) {
            const any = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
            log(bot, any ? `Could not find any ${targetName} that ${toolName} can be used on: ${toolName === 'shears' ? 'every one near is shorn or a lamb' : 'every one near is too young'}.` : `Could not find any ${targetName}.`);
            return false;
        }
        const reach = () => bot.entity.position.distanceTo(entity.position);
        const count = (name) => bot.inventory.items().filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0);
        const milk_before = count('milk_bucket');
        const tool_before = count(toolName);
        // an animal wanders: it is walked to where it is now, up to three times, until it is within reach
        for (let tries = 0; tries < 3 && !bot.interrupt_code && entityAlive(bot, entity) && (tries === 0 || reach() > 3); tries++)
            await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z);
        if (bot.interrupt_code) return false;
        if (!entityAlive(bot, entity) || reach() > 4) {
            log(bot, `Could not get within reach of the ${targetName}.`);
            return false;
        }
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.lookAt(entity.position.offset(0, (entity.height ?? 1) * 0.6, 0), true);
        await bot.useOn(entity);
        if (toolName === 'shears' && entity.name === 'sheep') {
            // shorn or not is told by the sheep, and the wool lies on the ground until it is picked up
            for (let i = 0; i < 10 && !isShorn(entity) && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 50));
            if (!isShorn(entity)) {
                log(bot, `Used ${toolName} on ${targetName}, but it was not shorn.`);
                return false;
            }
            await new Promise(resolve => setTimeout(resolve, 250));
            await pickupNearbyItems(bot);
        }
        else if (toolName === 'bucket' && MILKED.includes(entity.name)) {
            for (let i = 0; i < 10 && count('milk_bucket') <= milk_before && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 50));
            if (count('milk_bucket') <= milk_before) {
                log(bot, `Used ${toolName} on ${targetName}, but got no milk.`);
                return false;
            }
        }
        else if (given) {
            for (let i = 0; i < 8 && count(toolName) >= tool_before && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 50));
            fed.set(entity.id, Date.now());
            if (count(toolName) < tool_before) {
                log(bot, `Used ${toolName} on ${targetName}: it took it.`);
                return true;
            }
        }
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, 1);
            if (blocks.length === 0) {
                log(bot, `Could not find any source ${targetName}.`);
                return false;
            }
            block = blocks[0];
        }
        else if (farmUse(toolName, targetName)) {
            // (y2b) seeds go on the nearest farmland with nothing on it, a hoe to the nearest ground with nothing on
            // it: the nearest of the type whatever stood on it was, after the first seed, the block just sown
            const bare = (b) => b.name === targetName && (!b.position || bot.blockAt(b.position.offset(0, 1, 0))?.name === 'air');
            block = world.getNearestBlocksWhere(bot, bare, 64, 1)[0];
            if (!block && world.getNearestBlock(bot, targetName, 64)) {
                log(bot, `Could not find any ${targetName} with nothing on it to use ${toolName} on.`);
                return false;
            }
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

// ---- (x1b) filling a bucket ----
// The server decides what a bucket fills from by a ray from the eyes: the first thing it meets within reach, a
// block's outline or a SOURCE of liquid. Running water it passes through. So the bot has to stand still, with a
// clear line from its eyes to the source, and look along it at the moment it uses the bucket. It used to walk to
// within two blocks by any way, which in a channel is into the current: the water carried it on while it equipped
// the bucket, the look it had taken no longer pointed at the source, and "Used bucket on water" was reported with
// the bucket empty. Beside a rim one block high the line to the middle of the water grazed the rim's top.

/** Whether a ray from the eyes to a point is clear of every block but liquid, up to the cell of the source itself. */
function clearLineTo(bot, eye, aim, source_pos) {
    const steps = Math.ceil(eye.distanceTo(aim) / 0.08);
    for (let i = 1; i < steps; i++) {
        const p = eye.plus(aim.minus(eye).scaled(i / steps)).floored();
        if (p.equals(source_pos)) return true;
        const block = bot.blockAt(p, false);
        // anything with an outline stops the ray, a flower as well as a wall. Liquid does not, source or running
        if (block && block.name !== 'air' && block.name !== 'cave_air' && block.name !== 'water' && block.name !== 'lava' && block.name !== 'bubble_column') return false;
    }
    return true;
}

/** Where on a source to look, best first: the middle of its surface, its middle, and points toward its edges. */
function sourceAims(source_pos) {
    const aims = [[0.5, 0.8, 0.5], [0.5, 0.5, 0.5], [0.25, 0.8, 0.25], [0.75, 0.8, 0.25], [0.25, 0.8, 0.75], [0.75, 0.8, 0.75], [0.5, 0.2, 0.5]];
    return aims.map(([x, y, z]) => source_pos.offset(x, y, z));
}

const BUCKET_REACH = 4.3; // a hair inside the 4.5 the server allows

/** The points of a source that eyes at this place can look at with nothing in the way, best first. */
function aimsFrom(bot, eye, source_pos) {
    return sourceAims(source_pos).filter(aim => eye.distanceTo(aim) <= BUCKET_REACH && clearLineTo(bot, eye, aim, source_pos));
}

/** The best of them, or null. */
function aimFrom(bot, eye, source_pos) {
    return aimsFrom(bot, eye, source_pos)[0] ?? null;
}

/**
 * The places to stand to fill a bucket from a source, best first: on solid ground, away from what hurts, with a
 * clear line from the eyes to the source within reach. A place the source is seen well from comes before one it
 * is only just seen from (the bot does not stop on the middle of its block, and a line that grazes a rim is lost
 * a quarter of a block to the side). Then the nearer. Beside lava comes later, and so does a floor with shallow
 * running water on it, where the bot is pushed along: that is for when the water has covered every dry place.
 */
function bucketVantages(bot, source_pos) {
    const HURTS = ['fire', 'soul_fire', 'lava', 'water', 'bubble_column', 'sweet_berry_bush', 'wither_rose', 'powder_snow', 'cobweb', 'cactus'];
    const BAD_FLOOR = ['magma_block', 'cactus', 'campfire', 'soul_campfire'];
    const open = (block) => block && block.boundingBox === 'empty' && !HURTS.includes(block.name) && block._properties?.waterlogged !== true;
    // water that runs over a floor: not a source, and not falling (level 8 and over)
    const shallow = (block) => block && block.name === 'water' && block.metadata > 0 && block.metadata < 8;
    const found = [];
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -3; dy <= 4; dy++) {
        const feet = source_pos.offset(dx, dy, dz);
        if (feet.equals(source_pos)) continue;
        const floor = bot.blockAt(feet.offset(0, -1, 0), false);
        if (!floor || floor.boundingBox !== 'block' || BAD_FLOOR.includes(floor.name)) continue;
        // a whole block to stand on: a fence, a wall or an open box like a composter is no place for this
        if (!floor.shapes?.length || floor.shapes.some(s => s[4] > 1) || !floor.shapes.some(s => s[0] <= 0.01 && s[2] <= 0.01 && s[3] >= 0.99 && s[5] >= 0.99 && s[4] >= 0.99)) continue;
        const at_feet = bot.blockAt(feet, false);
        const wet = shallow(at_feet);
        if ((!open(at_feet) && !wet) || !open(bot.blockAt(feet.offset(0, 1, 0), false))) continue;
        const eye = feet.offset(0.5, 1.62, 0.5);
        const seen = aimsFrom(bot, eye, source_pos).length;
        if (seen === 0) continue;
        const by_lava = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([x, z]) => [0, -1].some(y => bot.blockAt(feet.offset(x, y, z), false)?.name === 'lava'));
        const cost = (7 - seen) * 1.5 + feet.offset(0.5, 0, 0.5).distanceTo(bot.entity.position) * 0.5 + (by_lava ? 4 : 0) + (wet ? 6 : 0);
        found.push({ feet, cost });
    }
    return found.sort((a, b) => a.cost - b.cost).map(f => f.feet);
}

/**
 * Fills a bucket from a source of water or lava: stands where the source can be seen, looks at it, uses the
 * bucket, and sees whether it came away full. Tries up to three places.
 * @returns {Promise<boolean | null>} true when the bucket is full, false when it is not, null when no place to
 *   stand was found at all and the plain way should be tried.
 */
async function fillBucketFrom(bot, source) {
    const liquid = source.name;
    const full_name = `${liquid}_bucket`;
    const full = () => bot.inventory.items().filter(item => item.name === full_name).reduce((sum, item) => sum + item.count, 0);
    const before = full();
    const eyes = () => bot.entity.position.offset(0, 1.62, 0);
    const useIt = async (aim) => {
        if (!await equip(bot, 'bucket')) return false;
        await bot.lookAt(aim, true);
        await bot.waitForTicks(2); // the look has reached the server before the bucket is used
        // carried off or pushed since: the line has to hold now, not when it was chosen
        const now_aim = aimFrom(bot, eyes(), source.position);
        if (!now_aim) return false;
        if (!now_aim.equals(aim)) { await bot.lookAt(now_aim, true); await bot.waitForTicks(1); }
        bot.activateItem();
        for (let i = 0; i < 12 && full() <= before && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 100));
        bot.deactivateItem();
        return full() > before;
    };
    // from where it stands, if the line is clear and it is not being carried along
    const standing_dry = !bot.entity.isInWater && !bot.entity.isInLava && bot.entity.onGround;
    const here = standing_dry ? aimFrom(bot, eyes(), source.position) : null;
    if (here && await useIt(here)) { log(bot, `Filled a bucket with ${liquid}.`); return true; }

    const places = bucketVantages(bot, source.position);
    if (places.length === 0) return null;
    for (const feet of places.slice(0, 3)) {
        if (bot.interrupt_code) return false;
        await goToPosition(bot, feet.x + 0.5, feet.y, feet.z + 0.5, 0.3);
        if (bot.interrupt_code) return false;
        const aim = aimFrom(bot, eyes(), source.position);
        if (aim && await useIt(aim)) { log(bot, `Filled a bucket with ${liquid}.`); return true; }
        // the source may be gone: somebody else took it, or it was never one
        const still = bot.blockAt(source.position);
        if (!still || still.name !== liquid || still.metadata !== 0) break;
    }
    log(bot, `The bucket came away empty from the ${liquid} at ${source.position.x}, ${source.position.y}, ${source.position.z}.`);
    return false;
}

 export async function useToolOnBlock(bot, toolName, block) {
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    // (x1b) an empty bucket on a source of liquid: see fillBucketFrom
    const filling = toolName === 'bucket' && (block.name === 'water' || block.name === 'lava');
    if (filling) {
        if (!bot.inventory.items().some(item => item.name === 'bucket')) {
            log(bot, 'You do not have an empty bucket.');
            return false;
        }
        const filled = await fillBucketFrom(bot, block);
        if (filled !== null) return filled;
        // nowhere to stand with a clear line was found (a source at the bottom of a deep shaft): the plain way, below
    }
    const full_name = `${block.name}_bucket`;
    const full_before = filling ? bot.inventory.items().filter(item => item.name === full_name).length : 0;

    const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
    // (y2b) ground within reach is tilled and sown from where the bot stands, as a player does a row
    const farm = farmUse(toolName, block.name);
    if (!(farm && bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 1, 0.5)) <= 4))
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance);
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));

    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        return blockInView && 
            !blockInView.position.equals(block.position) && 
            blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            log(bot, `Block ${blockInView.name} is in the way, not using ${toolName}.`);
            return false;
        }
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        log(bot, `Could not equip ${toolName}.`);
        return false;
    }
    if (toolName.includes('bucket')) {
        await bot.activateItem();
    }
    else {
        await bot.activateBlock(block);
    }
    if (filling) {
        // (x1b) it is only filled if a full one is in the inventory after
        for (let i = 0; i < 12 && bot.inventory.items().filter(item => item.name === full_name).length <= full_before; i++) await new Promise(resolve => setTimeout(resolve, 100));
        if (bot.inventory.items().filter(item => item.name === full_name).length <= full_before) {
            log(bot, `Used ${toolName} on ${block.name}, but the bucket came away empty.`);
            return false;
        }
    }
    if (farm) {
        // (y2b) tilled or sown is told by the block, not by having clicked
        const done = () => SOWN[toolName] ? bot.blockAt(block.position.offset(0, 1, 0))?.name === SOWN[toolName] : bot.blockAt(block.position)?.name === 'farmland';
        for (let i = 0; i < 10 && !done() && !bot.interrupt_code; i++) await new Promise(resolve => setTimeout(resolve, 50));
        if (!done()) {
            log(bot, `Used ${toolName} on ${block.name} at ${block.position}, but ${SOWN[toolName] ? 'nothing was sown' : 'it was not tilled'}.`);
            return false;
        }
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }

// ---- doors (the door_closing mode) ----
// What the bot can shut by hand: a door, a fence gate or a trapdoor. Not the iron ones, which a hand does not move.
export const closable = (block) => (block.name.endsWith('door') && !block.name.startsWith('iron_')) || block.name.endsWith('fence_gate');
export const isTrapdoor = (block) => block.name.endsWith('trapdoor');

/**
 * Notes every door the bot opens or shuts, whoever does it (the pathfinder, a skill): where it is and whether it
 * stood open before, in bot.doors_used. The first note of a door is kept, so "as it was" is as it was before the
 * bot touched it. False for a bot that can not use blocks at all.
 */
export function watchDoors(bot) {
    if (bot.doors_used) return true;
    if (typeof bot.activateBlock !== 'function') return false;
    bot.doors_used = new Map();
    bot._activateBlock = bot.activateBlock.bind(bot);
    bot.activateBlock = (block, ...rest) => {
        try {
            if (block?.position && closable(block)) {
                const properties = block.getProperties();
                const position = properties.half === 'upper' ? block.position.offset(0, -1, 0) : block.position.clone();
                const key = position.toString();
                if (typeof properties.open === 'boolean' && !bot.doors_used.has(key))
                    bot.doors_used.set(key, { position, open: properties.open, at: Date.now(), entered: false, sent: 0, tries: 0,
                        // where the bot stood, from the door (its middle, for a trapdoor it climbs through)
                        from: { x: bot.entity.position.x - position.x - 0.5, y: bot.entity.position.y + 0.9 - position.y - 0.5, z: bot.entity.position.z - position.z - 0.5 } });
            }
        } catch { /* a block with no properties is no door */ }
        return bot._activateBlock(block, ...rest);
    };
    return true;
}

/**
 * Whether a door leaves its doorway open. The door's own `open` says only which way it is swung: a door hung
 * sideways in its frame is "open" when it bars the way. So where the frame shows (solid blocks on two opposite
 * sides of the door and not on the other two) the door is open when its panel does not lie across between them.
 * With no such frame, the door's own word is taken.
 */
export function standsOpen(bot, block) {
    const { facing, open } = block.getProperties();
    const solid = (dx, dz) => {
        const b = bot.blockAt(block.position.offset(dx, 0, dz));
        return !!b && b.boundingBox === 'block' && !closable(b);
    };
    const frame_x = solid(1, 0) && solid(-1, 0), frame_z = solid(0, 1) && solid(0, -1);
    if (frame_x === frame_z) return open === true;
    // shut, a door's panel runs across the way it faces: north and south along x, east and west along z
    const along_x = (facing === 'north' || facing === 'south') !== (open === true);
    return frame_x ? !along_x : along_x;
}

export async function buildSchematic(bot, prompt='a detailed cozy timber house', schematicFile=null) {
    /**
     * Design and construct any house, farm (crop, greenhouse, sugarcane, bamboo, animal barn, mob farm), or custom structure (watchtower, bridge, windmill, castle, fountain) from a description or existing schematic file.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} prompt, description of the house, farm, or structure to design from imagination.
     * @param {string} schematicFile, optional path to an existing schematic file (.json, .schem, .litematic, .mcfunction) to build.
     * @returns {Promise<boolean>} true if the schematic was built, false otherwise.
     * @example
     * await skills.buildSchematic(bot, "irrigated wheat farm with lantern posts and chest");
     **/
    const [{ designHouseSchematic, loadSchematicFromFile }, { constructSchematicInWorld, chooseSiteOrientation }] = await Promise.all([
        import('../building/schematic_designer.js'),
        import('../building/schematic_builder.js'),
    ]);

    let schematic;
    if (schematicFile) {
        schematic = await loadSchematicFromFile(schematicFile, bot.version || '1.21.11');
    } else {
        const preferredEntrance = chooseSiteOrientation(bot);
        const designed = await designHouseSchematic(prompt, {
            version: bot.version || '1.21.11',
            biome: world.getBiomeName(bot),
            gamemode: bot.game?.gameMode,
            preferredEntrance,
            forceEntrance: preferredEntrance,
        });
        if (designed.usedFallback) {
            log(bot, 'Design failed. Review the saved fallback in Schematics before building.');
            return false;
        }
        schematic = designed.schematic;
        log(bot, `Saved schematic "${schematic.meta.title}" to ${designed.filePath}`);
    }

    const res = await constructSchematicInWorld(bot, schematic);
    return !!res?.built;
}
