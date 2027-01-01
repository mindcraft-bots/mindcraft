import { listenToGame, sendGameLine } from './game_chat.js';
import { io } from 'socket.io-client';
import { setSettings } from './settings.js';
import { getFullState } from './library/full_state.js';
import { getCommandSpec, buildCommand, backgroundCommands } from './commands/index.js';
import { taskVerbs } from './task_policy.js';

// agent's individual connection to the mindserver
// always connect to localhost

class MindServerProxy {
    constructor() {
        if (MindServerProxy.instance) {
            return MindServerProxy.instance;
        }
        
        this.socket = null;
        this.connected = false;
        this.agents = [];
        MindServerProxy.instance = this;
    }

    async connect(name, port) {
        if (this.connected) return;
        
        this.name = name;
        this.socket = io(`http://127.0.0.1:${port}`);

        await new Promise((resolve, reject) => {
            this.socket.on('connect', resolve);
            this.socket.on('connect_error', (err) => {
                console.error('Connection failed:', err);
                reject(err);
            });
        });

        this.connected = true;
        console.log(name, 'connected to MindServer');

        this.socket.on('disconnect', () => {
            console.log('Disconnected from MindServer');
            this.connected = false;
            if (this.agent) {
                this.agent.cleanKill('Disconnected from MindServer. Killing agent process.');
            }
        });

        this.socket.on('agents-status', (agents) => {
            this.agents = agents;
        });

        this.socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            if (!this.agent?.bot?.entity) process.exit(2);
            this.agent.cleanKill('Controller requested restart.', 2);
        });
		
        this.socket.on('game-send', (payload, callback) => {
            try { callback?.(sendGameLine(this.agent?.bot, payload)); }
            catch (err) { callback?.({ error: err.message }); }
        });

        this.socket.on('send-message', (data) => {
            try {
                this.agent.respondFunc(data.from, data.message);
            } catch (error) {
                console.error('Error: ', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
        });

        // another bot's !messageBot. answered with what this agent is doing, which the sender is told
        this.socket.on('bot-message', (from, message, interrupt, callback) => {
            try {
                callback?.(this.agent.receiveBotMessage(from, message, interrupt));
            } catch (error) {
                console.error('Error receiving bot message:', error);
                callback?.({ status: 'no answer' });
            }
        });

        this.socket.on('get-status', (callback) => {
            callback?.(this.agent?.getStatus?.() ?? { status: 'no answer' });
        });

        this.socket.on('get-full-state', (callback) => {
            try {
                const state = getFullState(this.agent);
                callback(state);
            } catch (error) {
                console.error('Error getting full state:', error);
                callback(null);
            }
        });

        this.socket.on('get-commands', (callback) => {
            callback(getCommandSpec().filter(c => !this.agent.taskPolicy || !backgroundCommands.has('!' + c.name)));
        });

        this.socket.on('run-task', async ({ kind, detail }, callback) => {
            if (!Object.hasOwn(taskVerbs, kind) || typeof detail !== 'string' || !detail.trim())
                return callback({ error: 'Choose a task and provide details.' });
            try {
                const result = await this.agent.runTask('ADMIN', kind, taskVerbs[kind] + ' ' + detail.trim());
                callback({ result: typeof result === 'string' ? result : 'Task ended. See Logs for output.' });
            } catch (error) {
                callback({ error: error.message });
            }
        });

        // what the model is shown of the conversation right now: the turns still in context, and the memory the older ones were summarized into
        // with {system_prompt: true} also the system prompt of the last conversation request, as it was sent: it is long, so only when asked for
        this.socket.on('get-history', (options, callback) => {
            const history = this.agent?.history;
            if (!history) return callback({ error: 'No history yet.' });
            const res = { turns: history.getHistory(), memory: history.memory ?? '' };
            if (options?.system_prompt) res.system_prompt = this.agent.prompter?.last_system_prompt ?? '';
            callback(res);
        });

        // a command picked in the MindServer page, as {name, params}. answers once it has finished, with what it reported
        this.socket.on('run-command', async (from, command, callback) => {
            try {
                const built = buildCommand(command?.name, command?.params);
                const result = await this.agent.runUserCommand(from, built, null, true);
                callback({ result: result ?? null, error: built.error ?? null });
            } catch (error) {
                callback({ error: error.message });
            }
        });

        // a mode switched on or off in the MindServer page. unlike the setMode command, nothing is said in chat
        this.socket.on('set-mode', (mode_name, on, callback) => {
            const modes = this.agent?.bot?.modes;
            if (!modes?.exists(mode_name)) return callback?.({ error: `Mode ${mode_name} does not exist.` });
            modes.setOn(mode_name, !!on);
            callback?.({ modes: modes.getList() });
        });

        this.socket.on('get-view-frame', async (callback) => {
            try {
                const vision = this.agent?.vision_interpreter;
                callback(vision ? await vision.getViewFrame() : { status: 'view loading' });
            } catch (error) {
                callback({ status: `view failed: ${error.message}` });
            }
        });

        this.socket.on('build-schematic', async (payload, callback) => {
            try {
                if (!this.agent?.bot) return callback?.({ error: 'Agent not ready.' });
                const { parseAnySchematic } = await import('./building/schematic_parser.js');
                const { constructSchematicInWorld } = await import('./building/schematic_builder.js');
                const { promises: fs } = await import('fs');
                const path = await import('path');

                const schematic = await parseAnySchematic(
                    payload?.content,
                    payload?.filename || '',
                    this.agent.bot.version || '1.21.11'
                );

                const dir = path.resolve(`./bots/${this.agent.name}/schematics`);
                await fs.mkdir(dir, { recursive: true });
                const slug = String(schematic.meta?.title || 'pasted')
                    .toLowerCase()
                    .replace(/[^a-z0-9]+/g, '_')
                    .replace(/^_+|_+$/g, '')
                    .slice(0, 40) || 'pasted';
                const savedPath = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}_${slug}.json`);
                await fs.writeFile(savedPath, JSON.stringify({ schematic }, null, 2), 'utf8');

                let buildResult = null;
                const actionRes = await this.agent.actions.runAction('action:buildSchematic', async () => {
                    buildResult = await constructSchematicInWorld(this.agent.bot, schematic, {
                        forcePhysical: !!payload?.forcePhysical,
                    });
                }, { timeout: 10 });

                callback?.({
                    success: !!buildResult?.built,
                    summary: buildResult?.built
                        ? `Built "${schematic.meta?.title}" (${schematic.size.x}x${schematic.size.y}x${schematic.size.z}, ${schematic.totalPlacedBlocks} blocks) in ${buildResult.elapsedSec}s.`
                        : buildResult?.reason || `Build stopped (${buildResult?.interrupted ? 'interrupted' : 'failed'}).`,
                    meta: schematic.meta,
                    size: schematic.size,
                    totalPlacedBlocks: schematic.totalPlacedBlocks,
                    elapsedSec: buildResult?.elapsedSec,
                    savedPath,
                    output: actionRes?.message,
                });
            } catch (err) {
                callback?.({ error: err?.message || String(err) });
            }
        });

        // Request settings and wait for response
        await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                reject(new Error('Settings request timed out after 5 seconds'));
            }, 5000);

            this.socket.emit('get-settings', name, (response) => {
                clearTimeout(timeout);
                if (response.error) {
                    return reject(new Error(response.error));
                }
                setSettings(response.settings);
                this.socket.emit('connect-agent-process', name);
                resolve();
            });
        });
    }

    setAgent(agent) {
        this.agent = agent;
    }

    getAgents() {
        return this.agents;
    }

    /** Whether this is the name of an agent the MindServer knows, in game or not. */
    isOtherAgent(name) {
        return this.agents.some(a => a.name === name);
    }

    /** The names of the agents that are in the game now, this one among them. */
    getInGameAgents() {
        return this.agents.filter(a => a.in_game).map(a => a.name);
    }

    /**
     * Sends a message to one bot, or to all with '*', through the MindServer.
     * @returns {Promise<{recipients?: {name: string, status: string, action?: string}[], error?: string}>}
     */
    sendBotMessage(target, message, interrupt) {
        return new Promise(resolve => {
            this.socket.timeout(8000).emit('bot-message', target, message, !!interrupt, (err, res) => {
                resolve(err ? { error: 'The MindServer did not answer.' } : res);
            });
        });
    }

    /** What every agent in the game is doing now: [{name, status, action}]. Empty if the MindServer does not answer. */
    /** Tells the MindServer how the agent's modes stand, after the agent changed one itself, so that it is kept. */
    reportModes(modes) {
        this.socket?.emit('modes-changed', modes.map(mode => ({ name: mode.name, on: !!mode.on })));
    }

    getAgentStatuses() {
        return new Promise(resolve => {
            this.socket.timeout(4000).emit('get-agent-statuses', (err, res) => resolve(err ? [] : res));
        });
    }

    /** How many other agents are in the game now. One that is stopped or still joining does not count. */
    getNumOtherAgents() {
        return this.agents.filter(a => a.in_game && a.name !== this.agent?.name).length;
    }

    login() {
        this.socket.emit('login-agent', this.agent.name);
        if (this.chatBot !== this.agent.bot) {
            this.chatBot = this.agent.bot;
            listenToGame(this.chatBot, line => this.socket.volatile.emit('game-chat', line));
        }
    }

    shutdown() {
        this.socket.emit('shutdown');
    }

    getSocket() {
        return this.socket;
    }
}

// Create and export a singleton instance
export const serverProxy = new MindServerProxy();

// for sending general output to server for display
export function sendOutputToServer(agentName, message) {
    serverProxy.getSocket().emit('bot-output', agentName, message);
}
