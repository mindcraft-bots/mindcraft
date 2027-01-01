import { Buffer } from 'node:buffer';
import { ApplicationCommandOptionType as T } from 'discord.js';
import { modules } from '../agent/modules/spec.js';

const choices = values => values.map(value => ({ name: value, value }));
const basic = ['stop', 'stats', 'inventory', 'entities', 'nearbyBlocks', 'craftable', 'viewChest', 'goToBed', 'stay', 'follow',
    'goTo', 'equip', 'consume', 'craftRecipe', 'smeltItem', 'givePlayer', 'collectBlocks'];
const types = { string: T.String, int: T.Integer, boolean: T.Boolean };
const agent = { name: 'agent', description: 'Agent name, required when more than one is online', type: T.String };

export const slashCommands = [
    { name: 'modules', description: 'Open direct module controls and editable presets.', options: [agent] },
    ...[
        ['chat', 'Send public Minecraft chat as the agent.'],
        ['msg', 'Whisper to one Minecraft player.'],
        ['gamecmd', 'Run a Minecraft server command as the agent, beginning with /.'],
    ].map(([name, description]) => ({
        name, description, options: [
            ...(name === 'msg' ? [{ name: 'player', type: T.String, description: 'Minecraft username', required: true, maxLength: 16 }] : []),
            { name: name === 'gamecmd' ? 'command' : 'text', type: T.String, description, required: true, maxLength: 256 },
            agent,
        ],
    })),
    ...Object.entries(modules).map(([key, spec]) => ({
        name: key === 'locateStructure' ? 'locate' : key.toLowerCase(),
        description: spec.description,
        options: [...Object.entries(spec.params).map(([name, p]) => ({
            name, type: p.allowAll ? T.String : types[p.type], description: p.description, required: !p.optional,
            ...(p.domain && !p.allowAll && { minValue: p.domain[0], maxValue: p.domain[1] }),
            ...(name === 'mode' && { choices: choices(['nearby', 'seed', 'locate']) }),
            ...(name === 'crop' && { choices: choices(['carrots', 'potatoes', 'wheat', 'beetroots', 'nether_wart']) }),
        })), agent],
    })),
    {
        name: 'build', description: 'Attach a schematic to save and build immediately or request an AI design.',
        options: [
            { name: 'file', type: T.Attachment, description: 'Attach a .schem, .litematic, .schematic, .json or .mcfunction' },
            { name: 'design', type: T.String, description: 'AI design request instead of a saved file' }, agent,
        ],
    },
    {
        name: 'upload', description: 'Validate and save a schematic for review, even while offline.',
        options: [{ name: 'file', type: T.Attachment, description: 'Schematic file', required: true }, agent],
    },
    {
        name: 'dashboard', description: 'Open an agent dashboard page.',
        options: [{ name: 'page', type: T.String, description: 'Page to open',
            choices: choices(['home', 'modules', 'game', 'commands', 'modes', 'settings', 'logs', 'schematics', 'sessions', 'history', 'console']) }, agent],
    },
    {
        name: 'control', description: 'Manage the Minecraft connection or stop the current task.',
        options: [{ name: 'action', type: T.String, description: 'Agent action', required: true,
            choices: choices(['connect', 'disconnect', 'restart', 'stop', 'status']) }, agent],
    },
    {
        name: 'mode', description: 'Set an agent mode, including cheat and unstuck.',
        options: [{ name: 'name', type: T.String, description: 'Mode name from /dashboard page:modes', required: true },
            { name: 'enabled', type: T.Boolean, description: 'Enable or disable', required: true }, agent],
    },
    {
        name: 'command', description: 'Open a dashboard command by name and fill in its parameter form.',
        options: [{ name: 'name', type: T.String, description: 'Command name, for example goTo or collectBlocks', required: true }, agent],
    },
    {
        name: 'basic', description: 'Run a direct Minecraft command without an AI request.',
        options: [
            { name: 'action', type: T.String, description: 'Choose an action', required: true, choices: choices(basic) },
            { name: 'target', type: T.String, description: 'Player, coordinates, item or block ID' },
            { name: 'amount', type: T.Integer, minValue: 1, maxValue: 3600, description: 'Item count or seconds to follow or stay' },
            { name: 'player', type: T.String, description: 'Recipient for givePlayer' }, agent,
        ],
    },
];

export function pickAgent(agents, name) {
    const online = agents.filter(a => a.in_game);
    if (!name && online.length > 1) throw new Error('Choose an agent by name in the slash command.');
    const agent = name ? online.find(a => a.name === name) : online[0];
    if (!agent) throw new Error('Agent offline. Use /mindcraft to connect.');
    return agent.name;
}

