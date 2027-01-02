import { Vec3 } from 'vec3';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import pf from 'mineflayer-pathfinder';
import { walk, walkToUse, waitUntil } from './navigation.js';

const folder = agent => './bots/' + agent.name + '/chambers';
const chamberName = /^[a-z0-9_-]{1,32}$/i;
const validSwitch = b => b && /(_trapdoor|_button)$/.test(b.name) && b.name !== 'iron_trapdoor';
const worldId = bot => (bot.mindcraftServer ?? [bot._client.socket?.remoteAddress, bot._client.socket?.remotePort].join('/')) + '/' + bot.game.dimension;
const active = new WeakSet();
const file = (agent, name) => folder(agent) + '/' + name.toLowerCase() + '.json';
const faceNormals = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]];

async function readSaved(agent, name, uuid) {
    if (name && !chamberName.test(name)) return null;
    const entries = name ? [name] : (await readdir(folder(agent)).catch(() => []))
        .filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(n => chamberName.test(n));
    const saved = [];
    for (const key of entries) {
        try {
            const record = JSON.parse(await readFile(file(agent, key), 'utf8'));
            if (record.world === worldId(agent.bot) && (!uuid || record.uuid === uuid))
                saved.push({ ...record, name: key });
        } catch { /* Ignore missing or invalid bindings. */ }
    }
    return saved.sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0))[0];
}

async function loadSwitch(bot, pos) {
    if (!bot.blockAt(pos)) {
        // Unloaded destinations cannot be raycast yet. Advance along a sequence
        // of loaded waypoints, measuring progress before choosing the next one.
        for (let i = 0; i < 40 && !bot.interrupt_code && !bot.blockAt(pos); i++) {
            const here = bot.entity.position.clone();
            const delta = pos.minus(here);
            const next = here.plus(delta.scaled(Math.min(1, 22 / delta.norm())));
            await walk(bot, new pf.goals.GoalNearXZ(next.x, next.z, 4), 20000);
            if (!bot.entity || bot.entity.position.distanceTo(here) < 1) break;
        }
        await waitUntil(() => bot.blockAt(pos), 1800, bot);
    }
    return bot.blockAt(pos);
}

export async function setPearl(agent, name, x, y, z, author) {
    const { bot } = agent;
    if (!chamberName.test(name)) return 'Use a short chamber name without spaces.';
    if (![x, y, z].every(Number.isInteger)) return 'Supply all three switch coordinates.';
    const player = author && Object.values(bot.players).find(p => p.username.toLowerCase() === author.toLowerCase());
    if (author && (!player?.uuid || player.username === bot.username)) return 'The approved player must be online when you register the chamber.';
    const world = worldId(bot);
    const pos = new Vec3(x, y, z);
    const block = await loadSwitch(bot, pos);
    if (bot.interrupt_code || world !== worldId(bot)) return 'Registration cancelled.';
    if (!validSwitch(block)) {
        const nearby = bot.findBlocks({ point: pos, matching: validSwitch, maxDistance: 3, count: 4 });
        return 'Found ' + (block?.name ?? 'an unloaded block') + ' at ' + pos + '. Specify the exact button or trapdoor.' +
            (nearby.length ? ' Nearby switches: ' + nearby.join(', ') : '');
    }
    await mkdir(folder(agent), { recursive: true });
    await writeFile(file(agent, name), JSON.stringify({ world, x, y, z, block: block.name,
        author: player?.username, uuid: player?.uuid, updated: Date.now() }));
    return 'Registered ' + name + ' at ' + pos + '. ' + (player ? 'Private pull enabled for ' + player.username + '.' : 'Controller only.') +
        ' No activation performed.';
}

function clickPoint(block) {
    const shape = block.shapes?.[0];
    if (shape) return block.position.offset(...[0, 1, 2].map(i => (shape[i] + shape[i + 3]) / 2));
    const props = block.getProperties();
    const offsets = { north: [0, 0, 0.44], south: [0, 0, -0.44], east: [-0.44, 0, 0], west: [0.44, 0, 0] };
    const side = props.face === 'floor' ? [0, -0.44, 0] : props.face === 'ceiling' ? [0, 0.44, 0] : offsets[props.facing];
    return block.position.offset(0.5, 0.5, 0.5).offset(...(side ?? [0, 0, 0]));
}

