import '../utils/project_dir.js';
import process from 'node:process';
import { Client, Events, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import settings from '../../settings.js';
import { loadConfig } from './config.js';
import { connectDashboard, logStream } from './mindserver.js';
import { interact } from './panel.js';
import { slashCommands } from './modules.js';
import { privateChannel, provision, readState, setupHandler } from './setup.js';

async function start() {
    const config = loadConfig();
    const state = readState(config.guildId);
    const port = Number(config.mindserverPort ?? settings.mindserver_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MindServer port.');
    const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });
    client.on(Events.Error, () => console.error('Discord connection error.'));
    client.once(Events.ClientReady, async () => {
        try {
            const guild = await client.guilds.fetch(config.guildId);
            const channels = await guild.channels.fetch();
            let stream, chatStream;
            function channelStream(output, requirePrivate) {
                return output && logStream(payload => {
                    const channel = guild.channels.cache.get(output.id);
                    if (!channel?.isSendable() || (requirePrivate && !privateChannel(channel, config))) return;
                    return channel.send(payload);
                });
            }
            function activate(channelId, output, chat) {
                config.channelId = channelId;
                config.chatChannelId = chat?.id;
                stream = channelStream(output, !!state.logChannelId);
                chatStream = channelStream(chat, true);
            }
            const controls = channels.get(state.channelId || config.channelId);
            const output = channels.get(state.logChannelId || config.logChannelId);
            activate(controls?.id, output, channels.get(state.chatChannelId));
            const setup = setupHandler(config, state, activate);
            await guild.commands.create({
                name: 'setup', description: 'Create or repair the private Mindcraft channels and dashboard',
                defaultMemberPermissions: PermissionFlagsBits.ManageGuild,
            });
            await guild.commands.create({ name: 'mindcraft', description: 'Open your private Minecraft agent dashboard' });
            for (const command of slashCommands) await guild.commands.create(command);
            if (state.messageId && privateChannel(controls, config)) {
                try {
                    const saved = await provision(guild, config, state);
                    activate(saved.controls.id, saved.logs, saved.chat);
                } catch {
                    console.warn('Could not refresh the launcher. Run /setup to repair it.');
                }
            }
            const server = connectDashboard(port, line => stream?.push(line), line => chatStream?.push(line));
            server.socket.on('connect', () => console.log('Connected to MindServer.'));
            server.socket.on('disconnect', () => console.log('Waiting for MindServer to reconnect.'));
            setInterval(() => { stream?.flush(); chatStream?.flush(); }, 2500).unref();
            client.on(Events.InteractionCreate, i => {
                if (i.channelId && [state.channelId, state.chatChannelId].includes(i.channelId) &&
                    !privateChannel(guild.channels.cache.get(i.channelId), config)) return;
                const response = i.isChatInputCommand() && i.commandName === 'setup'
                    ? setup(i) : interact(i, server, config);
                response.catch(() => console.error('Discord interaction expired or could not be answered.'));
            });
            console.log('Discord connected. Dashboard and Minecraft commands registered.');
        } catch (err) {
            console.error('Discord registration failed. Check guild and bot permissions.', Number(err.code) || '');
            await client.destroy();
            process.exitCode = 1;
        }
    });
    await client.login(config.token);
}

start().catch(() => {
    console.error('Discord startup failed. Check .env, the bot token, local state and MindServer port.');
    process.exitCode = 1;
});
