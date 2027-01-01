import { chooseVersion } from './versions.js';
import { Server } from 'socket.io';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mindcraft from './mindcraft.js';
import { readFileSync, promises as fs } from 'fs';
import { profileDefaults } from '../utils/profiles.js';
import { startFirehose, resumeFirehose, firehoseInfo, logEvent, firehosePage, savedFirehosePage } from './firehose.js';
import * as sessions from './sessions.js';
import { historyPage, historyLength } from './bot_history.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Mindserver is:
// - central hub for communication between all agent processes
// - api to control from other languages and remote users 
// - host for webapp

let io;
let server;
const agent_connections = {};
const agent_listeners = [];

const settings_spec = JSON.parse(readFileSync(path.join(__dirname, 'public/settings_spec.json'), 'utf8'));

// What bots have sent each other with !messageBot, by group: '*' is the group of all bots, and two names joined
// with '|' in alphabetical order is what those two sent each other alone. In memory only.
const bot_messages = {};
const messageGroup = (from, target) => target === '*' ? '*' : [from, target].sort().join('|');

// The session: the agents and all they have on disk, saved under a name (see sessions.js). `name` is the save the
// work in progress belongs to, null until it is saved or one is loaded.
const session = { name: null, saved: null, world: null, autosave: false, busy: false };
const WAKE_MESSAGE = 'Your session was loaded from a save. Carry on from where you left off.';
const LOADED_NOTE = 'Your session was loaded from a save. Time has passed since your last turn, and the world may have changed.';
let autosave_ms = 30000;
let autosave_timer = null;
let agent_control = mindcraft; // what starts and stops agent processes. A test puts a stand-in here
const worldOf = (settings) => ({ host: settings?.host, port: settings?.port, minecraft_version: settings?.minecraft_version, auth: settings?.auth });
const sessionStatus = () => ({ name: session.name, saved: session.saved, autosave: session.autosave, busy: session.busy });

/** Saves all the agents as the session of this name. `world` is where they are, the first agent's server if not given. */
function saveSessionNow(name, world = null) {
    // connected: not stopped by hand. Not whether it is in the game this moment, which a restart or the MindServer
    // closing would get wrong
    const agents = Object.keys(agent_connections).map(agent => ({ name: agent, settings: agent_connections[agent].settings, connected: !agent_connections[agent].stopped }));
    world ??= agents.length ? worldOf(agents[0].settings) : session.world;
    const firehose = firehoseInfo();
    // a session that was not the one in use autosaves from here on, unless it was saved with autosave off
    const taken_up = name !== session.name;
    const autosave = taken_up ? savedAutosave(name) : session.autosave;
    const saved = sessions.saveSession({ name, agents, world, conversations: bot_messages, firehose: { file: firehose.file, id: firehose.id }, meta: { autosave } });
    Object.assign(session, { name, saved: saved.saved, world });
    if (taken_up) runAutosave(autosave);
    io?.emit('session-status', sessionStatus());
    return saved;
}

/** Whether a session autosaves: as it was last saved, and on for one that does not say or is not there yet. */
function savedAutosave(name) {
    try { return sessions.readSession(name, false)?.autosave ?? true; } catch { return true; }
}

/**
 * Loads a session in place of the agents there are: they are stopped, the saved folders, firehose and conversations
 * take the place of the working ones, and the session's agents are started from their saved settings and memory.
 * `world` overrides where they connect. With `copy` the session is first copied under a new name, and that copy
 * is the one loaded and saved to from then on. An agent that was stopped when the session was saved comes back
 * stopped: on the page, with no process until it is connected there. `note` is the user's own words to the bots
 * that start, read with their next prompt after the note that they were loaded. With `wake` the others are prompted to carry
 * on once they are in the game, and without it they wait to be spoken to.
 */
