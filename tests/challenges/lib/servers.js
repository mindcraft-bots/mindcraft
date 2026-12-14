// This machine's Minecraft servers. Nothing about where they are is assumed: config.local.json (not in git)
// names each one's folder, and everything else about a server is read from its own server.properties.
//
//     { "java": "C:/path/to/java.exe", "servers": { "courses": "C:/servers/courses", "world": "C:/servers/world" } }
//
// `node tests/challenges/server.js` makes a server folder, writes that file, and starts and stops servers.

import { spawn } from 'child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';
import { Rcon } from './rcon.js';
import { challenge_root } from './solution.js';

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
export const local_config_file = path.join(challenge_root, 'config.local.json');
export const SETUP_HINT = 'See "Servers" in tests/challenges/README.md: node tests/challenges/server.js new <name> <folder> --jar <server jar>, or add <name> <folder> for one you have.';

/** config.json with this machine's config.local.json over it. */
export function config() {
    const merged = {};
    for (const file of ['config.json', 'config.local.json']) {
        const file_path = path.join(challenge_root, file);
        if (existsSync(file_path)) Object.assign(merged, JSON.parse(readFileSync(file_path, 'utf8')));
    }
    return merged;
}

/** Changes this machine's config.local.json: what `change` does to it is written back. */
export function changeLocalConfig(change) {
    const local = existsSync(local_config_file) ? JSON.parse(readFileSync(local_config_file, 'utf8')) : {};
    change(local);
    writeFileSync(local_config_file, JSON.stringify(local, null, 4) + '\n');
}

/** What a server.properties says, as an object. */
export function properties(dir) {
    const props = {};
    for (const line of readFileSync(path.join(dir, 'server.properties'), 'utf8').split(/\r?\n/)) {
        const at = line.indexOf('=');
        if (at > 0 && !line.startsWith('#')) props[line.substring(0, at).trim()] = line.substring(at + 1).trim();
    }
    return props;
}

/** The server's jar in a folder: server.jar, paper.jar, or the only jar there is. */
export function serverJar(dir) {
    for (const name of ['server.jar', 'paper.jar']) if (existsSync(path.join(dir, name))) return name;
    const jars = readdirSync(dir).filter(file => file.endsWith('.jar'));
    if (jars.length === 1) return jars[0];
    throw new Error(`${jars.length ? 'More than one' : 'No'} server jar in ${dir}. Name it server.jar.`);
}

/** The Java that servers are started with: "java" in config.local.json, or the one on the PATH. */
export const javaPath = () => config().java || 'java';

/** A server as its folder describes it: where it listens, and its RCON port and password. */
export function describeServer(dir, name = null) {
    dir = path.resolve(dir);
    if (!existsSync(path.join(dir, 'server.properties'))) throw new Error(`No Minecraft server at ${dir}: there is no server.properties there. ${SETUP_HINT}`);
    const props = properties(dir);
    if (props['enable-rcon'] !== 'true') throw new Error(`The server at ${dir} has RCON off. Set enable-rcon=true, rcon.port and rcon.password in its server.properties.`);
    return {
        name, dir,
        host: props['server-ip'] || '127.0.0.1',
        port: Number(props['server-port'] ?? 25565),
        rcon_port: Number(props['rcon.port'] ?? 25575),
        rcon_password: props['rcon.password'] ?? '',
        level: props['level-name'] || 'world',
    };
}

/** The server this machine has under a name, or null when it has none by that name. */
export function serverNamed(name) {
    const dir = config().servers?.[name];
    return dir ? describeServer(dir, name) : null;
}

/** The names this machine has servers under. */
export const serverNames = () => Object.keys(config().servers ?? {});

export function portOpen(host, port) {
    return new Promise((resolve) => {
        const socket = net.connect(port, host);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
    });
}

export const serverRunning = (server) => portOpen(server.host, server.rcon_port);

/** Starts a server by itself, with no window, and resolves when it takes commands. Nothing if it is running. */
export async function startServer(server) {
    if (await serverRunning(server)) return false;
    // no console of its own: a server in a console window stops when text in the window is selected
    const child = spawn(javaPath(), ['-Xms2G', '-Xmx8G', '-jar', serverJar(server.dir), '--nogui'], { cwd: server.dir, detached: true, stdio: 'ignore', windowsHide: true });
    let failed = null;
    child.once('error', (err) => { failed = err; });
    child.unref();
    for (let i = 0; i < 240; i++) {
        await sleep(500);
        if (failed) throw new Error(`Could not start Java (${failed.message}). Give its path as "java" in ${local_config_file}.`);
        if (!await serverRunning(server)) continue;
        try {
            const rcon = await new Rcon(server.host, server.rcon_port, server.rcon_password).connect();
            const reply = await rcon.run('list');
            rcon.close();
            if (reply) return true;
        } catch { /* not yet */ }
    }
    throw new Error(`The server at ${server.dir} did not start in two minutes. See its logs/latest.log (a server that has never run needs eula=true in its eula.txt).`);
}

/** Saves everything and stops a server. Resolves once its ports are closed. */
export async function stopServer(server) {
    if (!await serverRunning(server)) return false;
    const rcon = await new Rcon(server.host, server.rcon_port, server.rcon_password).connect();
    await rcon.run('save-all flush').catch(() => {});
    await rcon.run('stop').catch(() => {});
    rcon.close();
    for (let i = 0; i < 120 && (await serverRunning(server) || await portOpen(server.host, server.port)); i++) await sleep(500);
    return true;
}
