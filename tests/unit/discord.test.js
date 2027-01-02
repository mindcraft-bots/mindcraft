import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { Buffer } from 'node:buffer';
import { io } from 'socket.io-client';
import { Client, ComponentType } from 'discord.js';
import { createMindServer, registerAgent, closeMindServer } from '../../src/mindcraft/mindserver.js';
import { connectDashboard, logStream } from '../../src/discord/mindserver.js';
import { authorized, validateConfig, settingPatch, redact } from '../../src/discord/config.js';
import { interact, panel } from '../../src/discord/panel.js';

const config = {
    guildId: '123456789012345678', channelId: '222222222222222222',
    userIds: ['333333333333333333'], token: 'test',
};
function interaction(customId, values, inputs = {}) {
    return {
        customId, values, ...config, user: { id: config.userIds[0] },
        isChatInputCommand: () => !customId, commandName: 'mindcraft',
        isMessageComponent: () => !!customId,
        deferReply(opts) { this.flags = opts.flags; this.deferred = true; },
        deferUpdate() { this.deferred = true; },
        editReply(res) { this.answer = res; },
        reply(res) { this.answer = res; },
        showModal(modal) { this.modal = modal; },
        fields: {
            getTextInputValue: key => inputs[key],
            fields: Object.entries(inputs).map(([customId, value]) => ({ customId, value })),
        },
    };
}

test('rejects empty access lists, other users, DMs, and the wrong server or channel', async () => {
    assert.equal(validateConfig(config), config);
    assert.throws(() => validateConfig({ ...config, userIds: [] }));
    assert.throws(() => validateConfig({ ...config, channelId: 1234 }));
    for (const denied of [{ guildId: null }, { guildId: 'wrong' }, { channelId: 'wrong' }, { user: { id: 'wrong' } }]) {
        const i = Object.assign(interaction('mc:Andy:stop-agent:'), denied);
        assert.equal(authorized(i, config), false);
        await interact(i, null, config);
        assert.equal(i.answer.flags, 64);
    }
});

test('typed settings preserve values and reject invalid controls', () => {
    assert.deepEqual(settingPatch('chat_ingame', 'false'), { chat_ingame: false });
    assert.deepEqual(settingPatch('only_chat_with', '["Steve"]'), { only_chat_with: ['Steve'] });
    assert.deepEqual(settingPatch('profile.cooldown', '20'), { profile: { cooldown: 20 } });
    for (const [key, value] of [['__proto__', 'x'], ['port', '70000'], ['auth', 'invalid'],
        ['blocked_actions', 'bad'], ['ai_requests_per_minute', '-1'], ['chat_ingame', 'maybe']])
        assert.throws(() => settingPatch(key, value));
    assert.ok(!redact('{"api_key":"abc"}').includes('abc'));
});

test('bounded live batches suppress mentions and redact credentials', async () => {
    const sent = [];
    const stream = logStream(msg => sent.push(msg));
    for (let n = 0; n < 102; n++) stream.push('@everyone password=abcd');
    await stream.flush();
    assert.equal(sent.length, 1);
    assert.ok(sent[0].content.length <= 2000);
    assert.match(sent[0].content, /2 lines omitted/);
    assert.doesNotMatch(sent[0].content, /abcd/);
    assert.deepEqual(sent[0].allowedMentions.parse, []);
});

