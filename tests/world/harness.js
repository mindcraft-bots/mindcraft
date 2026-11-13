// Connects a plain bot, without a model, to a running Minecraft world so skills can be called and checked directly.
// The world needs cheats enabled, since tests set up and clean up with commands.

import { Vec3 } from 'vec3';
import settings from '../../settings.js';
import { setSettings } from '../../src/agent/settings.js';
import { initBot } from '../../src/utils/mcdata.js';

export const SITE_SIZE = 9;
export const SITE_HEIGHT = 7;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Joins the world and returns a bot set up the way skills expect, with modes that can be switched by tests.
 * @param {object} options - host, port and name override settings.js.
 */
export async function connect(options = {}) {
    setSettings({ ...settings, host: options.host ?? settings.host, port: options.port ?? settings.port });
    const bot = initBot(options.name ?? 'skill_tester');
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
        const timeout = setTimeout(() => reject(new Error(`Could not join ${settings.host}:${settings.port} within 30 seconds. Is the world open to LAN on that port?`)), 30000);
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
 * Finds an empty box of flat ground near the bot to build in, so tests don't touch existing builds.
 * @returns {Vec3} the lowest corner of the box, at the first layer of air above the ground.
 */
export async function findSite(bot) {
    await bot.waitForChunksToLoad();
    const start = bot.entity.position.floored();
    const isClear = (origin) => {
        for (let x = 0; x < SITE_SIZE; x++) {
            for (let z = 0; z < SITE_SIZE; z++) {
                const ground = bot.blockAt(origin.offset(x, -1, z));
                if (!ground || ground.boundingBox !== 'block') return false;
                for (let y = 0; y < SITE_HEIGHT; y++) {
                    const block = bot.blockAt(origin.offset(x, y, z));
                    if (!block || block.name !== 'air') return false;
                }
            }
        }
        return true;
    };
    for (let radius = 0; radius <= 48; radius += SITE_SIZE) {
        for (let dx = -radius; dx <= radius; dx += SITE_SIZE) {
            for (let dz = -radius; dz <= radius; dz += SITE_SIZE) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) !== radius) continue;
                for (let dy = -3; dy <= 3; dy++) {
                    const origin = start.offset(dx + 2, dy, dz + 2);
                    if (isClear(origin)) return origin;
                }
            }
        }
    }
    throw new Error(`No clear ${SITE_SIZE}x${SITE_SIZE} patch of flat ground within 48 blocks of the bot. Move it somewhere open with --at x,y,z.`);
}

/** Gives each test a clean site and helpers that work in coordinates relative to it. */
export function makeContext(bot, site) {
    const at = (x, y, z) => site.offset(x, y, z);
    const block = (x, y, z) => bot.blockAt(at(x, y, z));
    return {
        bot,
        site,
        at,
        block,
        /** Waits for the block at a site position to become the named block. */
        expectBlock: async (x, y, z, name, timeout = 3000) => {
            await waitFor(() => block(x, y, z)?.name === name, timeout, `${name} at site position (${x}, ${y}, ${z})`).catch((err) => {
                throw new Error(`${err.message}, found ${block(x, y, z)?.name}`);
            });
            return block(x, y, z);
        },
        /** Runs a command without going through skills, for setup. */
        command: async (command) => {
            bot.chat(command);
            await sleep(150);
        },
        /** Moves the bot to a site position. */
        teleport: async (x, y, z) => {
            const pos = at(x, y, z);
            bot.chat(`/tp @s ${pos.x + 0.5} ${pos.y} ${pos.z + 0.5}`);
            await waitFor(() => bot.entity.position.distanceTo(pos.offset(0.5, 0, 0.5)) < 1, 3000, 'teleport');
            await sleep(250);
        },
        /** Empties the site and resets the bot. */
        reset: async () => {
            const a = site;
            const b = site.offset(SITE_SIZE - 1, SITE_HEIGHT - 1, SITE_SIZE - 1);
            bot.chat(`/fill ${a.x} ${a.y} ${a.z} ${b.x} ${b.y} ${b.z} air`);
            bot.modes.setOn('cheat', false);
            bot.output = '';
            bot.interrupt_code = false;
            await sleep(250);
        },
    };
}

export { Vec3, sleep };