async function loadSessionNow(name, world = {}, copy = false, wake = false, note = '') {
    note = String(note ?? '').trim().slice(0, 2000);
    const loaded_note = note ? `${LOADED_NOTE}
Note from the user: ${note}` : LOADED_NOTE;
    sessions.readSession(name); // fails here if there is none, before anything is stopped
    const loaded = copy ? sessions.copySession(name, sessions.nextCopyName(name)) : name;
    await Promise.all(Object.keys(agent_connections).map(agent => agent_control.destroyAgentAndWait(agent)));
    for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
    const restored = sessions.restoreSession(loaded);
    for (const group of Object.keys(bot_messages)) delete bot_messages[group];
    Object.assign(bot_messages, restored.conversations);
    resumeFirehose(firehoseInfo().file, sessions.sessionFirehose(loaded), restored.session.firehose_id);
    io?.emit('firehose-reset');
    const where = { ...restored.session.world };
    for (const key of ['host', 'port', 'minecraft_version', 'auth']) {
        if (world?.[key] !== undefined && world[key] !== null && world[key] !== '') where[key] = world[key];
    }
    Object.assign(session, { name: loaded, saved: restored.session.saved, world: where });
    runAutosave(restored.session.autosave ?? true); // on, unless the session was saved with it off
    const failed = [];
    for (const agent of restored.session.agents) {
        // from the settings it was saved with, not from its profile file: what was changed on the page is in them
        // and with its memory, but without a prompt: it comes back as it was and waits to be spoken to. (One that
        // was following a goal of its own takes it up again.) That it was loaded is in its recent behaviors log,
        // which it reads with its next prompt. A restart after this prompts it as any restart does
        const settings = { ...agent.settings, ...where };
        const connected = agent.connected ?? true;
        const result = await agent_control.createAgent(settings, { load_memory: true, init_message: wake && connected ? WAKE_MESSAGE : null, note: loaded_note, start: connected });
        if (!result?.success) failed.push(`${agent.name}: ${result?.error ?? 'did not start'}`);
        else if (!connected && agent_connections[agent.name]) agent_connections[agent.name].stopped = true;
    }
    agentsStatusUpdate();
    io?.emit('session-status', sessionStatus());
    return { name: loaded, failed };
}

/**
 * Ends the session: what is running is no longer tied to a save, and autosave goes off. With `save` it is saved a
 * last time first. With `remove` every agent is then stopped and taken off the page, and the firehose and the
 * conversations start again, so that what comes next begins with nothing. Without it the agents carry on as they
 * are, in the working folder, as an unsaved session.
 */
async function endSessionNow(save = true, remove = false) {
    const ended = session.name;
    if (!ended) throw new Error('There is no session to end.');
    if (save) saveSessionNow(ended, session.world);
    runAutosave(false); // stopped, not switched off: the session keeps the choice it was saved with
    if (remove) {
        await Promise.all(Object.keys(agent_connections).map(agent => agent_control.destroyAgentAndWait(agent)));
        for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
        for (const group of Object.keys(bot_messages)) delete bot_messages[group];
        startFirehose(firehoseInfo().file);
        io?.emit('firehose-reset');
        agentsStatusUpdate();
    }
    Object.assign(session, { name: null, saved: null, world: null });
    io?.emit('session-status', sessionStatus());
    return { ended, saved: !!save, removed: !!remove };
}

/**
 * Switches autosave for the session in use, which keeps the choice: it is on for every session until it is
 * switched off for that one, and a session saved with it off loads with it off.
 */
function setAutosave(on) {
    runAutosave(on);
    if (!session.name || session.busy) return;
    try { saveSessionNow(session.name, session.world); }
    catch (err) { console.error(`Saving ${session.name} failed: ${err.message}`); }
}

/** While autosave is on, the session is saved over itself every half minute. This starts and stops that. */
function runAutosave(on) {
    session.autosave = !!on && !!session.name;
    clearInterval(autosave_timer);
    autosave_timer = null;
    if (session.autosave) {
        autosave_timer = setInterval(() => {
            if (session.busy || !session.name) return;
            try { saveSessionNow(session.name, session.world); }
            catch (err) { console.error(`Autosave of ${session.name} failed: ${err.message}`); }
        }, autosave_ms);
    }
    io?.emit('session-status', sessionStatus());
}

class AgentConnection {
    constructor(settings) {
        this.socket = null;
        this.settings = settings;
        this.in_game = false;
        this.full_state = null;
        this.view_pending = false;
        // whether the page shows what it sees. starts as the setting says, and the page can switch it without a restart
        this.view_on = !!settings.render_bot_view;
    }
    setSettings(settings) {
        this.settings = settings;
        this.view_on = !!settings.render_bot_view;
    }
}

export function registerAgent(settings, stopped = false) {
    let agentConnection = new AgentConnection(settings);
    agentConnection.stopped = stopped;
    agent_connections[settings.profile.name] = agentConnection;
    if (io) agentsStatusUpdate();
}

export function logoutAgent(agentName) {
    if (agent_connections[agentName]) {
        agent_connections[agentName].in_game = false;
        agentsStatusUpdate();
    }
}

