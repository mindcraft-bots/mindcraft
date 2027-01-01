import { MessageFlags, ButtonStyle, ComponentType } from 'discord.js';
import { taskVerbs } from '../agent/task_policy.js';
import { authorized, settingsFields, settingPatch, settingText, redact } from './config.js';
import { consolePage } from './mindserver.js';
import { pickAgent, slashAction, slashCommands, dashboardAgent, uploadFile } from './modules.js';

const { Primary, Secondary, Success, Danger } = ButtonStyle;
const privateReply = { flags: MessageFlags.Ephemeral };
const clip = (text, max) => text.length > max ? text.slice(0, max - 1) + '…' : text;
const row = (...components) => ({ type: ComponentType.ActionRow, components });
const id = (agent, action, arg = '') => ['mc', agent, action, arg].join(':');
const button = (agent, action, label, style = Secondary, arg = '', disabled = false) =>
    ({ type: ComponentType.Button, style, custom_id: id(agent, action, arg), label, disabled });
const option = (label, value, description = '') =>
    ({ label: clip(label, 100), value, ...(description && { description: clip(description, 100) }) });
const menu = (agent, action, placeholder, options) => row({
    type: ComponentType.StringSelect, custom_id: id(agent, action), placeholder, options,
});
const prompt = (agent, action, arg, title, fields) => ({
    custom_id: id(agent, action, arg), title: clip(title, 45),
    components: fields.map(({ name, description, value, optional, multi }) => ({
        type: ComponentType.Label, label: clip(name, 45),
        component: {
            type: ComponentType.TextInput, custom_id: name, style: multi ? 2 : 1,
            required: !optional, max_length: 4000, placeholder: clip(description || name, 100),
            ...(value && { value }),
        },
    })),
});
function card(title, description, components, color = 0x328771) {
    return {
        embeds: [{ title: clip(title, 256), description: clip(redact(description), 4000) || 'No entries.', color }],
        components, allowedMentions: { parse: [] },
    };
}

const tasks = {
    farming: ['Farm', 'Harvest and replant 16 wheat'],
    building: ['Build', 'A spruce cabin with a porch'],
    mining: ['Mine', '24 iron ore'],
    woodcutting: ['Cut wood', '16 oak logs'],
    trading: ['Trade', 'Buy 4 bread from the closest farmer'],
};

const presets = {
    carrots: ['farm', { crop: 'carrots' }],
    wheat: ['farm', { crop: 'wheat' }],
    potatoes: ['farm', { crop: 'potatoes' }],
    mending: ['trade', { item: 'enchanted_book[mending=1]', amount: 'all', limit: 20, continuous: true }],
    diamonds: ['mine', { ore: 'diamond', mode: 'nearby' }],
    veins: ['mine', { ore: 'diamond', mode: 'locate' }],
    seed: ['mine', { ore: 'iron', mode: 'seed' }],
};

const chatButtons = name => [
    button(name, 'compose', 'Say', Success, 'chat'),
    button(name, 'compose', 'Whisper', Primary, 'whisper'),
    button(name, 'compose', 'Game command', Secondary, 'command'),
];

export function launcher() {
    return card('Mindcraft  /  Agent controls',
        'Open a private dashboard to select your agent, run tasks, switch modes and check the camera.\n' +
        'See Minecraft messages in #minecraft-chat. Say, Whisper and Game command send directly as the agent.', [
            row(button('', 'open', 'Open dashboard', Success, 'home'),
                button('', 'open', 'Commands', Primary, 'commands'),
                button('', 'open', 'Settings', Secondary, 'settings'),
                button('', 'open', 'Logs', Secondary, 'logs'),
                button('', 'open', 'Sessions', Secondary, 'sessions')),
            row(button('', 'direct', 'Set Pearl', Primary, 'setPearl'),
                button('', 'open', 'Schematics', Secondary, 'schematics'),
                button('', 'direct', 'Trade', Primary, 'trade'),
                button('', 'direct', 'Farm', Success, 'farm'),
                button('', 'direct', 'Mine', Primary, 'mine')),
            row(button('', 'direct', 'Locate structure', Secondary, 'locateStructure'),
                button('', 'direct', 'Follow', Secondary, 'follow'),
                button('', 'direct', 'Go to', Secondary, 'goTo'),
                button('', 'direct', 'Craft', Secondary, 'craftRecipe'),
                button('', 'direct', 'Stop', Danger, 'stop')),
            row(button('', 'direct', 'Pull', Success, 'pull'),
                button('', 'upload', 'Upload schematic', Primary),
                button('', 'quickRecover', 'Clear exit', Secondary),
                button('', 'open', 'Modes', Secondary, 'modes'),
                button('', 'quickStatus', 'Status', Secondary)),
            row(button('', 'open', 'Modules', Primary, 'modules'),
                button('', 'open', 'Game chat', Primary, 'game'), ...chatButtons('')),
        ]);
}

