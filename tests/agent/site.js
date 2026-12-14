// Connects a plain bot, without a model, to a running Minecraft world so skills can be called and checked directly.
// The world needs cheats enabled, since tests set up and clean up with commands.
// Everything is built on a temporary platform high in the air, so the terrain and existing builds are never touched.

import { Vec3 } from 'vec3';
import settings from '../../settings.js';
import { setSettings } from '../../src/agent/settings.js';
import { initBot } from '../../src/utils/mcdata.js';
import { watchAggro } from '../../src/agent/library/mobs.js';
import { installReflexes } from '../../src/agent/reflexes.js';

export const SITE_SIZE = 15;
export const SITE_HEIGHT = 8;
const DEFAULT_SITE_Y = 200;
const FLOOR = 'smooth_stone';

export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits until check() is truthy, or throws after the timeout. */
export async function waitFor(check, timeout = 3000, description = 'condition') {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const result = check();
        if (result) return result;
        await sleep(50);
    }
    throw new Error(`Timed out waiting for ${description}`);
}

/**
 * Joins the world and returns a bot set up the way skills expect, with modes that can be switched by tests.
 * @param {object} options - host, port and name override settings.js.
 */
export async function connect(options = {}) {
    const host = options.host ?? settings.host;
    const port = options.port ?? settings.port;
    setSettings({ ...settings, host, port });
    const bot = initBot(options.name ?? 'skill_tester');
    watchAggro(bot);
    installReflexes(bot);
    bot.output = '';
    bot.interrupt_code = false;
    const modes = { cheat: false };
    bot.modes = {
        isOn: (name) => !!modes[name],
        setOn: (name, on) => { modes[name] = on; },
        pause: () => {},
        unpause: () => {},
    };

    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Could not join ${host}:${port} within 30 seconds. Is the world open to LAN on that port?`)), 30000);
        bot.once('spawn', () => { clearTimeout(timeout); resolve(); });
        bot.once('kicked', (reason) => reject(new Error(`Kicked while joining: ${JSON.stringify(reason)}`)));
        bot.once('error', reject);
    });
    await sleep(1000);

    bot.chat('/gamemode creative');
    await waitFor(() => bot.game.gameMode === 'creative', 3000).catch(() => {
        throw new Error('Could not switch to creative mode. The world needs cheats enabled for these tests.');
    });
    return bot;
}

/**
 * Builds the test platform in the air and moves the bot onto it.
 * @param {Bot} bot - a bot from connect().
 * @param {object} options - at: "x,z" to choose where, y: the height of the platform. Defaults to above the bot at y=200.
 * @returns {Vec3} the lowest corner of the site, at the first layer of air above the platform.
 */
export async function buildSite(bot, options = {}) {
    const [x, z] = options.at ? options.at.split(',').map(Number) : [bot.entity.position.x, bot.entity.position.z];
    const y = options.y ?? DEFAULT_SITE_Y;
    const site = new Vec3(Math.floor(x) - Math.floor(SITE_SIZE / 2), y, Math.floor(z) - Math.floor(SITE_SIZE / 2));
    const centre = site.offset(SITE_SIZE / 2, 0, SITE_SIZE / 2);

    // the chunks have to be loaded before the space can be checked, the bot falls a little while they do
    bot.chat(`/tp @s ${centre.x} ${y + 3} ${centre.z}`);
    await waitFor(() => bot.entity.position.xzDistanceTo(centre) < 2, 5000, 'the teleport to the test site');
    await bot.waitForChunksToLoad();
    // a run that was killed leaves its platform behind, recognisable by its floor
    let floor_blocks = 0;
    for (let dx = -1; dx <= SITE_SIZE; dx++) {
        for (let dz = -1; dz <= SITE_SIZE; dz++) {
            if (bot.blockAt(site.offset(dx, -1, dz))?.name === FLOOR) floor_blocks++;
        }
    }
    if (floor_blocks > (SITE_SIZE + 2) ** 2 / 2) {
        console.log('Removing the platform left behind by an earlier run.');
        await removeSite(bot, site);
        await waitFor(() => bot.blockAt(site.offset(-1, -1, -1))?.name === 'air', 5000, 'the old platform to be removed');
    }
    const found = [];
    for (let dx = -1; dx <= SITE_SIZE; dx++) {
        for (let dz = -1; dz <= SITE_SIZE; dz++) {
            for (let dy = -1; dy < SITE_HEIGHT; dy++) {
                const block = bot.blockAt(site.offset(dx, dy, dz));
                if (!block || !block.name.endsWith('air')) found.push(`${block?.name ?? 'an unloaded chunk'} at ${site.offset(dx, dy, dz)}`);
            }
        }
    }
    // a few stray blocks this high up are debris from an earlier run, more than that is somebody's build
    if (found.length > 8) {
        throw new Error(`The space for the test site is not empty, found ${found[0]} and ${found.length - 1} more blocks. Choose another spot with --at x,z or --y.`);
    }
    if (found.length > 0) {
        console.log(`Clearing ${found.length} stray blocks from the test site: ${found.join(', ')}`);
        await removeSite(bot, site);
    }
    bot.chat(`/fill ${site.x - 1} ${y - 1} ${site.z - 1} ${site.x + SITE_SIZE} ${y - 1} ${site.z + SITE_SIZE} ${FLOOR}`);
    bot.chat(`/tp @s ${centre.x} ${y} ${centre.z}`);
    await waitFor(() => bot.blockAt(site.offset(0, -1, 0))?.name === FLOOR, 5000, 'the platform to appear');
    await waitFor(() => bot.entity.onGround, 5000, 'the bot to land on the platform');
    return site;
}

/** Removes the platform and everything on it. */
export async function removeSite(bot, site) {
    bot.chat(`/fill ${site.x - 1} ${site.y - 1} ${site.z - 1} ${site.x + SITE_SIZE} ${site.y + SITE_HEIGHT - 1} ${site.z + SITE_SIZE} air`);
    await sleep(500);
}

/** Gives each test a clean site and helpers that work in coordinates relative to it. */
export function makeContext(bot, site) {
    const at = (x, y, z) => site.offset(x, y, z);
    const block = (x, y, z) => bot.blockAt(at(x, y, z));
    const command = async (command) => {
        bot.chat(command);
        await sleep(150);
    };
    return {
        bot,
        site,
        at,
        block,
        command,
        /** Waits for the block at a site position to become the named block. */
        expectBlock: async (x, y, z, name, timeout = 3000) => {
            await waitFor(() => block(x, y, z)?.name === name, timeout, `${name} at site position (${x}, ${y}, ${z})`).catch((err) => {
                throw new Error(`${err.message}, found ${block(x, y, z)?.name}`);
            });
            return block(x, y, z);
        },
        /** Fills a box given in site coordinates. */
        fill: async (x1, y1, z1, x2, y2, z2, block_type) => {
            const a = at(x1, y1, z1);
            const b = at(x2, y2, z2);
            await command(`/fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} ${block_type}`);
        },
        /** Moves a player, by default the test bot, to a site position. */
        teleport: async (x, y, z, player = bot.username) => {
            const pos = at(x, y, z);
            await command(`/tp ${player} ${pos.x + 0.5} ${pos.y} ${pos.z + 0.5}`);
            if (player === bot.username) {
                await waitFor(() => bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5)) < 1, 3000, 'teleport');
                await sleep(250);
            }
        },
        /** Switches the test bot's game mode, and empties its inventory so survival tests start with nothing. */
        gamemode: async (mode) => {
            await command(`/gamemode ${mode}`);
            await waitFor(() => bot.game.gameMode === mode, 3000, `the switch to ${mode} mode`);
            await command('/clear');
            await waitFor(() => bot.inventory.items().length === 0, 3000, 'the inventory to be cleared');
        },
        /** Gives the test bot items and waits for them to arrive. */
        give: async (item, count = 1) => {
            const before = bot.inventory.count(bot.registry.itemsByName[item].id);
            await command(`/give @s ${item} ${count}`);
            await waitFor(() => bot.inventory.count(bot.registry.itemsByName[item].id) >= before + count, 3000, `${count} ${item} to arrive`);
        },
        /** How many of an item the test bot is carrying. */
        count: (item) => bot.inventory.count(bot.registry.itemsByName[item].id),
        /** Empties the site, repairs the platform and resets the bot. */
        reset: async () => {
            const a = site.offset(-1, 0, -1);
            const b = site.offset(SITE_SIZE, SITE_HEIGHT - 1, SITE_SIZE);
            await command(`/fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} air`);
            await command(`/fill ${a.x} ${a.y - 1} ${a.z} ${b.x} ${a.y - 1} ${b.z} ${FLOOR}`);
            await command(`/kill @e[type=!player,distance=..40]`);
            if (bot.game.gameMode !== 'creative') await command('/gamemode creative');
            // survival tests should not start with the damage or hunger of the test before
            await command('/effect give @s instant_health 1 10 true');
            await command('/effect give @s saturation 1 10 true');
            bot.modes.setOn('cheat', false);
            bot.output = '';
            bot.interrupt_code = false;
            await sleep(250);
        },
    };
}

export { Vec3 };