// Initialize the server
export function createMindServer(host_public = false, port = 8080, options = {}) {
    const app = express();
    server = http.createServer(app);
    io = new Server(server, { maxHttpBufferSize: 10 * 1024 * 1024 });
    // options: bots_dir and sessions_dir put the working copy and the saves somewhere else, autosave_ms is how
    // often autosave saves, and agent_control stands in for what starts and stops agent processes
    sessions.setDirs({ bots: options.bots_dir, sessions: options.sessions_dir });
    agent_control = options.agent_control ?? mindcraft;
    autosave_ms = options.autosave_ms ?? 30000;
    // a MindServer on another port than the usual one keeps a firehose file of its own
    startFirehose(path.join(sessions.dirs.bots, port === 8080 ? 'firehose.jsonl' : `firehose_${port}.jsonl`));

    // Serve static files
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    app.use(express.static(path.join(__dirname, 'public')));

    // Texture proxy: resolve item/block textures using minecraft-assets with version fallback
    app.get('/assets/item/:agent/:name.png', async (req, res) => {
        try {
            const agentName = req.params.agent;
            const rawName = req.params.name;
            const itemName = String(rawName).toLowerCase();
            const conn = agent_connections[agentName];
            const preferred = conn?.settings?.minecraft_version;
            const candidates = [];
            if (preferred && preferred !== 'auto') candidates.push(preferred);
            candidates.push('1.21.8');

            // Lazy import to avoid ESM/CJS conflicts
            const mod = await import('minecraft-assets');
            const mcAssetsFactory = mod.default || mod;

            for (const ver of candidates) {
                try {
                    const assets = mcAssetsFactory(ver);
                    // Prefer items path first, then blocks
                    const item = assets.items[itemName];
                    const block = assets.blocks[itemName];
                    const tex = assets.textureContent?.[itemName]?.texture
                        || (item ? assets.textureContent?.[itemName]?.texture : null)
                        || (block ? assets.textureContent?.[itemName]?.texture : null);
                    if (tex) {
                        // textureContent already provides a data URL in many versions
                        if (tex.startsWith('data:image')) {
                            const base64 = tex.split(',')[1];
                            const img = globalThis.Buffer.from(base64, 'base64');
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(img);
                        }
                    }
                    // If textureContent missing, try static path resolution inside package
                    // Helps with some strange blocks like Leaf Litter
                    const guessPaths = [];
                    const base = assets.directory;
                    guessPaths.push(path.join(base, 'items', `${itemName}.png`));
                    guessPaths.push(path.join(base, 'blocks', `${itemName}.png`));
                    for (const p of guessPaths) {
                        try {
                            const fsMod = await import('fs');
                            const buf = fsMod.readFileSync(p);
                            res.setHeader('Content-Type', 'image/png');
                            return res.end(buf);
                        } catch { /* ignore */ }
                    }
                } catch { /* ignore */ }
            }
            // Not found, fallback svg
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(404).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">?</text></svg>');
        } catch (e) {
            res.setHeader('Content-Type', 'image/svg+xml');
            res.status(500).send('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="100%" height="100%" fill="#444"/><text x="50%" y="55%" font-size="12" fill="#bbb" text-anchor="middle">!</text></svg>');
        }
    });

    // The game's own heart and food sprites, for the health and food rows
    const hud_sprites = {
        heart_container: 'heart/container.png', heart_full: 'heart/full.png', heart_half: 'heart/half.png',
        food_empty: 'food_empty.png', food_full: 'food_full.png', food_half: 'food_half.png',
    };
    app.get('/assets/hud/:name.png', async (req, res) => {
        const sprite = hud_sprites[req.params.name];
        if (!sprite) return res.status(404).end();
        try {
            const mod = await import('minecraft-assets');
            const assets = (mod.default || mod)('1.21.8');
            res.setHeader('Content-Type', 'image/png');
            res.setHeader('Cache-Control', 'max-age=86400');
            res.sendFile(path.join(assets.directory, 'gui', 'sprites', 'hud', sprite));
        } catch {
            res.status(404).end();
        }
    });

    // Socket.io connection handling
    io.on('connection', (socket) => {
        let curAgentName = null;
        let connectingName = null;
        console.log('Client connected');

        agentsStatusUpdate(socket);
        socket.emit('session-status', sessionStatus());

        // ---- sessions ----
        // the saves there are, and the one in use: {sessions: [{name, saved, world, agents}], current: {name, saved, autosave}}
        socket.on('get-sessions', (callback) => {
            try { callback?.({ sessions: sessions.listSessions(), current: sessionStatus() }); }
            catch (err) { callback?.({ error: err.message }); }
        });

        // saves all the agents as {name, world}. A save of that name that is not the one in use is only written
        // over with overwrite: true, and is answered {exists: true} without
        socket.on('save-session', (options, callback) => {
            const { name, world, overwrite } = options ?? {};
            try {
                if (session.busy) throw new Error('A session is being saved or loaded.');
                if (!sessions.validName(name)) throw new Error('A name is letters, digits, _ . and -');
                if (sessions.sessionExists(name) && name !== session.name && !overwrite) return callback?.({ success: false, exists: true, error: `${name} exists.` });
                const saved = saveSessionNow(name, world);
                callback?.({ success: true, name, saved: saved.saved });
            } catch (err) {
                callback?.({ success: false, error: err.message });
            }
        });

        // loads {name, world, copy, wake, note} in place of the agents there are: see loadSessionNow
        socket.on('load-session', async (options, callback) => {
            const { name, world, copy = false, wake = false, note = '' } = options ?? {};
            if (session.busy) return callback?.({ success: false, error: 'A session is being saved or loaded.' });
            session.busy = true;
            try {
                const loaded = await loadSessionNow(name, world, copy, wake, note);
                callback?.({ success: true, ...loaded });
            } catch (err) {
                console.error(`Loading session ${name} failed:`, err);
                callback?.({ success: false, error: err.message });
            } finally {
                session.busy = false;
                io.emit('session-status', sessionStatus());
            }
        });

        // ends the session in use, with {save, remove}: see endSessionNow
        socket.on('end-session', async (options, callback) => {
            const { save = true, remove = false } = options ?? {};
            if (session.busy) return callback?.({ success: false, error: 'A session is being saved or loaded.' });
            session.busy = true;
            try {
                callback?.({ success: true, ...await endSessionNow(save, remove) });
            } catch (err) {
                callback?.({ success: false, error: err.message });
            } finally {
                session.busy = false;
                io.emit('session-status', sessionStatus());
            }
        });

        // autosave needs a session to save to: it stays off until there is one
        socket.on('set-autosave', (on, callback) => {
            setAutosave(on);
            callback?.(sessionStatus());
        });

        socket.on('create-agent', async (settings, callback) => {
            console.log('API create agent...');
            for (let key in settings_spec) {
                if (!(key in settings)) {
                    if (settings_spec[key].required) {
                        callback({ success: false, error: `Setting ${key} is required` });
                        return;
                    }
                    else {
                        settings[key] = settings_spec[key].default;
                    }
                }
            }
            for (let key in settings) {
                if (!(key in settings_spec)) {
                    delete settings[key];
                }
            }
            if (settings.profile?.name) {
                if (settings.profile.name in agent_connections) {
                    callback({ success: false, error: 'Agent already exists' });
                    return;
                }
                let returned = await mindcraft.createAgent(settings);
                callback({ success: returned.success, error: returned.error });
                let name = settings.profile.name;
                if (!returned.success && agent_connections[name]) {
                    mindcraft.destroyAgent(name);
                    delete agent_connections[name];
                }
                agentsStatusUpdate();
            }
            else {
                console.error('Agent name is required in profile');
                callback({ success: false, error: 'Agent name is required in profile' });
            }
        });

        socket.on('get-settings', (agentName, callback) => {
            if (agent_connections[agentName]) {
                callback({ settings: agent_connections[agentName].settings });
            } else {
                callback({ error: `Agent '${agentName}' not found.` });
            }
        });

        socket.on('connect-agent-process', (agentName) => {
            if (agent_connections[agentName]) {
                connectingName = agentName;
                agent_connections[agentName].socket = socket;
                agentsStatusUpdate();
            }
        });

        socket.on('login-agent', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agent_connections[agentName].in_game = true;
                agent_connections[agentName].stopped = false;
                curAgentName = agentName;
                agentsStatusUpdate();
            }
            else {
                console.warn(`Unregistered agent ${agentName} tried to login`);
            }
        });

        socket.on('disconnect', () => {
            const name = curAgentName ?? connectingName;
            if (agent_connections[name]?.socket === socket) {
                console.log(`Agent ${name} disconnected`);
                agent_connections[name].in_game = false;
                agent_connections[name].socket = null;
                agentsStatusUpdate();
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
        });

        // settings changed on the page. A connected agent restarts to read them. One that is not connected has no
        // socket (asking for it took the whole MindServer down): it keeps them for its next start, which is now
        // with {start: true}. A start that comes of this prompts the agent with its first message, if it has one,
        // in place of the word that it was restarted
        socket.on('set-agent-settings', (agentName, settings, options, callback) => {
            const agent = agent_connections[agentName];
            if (!agent) return callback?.({ error: 'Agent not found.' });
            if (session.busy) return callback?.({ error: 'Session is busy.' });
            // A controller editing a single field must preserve newer changes made by other clients.
            if (options?.patch) {
                const profile = { ...agent.settings.profile, ...settings.profile };
                settings = { ...agent.settings, ...settings, profile };
            }
            agent.setSettings(settings);
            const first = typeof settings?.init_message === 'string' && settings.init_message.trim() ? settings.init_message : null;
            if (agent.socket) {
                mindcraft.setRestartMessage(agentName, first);
                agent.socket.emit('restart-agent');
            }
            else if (options?.start) {
                agent.stopped = false;
                mindcraft.setRestartMessage(agentName, first);
                mindcraft.startAgent(agentName);
            }
            callback?.({ success: true, restarting: !!agent.socket || !!options?.start });
        });

        socket.on('restart-agent', (agentName, callback) => {
            if (!agent_connections[agentName]?.socket) return callback?.({ error: 'Agent is offline.' });
            console.log(`Restarting agent: ${agentName}`);
            // an agent that is not connected has no socket: asking for it took the whole MindServer down
            agent_connections[agentName]?.socket?.emit('restart-agent');
            callback?.({ success: true });
        });

        socket.on('stop-agent', (agentName, callback) => {
            if (!agent_connections[agentName]) return callback?.({ error: 'Agent not found.' });
            agent_connections[agentName].stopped = true; // kept with the session
            mindcraft.stopAgent(agentName);
            callback?.({ success: true });
        });

        socket.on('start-agent', (agentName, callback) => {
            if (!agent_connections[agentName]) return callback?.({ error: 'Agent not found.' });
            agent_connections[agentName].stopped = false;
            mindcraft.startAgent(agentName);
            callback?.({ success: true });
        });

        socket.on('destroy-agent', (agentName) => {
            if (agent_connections[agentName]) {
                mindcraft.destroyAgent(agentName);
                delete agent_connections[agentName];
            }
            agentsStatusUpdate();
        });

        socket.on('stop-all-agents', () => {
            console.log('Killing all agents');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
        });

        socket.on('shutdown', () => {
            console.log('Shutting down');
            for (let agentName in agent_connections) {
                mindcraft.stopAgent(agentName);
            }
            // wait 2 seconds
            setTimeout(() => {
                console.log('Exiting MindServer');
                globalThis.process.exit(0);
            }, 2000);
            
        });

        socket.on('game-chat', line => {
            if (curAgentName && agent_connections[curAgentName]?.socket === socket && typeof line === 'string')
                io.to('game-chat').emit('game-chat', curAgentName, line.slice(0, 1800));
        });
        socket.on('watch-game-chat', () => socket.join('game-chat'));
        socket.on('game-send', (agentName, payload, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.in_game || !agent.socket) return callback?.({ error: 'Agent offline.' });
            agent.socket.timeout(5000).emit('game-send', payload, (err, result) =>
                callback?.(err ? { error: 'No acknowledgement. Check game chat before retrying.' } : result));
        });

        socket.on('send-message', (agentName, data, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: 'Agent is offline.' });
            agent.socket.emit('send-message', data);
            callback?.({ success: true });
        });

        // shows or hides what an agent sees. its camera only runs while frames are asked for, so hiding it frees that
        socket.on('set-view', (agentName, on) => {
            const agent = agent_connections[agentName];
            if (!agent) return;
            agent.view_on = !!on;
            agentsStatusUpdate();
        });

        // One snapshot without subscribing to the dashboard's continuous stream.
        socket.on('get-agent-view', (agentName, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: 'Agent is offline.' });
            if (agent.view_pending) return callback({ error: 'Camera busy. Try again.' });
            agent.view_pending = true;
            agent.socket.timeout(8000).emit('get-view-frame', (err, view) => {
                agent.view_pending = false;
                callback(err ? { error: 'Camera timed out. Try again.' } : view);
            });
        });

        socket.on('get-agent-state', (agentName, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: 'Agent is offline.' });
            agent.socket.timeout(5000).emit('get-full-state', (err, state) => {
                callback(err || !state ? { error: 'Agent state unavailable.' } : { state });
            });
        });

        socket.on('run-task', (agentName, task, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: 'Agent is offline.' });
            agent.socket.timeout(720000).emit('run-task', task, (err, res) => {
                callback?.(err ? { error: 'Task timed out or agent disconnected. Check Logs.' } : res);
            });
        });

        // the commands an agent has, as data, so the page can build a form for each without knowing them
        socket.on('get-commands', (agentName, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('get-commands', (err, commands) => {
                callback(err ? { error: `${agentName} did not answer.` } : { commands });
            });
        });

        // an agent's conversation as the model sees it now: {turns: [{role, content}], memory}, and with the option
        // {system_prompt: true} also system_prompt, the one its last conversation request was sent with
        socket.on('get-history', (agentName, options, callback) => {
            if (typeof options === 'function') [options, callback] = [{}, options];
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('get-history', options ?? {}, (err, res) => {
                callback(err ? { error: `${agentName} did not answer.` } : res);
            });
        });

        // runs a command as {name, params}. the callback gets what it reported once it has finished, which for an action can take minutes
        socket.on('run-command', (agentName, command, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: `${agentName} is not in game.` });
            const { from, ...rest } = command ?? {};
            agent.socket.emit('run-command', from || 'ADMIN', rest, (res) => callback?.(res));
        });

        const isSafeAgentName = (agentName) =>
            typeof agentName === 'string' &&
            agentName.length > 0 &&
            agentName.length <= 32 &&
            path.basename(agentName) === agentName &&
            !/[\\/\0]/.test(agentName) &&
            agentName !== '.' &&
            agentName !== '..';

        const summarizeSchematic = (sch, compressPhaseToCommands) => {
            let fills = sch.clearBox ? 1 : 0;
            let singles = 0;
            for (const phase of [0, 1, 2, 3]) {
                const c = compressPhaseToCommands(sch.blocks, phase);
                fills += c.fills.length;
                singles += c.singles.length;
            }
            return {
                meta: sch.meta,
                size: sch.size,
                totalPlacedBlocks: sch.totalPlacedBlocks,
                commands: fills + singles,
                fills,
                singles,
                topMaterials: Object.entries(sch.materialCounts || {}).sort((a, b) => b[1] - a[1]).slice(0, 8),
            };
        };

        // lists saved schematics for an agent (in bots/<name>/schematics/)
        socket.on('list-schematics', async (agentName, callback) => {
            try {
                if (!isSafeAgentName(agentName)) {
                    return callback?.({ error: 'Invalid agent name.' });
                }
                const dir = path.join(sessions.dirs.bots, agentName, 'schematics');
                const entries = await fs.readdir(dir).catch(() => []);
                const files = [];
                for (const file of entries.filter(f => f.endsWith('.json')).sort().reverse().slice(0, 30)) {
                    try {
                        const raw = await fs.readFile(path.join(dir, file), 'utf8');
                        const parsed = JSON.parse(raw);
                        const sch = parsed.schematic || parsed;
                        files.push({
                            name: file,
                            title: sch.meta?.title || file.replace(/\.json$/, ''),
                            category: sch.meta?.category || 'schematic',
                            style: sch.meta?.style || '',
                            blocks: sch.totalPlacedBlocks ?? sch.blocks?.length ?? 0,
                            size: sch.size || null,
                        });
                    } catch {
                        files.push({ name: file, title: file, category: 'json', style: '', blocks: 0, size: null });
                    }
                }
                callback?.({ files });
            } catch (err) {
                callback?.({ error: err.message });
            }
        });

        // reads a saved schematic JSON file back into the dashboard paste editor
        socket.on('load-schematic-file', async (agentName, fileName, callback) => {
            try {
                if (!isSafeAgentName(agentName)) {
                    return callback?.({ error: 'Invalid agent name.' });
                }
                const safeFile = path.basename(String(fileName || ''));
                if (!safeFile.endsWith('.json')) return callback?.({ error: 'Invalid schematic filename.' });
                const content = await fs.readFile(path.join(sessions.dirs.bots, agentName, 'schematics', safeFile), 'utf8');
                callback?.({ name: safeFile, content });
            } catch (err) {
                callback?.({ error: err.message });
            }
        });

        // validates and previews pasted/uploaded schematic text or binary NBT before building
        socket.on('preview-schematic', async (payload, callback) => {
            try {
                const { parseAnySchematic } = await import('../agent/building/schematic_parser.js');
                const { compressPhaseToCommands } = await import('../agent/building/schematic_compiler.js');
                const sch = await parseAnySchematic(payload?.content, payload?.filename || '', payload?.version || '1.21.11');
                callback?.({
                    success: true,
                    ...summarizeSchematic(sch, compressPhaseToCommands),
                });
            } catch (err) {
                callback?.({ error: err.message });
            }
        });

        // uploads, validates, and saves any schematic format to bots/<agent>/schematics/ (works even while offline)
        socket.on('upload-schematic', async (agentName, payload, callback) => {
            try {
                if (!isSafeAgentName(agentName)) {
                    return callback?.({ error: 'Invalid agent name.' });
                }
                const { parseAnySchematic } = await import('../agent/building/schematic_parser.js');
                const { compressPhaseToCommands } = await import('../agent/building/schematic_compiler.js');
                const version = payload?.version || agent_connections[agentName]?.settings?.minecraft_version || '1.21.11';
                const resolvedVersion = version === 'auto' ? '1.21.11' : chooseVersion(version).client;
                const sch = await parseAnySchematic(payload?.content, payload?.filename || '', resolvedVersion);

                const dir = path.join(sessions.dirs.bots, agentName, 'schematics');
                await fs.mkdir(dir, { recursive: true });
                const slug = String(sch.meta?.title || payload?.filename || 'uploaded')
                    .toLowerCase()
                    .replace(/\.[^.]+$/, '')
                    .replace(/[^a-z0-9]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 40) || 'uploaded';
                const fileName = `${new Date().toISOString().replace(/[:.]/g, '-')}_${slug}.json`;
                const savedPath = path.join(dir, fileName);
                await fs.writeFile(savedPath, JSON.stringify({ schematic: sch }, null, 2), 'utf8');

                callback?.({
                    success: true,
                    fileName,
                    savedPath,
                    ...summarizeSchematic(sch, compressPhaseToCommands),
                });
            } catch (err) {
                callback?.({ error: err.message });
            }
        });

        // sends a pasted/uploaded schematic to an in-game agent to construct immediately
        socket.on('build-schematic', (agentName, payload, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: `${agentName} is not in game.` });
            agent.socket.emit('build-schematic', payload ?? {}, (res) => callback?.(res));
        });

        // switches one of an agent's modes. it is kept in the agent's profile here too, so a restart does not undo it
        socket.on('set-mode', (agentName, mode_name, on, callback) => {
            const agent = agent_connections[agentName];
            if (!agent?.socket || !agent.in_game) return callback?.({ error: `${agentName} is not in game.` });
            agent.socket.timeout(5000).emit('set-mode', mode_name, !!on, (err, res) => {
                if (err) return callback?.({ error: `${agentName} did not answer.` });
                if (res?.modes) {
                    // every mode, not only this one: a profile that sets some modes no longer gets the base profile's for the rest
                    const profile = agent.settings.profile ??= {};
                    profile.modes = Object.fromEntries(res.modes.map(mode => [mode.name, mode.on]));
                }
                callback?.(res);
            });
        });

        // what a profile gets for the keys it leaves out, under a base profile: the page shows these where a profile sets nothing
        // an agent switched one of its own modes with the setMode command, and says how they all stand now. Kept
        // in its profile here as a switch on the page is, so that a restart or a loaded session does not undo it
        socket.on('modes-changed', (modes) => {
            const agent = agent_connections[curAgentName];
            if (!agent || !Array.isArray(modes)) return;
            const profile = agent.settings.profile ??= {};
            profile.modes = Object.fromEntries(modes.filter(mode => typeof mode?.name === 'string').map(mode => [mode.name, !!mode.on]));
        });

        socket.on('get-profile-defaults', (base_profile, callback) => {
            try {
                callback({ defaults: profileDefaults(base_profile) });
            } catch (error) {
                callback({ error: error.message });
            }
        });

        // a bot's !messageBot. target is one agent's name, or * for every other agent in the game. Each one that gets
        // it answers with what it is doing, and the sender is told: {recipients: [{name, status, action}]}, where
        // status is 'acting', 'thinking', 'idle', 'offline' or 'no answer'
        socket.on('bot-message', async (target, message, interrupt, callback) => {
            const from = curAgentName;
            if (!from) return callback?.({ error: 'Only an agent can send a bot message.' });
            let names;
            if (target === '*') {
                names = Object.keys(agent_connections).filter(name => name !== from && agent_connections[name].in_game);
            } else {
                if (target === from) return callback?.({ error: 'You cannot send a message to yourself.' });
                if (!agent_connections[target]) return callback?.({ error: `There is no bot named ${target}.` });
                names = [target];
            }
            const recipients = await Promise.all(names.map(name => new Promise(resolve => {
                const agent = agent_connections[name];
                if (!agent.socket || !agent.in_game) return resolve({ name, status: 'offline' });
                agent.socket.timeout(3000).emit('bot-message', from, message, !!interrupt, (err, state) => {
                    resolve(err ? { name, status: 'no answer' } : { name, ...state });
                });
            })));
            const group = messageGroup(from, target);
            (bot_messages[group] ??= []).push({
                time: Date.now(), from, to: target, message, interrupt: !!interrupt,
                delivered: recipients.filter(r => r.status !== 'offline' && r.status !== 'no answer').map(r => r.name),
                // the bots that refused the interrupt and got it as a message without one
                refused: recipients.filter(r => r.refused).map(r => r.name),
            });
            console.log(`${from} to ${target}${interrupt ? ' (interrupt)' : ''}: ${message}`);
            callback?.({ recipients });
        });

        // the records of bot messages: {group: [{time, from, to, message, interrupt, delivered, refused}]}
        socket.on('get-bot-messages', (callback) => {
            callback?.(bot_messages);
        });

        // the Records pages can show a saved session without loading it: its conversations as {records}, and a
        // page of its firehose (see firehosePage), both read from the save
        socket.on('get-saved-bot-messages', (name, callback) => {
            if (typeof callback !== 'function') return;
            try { callback({ records: sessions.readConversations(name) }); }
            catch (err) { callback({ error: err.message }); }
        });
        socket.on('get-saved-firehose', (name, options, callback) => {
            if (typeof callback !== 'function') return;
            try {
                sessions.readSession(name);
                callback(savedFirehosePage(sessions.sessionFirehose(name), options ?? {}));
            } catch (err) { callback({ error: err.message }); }
        });

        // the bots' histories, read from their folders: those of the agents there are now (session ''), or of a
        // saved session without loading it. Answers {bots: [{name, total}], bot, turns, next, total}: every bot
        // with how many turns it has had, and a page of one bot's (see historyPage), the first bot's if none is named
        socket.on('get-bot-history', (session, options, callback) => {
            if (typeof callback !== 'function') return;
            try {
                const names = session ? sessions.readSession(session).agents.map(agent => agent.name) : Object.keys(agent_connections);
                const dir = session ? sessions.sessionBots(session) : sessions.dirs.bots;
                const bots = names.map(name => ({ name, total: historyLength(path.join(dir, name)) }));
                const bot = names.includes(options?.bot) ? options.bot : names[0] ?? null;
                callback({ bots, bot, ...(bot ? historyPage(path.join(dir, bot), options ?? {}) : { turns: [], next: 0, total: 0 }) });
            } catch (err) { callback({ error: err.message }); }
        });

        // what every agent in the game is doing now: [{name, status, action}]
        socket.on('get-agent-statuses', async (callback) => {
            const names = Object.keys(agent_connections).filter(name => agent_connections[name].in_game && agent_connections[name].socket);
            callback?.(await Promise.all(names.map(name => new Promise(resolve => {
                agent_connections[name].socket.timeout(2000).emit('get-status', (err, state) => {
                    resolve(err ? { name, status: 'no answer' } : { name, ...state });
                });
            }))));
        });

        socket.on('bot-output', (agentName, message) => {
            io.emit('bot-output', agentName, message);
            // and into the firehose: the log of all that the agents say, which its page follows as it grows
            io.emit('firehose', logEvent(agentName, message));
        });

        // a page of the firehose, going back from an event: see firehosePage
        socket.on('get-firehose', (options, callback) => {
            try { callback?.(firehosePage(options ?? {})); }
            catch (err) { callback?.({ error: err.message }); }
        });

        socket.on('listen-to-agents', () => {
            addListener(socket);
        });
    });

    if (host_public) {
        console.log('Public hosting not supported yet. Using localhost.');
    }
    const host = '127.0.0.1';
    server.listen(port, host, () => {
        console.log(`MindServer running at http://${host}:${port} (http://localhost:${port})`);
    });

    return server;
}

