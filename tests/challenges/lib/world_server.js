// The Minecraft server a world run uses: stopping it, putting its world back as the template has it, and
// starting it again. Every run begins from the same saved world, so nothing one run did is there for the next.

import { spawn } from 'child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync } from 'fs';
import net from 'net';
import path from 'path';
import { Rcon } from './rcon.js';
import { serverNamed, serverJar, javaPath, SETUP_HINT } from './servers.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A command as it has to be given for a dimension. The server's console is in the overworld, so a command that
 * is about a place (forceload, tp, spawnpoint, a test of a block) is put in the dimension it means.
 * @param {string} dimension - 'the_nether', 'the_end', or nothing for the overworld.
 */
export function inDimension(dimension, command) {
    if (!dimension || dimension === 'overworld') return command;
    // `execute if ...` goes on as part of the same execute
    return command.startsWith('execute ') ? `execute in minecraft:${dimension} ${command.substring(8)}` : `execute in minecraft:${dimension} run ${command}`;
}

/** What server.properties says, as an object. */
function properties(dir) {
    const props = {};
    for (const line of readFileSync(path.join(dir, 'server.properties'), 'utf8').split(/\r?\n/)) {
        const at = line.indexOf('=');
        if (at > 0 && !line.startsWith('#')) props[line.substring(0, at).trim()] = line.substring(at + 1).trim();
    }
    return props;
}

function portOpen(host, port) {
    return new Promise((resolve) => {
        const socket = net.connect(port, host);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
    });
}

export class WorldServer {
    /**
     * @param {string} dir - the server's folder. By default the server this machine has under the name "world"
     *   (config.local.json, see lib/servers.js).
     * @param {number} instance - 0 is that server itself. 1, 2, ... are copies of it that run beside it, each on
     *   its own ports, so that several worlds can run at once. A copy is made the first time it is asked for, in
     *   the server's "instances" folder, and takes its worlds from the same templates.
     */
    constructor(dir, instance = 0) {
        dir = dir ?? serverNamed('world')?.dir;
        if (!dir) throw new Error(`This machine has no server named "world", and no --server-dir was given. ${SETUP_HINT}`);
        this.base_dir = path.resolve(dir);
        if (!existsSync(path.join(this.base_dir, 'server.properties')))
            throw new Error(`No Minecraft server at ${this.base_dir}. ${SETUP_HINT}`);
        this.jar = serverJar(this.base_dir);
        this.instance = instance;
        this.dir = instance ? path.join(this.base_dir, 'instances', String(instance)) : this.base_dir;
        if (instance) this.clone();
        const props = properties(this.dir);
        this.host = props['server-ip'] || '127.0.0.1';
        this.port = Number(props['server-port'] ?? 25565);
        this.rcon_port = Number(props['rcon.port'] ?? 25575);
        this.rcon_password = props['rcon.password'] ?? '';
        this.level = props['level-name'] || 'world';
        this.world_dir = path.join(this.dir, this.level);
        this.templates_dir = path.join(this.base_dir, 'templates'); // one set of templates for every instance
        this.java = javaPath();
    }

    /**
     * Makes this instance's folder as a copy of the server, without its world, templates, logs or other copies,
     * and with its own ports: the server's own plus the instance's number. Done once, and again when the
     * server's jar has changed since.
     */
    clone() {
        const jar = path.join(this.base_dir, this.jar), mine = path.join(this.dir, this.jar);
        if (existsSync(mine) && (!existsSync(jar) || statSync(mine).size === statSync(jar).size)) return;
        const base = properties(this.base_dir);
        const skip = new Set([base['level-name'] || 'world', 'templates', 'instances', 'logs', 'usercache.json', 'console.log', 'server_run.log', '.console_history']);
        rmSync(this.dir, { recursive: true, force: true });
        mkdirSync(this.dir, { recursive: true });
        for (const entry of readdirSync(this.base_dir))
            if (!skip.has(entry)) cpSync(path.join(this.base_dir, entry), path.join(this.dir, entry), { recursive: true });
        const file = path.join(this.dir, 'server.properties');
        writeFileSync(file, readFileSync(file, 'utf8')
            .replace(/^server-port=.*$/m, `server-port=${Number(base['server-port'] ?? 25565) + this.instance}`)
            .replace(/^rcon\.port=.*$/m, `rcon.port=${Number(base['rcon.port'] ?? 25575) + this.instance}`));
    }

    rcon() {
        return new Rcon(this.host, this.rcon_port, this.rcon_password).connect();
    }

    running() {
        return portOpen(this.host, this.rcon_port);
    }

    templates() {
        return existsSync(this.templates_dir) ? readdirSync(this.templates_dir) : [];
    }

    /** Saves everything and stops the server. Resolves once it has let go of its world. */
    async stop() {
        if (!await this.running()) return;
        const rcon = await this.rcon();
        await rcon.run('save-all flush').catch(() => {});
        await rcon.run('stop').catch(() => {});
        rcon.close();
        for (let i = 0; i < 120 && (await this.running() || await portOpen(this.host, this.port)); i++) await sleep(500);
        // the process outlives its ports by a moment, and holds the world's lock file until it is gone
        for (let i = 0; i < 60; i++) {
            try { rmSync(path.join(this.world_dir, 'session.lock'), { force: true }); break; } catch { await sleep(500); }
        }
    }