function navigation(name, action, page, count) {
    const buttons = [button(name, 'home', 'Dashboard', Primary)];
    if (page > 0) buttons.push(button(name, action, 'Previous', Secondary, page - 1));
    if (count > (page + 1) * 25) buttons.push(button(name, action, 'Next', Secondary, page + 1));
    return row(...buttons);
}

async function home(server, name, page) {
    const { agents, ask } = server;
    if (!agents.length) return card('Mindcraft', 'No agents connected. Start Mindcraft and refresh.', [
        row(button('', 'home', 'Refresh'), button('', 'sessions', 'Sessions')),
    ]);
    const agent = agents.find(a => a.name === name) ?? agents[0];
    name = agent.name;
    const online = agent.in_game;
    const entries = agents.slice(page * 24, page * 24 + 24);
    const choices = (entries.length ? entries : [agent]).map(a => option(a.name, a.name, a.in_game ? 'Online' : 'Offline'));
    if (agents.length > 24) choices.push(option('More agents…', 'page/' + ((page + 1) % Math.ceil(agents.length / 24))));
    const lines = [online ? '**Online**' : agent.socket_connected ? '**Connecting**' : '**Offline**'];
    if (online) {
        const { state } = await ask('get-agent-state', name).catch(() => ({}));
        if (state) {
            const { health, hunger, position: p, dimension, biome } = state.gameplay;
            lines.push('Health **' + health + '/20**   •   Food **' + hunger + '/20**   •   ' + state.action.current,
                [p.x, p.y, p.z].join('  ') + '   •   ' + dimension + '   •   ' + biome,
                'Nearby players   ' + (state.nearby.humanPlayers.join(', ') || 'None'));
        } else lines.push('Waiting for a state update.');
    }
    const { settings } = await ask('get-settings', name);
    lines.push(settings.task_only_ai === false ? '⚠ Unrestricted AI enabled' :
        'Task AI   •   ' + (settings.ai_requests_per_minute ?? 6) + ' calls/min   •   ' +
        (settings.ai_requests_per_task ?? 3) + ' calls/task');
    const controls = [
        menu(name, 'select', 'Switch agent', choices),
        row(...Object.entries(tasks).map(([kind, [label]]) => button(name, 'task', label, Primary, kind, !online))),
        row(button(name, 'quick', 'Stop action', Danger, 'stop', !online),
            button(name, 'quick', 'Inventory', Secondary, 'inventory', !online),
            button(name, 'modules', 'Modules', Primary),
            button(name, 'commands', 'Commands', Secondary, '', !online),
            button(name, 'modes', 'Modes', Secondary, '', !online)),
        row(button(name, 'home', 'Refresh'), button(name, 'settings', 'Settings'),
            button(name, 'logs', 'Logs'), button(name, 'sessions', 'Sessions'),
            button(name, 'schematics', 'Schematics')),
        row(button(name, 'start-agent', 'Connect', Success, '', !!agent.socket_connected),
            button(name, 'restart-agent', 'Restart', Secondary, '', !agent.socket_connected),
            button(name, 'stop-agent', 'Disconnect', Danger, '', !agent.socket_connected),
            button(name, 'view', 'Camera', Secondary, '', !online),
            button(name, 'game', 'Game chat', Primary)),
    ];
    return card('Mindcraft  /  ' + name, lines.join('\n'), controls, online ? 0x328771 : 0x777777);
}