test('private panel controls the same agent, commands, settings and records over real sockets', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'mindcraft-discord-'));
    const http = createMindServer(false, 0, { bots_dir: dir, sessions_dir: join(dir, 'sessions') });
    await once(http, 'listening');
    const port = http.address().port;
    const server = connectDashboard(port, () => {});
    const bot = io('http://127.0.0.1:' + port);
    t.after(async () => { bot.disconnect(); server.socket.disconnect(); await closeMindServer(); });
    await Promise.all([once(server.socket, 'connect'), once(bot, 'connect')]);
    registerAgent({ profile: { name: 'Andy', model: 'mock' }, chat_ingame: true, port: 25565 });
    let last, restarted = false;
    const modes = [{ name: 'defense', on: true, description: 'Fight' }];
    bot.on('get-full-state', done => done({
        gameplay: { health: 15, hunger: 16, position: { x: 1, y: 2, z: 3 } },
        action: { current: 'idle' }, nearby: { humanPlayers: [] }, modes: { list: modes },
    }));
    bot.on('get-commands', done => done([{ name: 'follow', params: [{ name: 'target' }, { name: 'seconds' }] }]));
    bot.on('get-view-frame', done => done({ frame: Buffer.from('jpeg') }));
    bot.on('run-command', (from, command, done) => { last = command; done({ result: 'done' }); });
    bot.on('run-task', (task, done) => { last = task; done({ result: 'ok' }); });
    bot.on('set-mode', (key, on, done) => { modes[0].on = on; done({ modes }); });
    bot.on('restart-agent', () => { restarted = true; });
    bot.emit('login-agent', 'Andy');
    while (!server.agents[0]?.in_game) await once(server.socket, 'agents-status');
    async function click(...args) {
        const i = interaction(...args);
        await interact(i, server, config);
        return i;
    }
    const home = await click();
    assert.equal(home.flags, 64);
    assert.equal((await click('mc:Andy:view:')).answer.files[0].attachment.toString(), 'jpeg');
    assert.match(home.answer.embeds[0].description, /15\/20/);
    bot.on('game-send', (line, done) => { last = line; done({ result: 'sent' }); });
    const compose = await click('mc::compose:whisper');
    await click(compose.modal.custom_id, [], { Player: 'Steve', Text: 'hello' });
    assert.deepEqual(last, { kind: 'whisper', player: 'Steve', text: 'hello' });
    const incoming = once(server.socket, 'game-chat');
    server.socket.emit('game-chat', 'spoofed');
    bot.emit('game-chat', '<Steve> hello');
    assert.deepEqual(await incoming, ['Andy', '<Steve> hello']);
    assert.match((await panel(server, 'Andy', 'game')).embeds[0].description, /Steve/);
    const chat = await click('mc:Andy:chat:');
    const delivered = once(bot, 'send-message');
    await click(chat.modal.custom_id, [], { 'Minecraft username': 'Alex', Message: 'follow me' });
    assert.deepEqual((await delivered)[0], { from: 'Alex', message: 'follow me' });
    const buttons = home.answer.components[1].components;
    assert.equal(buttons.length, 5);
    const client = new Client({ intents: [] });
    for (const b of buttons) {
        const { modal } = await click(b.custom_id);
        const raw = client.options.jsonTransformer(modal);
        assert.equal(raw.components[0].type, ComponentType.Label);
        await click(raw.custom_id, [], { Details: 'some details' });
        assert.equal(last.kind, b.custom_id.split(':').at(-1));
    }
    await client.destroy();
    const form = await click('mc:Andy:command:', ['follow']);
    await click(form.modal.custom_id, [], { target: 'Alex', seconds: '60' });
    assert.deepEqual(last, { name: 'follow', params: { target: 'Alex', seconds: '60' } });
    await click('mc:Andy:quick:stop');
    assert.equal(last.name, 'stop');
    await click('mc:Andy:mode:', ['0/defense']);
    const field = await click('mc:Andy:field:', ['ai_requests_per_minute']);
    await click(field.modal.custom_id, [], { ai_requests_per_minute: '2' });
    const { settings } = await server.ask('get-settings', 'Andy');
    assert.equal(settings.ai_requests_per_minute, 2);
    assert.equal(settings.profile.model, 'mock');
    assert.equal(settings.profile.modes.defense, false);
    assert.equal(restarted, true);
    const output = once(server.socket, 'firehose');
    bot.emit('bot-output', 'Andy', 'harvested carrots');
    await output;
    assert.match((await panel(server, 'Andy', 'logs')).embeds[0].description, /harvested carrots/);
    for (const view of ['home', 'modules', 'game', 'settings', 'modes', 'commands', 'sessions', 'logs', 'history', 'messages', 'schematics']) {
        const payload = await panel(server, 'Andy', view);
        const ids = new Set();
        assert.ok(payload.components.length <= 5);
        for (const row of payload.components) for (const c of row.components) {
            assert.ok(row.components.length <= 5);
            assert.ok(!ids.has(c.custom_id), view + ' duplicate ' + c.custom_id);
            ids.add(c.custom_id);
            assert.ok(c.custom_id.length <= 100);
            if (c.options) assert.ok(c.options.length && c.options.length <= 25);
        }
    }
    registerAgent({ profile: { name: 'Alex' } });
    const joining = io('http://127.0.0.1:' + port);
    joining.emit('connect-agent-process', 'Alex');
    while (!server.agents.find(a => a.name === 'Alex')?.socket_connected) await once(server.socket, 'agents-status');
    joining.disconnect();
    await once(server.socket, 'agents-status');
    assert.equal(server.agents.find(a => a.name === 'Alex').socket_connected, false);
});