function agentsStatusUpdate(socket) {
    if (!socket) {
        socket = io;
    }
    let agents = [];
    for (let agentName in agent_connections) {
        const conn = agent_connections[agentName];
        agents.push({
            name: agentName, 
            in_game: conn.in_game,
            socket_connected: !!conn.socket,
            view_on: conn.view_on,
            // the Minecraft server it is set to join
            host: conn.settings?.host,
            port: conn.settings?.port,
        });
    };
    socket.emit('agents-status', agents);
}


let listenerInterval = null;
let viewInterval = null;
function addListener(listener_socket) {
    agent_listeners.push(listener_socket);
    if (agent_listeners.length === 1) {
        viewInterval = setInterval(sendViewFrames, 500);
        listenerInterval = setInterval(async () => {
            const states = {};
            for (let agentName in agent_connections) {
                let agent = agent_connections[agentName];
                if (agent.in_game) {
                    try {
                        const state = await new Promise((resolve) => {
                            agent.socket.emit('get-full-state', (s) => resolve(s));
                        });
                        states[agentName] = state;
                    } catch (e) {
                        states[agentName] = { error: String(e) };
                    }
                }
            }
            for (let listener of agent_listeners) {
                listener.emit('state-update', states);
            }
        }, 1000);
    }
}

function removeListener(listener_socket) {
    agent_listeners.splice(agent_listeners.indexOf(listener_socket), 1);
    if (agent_listeners.length === 0) {
        clearInterval(listenerInterval);
        listenerInterval = null;
        clearInterval(viewInterval);
        viewInterval = null;
    }
}

