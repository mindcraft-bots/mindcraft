import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PermissionsBitField, PermissionFlagsBits as P } from 'discord.js';
import { provision, setupHandler } from '../../src/discord/setup.js';
import { validateConfig, authorized } from '../../src/discord/config.js';
import { interact } from '../../src/discord/panel.js';

const config = { guildId: '111111111111111111', token: 'test', userIds: ['222222222222222222'] };
const client = { user: { id: '333333333333333333' } };

function mockGuild() {
    const channels = new Map();
    let counter = 0;
    return {
        id: config.guildId, client, members: { me: { permissions: new PermissionsBitField(P.Administrator) } },
        channels: {
            fetch: () => channels,
            create({ parent, name, type, permissionOverwrites }) {
                const cache = new Map(permissionOverwrites.map(o => [o.id, {
                    id: o.id, allow: new PermissionsBitField(o.allow), deny: new PermissionsBitField(o.deny),
                }]));
                const channel = {
                    client, id: String(++counter), guildId: config.guildId, name, type, parentId: parent,
                    permissionOverwrites: { cache }, sends: 0, edits: 0,
                    messages: { fetch: () => channel.message },
                    send(payload) {
                        channel.sends++;
                        channel.payload = payload;
                        channel.message = { id: 'message', author: client.user, edit() { channel.edits++; } };
                        return channel.message;
                    },
                };
                channels.set(channel.id, channel);
                return channel;
            },
        },
    };
}

test('setup accepts blank channel IDs but requires a trusted operator with Manage Server', async () => {
    validateConfig(config);
    const interaction = { user: { id: config.userIds[0] }, guildId: config.guildId, reply: r => r };
    assert.equal(authorized(interaction, config), false);
    const handle = setupHandler(config, {}, () => assert.fail('unexpected setup'));
    const admin = { memberPermissions: new PermissionsBitField(P.ManageGuild) };
    for (const user of [interaction, { ...interaction, ...admin, user: { id: 'other' } },
        { ...interaction, ...admin, guildId: 'other' }]) {
        const response = await handle(user);
        assert.equal(response.flags, 64);
        assert.match(response.content, /Manage Server/);
    }
});

test('setup creates a private category, three channels and one reusable launcher with private replies', async () => {
    const guild = mockGuild();
    let state = { guildId: config.guildId };
    const save = current => { state = { ...current }; };
    const { controls, logs, chat } = await provision(guild, config, state, save);
    const channels = guild.channels.fetch();
    assert.equal(channels.size, 4);
    assert.equal(controls.parentId, logs.parentId);
    assert.equal(chat.id, state.chatChannelId);
    assert.equal(chat.parentId, controls.parentId);
    for (const ch of channels.values()) {
        const rules = ch.permissionOverwrites.cache;
        assert.ok(rules.get(guild.id).deny.has(P.ViewChannel));
        assert.ok(rules.get(config.userIds[0]).allow.has(P.ViewChannel));
        assert.ok(rules.get(client.user.id).allow.has(P.SendMessages));
    }
    assert.equal(state.messageId, 'message');
    assert.ok(!('token' in state));
    await provision(guild, config, state, save);
    assert.equal(controls.sends, 1);
    assert.equal(controls.edits, 1);
    assert.equal(channels.size, 4);
    const i = {
        guildId: config.guildId, user: { id: config.userIds[0] }, channelId: controls.id,
        isChatInputCommand: () => false, customId: controls.payload.components[0].components[0].custom_id,
        deferReply(opts) { this.flags = opts.flags; }, editReply(payload) { this.panel = payload; },
    };
    await interact(i, { agents: [] }, { ...config, channelId: controls.id });
    assert.equal(i.flags, 64);
    assert.ok(i.panel.components.length);
    channels.delete(logs.id);
    const replacement = await provision(guild, config, state, save);
    assert.notEqual(replacement.logs.id, logs.id);
    assert.equal(channels.size, 4);
    controls.permissionOverwrites.cache.delete(guild.id);
    await assert.rejects(provision(guild, config, state, save), /privacy/);
});
