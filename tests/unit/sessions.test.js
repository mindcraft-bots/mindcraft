// Saving and loading sessions: the files (sessions.js), the firehose carried on from a save, and the MindServer's
// save, load and autosave over its socket, with a stand-in for what starts and stops agent processes. No Minecraft
// server, no model and no agent process: the "agents" here are folders of files and the settings held for them.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, utimesSync } from 'fs';
import os from 'os';
import path from 'path';
import { io as connect } from 'socket.io-client';

// the working copy and the saves are ./bots and ./sessions: both in a folder of this test's own
process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-sessions-')));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

const sessions = await import('../../src/mindcraft/sessions.js');
const firehose = await import('../../src/mindcraft/firehose.js');
const mindserver = await import('../../src/mindcraft/mindserver.js');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const read = (file) => readFileSync(file, 'utf8');
const WORLD = { host: '127.0.0.1', port: 25565, minecraft_version: 'auto', auth: 'offline' };
const settingsFor = (name, more = {}) => ({ ...WORLD, base_profile: 'survival', init_message: 'Say hello.', profile: { name, model: 'test-model' }, ...more });

/** An agent's folder as a running agent leaves it. */
function botFiles(name, memory = 'first') {
    write(`bots/${name}/memory.json`, JSON.stringify({ memory }));
    write(`bots/${name}/histories/one.json`, '[]');
    write(`bots/${name}/last_profile.json`, JSON.stringify({ name }));
    write(`bots/${name}/output.log`, 'started\n');
}

test('a save holds every agent\'s folder, its settings, the world and the conversations', () => {
    botFiles('ann'); botFiles('bo');
    const saved = sessions.saveSession({
        name: 'files', world: WORLD, conversations: { '*': [{ from: 'ann', message: 'hi' }] },
        agents: [{ name: 'ann', settings: settingsFor('ann') }, { name: 'bo', settings: settingsFor('bo') }],
    });
    assert.equal(saved.name, 'files');
    assert.equal(read('sessions/files/bots/ann/memory.json'), read('bots/ann/memory.json'));
    assert.equal(read('sessions/files/bots/bo/histories/one.json'), '[]');
    assert.ok(existsSync('sessions/files/bots/ann/output.log'));
    const session = sessions.readSession('files');
    assert.deepEqual(session.world, WORLD);
    assert.deepEqual(session.agents.map(agent => agent.name), ['ann', 'bo']);
    assert.equal(session.agents[0].settings.profile.model, 'test-model');
    assert.deepEqual(JSON.parse(read('sessions/files/conversations.json'))['*'][0].message, 'hi');
    assert.deepEqual(sessions.listSessions().map(s => s.name), ['files']);
    assert.deepEqual(sessions.listSessions()[0].agents, ['ann', 'bo']);
});

test('saving again copies only what changed, and drops what is gone', () => {
    const untouched = statSync('sessions/files/bots/bo/memory.json').mtimeMs;
    write('bots/ann/memory.json', JSON.stringify({ memory: 'second, and longer' }));
    write('bots/ann/histories/two.json', '[1]');
    rmSync('bots/ann/histories/one.json');
    assert.equal(sessions.syncDir('bots/bo', 'sessions/files/bots/bo'), 0, 'nothing of bo changed, and nothing was copied');
    sessions.saveSession({ name: 'files', world: WORLD, agents: [{ name: 'ann', settings: settingsFor('ann') }, { name: 'bo', settings: settingsFor('bo') }] });
    assert.match(read('sessions/files/bots/ann/memory.json'), /second/);
    assert.ok(existsSync('sessions/files/bots/ann/histories/two.json'));
    assert.ok(!existsSync('sessions/files/bots/ann/histories/one.json'));
    assert.equal(statSync('sessions/files/bots/bo/memory.json').mtimeMs, untouched);
    // a file of the same size written later is still seen as changed
    write('bots/bo/memory.json', JSON.stringify({ memory: 'FIRST' }));
    const later = new Date(Date.now() + 5000);
    utimesSync('bots/bo/memory.json', later, later);
    sessions.saveSession({ name: 'files', world: WORLD, agents: [{ name: 'ann', settings: settingsFor('ann') }, { name: 'bo', settings: settingsFor('bo') }] });
    assert.match(read('sessions/files/bots/bo/memory.json'), /FIRST/);
    // an agent that left the session leaves its save
    sessions.saveSession({ name: 'files', world: WORLD, agents: [{ name: 'ann', settings: settingsFor('ann') }] });
    assert.ok(!existsSync('sessions/files/bots/bo'));
});