export function basicCommand({ action, target, amount, player }) {
    if (!basic.includes(action)) throw new Error('Unknown action.');
    const num = amount ?? 1;
    const args = {
        stay: { seconds: amount ?? -1 }, follow: { target, seconds: amount ?? -1 }, goTo: { target },
        consume: { item_name: target }, equip: { item_name: target }, craftRecipe: { recipe_name: target, num },
        smeltItem: { item_name: target, num }, collectBlocks: { type: target, num },
        givePlayer: { player_name: player, items: { [target]: num } },
    };
    if (args[action] && !target && action !== 'stay') throw new Error('Supply a target.');
    if (action === 'givePlayer' && !player) throw new Error('Supply a recipient.');
    return { name: action, params: args[action] ?? {} };
}

export function dashboardAgent(agents, name) {
    if (!name && agents.length > 1) throw new Error('Choose an agent by name.');
    const found = name ? agents.find(a => a.name === name) : agents[0];
    if (!found) throw new Error('Agent not found. Check /mindcraft.');
    return found;
}

export async function uploadFile(server, name, attachment, download = globalThis.fetch) {
    if (!attachment || !/\.(?:schem|schematic|litematic|json|mcfunction|txt)$/i.test(attachment.name))
        throw new Error('Attach a .schem, .litematic, .schematic, .json, .mcfunction or .txt file.');
    const url = new URL(attachment.url);
    if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) ||
        !url.pathname.startsWith('/attachments/')) throw new Error('Use a Discord attachment.');
    const max = 8 * 1024 * 1024;
    if (!attachment.size || attachment.size > max) throw new Error('Upload a nonempty file up to 8 MiB.');
    const response = await download(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    if (!response.ok) throw new Error('Attachment download failed. Reattach it.');
    const content = Buffer.from(await response.arrayBuffer());
    if (content.length !== attachment.size) throw new Error('Incomplete attachment.');
    const saved = await server.ask('upload-schematic', name, { filename: attachment.name, content });
    if (!saved?.fileName) throw new Error('Could not save the schematic.');
    return saved;
}

export async function slashAction(server, i) {
    const params = Object.fromEntries(i.options.data.map(o => [o.name, o.value]));
    if (i.commandName === 'upload') {
        const a = dashboardAgent(server.agents, params.agent);
        const saved = await uploadFile(server, a.name, i.options.getAttachment('file'));
        return { result: 'Saved ' + saved.fileName + ' (' + saved.totalPlacedBlocks + ' blocks). Open Schematics to build.' };
    }
    if (i.commandName === 'control' && params.action !== 'stop') {
        const a = dashboardAgent(server.agents, params.agent);
        const state = a.in_game ? 'online' : a.socket_connected ? 'connecting' : 'offline';
        if (params.action === 'status') return { result: a.name + ' is ' + state + '.' };
        const event = { connect: 'start-agent', disconnect: 'stop-agent', restart: 'restart-agent' }[params.action];
        if (!event || (params.action === 'connect' && (a.in_game || a.socket_connected))) throw new Error('Check connection status.');
        await server.ask(event, a.name);
        return { result: a.name + ' / ' + params.action + ' requested.' };
    }
    const name = pickAgent(server.agents, params.agent);
    delete params.agent;
    const kind = { chat: 'chat', msg: 'whisper', gamecmd: 'command' }[i.commandName];
    if (kind) return server.ask('game-send', name, { kind, text: params.text ?? params.command, player: params.player });
    let command = { name: i.commandName === 'locate' ? 'locateStructure' : i.commandName, params };
    if (i.commandName === 'control') command = { name: 'stop', params: {} };
    if (i.commandName === 'setpearl') command.name = 'setPearl';
    if (i.commandName === 'mode') {
        await server.ask('set-mode', name, params.name, params.enabled);
        return { result: name + ' / ' + params.name + (params.enabled ? ' enabled.' : ' disabled.') };
    }
    if (i.commandName === 'basic') command = basicCommand(params);
    if (i.commandName === 'build') {
        if (!!params.design === !!params.file) throw new Error('Attach a schematic or enter a design request.');
        if (params.design) return server.ask('run-task', name, { kind: 'building', detail: params.design });
        const saved = await uploadFile(server, name, i.options.getAttachment('file'));
        command = { name: 'buildSchematic', params: { prompt: saved.meta?.title || saved.fileName, schematic_file: saved.fileName } };
    }
    return server.ask('run-command', name, command);
}
