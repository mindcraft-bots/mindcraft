import { Server } from 'socket.io';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import * as mindcraft from './mindcraft.js';
import { readFileSync } from 'fs';
import { profileDefaults } from '../utils/profiles.js';
import { startFirehose, logEvent, firehosePage } from './firehose.js';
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

export function registerAgent(settings) {
    let agentConnection = new AgentConnection(settings);
    agent_connections[settings.profile.name] = agentConnection;
}

export function logoutAgent(agentName) {
    if (agent_connections[agentName]) {
        agent_connections[agentName].in_game = false;
        agentsStatusUpdate();
    }
}

// Initialize the server
export function createMindServer(host_public = false, port = 8080) {
    const app = express();
    server = http.createServer(app);
    io = new Server(server);
    startFirehose(port);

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
        console.log('Client connected');

        agentsStatusUpdate(socket);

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
                agent_connections[agentName].socket = socket;
                agentsStatusUpdate();
            }
        });

        socket.on('login-agent', (agentName) => {
            if (agent_connections[agentName]) {
                agent_connections[agentName].socket = socket;
                agent_connections[agentName].in_game = true;
                curAgentName = agentName;
                agentsStatusUpdate();
            }
            else {
                console.warn(`Unregistered agent ${agentName} tried to login`);
            }
        });

        socket.on('disconnect', () => {
            if (agent_connections[curAgentName]) {
                console.log(`Agent ${curAgentName} disconnected`);
                agent_connections[curAgentName].in_game = false;
                agent_connections[curAgentName].socket = null;
                agentsStatusUpdate();
            }
            if (agent_listeners.includes(socket)) {
                removeListener(socket);
            }
        });

        socket.on('set-agent-settings', (agentName, settings) => {
            const agent = agent_connections[agentName];
            if (agent) {
                agent.setSettings(settings);
                agent.socket.emit('restart-agent');
            }
        });

        socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            agent_connections[agentName].socket.emit('restart-agent');
        });

        socket.on('stop-agent', (agentName) => {
            mindcraft.stopAgent(agentName);
        });

        socket.on('start-agent', (agentName) => {
            mindcraft.startAgent(agentName);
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

		socket.on('send-message', (agentName, data) => {
			if (!agent_connections[agentName]) {
				console.warn(`Agent ${agentName} not in game, cannot send message via MindServer.`);
                return;
			}
			try {
                agent_connections[agentName].socket.emit('send-message', data);
			} catch (error) {
				console.error('Error: ', error);
			}
		});

        // shows or hides what an agent sees. its camera only runs while frames are asked for, so hiding it frees that
        socket.on('set-view', (agentName, on) => {
            const agent = agent_connections[agentName];
            if (!agent) return;
            agent.view_on = !!on;
            agentsStatusUpdate();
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
    const host = 'localhost';
    server.listen(port, host, () => {
        console.log(`MindServer running at http://localhost:${port}`);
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

// Optional: export these if you need access to them from other files
export const getIO = () => io;
export const getServer = () => server;
export const numStateListeners = () => agent_listeners.length;