async function activate(agent, saved) {
    const { bot } = agent;
    if (!saved) return 'No matching chamber on this server and dimension. Use Set Pearl first.';
    const pos = new Vec3(saved.x, saved.y, saved.z);
    const read = () => bot.blockAt(pos);
    const block = await loadSwitch(bot, pos);
    if (!validSwitch(block) || block.name !== saved.block) return 'Switch missing or changed at ' + pos + '. Register it again.';
    const target = clickPoint(block);
    if (!await walkToUse(bot, () => target, pos, 3.7)) return 'No safe route to the switch at ' + pos + '.';
    if (bot.heldItem && bot.inventory.emptySlotCount() > 0) await bot.unequip('hand');
    if (bot.interrupt_code || worldId(bot) !== saved.world || read()?.name !== saved.block) return 'Switch changed or cancelled.';
    const key = block.name.endsWith('_button') ? 'powered' : 'open';
    const before = read().getProperties()[key];
    if (key === 'powered' && before) return 'Button already powered.';
    const eye = bot.entity.position.offset(0, 1.62, 0);
    const ray = target.minus(eye);
    const hit = bot.world.raycast(eye, ray.normalize(), ray.norm());
    if (ray.norm() > 4 || (hit && !hit.position.equals(pos))) return 'Switch obstructed. No click sent.';
    const normal = new Vec3(...(faceNormals[hit?.face] ?? [0, 1, 0]));
    await bot.activateBlock(read(), normal, (hit?.intersect ?? target).minus(pos));
    const changed = await waitUntil(() => read()?.name === saved.block && read().getProperties()[key] !== before, 1800, bot);
    return changed ? 'Triggered ' + saved.name + '. Confirmed ' + key + ' change. Teleport depends on a loaded pearl.'
        : 'No confirmed switch change. Check the chamber before retrying.';
}

export async function pearl(agent, name, x, y, z) {
    if ([x, y, z].some(Number.isInteger)) return setPearl(agent, name, x, y, z);
    return activate(agent, await readSaved(agent, name));
}

export function pull(agent, name = '') {
    return pearl(agent, name);
}

export async function handlePull(agent, username, message, sender, allowed = []) {
    const match = /^(?:[!/]?(?:pull|pearl))(?:\s+([a-z0-9_-]{1,32}))?$/i.exec(message.trim());
    if (!match) return false;
    const { bot } = agent;
    const player = bot.players[username];
    if (!player?.uuid || player.uuid !== sender || (allowed.length && !allowed.includes(username)) || active.has(bot)) return true;
    active.add(bot);
    try {
        const saved = await readSaved(agent, match[1], sender);
        if (!saved || saved.author !== username || bot.players[username]?.uuid !== sender) return true;
        await agent.actions.runAction('action:pull', async () => {
            const result = await activate(agent, saved);
            console.log('Private pull by ' + username + ': ' + result);
            if (bot.players[username]?.uuid === sender) bot.whisper(username, result);
        }, { timeout: 5 });
    } finally { active.delete(bot); }
    return true;
}

export function installPull(agent, allowed = []) {
    const { bot } = agent;
    bot.on('message', (msg, type, sender) => {
        if (type !== 'chat' || !['commands.message.display.incoming', '%s whispers to you: %s'].includes(msg.translate)) return;
        if (!Array.isArray(msg.json?.with)) return;
        const [author, body] = msg.json.with;
        const username = author?.insertion ?? author?.text;
        const text = typeof body === 'string' ? body : body?.text;
        if (typeof username !== 'string' || typeof text !== 'string') return;
        const raw = author.hover_event?.uuid;
        const id = sender ?? (Array.isArray(raw) && raw.length === 4 ?
            raw.map(n => (n >>> 0).toString(16).padStart(8, '0')).join('') : raw);
        const uuid = bot.players[username]?.uuid;
        if (!uuid || typeof id !== 'string' || id.replaceAll('-', '') !== uuid.replaceAll('-', '')) return;
        handlePull(agent, username, text, uuid, allowed).catch(err => console.warn('Private pull failed:', err.message));
    });
}