async function logs(server, name, view, arg) {
    const before = arg ? Number(arg) : undefined;
    const opts = { limit: 10, before };
    let next, text, entries;
    if (view === 'console') {
        ({ text, next } = await consolePage(name, before));
    } else if (view === 'history') {
        const result = await server.ask('get-bot-history', '', { ...opts, bot: name });
        entries = result.turns.map(t => ({ ...t, from: t.role, text: t.content }));
        next = result.next;
    } else if (view === 'messages') {
        const records = Object.values(await server.ask('get-bot-messages')).flat()
            .filter(m => m.from === name || m.to === name || m.to === '*').sort((a, b) => a.time - b.time);
        const end = before ?? records.length;
        next = Math.max(0, end - opts.limit);
        entries = records.slice(next, end).map(m => ({ ...m, from: m.from + ' → ' + m.to, text: m.message }));
    } else {
        const result = await server.ask('get-firehose', { ...opts, from: view === 'all' ? [] : [name] });
        entries = result.events;
        next = result.next;
    }
    if (entries) text = entries.map(e => (e.time ? new Date(e.time).toISOString().slice(11, 19) + ' ' : '') +
        e.from + ' | ' + clip(redact(e.text), 315)).join('\n');
    return card(name + '  /  ' + view + '  ·  UTC', text ? '\x60\x60\x60\n' + text.replaceAll('\x60', "'") + '\n\x60\x60\x60' : 'No entries.', [
        row(...Object.entries({ logs: 'Agent', all: 'All agents', history: 'History', messages: 'Bot chat', console: 'Console' })
            .map(([key, label]) => button(name, key, label, view === key ? Primary : Secondary))),
        row(button(name, 'home', 'Dashboard'), button(name, view, 'Older', Secondary, next, !next)),
    ]);
}

// Buttons carry their agent name, never a mutable global selection shared between operators.
export async function panel(server, name, action, arg = '') {
    const page = Number(arg) || 0;
    const begin = page * 25;
    const title = name + '  /  ' + action;
    if (action === 'home') return home(server, name, page);
    if (action === 'game') {
        const recent = server.chat?.get(name)?.join('\n').slice(-3700).replaceAll('\x60', "'");
        return card(title, recent ? '\x60\x60\x60\n' + recent + '\n\x60\x60\x60' :
            'Waiting for Minecraft messages. Live chat appears in #minecraft-chat.', [
            row(...chatButtons(name), button(name, 'chat', 'Ask agent')),
            row(button(name, 'game', 'Refresh'), button(name, 'modules', 'Modules'), button(name, 'home', 'Dashboard')),
        ]);
    }
    if (action === 'modules') {
        const direct = (label, cmd) => button(name, 'direct', label, Primary, cmd);
        const preset = (label, key) => button(name, 'preset', label, Secondary, key);
        return card(title, 'Direct controls use no AI. Review preset amounts and prices in the form before submitting.', [
            row(direct('Set Pearl', 'setPearl'), direct('Pull', 'pull'), button(name, 'upload', 'Upload schematic'),
                button(name, 'schematics', 'Build saved'), button(name, 'modes', 'Modes')),
            row(direct('Trade', 'trade'), preset('All Mending', 'mending'), direct('Follow', 'follow'),
                direct('Go to', 'goTo'), direct('Craft', 'craftRecipe')),
            row(direct('Farm', 'farm'), preset('Carrots', 'carrots'), preset('Wheat', 'wheat'),
                preset('Potatoes', 'potatoes'), direct('Sleep', 'goToBed')),
            row(direct('Mine', 'mine'), preset('Diamonds', 'diamonds'), preset('Locate ore', 'veins'),
                preset('Seed mining', 'seed'), direct('Locate structure', 'locateStructure')),
            row(button(name, 'home', 'Dashboard'), button(name, 'game', 'Game chat'), direct('Inventory', 'inventory'),
                direct('Clear exit', 'recover'), button(name, 'direct', 'Stop', Danger, 'stop')),
        ]);
    }
    if (action === 'schematics') {
        const { files } = await server.ask('list-schematics', name);
        const items = files.slice(begin, begin + 25);
        return card(title, items.length ? 'Select a saved design to review and build. No AI calls.' :
            'No saved designs. Upload a schematic through the dashboard or use Build.', [
            ...(items.length ? [menu(name, 'schematic', 'Choose a saved design', items.map(f =>
                option(f.title || f.name, f.name, f.blocks + ' blocks')))] : []),
            row(button(name, 'upload', 'Upload schematic', Primary)),
            navigation(name, action, page, files.length),
        ]);
    }
    if (action === 'settings') {
        const { settings } = await server.ask('get-settings', name);
        const keys = Object.keys(settingsFields);
        const options = keys.slice(begin, begin + 25).map(k =>
            option(k, k, redact(settingText(settings, k)) || 'Empty or inherited'));
        return card(title, 'Choose a field to edit. Saving restarts a connected agent. Arrays use JSON.', [
            menu(name, 'field', 'Edit a setting', options), navigation(name, action, page, keys.length),
        ]);
    }
    if (action === 'commands') {
        const { commands } = await server.ask('get-commands', name);
        const options = commands.slice(begin, begin + 25).map(c => option(c.name, c.name, c.description));
        return card(title, 'Choose a command to run. Commands with parameters open a form. For a target, use player:Steve or coordinates like 10,64,-5.', [
            menu(name, 'command', 'Run a command', options), navigation(name, action, page, commands.length),
        ]);
    }
    if (action === 'modes') {
        const { state } = await server.ask('get-agent-state', name);
        const modes = state.modes.list;
        return card(title, 'Choose a mode to switch it on or off.', [
            menu(name, 'mode', 'Switch mode', modes.slice(begin, begin + 25).map(m =>
                option((m.on ? 'ON   ' : 'OFF   ') + m.name, Number(!m.on) + '/' + m.name, m.description))),
            navigation(name, action, page, modes.length),
        ]);
    }
    if (action === 'sessions') {
        const { current, sessions } = await server.ask('get-sessions');
        const items = sessions.slice(begin, begin + 25);
        return card('Mindcraft  /  Sessions', 'Current save   •   ' + (current.name || 'Unsaved') +
            '\nSessions include all agents. Loading replaces the current working session.', [
            ...(items.length ? [menu(name, 'load', 'Load a saved session…', items.map(s => option(s.name, s.name)))] : []),
            row(button(name, 'save', 'Save as…', Success),
                button(name, 'autosave', current.autosave ? 'Disable autosave' : 'Enable autosave', Secondary, Number(!current.autosave), !current.name)),
            navigation(name, action, page, sessions.length),
        ]);
    }
    if (['logs', 'all', 'history', 'messages', 'console'].includes(action)) return logs(server, name, action, arg);
    throw new Error('Unknown panel.');
}

