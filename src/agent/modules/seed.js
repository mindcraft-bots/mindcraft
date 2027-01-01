import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { open, readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { unzipSync } from 'node:zlib';
import { setTimeout as sleep } from 'node:timers/promises';
import process from 'node:process';
import { unlinkSync } from 'node:fs';
import nbt from 'prismarine-nbt';
import { seedValue } from './spec.js';

const base = path.resolve('tmp/vanilla-1.21.11');
const dimensions = { overworld: '', the_nether: 'DIM-1', the_end: 'DIM1' };
const aliases = { village: '#village', temple: 'desert_pyramid', fortress: 'fortress', mansion: 'mansion',
    monument: 'monument', ancient_city: 'ancient_city', stronghold: 'stronghold', trial_chambers: 'trial_chambers',
    ruined_portal: '#ruined_portal', bastion: 'bastion_remnant', outpost: 'pillager_outpost', end_city: 'end_city' };

export function structureId(input) {
    const name = input.toLowerCase().replace(/^minecraft:/, '');
    if (!/^#?[a-z0-9_]{1,60}$/.test(name)) throw new Error('Use a Java structure ID such as ancient_city.');
    return Object.hasOwn(aliases, name) ? aliases[name] : name;
}

// All console commands execute in a private vanilla copy. No commands or seed
// values are sent to the connected Minecraft server.
export async function startReference(seed, { test = false, cancelled = () => false } = {}) {
    const level = (test ? 'test-' : 'reference-') + seedValue(seed);
    const root = test ? base : path.join(base, 'runtime');
    const jar = path.join(base, 'server.jar');
    if (!/^eula=true\s*$/m.test(await readFile(path.join(base, 'eula.txt'), 'utf8').catch(() => '')))
        throw new Error('The local seed server is not set up. See README.');
    const data = await readFile(jar).catch(() => { throw new Error('Missing local server.jar. See README.'); });
    const hash = createHash('sha1').update(data).digest('hex');
    if (hash !== '64bb6d763bed0a9f1d632ec347938594144943ed') throw new Error('Expected the official Java 1.21.11 server.');
    await mkdir(root, { recursive: true });
    const lock = path.join(root, 'running.lock');
    const handle = await open(lock, 'wx').catch(() => { throw new Error('Seed server already busy or locked.'); });
    let child;
    let stopped = false;
    let awaiting;
    const port = test ? 25641 : 0;
    const terminate = () => {
        if (child && !stopped) child.kill();
        try { unlinkSync(lock); } catch { /* Already closed or inaccessible. */ }
    };
    const close = async () => {
        if (child && !stopped) {
            const exit = new Promise(resolve => child.once('close', resolve));
            child.stdin.write('stop\n');
            const timer = setTimeout(() => child.kill(), 20000);
            await exit;
            clearTimeout(timer);
        }
        await handle.close();
        process.off('exit', terminate);
        await unlink(lock);
    };
    const wait = (pattern, timeout) => new Promise((resolve, reject) => {
        const lines = [];
        const end = Date.now() + timeout;
        const timer = setInterval(() => {
            if (stopped || cancelled() || Date.now() >= end) {
                clearInterval(timer);
                awaiting = null;
                reject(new Error(stopped ? 'Seed server exited. See its latest.log.' : 'Seed request stopped or timed out.'));
            }
        }, 200);
        awaiting = line => {
            lines.push(line);
            if (pattern.test(line)) {
                clearInterval(timer);
                awaiting = null;
                resolve(lines);
            }
        };
    });
    try {
        if (!test) await writeFile(path.join(root, 'eula.txt'), 'eula=true\n');
        await writeFile(path.join(root, 'server.properties'), [
            'server-ip=127.0.0.1', 'server-port=' + port, 'online-mode=false', 'enforce-secure-profile=false',
            'white-list=true', 'enable-rcon=false', 'enable-query=false', 'spawn-protection=0',
            'difficulty=peaceful', test ? 'max-players=2' : 'max-players=1', 'view-distance=3', 'simulation-distance=3',
            'pause-when-empty-seconds=-1', 'level-name=' + level, 'level-seed=' + seedValue(seed),
            'sync-chunk-writes=true', 'generate-structures=true', 'max-tick-time=120000', '',
        ].join('\n'));
        child = spawn('java', ['-Xms128M', '-Xmx800M', '-XX:ActiveProcessorCount=2', '-XX:+UseSerialGC',
            '-Duser.language=en', '-jar', jar, 'nogui'], { cwd: root, windowsHide: true });
        process.once('exit', terminate);
        child.on('error', () => { stopped = true; });
        child.once('close', () => { stopped = true; });
        child.stdin.on('error', () => {});
        child.stderr.resume();
        createInterface({ input: child.stdout }).on('line', line => {
            awaiting?.(line);
        });
        await wait(/Done \(.+?\)!/, 150000);
        const command = async text => {
            if (stopped || cancelled()) throw new Error('Seed server stopped.');
            const response = wait(/The time is \d+/, 70000);
            child.stdin.write(text + '\ntime query gametime\n');
            return await response;
        };
        return { command, close, port, folder: path.join(root, level) };
    } catch (err) {
        if (cancelled()) close().catch(() => console.warn('Seed server cleanup failed.'));
        else await close();
        throw err;
    }
}

// Modern Anvil sections pack whole palette indices into each big-endian long.
export function orePositions(sections, cx, cz, names) {
    const found = [];
    for (const { Y, block_states: states } of sections) {
        if (!states?.palette?.some(p => names.has(p.Name.replace(/^minecraft:/, '')))) continue;
        const bits = Math.max(4, Math.ceil(Math.log2(states.palette.length)));
        const perWord = Math.floor(64 / bits);
        const mask = (1n << BigInt(bits)) - 1n;
        for (let i = 0; i < 4096; i++) {
            const pair = states.data?.[Math.floor(i / perWord)];
            const word = pair ? (BigInt(pair[0]) << 32n) | BigInt(pair[1] >>> 0) : 0n;
            const index = Number((word >> BigInt((i % perWord) * bits)) & mask);
            const name = states.palette[index]?.Name.replace(/^minecraft:/, '');
            if (names.has(name)) found.push({ x: cx * 16 + i % 16, y: Y * 16 + (i >> 8), z: cz * 16 + ((i >> 4) & 15), name });
        }
    }
    return found;
}

async function readChunk(dir, cx, cz) {
    const file = await open(path.join(dir, 'region', 'r.' + (cx >> 5) + '.' + (cz >> 5) + '.mca'), 'r');
    try {
        const read = async (offset, size) => {
            const { buffer, bytesRead } = await file.read({ position: offset, length: size, buffer: new Uint8Array(size) });
            if (bytesRead !== size) throw new Error('Partial region data.');
            return Buffer.from(buffer);
        };
        const header = await read(4 * ((cx & 31) + 32 * (cz & 31)), 4);
        const start = header.readUIntBE(0, 3) * 4096;
        if (!start) throw new Error('Chunk not generated.');
        const record = await read(start, 5);
        const length = record.readUInt32BE(0) - 1;
        if (length < 1 || length > header[3] * 4096 || record[4] !== 2) throw new Error('Unsupported region encoding.');
        const data = unzipSync(await read(start + 5, length), { maxOutputLength: 16777216 });
        return nbt.simplify(nbt.parseUncompressed(data));
    } finally { await file.close(); }
}

export async function queryReference(server, dimension, position, query, cancelled = () => false) {
    if (!Object.hasOwn(dimensions, dimension)) throw new Error('Custom dimensions are not supported.');
    const { x, y, z } = position;
    if (![x, y, z].every(Number.isSafeInteger)) throw new Error('Invalid position.');
    const prefix = 'execute in minecraft:' + dimension + ' ';
    if (query.structure) {
        const id = structureId(query.structure);
        const lines = await server.command(prefix + 'positioned ' + x + ' ' + y + ' ' + z + ' run locate structure ' + id);
        const hit = lines.join('\n').match(/is at \[(-?\d+), (?:~|-?\d+), (-?\d+)\]/);
        if (!hit) throw new Error('No matching structure found. Check the structure ID and dimension.');
        return { x: Number(hit[1]), z: Number(hit[2]) };
    }
    const cx = x >> 4, cz = z >> 4;
    const a = [(cx - 1) * 16, (cz - 1) * 16].join(' ');
    const b = [(cx + 1) * 16, (cz + 1) * 16].join(' ');
    const chunks = Array.from({ length: 9 }, (_, i) => [cx - 1 + i % 3, cz - 1 + Math.floor(i / 3)]);
    const folder = path.join(server.folder, dimensions[dimension]);
    await server.command(prefix + 'run forceload add ' + a + ' ' + b);
    try {
        for (let i = 0; i < 20 && !cancelled(); i++) {
            await sleep(1000);
            if (i < 2) continue;
            await server.command('save-all flush');
            try {
                const blocks = [];
                for (const [u, v] of chunks) {
                    const data = await readChunk(folder, u, v);
                    if (data.Status !== 'minecraft:full') throw new Error('Chunk not ready.');
                    blocks.push(...orePositions(data.sections, u, v, query.ores));
                }
                const distance = p => Math.hypot(p.x - x, p.y - y, p.z - z);
                return blocks.sort((p, q) => distance(p) - distance(q));
            } catch (err) {
                if (i === 19) throw err;
            }
        }
        throw new Error('Seed scan interrupted.');
    } finally {
        if (!cancelled()) await server.command(prefix + 'run forceload remove ' + a + ' ' + b);
    }
}
