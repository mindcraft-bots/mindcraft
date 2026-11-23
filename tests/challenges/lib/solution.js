// Starts one copy of the agent framework with a few agents that have no language model, and talks to them
// through that copy's own MindServer, the way the web page does.

import { spawn, execSync, execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { io } from 'socket.io-client';
import { mkdirSync, writeFileSync, openSync, closeSync, existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const challenge_root = path.join(here, '..');
export const repo_root = path.join(here, '../../..');
export const solutions_dir = path.join(challenge_root, 'solutions');

/** Where a solution's copy of the framework is. "base" is the repository itself. */
export function solutionDir(name) {
    return name === 'base' ? repo_root : path.join(solutions_dir, name);
}

// What a solution is made of, and so what is compared and hashed: the agent code and its own navigation packages
export const SOLUTION_ROOTS = ['src/agent', 'src/utils', 'node_modules/mineflayer-pathfinder', 'node_modules/mineflayer-collectblock', 'node_modules/mineflayer-pvp'];

/** Every file of a solution under SOLUTION_ROOTS, as paths with forward slashes, sorted. */
export function solutionFiles(dir) {
    const files = [];
    const walk = (rel) => {
        for (const entry of readdirSync(path.join(dir, rel))) {
            const child = rel + '/' + entry;
            if (statSync(path.join(dir, child)).isDirectory()) walk(child);
            else files.push(child);
        }
    };
    for (const root of SOLUTION_ROOTS) if (existsSync(path.join(dir, root))) walk(root);
    return files.sort();
}

/** A short hash of a solution's files, the same whatever the line endings. It changes when the solution does. */
export function solutionHash(dir) {
    const hash = createHash('sha256');
    for (const file of solutionFiles(dir)) {
        const bytes = readFileSync(path.join(dir, file));
        hash.update(file + '\n');
        // line endings only count in text, and a binary file has a NUL byte somewhere
        hash.update(bytes.includes(0) ? bytes : bytes.toString('utf8').replace(/\r\n/g, '\n'));
    }
    return hash.digest('hex').substring(0, 12);
}

/** The repository's commit, and the files of a solution's kind that differ from it. */
export function repoState() {
    try {
        const git = (...args) => execFileSync('git', args, { cwd: repo_root, encoding: 'utf8' }).trim();
        const dirty = git('status', '--porcelain', '--', 'src/agent', 'src/utils', 'patches').split('\n').filter(Boolean).map(line => line.substring(3));
        return { commit: git('rev-parse', 'HEAD'), dirty };
    } catch {
        return { commit: null, dirty: [] }; // not a git checkout
    }
}

/**
 * Where a solution came from: what fork.js wrote to its origin.json. A solution made before that file existed
 * gets what its SOLUTION.md says, which is the commit at most.
 * @returns {{ name, created, parent, parent_hash, repo_commit, repo_dirty, lineage: {name, repo_commit, created}[] } | null}
 */
export function readOrigin(name) {
    if (name === 'base') return null;
    const dir = solutionDir(name);
    const file = path.join(dir, 'origin.json');
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
    const notes = existsSync(path.join(dir, 'SOLUTION.md')) ? readFileSync(path.join(dir, 'SOLUTION.md'), 'utf8') : '';
    const forked = notes.match(/Forked from (\S+) on (\d{4}-\d{2}-\d{2}), with the repository at commit ([0-9a-f]{7,40})/);
    return {
        name, created: forked?.[2] ?? null, parent: forked?.[1] ?? null, parent_hash: null,
        repo_commit: forked?.[3] ?? notes.match(/\bcommit ([0-9a-f]{7,40})\b/)?.[1] ?? null, repo_dirty: [], lineage: [], recorded: false,
    };
}

// The modes that matter for getting around stay on, as in survival play. The ones that send an idle agent
// wandering off after animals, items or torches are off, since they would end runs at random.
// Every mode is listed, because a profile's modes replace the defaults instead of merging with them.
export const MODES = {
    self_preservation: true, unstuck: true, cowardice: false, self_defense: true,
    hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false, cheat: false,
};

const NAMES = ['Ada', 'Ben', 'Cleo', 'Dov', 'Eve', 'Finn', 'Gus', 'Hana', 'Ivy', 'Jax', 'Kit', 'Leo', 'Mia', 'Ned', 'Oto', 'Pip',
    'Quin', 'Rae', 'Sam', 'Tess', 'Uma', 'Vic', 'Wren', 'Xan', 'Yui', 'Zed', 'Alma', 'Bram', 'Cora', 'Dex', 'Elsa', 'Ford',
    'Gia', 'Hugo', 'Iris', 'Jude', 'Kai', 'Lux', 'Milo', 'Nell', 'Opal', 'Paz', 'Remy', 'Sky', 'Theo', 'Uri', 'Vera', 'Wes',
    'Xio', 'Yara', 'Zoe', 'Abe', 'Bea', 'Cy', 'Dot', 'Eli', 'Fay', 'Gil', 'Hal', 'Ida', 'Jo', 'Koa', 'Lou', 'Max'];

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export class Solution {
    /**
     * @param {string} name - a folder in solutions/, or "base".
     * @param {object} options - index and slot (to keep ports and names apart), agents (how many), host, port, out_dir.
     */
    constructor(name, options) {
        this.name = name;
        this.dir = solutionDir(name);
        if (!existsSync(path.join(this.dir, 'main.js')))
            throw new Error(`No solution "${name}" at ${this.dir}. Make one with: node tests/challenges/fork.js ${name}`);
        this.options = options;
        const slot = options.slot ?? 0;
        this.mindserver_port = 8110 + slot * 20 + options.index;
        // names a person can tell apart: a first name and the solution, like Ada_base. no two agents of one run
        // share a first name, and runs in other slots start further down the list
        const tag = name.replace(/[^A-Za-z0-9]/g, '').substring(0, 8) || 'sol';
        const first = (slot * 3 + options.index) * options.agents;
        // past the end of the list the names start over with a number: Ada2, Ben2
        this.agent_names = Array.from({ length: options.agents }, (_, i) => {
            const k = first + i;
            return `${NAMES[k % NAMES.length]}${k >= NAMES.length ? Math.floor(k / NAMES.length) + 1 : ''}_${tag}`;
        });
        this.status = {}; // agent name -> { in_game, socket_connected }
        this.exited = false;
    }

    async start() {
        const { out_dir, host, port } = this.options;
        const profile_dir = path.join(out_dir, 'profiles');
        mkdirSync(profile_dir, { recursive: true });
        mkdirSync(path.join(out_dir, 'logs'), { recursive: true });
        const profiles = this.agent_names.map(name => {
            const file = path.join(profile_dir, `${name}.json`);
            writeFileSync(file, JSON.stringify({ name, model: { api: 'mock', params: { rules: [] } }, cooldown: 0, modes: MODES }, null, 2));
            return file;
        });
        const settings = {
            profiles, host, port, minecraft_version: 'auto', auth: 'offline',
            mindserver_port: this.mindserver_port,
            base_profile: 'survival', load_memory: false, init_message: '',
            only_chat_with: [], chat_ingame: false, narrate_behavior: false, speak: false, language: 'en',
            render_bot_view: false, allow_vision: false, allow_insecure_coding: false,
            code_timeout_mins: -1, log_all_prompts: false, blocked_actions: [], show_command_syntax: 'none',
            spawn_timeout: 120,
        };
        this.log_path = path.join(out_dir, 'logs', `${this.name}.log`);
        const log = openSync(this.log_path, 'w');
        this.process = spawn(process.execPath, ['main.js'], {
            cwd: this.dir,
            env: { ...process.env, SETTINGS_JSON: JSON.stringify(settings) },
            stdio: ['ignore', log, log],
        });
        closeSync(log);
        this.process.on('exit', () => { this.exited = true; });

        this.socket = io(`http://localhost:${this.mindserver_port}`, { reconnectionDelay: 500 });
        this.socket.on('agents-status', (agents) => {
            for (const agent of agents) this.status[agent.name] = agent;
        });
        const deadline = Date.now() + 150000 + this.options.agents * 4000; // many agents take a while to all start
        while (Date.now() < deadline && !this.exited && !this.agent_names.every(name => this.status[name]?.in_game))
            await sleep(500);
        const joined = this.agent_names.filter(name => this.status[name]?.in_game);
        if (joined.length === 0)
            throw new Error(`No agent of "${this.name}" joined the world. See ${this.log_path}`);
        return joined;
    }

    inGame(agent) {
        return !this.exited && this.status[agent]?.in_game === true;
    }

    /** Runs a command on an agent, like the Commands panel does. Resolves with what it reported when it ends. */
    command(agent, name, params = {}) {
        return new Promise((resolve) => {
            if (!this.inGame(agent)) return resolve({ error: 'agent is not in game' });
            this.socket.emit('run-command', agent, { name, params, from: 'runner' }, (res) => resolve(res ?? {}));
        });
    }

    async stop() {
        this.socket?.close();
        if (this.exited || !this.process) return;
        if (process.platform === 'win32') {
            try { execSync(`taskkill /PID ${this.process.pid} /T /F`, { stdio: 'ignore' }); } catch { /* already gone */ }
        }
        else this.process.kill('SIGKILL');
        await sleep(500);
    }
}