test('an agent\'s output log is saved by adding what is new to its copy', () => {
    const agents = [{ name: 'log', settings: settingsFor('log') }];
    const big = 'x'.repeat(10000) + '\n';
    write('bots/log/output.log', big + 'first line\n');
    sessions.saveSession({ name: 'logs', world: WORLD, agents });
    assert.equal(read('sessions/logs/bots/log/output.log'), big + 'first line\n');
    // the copy is added to, not written again: something put at its start stays there
    writeFileSync('sessions/logs/bots/log/output.log', 'MARK' + (big + 'first line\n').slice(4));
    write('bots/log/output.log', big + 'first line\nsecond line\n');
    sessions.saveSession({ name: 'logs', world: WORLD, agents });
    assert.equal(read('sessions/logs/bots/log/output.log'), 'MARK' + (big + 'first line\nsecond line\n').slice(4));
    // a log that is not the copy's own continuation takes its place whole
    write('bots/log/output.log', 'y'.repeat(12000) + '\nanother log altogether, and longer\n');
    sessions.saveSession({ name: 'logs', world: WORLD, agents });
    assert.equal(read('sessions/logs/bots/log/output.log'), read('bots/log/output.log'));
    // and so does one that is shorter
    write('bots/log/output.log', 'started again\n');
    sessions.saveSession({ name: 'logs', world: WORLD, agents });
    assert.equal(read('sessions/logs/bots/log/output.log'), 'started again\n');
});

test('restoring puts the saved folders back and leaves other agents alone', () => {
    write('bots/ann/memory.json', JSON.stringify({ memory: 'after the save' }));
    write('bots/ann/stray.txt', 'made after the save');
    botFiles('cy', 'not in the session');
    const { session } = sessions.restoreSession('files');
    assert.deepEqual(session.agents.map(agent => agent.name), ['ann']);
    assert.match(read('bots/ann/memory.json'), /second/);
    assert.ok(!existsSync('bots/ann/stray.txt'));
    assert.match(read('bots/cy/memory.json'), /not in the session/);
    assert.match(read('bots/bo/memory.json'), /FIRST/, 'bo is no longer in the session, so its working folder is not touched');
});

test('a copy gets the next free count, and names are checked', () => {
    assert.equal(sessions.nextCopyName('files'), 'files_2');
    sessions.copySession('files', 'files_2');
    assert.equal(sessions.readSession('files_2').name, 'files_2');
    assert.equal(sessions.readSession('files_2').copied_from, 'files');
    assert.match(read('sessions/files_2/bots/ann/memory.json'), /second/);
    assert.equal(sessions.nextCopyName('files'), 'files_3');
    assert.equal(sessions.nextCopyName('files_2'), 'files_3', 'a copy of a copy counts on, and does not become files_2_2');
    for (const bad of ['', '../up', 'a/b', '.hidden', 'has space', 'x'.repeat(65), 'ends.', null]) assert.equal(sessions.validName(bad), false, String(bad));
    for (const good of ['run1', 'nether-run_3', 'a.b']) assert.equal(sessions.validName(good), true, good);
    assert.throws(() => sessions.saveSession({ name: '../up' }));
    assert.throws(() => sessions.readSession('nothing_here'), /no session named/);
});

