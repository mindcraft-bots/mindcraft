import { ChannelType, MessageFlags, OverwriteType, PermissionFlagsBits as P } from 'discord.js';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { launcher } from './panel.js';

const stateFile = 'discord-state.json';

export function readState(guildId) {
    try {
        const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
        if (saved.guildId === guildId) return saved;
    } catch (err) {
        if (err.code !== 'ENOENT') throw err;
    }
    return { guildId };
}

function persist({ guildId, categoryId, channelId, logChannelId, chatChannelId, messageId }) {
    const data = JSON.stringify({ guildId, categoryId, channelId, logChannelId, chatChannelId, messageId }, null, 2);
    writeFileSync(stateFile + '.tmp', data, { mode: 0o600 });
    renameSync(stateFile + '.tmp', stateFile);
}

export function privateChannel(channel, config) {
    if (!channel || channel.guildId !== config.guildId) return false;
    const rules = channel.permissionOverwrites.cache;
    if (!rules.get(config.guildId)?.deny.has(P.ViewChannel)) return false;
    const allowed = new Set([channel.client.user.id, ...config.userIds]);
    for (const rule of rules.values()) {
        if (rule.allow.has(P.ViewChannel) && !allowed.has(rule.id)) return false;
    }
    return [...allowed].every(id => rules.get(id)?.allow.has(P.ViewChannel));
}

export async function provision(guild, config, state, save = persist) {
    const botId = guild.client.user.id;
    const valid = [P.ViewChannel, P.ReadMessageHistory, P.SendMessages, P.EmbedLinks, P.AttachFiles];
    if (!guild.members.me.permissions.has([...valid, P.ManageChannels]))
        throw new Error('permissions');
    const permissionOverwrites = [
        { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel] },
        { id: botId, type: OverwriteType.Member, allow: valid },
        ...config.userIds.map(id => ({
            id, type: OverwriteType.Member, allow: [P.ViewChannel, P.ReadMessageHistory, P.SendMessages],
        })),
    ];
    const channels = await guild.channels.fetch();
    async function ensure(key, name, type, parent) {
        // Reuse only resources created and recorded by this controller.
        let channel = channels.get(state[key]);
        if (channel && (channel.type !== type || !privateChannel(channel, config) ||
            (parent && channel.parentId !== parent))) throw new Error('privacy');
        if (!channel) {
            channel = await guild.channels.create({ name, type, parent, permissionOverwrites, reason: 'Mindcraft /setup' });
            state[key] = channel.id;
            if (key === 'channelId') delete state.messageId;
            save(state);
            if (!privateChannel(channel, config)) throw new Error('privacy');
        }
        return channel;
    }
    const category = await ensure('categoryId', 'Mindcraft', ChannelType.GuildCategory);
    const controls = await ensure('channelId', 'mindcraft-control', ChannelType.GuildText, category.id);
    const logs = await ensure('logChannelId', 'mindcraft-logs', ChannelType.GuildText, category.id);
    const chat = await ensure('chatChannelId', 'minecraft-chat', ChannelType.GuildText, category.id);
    let message;
    if (state.messageId) {
        try { message = await controls.messages.fetch(state.messageId); }
        catch (err) { if (err.code !== 10008) throw err; }
    }
    if (message?.author.id === botId) await message.edit(launcher());
    else {
        message = await controls.send(launcher());
        state.messageId = message.id;
        save(state);
    }
    return { controls, logs, chat };
}

export function setupHandler(config, state, activate) {
    let busy = false;
    return async i => {
        const reply = content => i.reply({ flags: MessageFlags.Ephemeral, content });
        if (i.guildId !== config.guildId || !config.userIds.includes(i.user.id) ||
            !i.memberPermissions?.has(P.ManageGuild))
            return reply('Setup requires a listed operator with Manage Server.');
        if (busy) return reply('Setup is already running.');
        busy = true;
        try {
            await i.deferReply({ flags: MessageFlags.Ephemeral });
            const { controls, logs, chat } = await provision(i.guild, config, state);
            activate(controls.id, logs, chat);
            await i.editReply('Ready. Open <#' + controls.id + '> for controls and <#' + logs.id + '> for logs. Game chat is in <#' + chat.id + '>.');
        } catch (err) {
            console.error('Discord setup failed.', Number(err.code) || 'Check the channel permissions and local state.');
            if (!i.deferred) return;
            await i.editReply(err.message === 'privacy'
                ? 'A saved channel was moved or its access changed. Restore private access for the bot and listed operators, then rerun /setup.'
                : 'Setup could not finish. Check Manage Channels, View Channel, Read Message History, Send Messages, Embed Links and Attach Files, then run /setup again.');
        } finally {
            busy = false;
        }
    };
}
