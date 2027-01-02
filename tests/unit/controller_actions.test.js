import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { buildCommand, getCommandSpec } from '../../src/agent/commands/index.js';
import { installPull } from '../../src/agent/modules/pearl.js';
import { tryingToMove } from '../../src/agent/modules/recovery.js';
import { rowOrder } from '../../src/agent/modules/farm.js';
import { uploadFile, slashAction } from '../../src/discord/modules.js';
import { interact } from '../../src/discord/panel.js';

test('recovery ignores seed generation, trading windows and idle tasks', () => {
    const bot = { entity: {}, pathfinder: {}, getControlState: () => false };
    assert.equal(tryingToMove(bot), false);
    bot.pathfinder.goal = {};
    assert.equal(tryingToMove(bot), true);
    bot.searchingSeed = true;
    assert.equal(tryingToMove(bot), false);
    bot.searchingSeed = false;
    bot.currentWindow = {};
    assert.equal(tryingToMove(bot), false);
    bot.currentWindow = null;
    bot.interrupt_code = true;
    assert.equal(tryingToMove(bot), false);
});

test('a vertical field sweeps the nearest row first and reverses at the end', () => {
    const points = [5, 3, 4].flatMap(z => [1, 2].map(x => new Vec3(x, 0, z)));
    const ordered = rowOrder(points, new Vec3(3, 0, 6));
    assert.deepEqual(ordered.map(p => [p.x, p.z]), [[2,5],[2,4],[2,3],[1,3],[1,4],[1,5]]);
});

test('controller and game command parser accept all or a bounded quantity', () => {
    const trade = amount => buildCommand('trade', { amount, item: 'mending' });
    assert.deepEqual(trade('ALL').args, ['mending', 'all', 'emerald', 64, true]);
    assert.equal(trade('12').args[1], 12);
    for (const amount of ['-1', '10.3', 'unlimited', '257']) assert.ok(trade(amount).error);
    assert.ok(buildCommand('farm', { crop: 'carrots', amount: 'all' }).error);
    assert.equal(getCommandSpec().find(c => c.name === 'trade').params[1].type, 'string');
});

test('ignore public chat, system lookalikes and an unrelated sender UUID', () => {
    const bot = new EventEmitter();
    bot.players = { Alex: { username: 'Alex', uuid: 'trusted' } };
    let calls = 0;
    installPull({ bot, actions: { runAction: () => calls++ } });
    const msg = { translate: 'commands.message.display.incoming', json: { with: [{ text: 'Alex' }, 'pull'] } };
    bot.emit('message', msg, 'system', 'trusted');
    bot.emit('message', { ...msg, translate: 'chat.type.text' }, 'chat', 'trusted');
    bot.emit('message', msg, 'chat', 'different');
    bot.emit('message', msg, 'chat', null);
    assert.equal(calls, 0);
});

test('Discord uploads pass binary data to the dashboard and reject invalid files', async () => {
    const bytes = Buffer.from([31, 139, 8, 0]);
    const file = { name: 'cabin.schem', url: 'https://cdn.discordapp.com/attachments/1/2/cabin.schem', size: bytes.length };
    const server = { ask: (event, agent, payload) => {
        assert.equal(event, 'upload-schematic');
        assert.equal(agent, 'bot');
        assert.deepEqual(payload.content, bytes);
        assert.equal(payload.filename, file.name);
        return { fileName: 'cabin.json' };
    } };
    const download = () => ({ ok: true, arrayBuffer: () => bytes });
    assert.equal((await uploadFile(server, 'bot', file, download)).fileName, 'cabin.json');
    for (const patch of [{ url: 'http://localhost/test' }, { size: 10 ** 8 }, { size: 1 }, { name: 'notes.exe' }])
        await assert.rejects(uploadFile(server, 'bot', { ...file, ...patch }, download));
});

test('offline dashboard and connection commands select a specific agent', async () => {
    const server = { agents: [{ name: 'agent', in_game: false }], ask: (event, name) => {
        assert.equal(name, 'agent');
        assert.equal(event, 'start-agent');
    } };
    const result = await slashAction(server, { commandName: 'control', options: { data: [{ name: 'action', value: 'connect' }] } });
    assert.match(result.result, /connect requested/);
    let modal;
    await interact({ user: { id: 'u' }, guildId: 'g', channelId: 'c', isChatInputCommand: () => false,
        customId: 'mc::upload:', showModal: m => { modal = m; } }, server, { userIds: ['u'], guildId: 'g', channelId: 'c' });
    assert.equal(modal.components[0].component.custom_id, 'file');
    assert.match(modal.custom_id, /agent:saveFile/);
});