test('the firehose is saved by adding to its copy, and carried on from a save', () => {
    firehose.startFirehose('bots/firehose_test.jsonl');
    firehose.logEvent('ann', 'one'); firehose.logEvent('bo', 'two');
    const info = firehose.firehoseInfo();
    sessions.saveSession({ name: 'hose', world: WORLD, agents: [], firehose: info });
    assert.equal(read('sessions/hose/firehose.jsonl').trim().split('\n').length, 2);
    firehose.logEvent('ann', 'three');
    sessions.saveSession({ name: 'hose', world: WORLD, agents: [], firehose: info });
    assert.deepEqual(read('sessions/hose/firehose.jsonl').trim().split('\n').map(line => JSON.parse(line).text), ['one', 'two', 'three']);

    // a new MindServer starts a new log. Loading the session carries the saved one on
    firehose.startFirehose('bots/firehose_test.jsonl');
    firehose.logEvent('cy', 'said after a restart, and not in the save');
    assert.notEqual(firehose.firehoseInfo().id, info.id);
    firehose.resumeFirehose('bots/firehose_test.jsonl', sessions.sessionFirehose('hose'), sessions.readSession('hose').firehose_id);
    assert.equal(firehose.firehoseInfo().count, 3);
    assert.equal(firehose.firehoseInfo().id, info.id);
    const four = firehose.logEvent('bo', 'four');
    assert.equal(four.n, 3);
    const page = firehose.firehosePage({});
    assert.deepEqual(page.events.map(event => event.text), ['one', 'two', 'three', 'four']);
    assert.deepEqual(page.senders, ['ann', 'bo']);
    assert.deepEqual(firehose.firehosePage({ from: ['bo'] }).events.map(event => event.n), [1, 3]);

    // a save over a session that holds another log takes the whole of the new one, not its tail
    firehose.startFirehose('bots/firehose_test.jsonl');
    for (const text of ['a', 'b', 'c', 'd', 'e']) firehose.logEvent('cy', text);
    sessions.saveSession({ name: 'hose', world: WORLD, agents: [], firehose: firehose.firehoseInfo() });
    assert.deepEqual(read('sessions/hose/firehose.jsonl').trim().split('\n').map(line => JSON.parse(line).text), ['a', 'b', 'c', 'd', 'e']);
    // with no saved log, a new one is started
    firehose.resumeFirehose('bots/firehose_test.jsonl', 'sessions/none/firehose.jsonl');
    assert.equal(firehose.firehoseInfo().count, 0);
});

// ---- the MindServer ----

/** Stands in for what starts and stops agent processes: it only notes what it was asked, and registers the agent. */
const control = {
    created: [], destroyed: [],
    createAgent(settings, options) {
        this.created.push({ ...JSON.parse(JSON.stringify(settings)), options });
        if (settings.profile.name === 'broken') return Promise.resolve({ success: false, error: 'no such server' });
        mindserver.registerAgent(settings);
        return Promise.resolve({ success: true, error: null });
    },
    destroyAgentAndWait(name) { this.destroyed.push(name); return Promise.resolve(); },
};
let server, serverUrl, socket;
let cleanupPromise;
const cleanup = () => cleanupPromise ??= (async () => { socket?.close(); if (server) await mindserver.closeMindServer(); })();
after(cleanup);

function connectClient(url) {
    const client = connect(url, { autoConnect: false, reconnection: false, timeout: 3000 });
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('Socket connection timed out')), 3000);
        function finish(error) {
            clearTimeout(timer);
            client.off('connect', onConnect);
            client.off('connect_error', onError);
            if (error) { client.close(); reject(error); }
            else resolve(client);
        }
        const onConnect = () => finish();
        const onError = error => finish(error);
        client.once('connect', onConnect);
        client.once('connect_error', onError);
        client.connect();
    });
}

const ask = (event, ...args) => socket.timeout(3000).emitWithAck(event, ...args);
let status = null, agents = [], reset = 0;
before(async () => {
    server = mindserver.createMindServer(false, 0, { agent_control: control, autosave_ms: 60 });
    try {
        if (!server.listening) await once(server, 'listening', { signal: AbortSignal.timeout(3000) });
        const { address, family, port } = server.address();
        serverUrl = `http://${family === 'IPv6' ? `[${address}]` : address}:${port}`;
        socket = await connectClient(serverUrl);
        socket.on('session-status', (s) => { status = s; });
        socket.on('agents-status', (a) => { agents = a; });
        socket.on('firehose-reset', () => { reset++; });
    } catch (error) {
        await cleanup();
        throw error;
    }
});

