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
export const SOLUTION_ROOTS = ['src/agent', 'src/utils', 'node_modules/mineflayer-pathfinder', 'node_modules/mineflayer-collectblock', 'node_modules/mineflayer-pvp',
    'node_modules/mineflayer', 'node_modules/prismarine-physics'];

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
    self_preservation: true, unstuck: true, cowardice: false, self_defense: true, aggression: true,
    hunting: false, item_collecting: false, torch_placing: false, elbow_room: false, idle_staring: false, cheat: false,
    door_closing: true, // as in play: a door the agent opened is shut behind it
};

const NAMES = ['Ada', 'Ben', 'Cleo', 'Dov', 'Eve', 'Finn', 'Gus', 'Hana', 'Ivy', 'Jax', 'Kit', 'Leo', 'Mia', 'Ned', 'Oto', 'Pip',
    'Quin', 'Rae', 'Sam', 'Tess', 'Uma', 'Vic', 'Wren', 'Xan', 'Yui', 'Zed', 'Alma', 'Bram', 'Cora', 'Dex', 'Elsa', 'Ford',
    'Gia', 'Hugo', 'Iris', 'Jude', 'Kai', 'Lux', 'Milo', 'Nell', 'Opal', 'Paz', 'Remy', 'Sky', 'Theo', 'Uri', 'Vera', 'Wes',
    'Xio', 'Yara', 'Zoe', 'Abe', 'Bea', 'Cy', 'Dot', 'Eli', 'Fay', 'Gil', 'Hal', 'Ida', 'Jo', 'Koa', 'Lou', 'Max'];

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// what a solution from before targets answers to a command of today
const REFUSED_AS_NEW = /goTo is not a command|has no param 'target'|Param 'target' of \w+ must be a string/;

/**
 * A command of today as it was before commands took targets, for a solution saved then: {name, params}, or null
 * when the command is the same as it was. A position keeps its decimals, which goToCoordinates took.
 */
function oldCommand(name, params) {
    const target = params?.target;
    if (!target) return null;
    const rest = Object.fromEntries(Object.entries(params).filter(([key, value]) => key !== 'target' && value !== undefined));
    if (name === 'goTo' && target.block_loc) {
        const [x, y, z] = target.block_loc;
        return { name: 'goToCoordinates', params: { x, y, z, ...(rest.closeness !== undefined && { closeness: rest.closeness }) } };
    }
    if (name === 'goTo' && target.block_type) return { name: 'searchForBlock', params: { type: target.block_type, ...(rest.search_range !== undefined && { search_range: rest.search_range }) } };
    if (name === 'attack' && target.entity_type) return { name: 'attack', params: { type: target.entity_type } };
    if (name === 'attack' && target.player) return { name: 'attackPlayer', params: { player_name: target.player } };
    if (name === 'useOn' && (target.block_type || target.entity_type)) return { name: 'useOn', params: { ...rest, target: target.block_type ?? target.entity_type } };
    return null;
}

export class Solution {
    /**
     * @param {string} name - a folder in solutions/, or "base".
     * @param {object} options - index and slot (to keep ports and names apart), agents (how many), host, port, out_dir,
     *   and modes when the agents are to have other ones than MODES.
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
        // 64 names to a slot, however many agents a run has: slots with different numbers of agents used to
        // land on the same names, and the server kicked one of the two ("duplicate login")
        const first = slot * 64 + options.index * options.agents;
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
            writeFileSync(file, JSON.stringify({ name, model: { api: 'mock', params: { rules: [] } }, cooldown: 0, modes: this.options.modes ?? MODES }, null, 2));
            return file;
        });
        const settings = {
            profiles, host, port, minecraft_version: 'auto', auth: 'offline',
            mindserver_port: this.mindserver_port,
            base_profile: 'survival', load_memory: false, init_message: '', listen_cooldown: 0,
            only_chat_with: [], chat_ingame: false, narrate_behavior: false, speak: false, language: 'en',
            render_bot_view: false, allow_vision: false, allow_insecure_coding: false,
            code_timeout_mins: -1, log_all_prompts: false, blocked_actions: [], show_command_syntax: 'none',
            spawn_timeout: 120,
            bot_view_distance: this.options.view_distance ?? 6, // what the test server's cap gave before it was raised for a player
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

    /**
     * Whether an agent is doing nothing: no action of its own or of a mode, and not waiting on a model. Asked of
     * the MindServer for all agents at once and kept for a second. null when it can not be told (a solution from
     * before agents answered this).
     */
    async idle(agent) {
        if (!this.statuses || Date.now() - this.statuses.at > 1000) {
            this.statuses = { at: Date.now(), all: new Promise(resolve => this.socket.timeout(3000).emit('get-agent-statuses', (err, res) => resolve(err ? null : res))) };
        }
        const all = await this.statuses.all;
        const mine = Array.isArray(all) ? all.find(entry => entry.name === agent) : null;
        return mine?.status ? mine.status === 'idle' : null;
    }

