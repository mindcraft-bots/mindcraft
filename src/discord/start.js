import '../utils/project_dir.js';
import { readFileSync } from 'node:fs';
import process from 'node:process';
import { Client, Events, GatewayIntentBits } from 'discord.js';
import settings from '../../settings.js';
import { validateConfig } from './config.js';
import { connectDashboard, logStream } from './mindserver.js';
import { interact } from './panel.js';

async function start() {
    let config;
    try {
        config = JSON.parse(readFileSync('discord.local.json', 'utf8').replace(/^\uFEFF/, ''));
    } catch {
        console.error('Copy discord.example.json to discord.local.json and fill in valid JSON. See README.md.');
        process.exitCode = 1;
        return;
    }
    validateConfig(config);
    const port = Number(config.mindserverPort ?? process.env.MINDSERVER_PORT ?? settings.mindserver_port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MindServer port.');
    const client = new Client({ intents: [GatewayIntentBits.Guilds], allowedMentions: { parse: [] } });
    client.on(Events.Error, () => console.error('Discord connection error.'));
    client.once(Events.ClientReady, async () => {
        try {
            const guild = await client.guilds.fetch(config.guildId);
            const channel = await guild.channels.fetch(config.channelId);
            if (!channel?.isTextBased()) throw new Error('Invalid control channel.');
            const output = config.logChannelId ? await guild.channels.fetch(config.logChannelId) : null;
            if (config.logChannelId && !output?.isSendable()) throw new Error('Invalid log channel.');
            await guild.commands.create({ name: 'mindcraft', description: 'Open your private Minecraft agent dashboard' });
            const stream = output && logStream(payload => output.send(payload));
            if (stream) setInterval(() => stream.flush(), 2500);
            const server = connectDashboard(port, line => stream?.push(line));
            client.on(Events.InteractionCreate, i => {
                interact(i, server, config).catch(() => console.error('Discord interaction expired or could not be answered.'));
            });
            console.log('Discord controller ready. Open /mindcraft in the configured channel.');
        } catch {
            console.error('Discord setup failed. Check the server ID, channel IDs, bot permissions and installation.');
            await client.destroy();
            process.exitCode = 1;
        }
    });
    await client.login(config.token);
}

start().catch(() => {
    console.error('Discord startup failed. Check discord.local.json, the bot token and the MindServer port.');
    process.exitCode = 1;
});