test('the MindServer saves the agents it holds, with their settings as they are now', async () => {
    botFiles('dee', 'dee before'); botFiles('eli', 'eli before');
    mindserver.registerAgent(settingsFor('dee'));
    mindserver.registerAgent(settingsFor('eli', { port: 25566 }));
    socket.emit('bot-output', 'dee', 'hello from dee');
    await sleep(50);

    assert.equal((await ask('save-session', { name: 'bad name' })).success, false);
    const saved = await ask('save-session', { name: 'run' });
    assert.equal(saved.success, true, saved.error);
    assert.equal(status.name, 'run');
    // a new session autosaves, until that is switched off for it, which it remembers
    assert.equal(status.autosave, true);
    assert.equal(sessions.readSession('run').autosave, true);
    assert.equal((await ask('set-autosave', false)).autosave, false);
    assert.equal(sessions.readSession('run').autosave, false);
    const session = sessions.readSession('run');
    assert.deepEqual(session.agents.map(agent => agent.name), ['dee', 'eli']);
    assert.equal(session.world.port, 25565, 'the world is the first agent\'s');
    assert.equal(session.agents[1].settings.port, 25566, 'and each agent keeps its own settings');
    assert.match(read('sessions/run/bots/dee/memory.json'), /dee before/);
    assert.match(read('sessions/run/firehose.jsonl'), /hello from dee/);

    const list = await ask('get-sessions');
    assert.ok(list.sessions.some(s => s.name === 'run' && s.agents.length === 2));
    assert.equal(list.current.name, 'run');
    // the agents' servers are in the status the page gets, for it to show the world, or that they differ
    await sleep(20);
    assert.deepEqual(agents.map(agent => agent.port), [25565, 25566]);
});

test('a save over another session has to be asked for, and one over the session in use does not', async () => {
    const again = await ask('save-session', { name: 'run' });
    assert.equal(again.success, true, 'the session in use is saved over without asking');
    const other = await ask('save-session', { name: 'files' });
    assert.equal(other.success, false);
    assert.equal(other.exists, true);
    assert.deepEqual(sessions.readSession('files').agents.map(agent => agent.name), ['ann'], 'and nothing was written');
    const forced = await ask('save-session', { name: 'files', overwrite: true, world: { ...WORLD, host: 'example.test' } });
    assert.equal(forced.success, true);
    assert.equal(sessions.readSession('files').world.host, 'example.test', 'the world given is the one kept');
    assert.equal(status.name, 'files');
    assert.equal((await ask('save-session', { name: 'run', overwrite: true })).success, true);
});

test('loading stops the agents there are and starts the saved ones from their saved settings and files', async () => {
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee after the save' }));
    mindserver.registerAgent(settingsFor('fay'));
    control.created.length = 0; control.destroyed.length = 0;
    socket.emit('bot-output', 'fay', 'said after the save');
    await sleep(50);

    const loaded = await ask('load-session', { name: 'run', copy: false, world: { port: 25570 } });
    assert.equal(loaded.success, true, loaded.error);
    assert.equal(loaded.name, 'run');
    assert.deepEqual(control.destroyed.sort(), ['dee', 'eli', 'fay']);
    assert.deepEqual(control.created.map(s => s.profile.name), ['dee', 'eli']);
    assert.ok(control.created.every(s => s.port === 25570 && s.host === '127.0.0.1'), 'the world given replaces the saved one');
    assert.ok(control.created.every(s => s.options.load_memory === true && s.options.init_message === null), 'each starts with its memory and without a prompt');
    assert.ok(control.created.every(s => /loaded from a save/.test(s.options.note)), 'and with a note that it was loaded, for its recent behaviors log');
    assert.ok(control.created.every(s => s.init_message === 'Say hello.' && !('load_memory' in s)), 'and its own settings are as they were saved');
    assert.equal(control.created[0].profile.model, 'test-model');
    assert.match(read('bots/dee/memory.json'), /dee before/);
    assert.deepEqual(agents.map(agent => agent.name), ['dee', 'eli'], 'fay is gone from the page');
    assert.equal(status.name, 'run');
    assert.equal(status.busy, false);
    // the firehose is the saved one again
    assert.ok(reset > 0);
    const page = await ask('get-firehose', {});
    assert.deepEqual(page.events.map(event => event.text), ['hello from dee']);
    assert.equal((await ask('load-session', { name: 'nothing_here' })).success, false);
});

test('loading as a new copy leaves the session it came from as it was', async () => {
    const before = read('sessions/run/session.json');
    const loaded = await ask('load-session', { name: 'run', copy: true });
    assert.equal(loaded.success, true, loaded.error);
    assert.equal(loaded.name, 'run_2');
    assert.equal(status.name, 'run_2');
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee in the copy' }));
    assert.equal((await ask('save-session', { name: 'run_2' })).success, true);
    assert.match(read('sessions/run_2/bots/dee/memory.json'), /in the copy/);
    assert.match(read('sessions/run/bots/dee/memory.json'), /dee before/);
    assert.equal(read('sessions/run/session.json'), before);
    assert.equal((await ask('load-session', { name: 'run', copy: true })).name, 'run_3');
});

