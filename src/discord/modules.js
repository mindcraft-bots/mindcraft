import { ApplicationCommandOptionType as T } from 'discord.js';
import { modules } from '../agent/modules/spec.js';

const choices = values => values.map(value => ({ name: value, value }));
const basic = ['stop', 'stats', 'inventory', 'entities', 'nearbyBlocks', 'craftable', 'viewChest', 'goToBed', 'stay', 'follow',
    'goTo', 'equip', 'consume', 'craftRecipe', 'smeltItem', 'givePlayer', 'collectBlocks'];
const types = { string: T.String, int: T.Integer, boolean: T.Boolean };
const agent = { name: 'agent', description: 'Agent name, required when more than one is online', type: T.String };

export const slashCommands = [
    ...Object.entries(modules).map(([key, spec]) => ({
        name: key === 'locateStructure' ? 'locate' : key,
        description: spec.description,
        options: [...Object.entries(spec.params).map(([name, p]) => ({
            name, type: types[p.type], description: p.description, required: !p.optional,
            ...(p.domain && { minValue: p.domain[0], maxValue: p.domain[1] }),
            ...(name === 'mode' && { choices: choices(['nearby', 'seed', 'locate']) }),
            ...(name === 'crop' && { choices: choices(['carrots', 'potatoes', 'wheat', 'beetroots', 'nether_wart']) }),
        })), agent],
    })),
    {
        name: 'build', description: 'Use a saved schematic or request a design. Builds with real inventory.',
        options: [
            { name: 'schematic', type: T.String, description: 'Saved schematic filename from the dashboard' },
            { name: 'design', type: T.String, description: 'AI design request instead of a saved file' }, agent,
        ],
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

export async function slashAction(server, i) {
    const params = Object.fromEntries(i.options.data.map(o => [o.name, o.value]));
    const name = pickAgent(server.agents, params.agent);
    delete params.agent;
    let command = { name: i.commandName === 'locate' ? 'locateStructure' : i.commandName, params };
    if (i.commandName === 'basic') command = basicCommand(params);
    if (i.commandName === 'build') {
        if (!!params.design === !!params.schematic) throw new Error('Provide either a saved filename or a design request.');
        if (params.design) return server.ask('run-task', name, { kind: 'building', detail: params.design });
        const { files } = await server.ask('list-schematics', name);
        const file = files.find(f => f.name === params.schematic);
        if (!file) throw new Error('Saved design not found. Use Schematics in /mindcraft.');
        command = { name: 'buildSchematic', params: { prompt: file.title, schematic_file: file.name } };
    }
    return server.ask('run-command', name, command);
}
