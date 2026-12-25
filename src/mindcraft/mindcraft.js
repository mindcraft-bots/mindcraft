import { createMindServer, registerAgent } from './mindserver.js';
import { AgentProcess } from '../process/agent_process.js';
import { getServer } from './mcserver.js';

let mindserver;
let connected = false;
let agent_processes = {};
let mindserver_port = 8080;

// eslint-disable-next-line require-await -- Preserve the develop baseline's async rejection behavior.
export async function init(host_public=false, port=8080) {
    if (connected) {
        console.error('Already initiliazed!');
        return;
    }
    mindserver = createMindServer(host_public, port);
    mindserver_port = port;
    connected = true;
}

/**
 * Registers an agent and starts its process. options.load_memory and options.init_message take the place of the
 * settings' own for this start only, and are not kept in them: init_message null starts it without a prompt.
 * options.note is put in its recent behaviors log, which it reads with its next prompt. options.start false registers
 * it without starting its process: it is on the page as a stopped agent, and starts when it is connected there.
 */
export async function createAgent(settings, options = {}) {
    if (!settings.profile.name) {
        console.error('Agent name is required in profile');
        return {
            success: false,
            error: 'Agent name is required in profile'
        };
    }
    settings = JSON.parse(JSON.stringify(settings));
    let agent_name = settings.profile.name;
    registerAgent(settings);
    let load_memory = options.load_memory ?? (settings.load_memory || false);
    let init_message = options.init_message !== undefined ? options.init_message : (settings.init_message || null);

    if (options.start === false) {
        agent_processes[agent_name] = new AgentProcess(agent_name, mindserver_port);
        return { success: true, error: null };
    }

    try {
        try {
            const server = await getServer(settings.host, settings.port, settings.minecraft_version);
            settings.host = server.host;
            settings.port = server.port;
            settings.minecraft_version = server.version;
        } catch (error) {
            console.warn(`Error getting server:`, error);
            if (settings.minecraft_version === "auto") {
                settings.minecraft_version = null;
            }
            console.warn(`Attempting to connect anyway...`);
        }

        const agentProcess = new AgentProcess(agent_name, mindserver_port);
        agentProcess.start(load_memory, init_message, options.note ?? null);
        agent_processes[settings.profile.name] = agentProcess;
    } catch (error) {
        console.error(`Error creating agent ${agent_name}:`, error);
        destroyAgent(agent_name);
        return {
            success: false,
            error: error.message
        };
    }
    return {
        success: true,
        error: null
    };
}

export function getAgentProcess(agentName) {
    return agent_processes[agentName];
}

/** What the agent is prompted with at its next restart, once, in place of the word that it was restarted. */
export function setRestartMessage(agentName, message) {
    if (agent_processes[agentName]) agent_processes[agentName].restart_message = message || null;
}

export function startAgent(agentName) {
    if (agent_processes[agentName]) {
        agent_processes[agentName].forceRestart();
    }
    else {
        console.error(`Cannot start agent ${agentName}; not found`);
    }
}

export function stopAgent(agentName) {
    if (agent_processes[agentName]) {
        agent_processes[agentName].stop();
    }
}

export function destroyAgent(agentName) {
    if (agent_processes[agentName]) {
        agent_processes[agentName].stop();
        delete agent_processes[agentName];
    }
}

/** Stops an agent for good and waits for its process to be gone, so that its files are no longer written. */
export async function destroyAgentAndWait(agentName) {
    const agentProcess = agent_processes[agentName];
    if (!agentProcess) return;
    delete agent_processes[agentName];
    await agentProcess.stopAndWait();
}

export function shutdown() {
    console.log('Shutting down');
    for (let agentName in agent_processes) {
        agent_processes[agentName].stop();
    }
    setTimeout(() => {
        process.exit(0);
    }, 2000);
}