test('an agent that does not start is reported, and the others are loaded', async () => {
    mindserver.registerAgent(settingsFor('broken'));
    assert.equal((await ask('save-session', { name: 'partly', overwrite: true })).success, true);
    const loaded = await ask('load-session', { name: 'partly', copy: false });
    assert.equal(loaded.success, true);
    assert.equal(loaded.failed.length, 1);
    assert.match(loaded.failed[0], /broken: no such server/);
    assert.deepEqual(agents.map(agent => agent.name), ['dee', 'eli']);
});

test('ending a session saves it a last time if asked, and leaves the agents running unsaved', async () => {
    assert.equal(status.name, 'partly');
    assert.equal((await ask('set-autosave', true)).autosave, true);
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee, at the end' }));
    control.destroyed.length = 0;
    const ended = await ask('end-session', { save: true, remove: false });
    assert.equal(ended.success, true, ended.error);
    assert.equal(ended.ended, 'partly');
    assert.match(read('sessions/partly/bots/dee/memory.json'), /at the end/);
    assert.equal(status.name, null);
    assert.equal(status.autosave, false, 'autosave goes off with the session');
    assert.deepEqual(control.destroyed, []);
    assert.deepEqual(agents.map(agent => agent.name), ['dee', 'eli']);
    // nothing is saved to it any more
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee, after the end' }));
    await sleep(200);
    assert.match(read('sessions/partly/bots/dee/memory.json'), /at the end/);
    assert.equal((await ask('end-session', {})).success, false, 'there is no session to end twice');
    assert.equal((await ask('set-autosave', true)).autosave, false, 'and none to autosave to');
});

test('ending without a save writes nothing, and removing the bots leaves nothing running', async () => {
    assert.equal((await ask('save-session', { name: 'partly' })).success, false, 'a session that was ended is another session again: its name is taken');
    assert.equal((await ask('save-session', { name: 'ending' })).success, true);
    assert.equal((await ask('set-autosave', false)).autosave, false, 'on for a new session, and off for this test');
    socket.emit('bot-output', 'dee', 'said in the session that ends');
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee, never saved' }));
    await sleep(50);
    const before = read('sessions/ending/session.json');
    control.destroyed.length = 0; reset = 0;
    const ended = await ask('end-session', { save: false, remove: true });
    assert.equal(ended.success, true, ended.error);
    assert.equal(read('sessions/ending/session.json'), before);
    assert.doesNotMatch(read('sessions/ending/bots/dee/memory.json'), /never saved/);
    assert.deepEqual(control.destroyed.sort(), ['dee', 'eli']);
    assert.deepEqual(agents, []);
    assert.equal(status.name, null);
    assert.ok(reset > 0);
    assert.equal((await ask('get-firehose', {})).total, 0, 'the firehose starts again');
    assert.match(read('bots/dee/memory.json'), /never saved/, 'the working folder is left as it is');
    // for the tests after this one
    mindserver.registerAgent(settingsFor('dee'));
    mindserver.registerAgent(settingsFor('eli'));
    assert.equal((await ask('save-session', { name: 'partly', overwrite: true })).success, true);
});

test('autosave writes the session over itself, and only while it is on', async () => {
    assert.equal((await ask('set-autosave', true)).autosave, true);
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee, autosaved' }));
    await sleep(250);
    assert.match(read('sessions/partly/bots/dee/memory.json'), /autosaved/);
    assert.equal((await ask('set-autosave', false)).autosave, false);
    await sleep(100);
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee, with autosave off' }));
    await sleep(250);
    assert.match(read('sessions/partly/bots/dee/memory.json'), /autosaved/);
});

test('a saved session\'s firehose and conversations are read without loading it', async () => {
    const before = await ask('get-firehose', {});
    const log = await ask('get-saved-firehose', 'run', {});
    assert.ok(log.events.some(event => event.from === 'dee' && event.text === 'hello from dee'), JSON.stringify(log));
    assert.equal(log.total, log.events.length);
    assert.deepEqual(log.senders, ['dee']);
    assert.equal((await ask('get-saved-firehose', 'run', { text: 'no such words' })).events.length, 0);
    assert.equal((await ask('get-saved-firehose', 'run', { from: ['dee'], text: 'HELLO' })).events.length, 1);
    assert.match((await ask('get-saved-firehose', 'never_saved', {})).error, /no session/);
    assert.match((await ask('get-saved-firehose', '../bots', {})).error, /name/);

    const saved = await ask('get-saved-bot-messages', 'run');
    assert.deepEqual(saved.records, JSON.parse(read('sessions/run/conversations.json')));
    assert.match((await ask('get-saved-bot-messages', 'never_saved')).error, /no session/);

    // and nothing changed for what is running
    assert.equal(status.name, 'partly');
    assert.deepEqual(await ask('get-firehose', {}), before);
});