    /** Starts the server in a window of its own, and resolves when it takes commands. */
    async start() {
        if (await this.running()) return;
        const child = spawn(this.java, ['-Xms2G', '-Xmx8G', '-jar', this.jar, '--nogui'], { cwd: this.dir, detached: true, stdio: 'ignore', windowsHide: true });
        let failed = null;
        child.once('error', (err) => { failed = err; });
        child.unref();
        for (let i = 0; i < 240; i++) {
            await sleep(500);
            if (failed) throw new Error(`Could not start Java (${failed.message}). Give its path as "java" in tests/challenges/config.local.json.`);
            if (!await this.running()) continue;
            try {
                const rcon = await this.rcon();
                const reply = await rcon.run('list');
                rcon.close();
                if (reply) return;
            } catch { /* not yet */ }
        }
        throw new Error(`The server at ${this.dir} did not start in two minutes. See its logs/latest.log`);
    }

    /**
     * Throws the server's world away and has it make a new one. What is not saved as a template is lost.
     * @param {string} seed - the seed of the new world. A random one when empty.
     */
    async newWorld(seed = '') {
        await this.stop();
        rmSync(this.world_dir, { recursive: true, force: true });
        const file = path.join(this.dir, 'server.properties');
        writeFileSync(file, readFileSync(file, 'utf8').replace(/^level-seed=.*$/m, `level-seed=${seed}`));
        await this.start();
    }

    /** Copies the world as it is now to a template. The server is stopped for it and started again. */
    async saveTemplate(name) {
        await this.stop();
        const to = path.join(this.templates_dir, name);
        rmSync(to, { recursive: true, force: true });
        cpSync(this.world_dir, to, { recursive: true, filter: (file) => path.basename(file) !== 'session.lock' });
        await this.start();
    }

    /**
     * Puts the world back as a template has it: stops the server, replaces the world, starts the server.
     * @returns {number} seconds it took.
     */
    async reset(name) {
        const from = path.join(this.templates_dir, name);
        if (!existsSync(path.join(from, 'level.dat')))
            throw new Error(`No world template "${name}" in ${this.templates_dir}. There are: ${this.templates().join(', ') || 'none'}`);
        const began = Date.now();
        await this.stop();
        for (let tries = 0; ; tries++) {
            try { rmSync(this.world_dir, { recursive: true, force: true }); break; }
            catch (err) { if (tries >= 20) throw err; await sleep(500); }
        }
        cpSync(from, this.world_dir, { recursive: true });
        await this.start();
        return Math.round((Date.now() - began) / 100) / 10;
    }
}

/**
 * Makes the terrain of a square around a point, so that no run has to: chunks are held loaded a batch at a
 * time until the server has made them, then let go.
 * @param {Rcon} rcon
 * @param {number[]} center - x, z in blocks.
 * @param {number} radius - blocks to each side.
 * @param {(done: number, of: number) => void} progress
 * @param {string} dimension - the dimension to make it in. The overworld if not given.
 */
export async function pregenerate(rcon, center, radius, progress = () => {}, dimension = null) {
    const run = (command) => rcon.run(inDimension(dimension, command));
    const BATCH = 12; // chunks to a side: a /forceload takes at most 256 chunks at once
    const from = [Math.floor((center[0] - radius) / 16), Math.floor((center[1] - radius) / 16)];
    const to = [Math.floor((center[0] + radius) / 16), Math.floor((center[1] + radius) / 16)];
    const batches = [];
    for (let cx = from[0]; cx <= to[0]; cx += BATCH) for (let cz = from[1]; cz <= to[1]; cz += BATCH)
        batches.push([cx, cz, Math.min(cx + BATCH - 1, to[0]), Math.min(cz + BATCH - 1, to[1])]);
    let done = 0;
    for (const [x1, z1, x2, z2] of batches) {
        const reply = await run(`forceload add ${x1 * 16} ${z1 * 16} ${x2 * 16 + 15} ${z2 * 16 + 15}`);
        if (/^(Unknown|Incorrect|Too many)/i.test(reply)) throw new Error(`forceload refused: ${reply}`);
        // made when every corner and the middle of the batch is loaded
        const probes = [[x1, z1], [x1, z2], [x2, z1], [x2, z2], [(x1 + x2) >> 1, (z1 + z2) >> 1]];
        for (let waited = 0; waited < 600; waited++) {
            let loaded = 0;
            for (const [cx, cz] of probes) if (/passed/i.test(await run(`execute if loaded ${cx * 16 + 8} 0 ${cz * 16 + 8}`))) loaded++;
            if (loaded === probes.length) break;
            await sleep(500);
        }
        await run(`forceload remove ${x1 * 16} ${z1 * 16} ${x2 * 16 + 15} ${z2 * 16 + 15}`);
        progress(++done, batches.length);
    }
    await rcon.run('save-all flush');
}