    /** Runs a command on an agent, like the Commands panel does. Resolves with what it reported when it ends. */
    command(agent, name, params = {}) {
        const send = (name, params) => new Promise((resolve) => {
            if (!this.inGame(agent)) return resolve({ error: 'agent is not in game' });
            this.socket.emit('run-command', agent, { name, params, from: 'runner' }, (res) => resolve(res ?? {}));
        });
        // the runners speak the commands of today. A solution saved before commands took targets refuses the
        // first one it is sent, and gets that one and every one after it as it knows them
        const old = oldCommand(name, params);
        if (!old) return send(name, params);
        if (this.old_commands) return send(old.name, old.params);
        return send(name, params).then((res) => {
            if (!REFUSED_AS_NEW.test(String(res.error ?? res.result ?? ''))) return res;
            this.old_commands = true;
            return send(old.name, old.params);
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

const GAMEMODES = ['survival', 'creative', 'adventure', 'spectator'];

/**
 * A person on the server, in the place of a solution with one agent. The runner resets, measures and scores a
 * player just as it does an agent, since all of that is done on the server. What a person can not be given is a
 * command, so they are told the goal on screen instead, and nothing is given again.
 */
export class HumanSolution {
    /**
     * @param {string} player - the player's name.
     * @param {object} options - rcon: a connection of its own, to tell the player things and see whether they are on.
     */
    constructor(player, options) {
        this.name = 'human';
        this.human = true;
        this.agent_names = [player];
        this.rcon = options.rcon;
        this.exited = false;
        this.online = false;
        this.before = null; // what the player is given back when the run ends
    }

    async check() {
        const reply = await this.rcon.run('list');
        const names = (reply.split(':')[1] ?? '').split(',').map(name => name.trim());
        this.online = names.includes(this.agent_names[0]);
        return this.online;
    }

    async start() {
        const player = this.agent_names[0];
        for (let waited = 0; waited < 120 && !await this.check(); waited += 2) {
            if (waited === 0) console.log(`Waiting for ${player} to join the server...`);
            await sleep(2000);
        }
        if (!this.online) throw new Error(`${player} is not on the server`);
        const numbers = (reply) => (reply.match(/-?\d+(\.\d+)?(?=[d,\]])/g) ?? []).map(Number);
        this.before = {
            mode: Number((await this.rcon.run(`data get entity ${player} playerGameType`)).match(/data: (\d)/)?.[1] ?? 0),
            pos: numbers(await this.rcon.run(`data get entity ${player} Pos`)),
            spawn: numbers(await this.rcon.run(`data get entity ${player} respawn.pos`)),
        };
        this.watch = setInterval(() => this.check().catch(() => {}), 3000);
        console.log(`${player} runs the courses as "human". Their inventory is cleared for each course; game mode, place and spawn point are put back at the end.`);
        await this.say(player, 'You are running the challenge courses. Your inventory is cleared for each one. Each course tells you its goal.');
        return [player];
    }

    inGame() {
        return this.online;
    }

    /** A person takes no commands: the modes and the goal command of a course are for agents. */
    command() {
        return Promise.resolve({});
    }

    say(player, text, color = 'yellow') {
        return this.rcon.run(`tellraw ${player} ${JSON.stringify({ text: `[course] ${text}`, color })}`).catch(() => {});
    }

    /** Shows a title in the middle of the screen with a line under it, and says the same in chat. */
    async show(player, title, line, seconds = 5) {
        await this.rcon.run(`title ${player} times 5 ${seconds * 20} 10`).catch(() => {});
        await this.rcon.run(`title ${player} subtitle ${JSON.stringify({ text: line })}`).catch(() => {});
        await this.rcon.run(`title ${player} title ${JSON.stringify({ text: title, color: 'gold' })}`).catch(() => {});
        await this.say(player, `${title}: ${line}`);
    }

    async stop() {
        clearInterval(this.watch);
        const player = this.agent_names[0];
        if (this.before && await this.check().catch(() => false)) {
            const { mode, pos, spawn } = this.before;
            await this.rcon.run(`gamemode ${GAMEMODES[mode] ?? 'survival'} ${player}`).catch(() => {});
            if (pos.length === 3) await this.rcon.run(`tp ${player} ${pos.join(' ')}`).catch(() => {});
            if (spawn.length === 3) await this.rcon.run(`spawnpoint ${player} ${spawn.join(' ')}`).catch(() => {});
            else console.log(`${player}'s spawn point could not be read before the run, so it is still the last course's start. Set it again with /spawnpoint.`);
            await this.rcon.run(`effect clear ${player}`).catch(() => {});
            await this.say(player, 'The run is over. You are back where you were.');
        }
        this.rcon.close();
    }
}