test('bot histories are read a page at a time, from the working folders or from a save', async () => {
    const turn = (i, time) => ({ role: i % 2 ? 'assistant' : 'user', content: 'turn ' + i, ...(time ? { time } : {}) });
    write('bots/dee/histories/one.json', '[]');
    write('bots/dee/histories/12-1-2026_6-11-50PM.json', JSON.stringify([turn(0), turn(1), turn(2)]));
    const early = new Date(Date.now() - 60000);
    utimesSync('bots/dee/histories/12-1-2026_6-11-50PM.json', early, early);
    write('bots/dee/histories/12-1-2026_7-00-00PM.json', JSON.stringify([turn(3, 1000), turn(4, 2000)]));
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee', turns: [turn(5, 3000), turn(6, 4000)] }));

    const all = await ask('get-bot-history', '', { bot: 'dee' });
    assert.equal(all.error, undefined, all.error);
    assert.equal(all.bots.find(bot => bot.name === 'dee').total, 7);
    assert.deepEqual(all.turns.map(t => t.content), [0, 1, 2, 3, 4, 5, 6].map(i => 'turn ' + i), 'the files in the order written, then what is in context');
    assert.deepEqual(all.turns.map(t => t.live), [false, false, false, false, false, true, true]);
    assert.deepEqual(all.turns.map(t => t.time), [null, null, null, 1000, 2000, 3000, 4000]);
    assert.equal(new Date(all.turns[0].opens).getHours(), 18, 'a file says when it was started');
    assert.ok(all.turns[3].opens > all.turns[0].opens && all.turns[1].opens === undefined && all.turns[5].opens === undefined);
    assert.equal(all.next, 0);

    const last = await ask('get-bot-history', '', { bot: 'dee', limit: 3 });
    assert.deepEqual(last.turns.map(t => t.n), [4, 5, 6]);
    assert.equal(last.next, 4);
    const earlier = await ask('get-bot-history', '', { bot: 'dee', limit: 3, before: last.next });
    assert.deepEqual(earlier.turns.map(t => t.n), [1, 2, 3]);
    assert.equal(earlier.turns[2].opens > 0, true);
    // no bot named, or one that is not there: the first
    assert.equal((await ask('get-bot-history', '', { bot: '../../etc' })).bot, all.bots[0].name);

    // a save is read as it was saved, without loading it
    assert.equal((await ask('save-session', { name: 'told' })).success, true);
    write('bots/dee/memory.json', JSON.stringify({ memory: 'dee', turns: [turn(5, 3000), turn(6, 4000), turn(7, 5000)] }));
    assert.equal((await ask('end-session', { save: false })).success, true);
    assert.equal((await ask('get-bot-history', 'told', { bot: 'dee' })).total, 7);
    assert.equal((await ask('get-bot-history', '', { bot: 'dee' })).total, 8);
    assert.match((await ask('get-bot-history', 'never_saved', {})).error, /no session/);
    assert.match((await ask('get-bot-history', '../bots', {})).error, /name/);
});

test('autosave is on for a session unless it was saved with it off, and loading keeps the choice', async () => {
    assert.equal((await ask('save-session', { name: 'auto' })).success, true);
    assert.equal(status.autosave, true, 'on for a new session');
    assert.equal((await ask('end-session', { save: false })).success, true);
    assert.equal(status.autosave, false, 'nothing to save to');
    assert.equal(sessions.readSession('auto').autosave, true, 'ending does not switch it off for the session');
    assert.equal((await ask('load-session', { name: 'auto', copy: false })).success, true);
    assert.equal(status.autosave, true, 'loads as it was saved');

    assert.equal((await ask('set-autosave', false)).autosave, false);
    assert.equal(sessions.readSession('auto').autosave, false, 'switching it off is kept with the session');
    assert.equal((await ask('end-session', { save: true })).success, true);
    const loaded = await ask('load-session', { name: 'auto', copy: true });
    assert.equal(loaded.name, 'auto_2');
    assert.equal(status.autosave, false, 'and so loads off, in a copy too');
    // saving over a session that was saved with it off leaves it off
    assert.equal((await ask('end-session', { save: false })).success, true);
    assert.equal((await ask('save-session', { name: 'auto', overwrite: true })).success, true);
    assert.equal(status.autosave, false);
});