// Asks each agent that shows its view for a picture of it, while a page is open to see it.
// Agents render on their own main thread, so only one request per agent is out at a time.
function sendViewFrames() {
    for (let agentName in agent_connections) {
        const agent = agent_connections[agentName];
        if (!agent.in_game || !agent.socket || !agent.view_on || agent.view_pending) continue;
        agent.view_pending = true;
        agent.socket.timeout(5000).emit('get-view-frame', (err, view) => {
            agent.view_pending = false;
            if (err) view = { status: 'view not responding' };
            for (let listener of agent_listeners) {
                listener.emit('bot-view', agentName, view);
            }
        });
    }
}

/** Stops the server and its timers. For tests: a MindServer otherwise runs until its process ends. */
export function closeMindServer() {
    setAutosave(false);
    clearInterval(listenerInterval);
    clearInterval(viewInterval);
    for (const agent of Object.keys(agent_connections)) delete agent_connections[agent];
    for (const group of Object.keys(bot_messages)) delete bot_messages[group];
    Object.assign(session, { name: null, saved: null, world: null, autosave: false, busy: false });
    return new Promise(resolve => io.close(() => resolve()));
}

// Optional: export these if you need access to them from other files
export const getIO = () => io;
export const getServer = () => server;
export const numStateListeners = () => agent_listeners.length;
