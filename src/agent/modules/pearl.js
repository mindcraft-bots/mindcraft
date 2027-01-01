import { Vec3 } from 'vec3';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { approach, waitUntil } from './navigation.js';

export async function pearl(agent, name, x, y, z) {
    const { bot } = agent;
    if (!/^[a-z0-9_-]{1,32}$/i.test(name)) return 'Use a short chamber name without spaces.';
    const folder = './bots/' + agent.name + '/chambers';
    const file = folder + '/' + name.toLowerCase() + '.json';
    const world = [bot._client.socket?.remoteAddress, bot._client.socket?.remotePort, bot.game.dimension].join('/');
    const bind = [x, y, z].some(Number.isInteger);
    let saved;
    if (bind) {
        if (![x, y, z].every(Number.isInteger)) return 'Supply all three coordinates to register a chamber.';
        saved = { world, x, y, z };
    } else {
        try { saved = JSON.parse(await readFile(file, 'utf8')); }
        catch { return 'Unknown chamber. Register its button or trapdoor with the name and X Y Z first.'; }
        if (saved.world !== world) return 'This chamber belongs to another server or dimension.';
    }
    const pos = new Vec3(saved.x, saved.y, saved.z);
    const read = () => bot.blockAt(pos);
    const block = read();
    if (!block || !/(_trapdoor|_button)$/.test(block.name) || block.name === 'iron_trapdoor')
        return 'Load the chamber and target a button or a hand-operated trapdoor.';
    if (bind) {
        await mkdir(folder, { recursive: true });
        await writeFile(file, JSON.stringify({ ...saved, block: block.name }));
        return 'Registered ' + name + ' at ' + pos + '. No activation performed.';
    }
    if (saved.block !== block.name || !(await approach(bot, block)) || read()?.name !== saved.block)
        return 'Chamber changed or unreachable. No activation performed.';
    const key = block.name.endsWith('_button') ? 'powered' : 'open';
    const before = read().getProperties()[key];
    if (key === 'powered' && before) return 'Button already powered.';
    if (bot.heldItem) await bot.unequip('hand');
    if (bot.interrupt_code) return 'Cancelled.';
    await bot.activateBlock(read());
    const changed = await waitUntil(() => read()?.name === saved.block && read().getProperties()[key] !== before, 1500, bot);
    return changed ? 'Triggered ' + name + '. Confirmed ' + key + ' state change. Teleport depends on a loaded pearl.'
        : 'No confirmed switch change. Check the chamber before retrying.';
}