test('a mode an agent switches itself is kept in its settings, and so in a save', async (t) => {
    const as_agent = await connectClient(serverUrl);
    t.after(() => as_agent.close());
    // from a socket that is no agent's, nothing is taken
    as_agent.emit('modes-changed', [{ name: 'elbow_room', on: false }]);
    await sleep(50);
    assert.equal((await ask('get-settings', 'dee')).settings.profile?.modes, undefined);
    as_agent.emit('login-agent', 'dee');
    await sleep(50);
    as_agent.emit('modes-changed', [{ name: 'elbow_room', on: false }, { name: 'hunting', on: true }]);
    await sleep(50);
    assert.deepEqual((await ask('get-settings', 'dee')).settings.profile.modes, { elbow_room: false, hunting: true });
    assert.equal((await ask('save-session', { name: status.name })).success, true);
    const saved = sessions.readSession(status.name).agents.find(agent => agent.name === 'dee');
    assert.deepEqual(saved.settings.profile.modes, { elbow_room: false, hunting: true });
});

test('a stopped agent is saved as not connected and loads stopped, and only the connected are woken', async () => {
    assert.equal((await ask('end-session', { save: false, remove: true })).success, true);
    botFiles('fay'); botFiles('gus');
    mindserver.registerAgent(settingsFor('fay'));
    mindserver.registerAgent(settingsFor('gus'));
    socket.emit('stop-agent', 'gus');
    await sleep(50);
    assert.equal((await ask('save-session', { name: 'woken' })).success, true);
    assert.deepEqual(sessions.readSession('woken').agents.map(agent => [agent.name, agent.connected]), [['fay', true], ['gus', false]]);

    // loaded as it is by default: over itself, and nobody is prompted
    control.created.length = 0;
    const quiet = await ask('load-session', { name: 'woken' });
    assert.equal(quiet.name, 'woken', 'no copy unless one is asked for');
    assert.deepEqual(control.created.map(s => [s.profile.name, s.options.start, s.options.init_message]), [['fay', true, null], ['gus', false, null]]);
    // a save after the load still has gus as stopped
    assert.equal((await ask('save-session', { name: 'woken' })).success, true);
    assert.equal(sessions.readSession('woken').agents[1].connected, false);

    control.created.length = 0;
    assert.equal((await ask('load-session', { name: 'woken', wake: true })).success, true);
    assert.match(control.created[0].options.init_message, /loaded from a save/);
    assert.equal(control.created[1].options.init_message, null, 'the stopped one is not woken');
    assert.equal(control.created[1].options.start, false);
    assert.doesNotMatch(control.created[0].options.note, /Note from the user/);

    // the user's note goes with the note that it was loaded
    control.created.length = 0;
    assert.equal((await ask('load-session', { name: 'woken', note: '  mind the creepers  ' })).success, true);
    assert.match(control.created[0].options.note, /loaded from a save[^]*\nNote from the user: mind the creepers$/);

    // connecting it again is kept too
    socket.emit('start-agent', 'gus');
    await sleep(50);
    assert.equal((await ask('save-session', { name: 'woken' })).success, true);
    assert.equal(sessions.readSession('woken').agents[1].connected, true);
    // a save from before this was kept loads every agent connected
    assert.equal(sessions.readSession('run').agents.every(agent => agent.connected !== false), true);
});

test('settings applied to an agent that is not connected are kept, and the MindServer stays up', async () => {
    mindserver.registerAgent(settingsFor('hal'));
    const edited = { ...settingsFor('hal'), init_message: 'Changed.' };
    socket.emit('set-agent-settings', 'hal', edited, { start: false });
    await sleep(50);
    const kept = await ask('get-settings', 'hal');
    assert.equal(kept.settings.init_message, 'Changed.');
    // and asked to start with them: it has no process here, which is said and nothing more
    socket.emit('set-agent-settings', 'hal', { ...edited, init_message: 'Again.' }, { start: true });
    await sleep(50);
    assert.equal((await ask('get-settings', 'hal')).settings.init_message, 'Again.');
});