async function commandForm(server, i, name, value, defaults = {}) {
    const { commands } = await server.ask('get-commands', name);
    const spec = commands.find(c => c.name === value);
    if (!spec) throw new Error('Command no longer available.');
    if (!spec.params.length) return false;
    const many = spec.params.length > 5;
    const fields = many ? [{ name: 'params', multi: true, description: 'Command parameters as JSON',
        value: JSON.stringify(Object.fromEntries(spec.params.map(p => [p.name, p.default ?? '']))) }]
        : spec.params.map(p => ({ ...p, value: String(defaults[p.name] ?? p.default ?? '') }));
    await i.showModal(prompt(name, many ? 'json' : 'run', value, name + ' / ' + value, fields));
    return true;
}

async function respond(i, server) {
    const slash = i.isChatInputCommand();
    let [, name, action, arg] = slash ? ['mc', '', 'home', ''] : i.customId.split(':');
    const value = i.values?.[0];
    const input = field => i.fields.getTextInputValue(field).trim();
    if (slash && ['dashboard', 'modules'].includes(i.commandName)) {
        const chosen = i.options.getString('agent');
        const a = chosen ? dashboardAgent(server.agents, chosen) : server.agents.find(a => a.in_game) ?? server.agents[0];
        name = a?.name ?? '';
        action = i.commandName === 'modules' ? 'modules' : i.options.getString('page') || 'home';
        if (!a || (!a.in_game && ['commands', 'modes', 'history'].includes(action))) action = 'home';
    } else if (slash && i.commandName === 'command') {
        name = pickAgent(server.agents, i.options.getString('agent'));
        arg = i.options.getString('name').replace(/^!/, '');
        if (await commandForm(server, i, name, arg)) return;
        action = 'quick';
    } else if (slash && i.commandName !== 'mindcraft') {
        await i.deferReply(privateReply);
        const { result } = await slashAction(server, i);
        return i.editReply({ content: clip(redact(result || 'Action ended. Check Logs for output.'), 1950), allowedMentions: { parse: [] } });
    }
    if (action === 'upload') {
        name = dashboardAgent(server.agents, name).name;
        return i.showModal({
            title: 'Save a schematic for ' + name, custom_id: id(name, 'saveFile'),
            components: [{ type: ComponentType.Label, label: 'Choose one schematic, up to 8 MiB',
                component: { type: ComponentType.FileUpload, custom_id: 'file', min_values: 1, max_values: 1, required: true } }],
        });
    }
    if (action === 'saveFile') {
        await i.deferReply(privateReply);
        dashboardAgent(server.agents, name);
        await uploadFile(server, name, i.fields.getUploadedFiles('file', true).first());
        return i.editReply(await panel(server, name, 'schematics'));
    }
    if (action === 'quickRecover') {
        name = pickAgent(server.agents);
        action = 'quick';
        arg = 'recover';
    }
    if (action === 'quickStatus') {
        await i.deferReply(privateReply);
        return i.editReply(await home(server, server.agents.find(a => a.in_game)?.name, 0));
    }
    if (action === 'compose') {
        name = pickAgent(server.agents, name);
        const command = arg === 'command';
        return i.showModal(prompt(name, 'gameSubmit', arg, name + ' / Minecraft ' + arg, [
            ...(arg === 'whisper' ? [{ name: 'Player', description: 'Minecraft username' }] : []),
            { name: 'Text', description: command ? '/list' : 'Message to send in Minecraft' },
        ]));
    }
    if (action === 'preset' && Object.hasOwn(presets, arg)) {
        const [cmd, defaults] = presets[arg];
        return commandForm(server, i, pickAgent(server.agents, name), cmd, defaults);
    }
    if (action === 'direct') {
        name = pickAgent(server.agents, name);
        if (arg !== 'stop' && await commandForm(server, i, name, arg)) return;
        action = 'quick';
    }
    if (action === 'open') {
        await i.deferReply(privateReply);
        const first = server.agents.find(a => a.in_game) ?? server.agents[0];
        const target = !first || (['commands', 'modes'].includes(arg) && !first.in_game) ? 'home' : arg;
        return i.editReply(await panel(server, first?.name || '', target));
    }
    if (action === 'select') {
        action = 'home';
        if (value.startsWith('page/')) arg = value.slice(5);
        else name = value;
    }
    if (name && !server.agents.some(a => a.name === name) && action !== 'home')
        throw new Error('Agent unavailable. Open /mindcraft again.');

    if (action === 'chat')
        return i.showModal(prompt(name, 'send', '', 'Message ' + name, [
            { name: 'Minecraft username', description: 'Used for “follow me” and the chat allowlist', value: 'ADMIN' },
            { name: 'Message', description: 'follow me, !inventory, mine 8 iron ore', multi: true },
        ]));
    if (action === 'task' && Object.hasOwn(taskVerbs, arg))
        return i.showModal(prompt(name, 'submit', arg, name + ' / ' + tasks[arg][0], [
            { name: 'Details', description: tasks[arg][1], multi: true },
        ]));
    if (action === 'schematic')
        return i.showModal(prompt(name, 'construct', '', 'Build saved schematic?', [
            { name: 'Filename', value }, { name: 'Type BUILD to place blocks' },
        ]));
    if (action === 'save' || action === 'load')
        return i.showModal(prompt(name, action + 'Session', '', action === 'save' ? 'Save all agents' : 'Replace current session?', [
            { name: 'Session', value: value || '', description: 'Name of the save' },
            ...(action === 'load' ? [{ name: 'Type LOAD to replace unsaved work' }] : []),
        ]));
    if (action === 'field') {
        const { settings } = await server.ask('get-settings', name);
        const current = settingText(settings, value);
        if (current.length > 4000 || redact(current) !== current)
            throw new Error('This setting is long or contains a credential. Edit it locally in the dashboard.');
        const field = settingsFields[value];
        return i.showModal(prompt(name, 'apply', value, 'Save and restart • ' + name, [
            { name: value, value: current, description: field.options?.join(' / ') || field.description, optional: true, multi: true },
        ]));
    }
    if (action === 'command' && await commandForm(server, i, name, value)) return;

    if (['home', 'modules', 'game', 'settings', 'commands', 'modes', 'mode', 'logs', 'all', 'history', 'console', 'messages', 'sessions', 'autosave', 'schematics'].includes(action)) {
        if (slash) await i.deferReply(privateReply);
        else await i.deferUpdate();
        if (action === 'mode') {
            const [on, mode] = value.split('/');
            await server.ask('set-mode', name, mode, on === '1');
            action = 'modes';
        }
        if (action === 'autosave') {
            await server.ask('set-autosave', arg === '1');
            [action, arg] = ['sessions', ''];
        }
        return i.editReply(await panel(server, name, action, arg));
    }

    // Actions have a separate private reply so the original Stop button stays usable.
    await i.deferReply(privateReply);
    const done = message => i.editReply({ content: clip(redact(message), 1950), allowedMentions: { parse: [] } });
    if (action === 'gameSubmit') {
        const { result } = await server.ask('game-send', pickAgent(server.agents, name), {
            kind: arg, text: input('Text'), player: arg === 'whisper' ? input('Player') : undefined,
        });
        return done(result);
    }
    if (action === 'send') {
        const from = input('Minecraft username');
        if (!/^\w{1,16}$/.test(from)) throw new Error('Enter a Minecraft username.');
        const { settings } = await server.ask('get-settings', name);
        if (settings.only_chat_with?.length && !settings.only_chat_with.includes(from))
            throw new Error('This username is outside the agent chat allowlist.');
        await server.ask('send-message', name, { from, message: input('Message') });
        return done('Sent to ' + name + '. Check Logs for output. Task-only mode ignores unknown chat.');
    }
    if (action === 'view') {
        const { frame, status } = await server.ask('get-agent-view', name);
        if (!frame) return done(status || 'Camera unavailable.');
        return i.editReply({ files: [{ attachment: frame, name: 'view.jpg' }] });
    }
    if (action === 'construct') {
        if (input('Type BUILD to place blocks') !== 'BUILD') throw new Error('Build cancelled.');
        const { files } = await server.ask('list-schematics', name);
        const file = files.find(f => f.name === input('Filename'));
        if (!file) throw new Error('Saved design not found.');
        const { result } = await server.ask('run-command', name, {
            name: 'buildSchematic', params: { prompt: file.title, schematic_file: file.name },
        });
        return done(result || 'Build ended. Check Logs for output.');
    }
    if (action === 'apply') {
        const patch = settingPatch(arg, input(arg));
        const result = await server.ask('set-agent-settings', name, patch, { patch: true });
        return done(name + ' • Saved ' + arg + (result.restarting ? '. Restart requested.' : ' for next connection.'));
    }
    if (action === 'loadSession' || action === 'saveSession') {
        const load = action === 'loadSession';
        if (load && input('Type LOAD to replace unsaved work') !== 'LOAD') throw new Error('Load cancelled.');
        const result = await server.ask(load ? 'load-session' : 'save-session', { name: input('Session') });
        return done((load ? 'Loaded ' : 'Saved ') + result.name + '. Refresh /mindcraft. ' + (result.failed || []).join('\n'));
    }
    if (['start-agent', 'stop-agent', 'restart-agent'].includes(action)) {
        await server.ask(action, name);
        return done(name + ' • ' + action + ' requested. Refresh to see status.');
    }
    if (action === 'submit') {
        const { result } = await server.ask('run-task', name, { kind: arg, detail: input('Details') });
        return done(name + ' • ' + result);
    }
    if (['quick', 'command', 'run', 'json'].includes(action)) {
        let params = {};
        if (action === 'json') {
            try { params = JSON.parse(input('params')); } catch { throw new Error('Invalid parameter JSON.'); }
        }
        if (action === 'run') {
            for (const field of i.fields.fields.values()) {
                if (field.value.trim()) params[field.customId] = field.value.trim();
            }
        }
        const command = action === 'command' ? value : arg;
        const { result } = await server.ask('run-command', name, { name: command, params, from: 'ADMIN' });
        return done(name + ' • ' + (result || 'Command ended. Check Logs for output.'));
    }
    throw new Error('Unknown control.');
}

export async function interact(i, server, config) {
    if (i.isChatInputCommand() ? i.commandName !== 'mindcraft' && !slashCommands.some(c => c.name === i.commandName)
        : !i.customId?.startsWith('mc:')) return;
    if (!authorized(i, config)) {
        const hint = i.guildId === config.guildId && config.userIds.includes(i.user.id)
            ? config.channelId ? 'Open the controller in <#' + config.channelId + '>.' : 'Run /setup first.'
            : 'This controller is private.';
        return i.reply({ ...privateReply, content: hint });
    }
    try {
        await respond(i, server);
    } catch (err) {
        const message = { content: clip(redact(err.message), 1800), allowedMentions: { parse: [] } };
        if (i.deferred && !i.isMessageComponent()) return i.editReply(message);
        if (i.deferred || i.replied) return i.followUp({ ...message, ...privateReply });
        return i.reply({ ...message, ...privateReply });
    }
}
