import { io } from 'socket.io-client';
import convoManager from './conversation.js';
import { setSettings } from './settings.js';
import { getFullState } from './library/full_state.js';
import { getCommandSpec, buildCommand } from './commands/index.js';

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
        this.socket = io(`http://localhost:${port}`);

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

        this.socket.on('chat-message', (agentName, json) => {
            convoManager.receiveFromBot(agentName, json);
        });

        this.socket.on('agents-status', (agents) => {
            this.agents = agents;
            convoManager.updateAgents(agents);
            if (this.agent?.task) {
                console.log(this.agent.name, 'updating available agents');
                this.agent.task.updateAvailableAgents(agents);
            }
        });

        this.socket.on('restart-agent', (agentName) => {
            console.log(`Restarting agent: ${agentName}`);
            this.agent.cleanKill();
        });
		
        this.socket.on('send-message', (data) => {
            try {
                this.agent.respondFunc(data.from, data.message);
            } catch (error) {
                console.error('Error: ', JSON.stringify(error, Object.getOwnPropertyNames(error)));
            }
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
            callback(getCommandSpec());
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
                const result = await this.agent.runUserCommand(from, built);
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

    getNumOtherAgents() {
        return this.agents.length - 1;
    }

    login() {
        this.socket.emit('login-agent', this.agent.name);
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

// for chatting with other bots
export function sendBotChatToServer(agentName, json) {
    serverProxy.getSocket().emit('chat-message', agentName, json);
}

// for sending general output to server for display
export function sendOutputToServer(agentName, message) {
    serverProxy.getSocket().emit('bot-output', agentName, message);
}
