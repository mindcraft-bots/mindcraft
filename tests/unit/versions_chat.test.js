import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import data from 'minecraft-data';
import { chooseVersion } from '../../src/mindcraft/versions.js';
import { proxyArgs } from '../../src/mindcraft/viaproxy.js';
import { gameLine, sendGameLine, listenToGame } from '../../src/agent/game_chat.js';
import { slashAction } from '../../src/discord/modules.js';
import { authorized, redact } from '../../src/discord/config.js';

test('Java releases resolve by protocol, including shared patch versions and translated clients', () => {
    const supported = data.versions.pc.filter(v => v.version >= 735 && v.version <= 778 &&
        /^\d+\.\d+(\.\d+)?$/.test(v.minecraftVersion));
    assert.ok(supported.length >= 40);
    for (const v of supported) {
        const plan = chooseVersion(v.minecraftVersion);
        const automatic = chooseVersion('auto', { protocol: v.version, version: 'Paper' });
        assert.equal(automatic.client, plan.client);
        assert.ok(data(plan.client).protocol);
        if (!plan.translate) assert.equal(data(plan.client).version.version, v.version);
    }
    assert.deepEqual(chooseVersion('auto', { protocol: 777 }), { version: '26.3', client: '1.21.11', translate: true });
    assert.equal(chooseVersion('26.4.1').translate, true);
    assert.throws(() => chooseVersion('auto', null));
    assert.throws(() => chooseVersion('99.9'));
});

test('proxy binds to loopback and never silently drops Microsoft authentication', () => {
    const settings = { host: 'example.com', port: 25565, auth: 'microsoft' };
    assert.throws(() => proxyArgs(settings, 12345), /Sign in/);
    const args = proxyArgs({ ...settings, account: 0 }, 12345);
    assert.ok(args.includes('127.0.0.1:12345'));
    assert.ok(args.includes('ACCOUNT'));
    assert.ok(args.includes('example.com:25565'));
});

test('direct chat separates commands from messages and limits bursts', () => {
    const lines = [];
    const bot = Object.assign(new EventEmitter(), { entity: {}, _client: { state: 'play' }, chat: x => lines.push(x) });
    sendGameLine(bot, { kind: 'command', text: '/list' });
    assert.throws(() => sendGameLine(bot, { kind: 'chat', text: 'too fast' }), /Wait/);
    assert.throws(() => sendGameLine({}, { kind: 'chat', text: 'hello' }), /spawn/);
    listenToGame(bot, x => lines.push(x));
    bot.emit('messagestr', 'action bar', 'game_info');
    bot.emit('messagestr', 'players', 'system');
    assert.deepEqual(lines, ['/list', 'players']);
    assert.equal(gameLine({ kind: 'whisper', player: 'Alex', text: 'hi' }), '/msg Alex hi');
    assert.throws(() => gameLine({ kind: 'whisper', player: '@a', text: 'hi' }));
    for (const text of ['\n', ' /kill', 'a\n/list', 'a'.repeat(257)])
        assert.throws(() => gameLine({ kind: 'chat', text }));
    assert.throws(() => gameLine({ kind: 'command', text: 'list' }));
    assert.doesNotMatch(redact('/login secretphrase'), /secretphrase/);
});

test('only listed operators can use the second channel, slash sends bypass tasks', async () => {
    const config = { guildId: 'guild', userIds: ['owner'], channelId: 'controls', chatChannelId: 'game' };
    const i = { guildId: 'guild', channelId: 'game', user: { id: 'owner' } };
    assert.equal(authorized(i, config), true);
    assert.equal(authorized({ ...i, user: { id: 'unknown' } }, config), false);
    const server = { agents: [{ name: 'Alex', in_game: true }], ask: (...args) => args };
    for (const [commandName, kind] of [['msg', 'whisper'], ['gamecmd', 'command'], ['chat', 'chat']]) {
        const text = kind === 'command' ? '/list' : 'hi';
        const data = [{ name: kind === 'command' ? 'command' : 'text', value: text }];
        if (kind === 'whisper') data.push({ name: 'player', value: 'Steve' });
        const [event, agent, line] = await slashAction(server, { commandName, options: { data } });
        assert.equal(event, 'game-send');
        assert.equal(agent, 'Alex');
        assert.equal(gameLine(line), kind === 'whisper' ? '/msg Steve hi' : text);
    }
});
