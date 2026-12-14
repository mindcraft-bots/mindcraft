// Starts real agent processes through main.js, with the scripted mock model instead of a language model,
// and talks to them through the MindServer the way the web UI does.

import { spawn, execSync } from 'child_process';
import { io } from 'socket.io-client';
import { openSync, closeSync, readFileSync, writeFileSync, mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { sleep, waitFor } from './site.js';

const repo_root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');

const ALL_MODES_OFF = {
    self_preservation: false, unstuck: false, cowardice: false, self_defense: false, aggression: false, hunting: false,
    item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false, door_closing: false, cheat: false,
};

/** A running agent, as seen from the MindServer. */
export class TestAgent {
    constructor(name, socket) {
        this.name = name;
        this.socket = socket;
        this.outputs = [];
        this.state = null;
        this.tag = '';
        socket.on('bot-output', (agent_name, output) => {
            if (agent_name === name) this.outputs.push(String(output));
        });
        socket.on('state-update', (states) => {
            if (states[name] && !states[name].error) this.state = states[name];
        });
    }

    /** Sends a command like !stats, which the agent runs directly without asking the model. */
    command(command) {
        this.socket.emit('send-message', this.name, { from: 'tester', message: command });
    }

    /** Sends a chat message for the model to answer. The current test's tag is added so its rules apply. */
    say(message) {
        this.socket.emit('send-message', this.name, { from: 'tester', message: `${message} ${this.tag}`.trim() });
    }

    /** Waits for the agent to say something matching the pattern, and returns that output. */
    async expectOutput(pattern, timeout = 20000) {
        const found = () => this.outputs.find(output => pattern.test(output));
        return await waitFor(found, timeout, `the agent to say something matching ${pattern}`).catch((err) => {
            throw new Error(`${err.message}. It said: ${this.outputs.length ? this.outputs.map(o => JSON.stringify(o.substring(0, 300))).join(', ') : 'nothing'}`);
        });
    }

    /** Waits until the agent is running the named action, like "action:newAction". */
    async untilAction(label, timeout = 20000) {
        await waitFor(() => this.state?.action?.current === label, timeout, `the agent to start ${label}`);
    }

    /** Waits until the agent is not running any action. State arrives once a second, so this takes a moment. */
    async untilIdle(timeout = 30000) {
        await sleep(1100);
        await waitFor(() => this.state?.action?.isIdle, timeout, 'the agent to become idle');
    }

    /** The agent's inventory as counts by item name, from its last state update. */
    get inventory() {
        return this.state?.inventory?.counts ?? {};
    }
}

/**
 * Starts main.js with one mock-model agent and waits for it to join the world.
 * @param {object} options - name, rules for the mock model, port of the MindServer, and host/mc_port of the world.
 * @returns {object} agent, a path to the log of everything the processes print, and stop().
 */
export async function startAgent(options) {
    const name = options.name ?? 'test_agent';
    const port = options.port ?? 8099;
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mindcraft-test-'));
    const profile_path = path.join(dir, `${name}.json`);
    const log_path = path.join(dir, 'main.log');
    writeFileSync(profile_path, JSON.stringify({
        name,
        model: { api: 'mock', params: { rules: options.rules ?? [] } },
        cooldown: 0,
        modes: ALL_MODES_OFF,
    }, null, 4));

    const settings = {
        profiles: [profile_path],
        mindserver_port: port,
        render_bot_view: false,
        bot_view_distance: 6, // what the test server's cap gave before it was raised for a player
        allow_vision: false,
        allow_insecure_coding: true,
        load_memory: false,
        listen_cooldown: 0, // a test's message is answered at once: some set a scene that an idle second would undo
        init_message: '',
        chat_ingame: false,
        narrate_behavior: true, // modes say what they are doing, which tests can wait for
        only_chat_with: ['tester', 'skill_tester'], // so chat from players and other bots in the world can't disturb a test
        speak: false,
        base_profile: 'survival',
        blocked_actions: [],
        code_timeout_mins: -1,
        log_all_prompts: false,
        language: 'en',
        show_command_syntax: 'full',
    };
    if (options.host) settings.host = options.host;
    if (options.mc_port) settings.port = options.mc_port;

    const log_fd = openSync(log_path, 'w');
    const main = spawn(process.execPath, ['main.js'], {
        cwd: repo_root,
        env: { ...process.env, SETTINGS_JSON: JSON.stringify(settings) },
        stdio: ['ignore', log_fd, log_fd],
    });
    closeSync(log_fd);
    let exited = false;
    main.on('exit', () => { exited = true; });

    const readLog = () => readFileSync(log_path, 'utf8');
    const stop = async () => {
        if (exited) return;
        socket.emit('shutdown');
        await waitFor(() => exited, 8000, 'main.js to exit').catch(() => {
            if (process.platform === 'win32') execSync(`taskkill /PID ${main.pid} /T /F`, { stdio: 'ignore' });
            else main.kill('SIGKILL');
        });
        socket.close();
    };

    const socket = io(`http://localhost:${port}`, { reconnectionDelay: 500 });
    const agent = new TestAgent(name, socket);
    agent.process_started = Date.now();
    socket.on('connect', () => socket.emit('listen-to-agents'));
    try {
        await waitFor(() => exited || agent.state?.gameplay, 60000, `${name} to join the world`);
        if (exited) throw new Error('main.js exited before the agent joined');
    } catch (err) {
        await stop();
        throw new Error(`${err.message}. Last output:\n${readLog().split('\n').slice(-20).join('\n')}`);
    }
    return { agent, log_path, readLog, stop };
}
