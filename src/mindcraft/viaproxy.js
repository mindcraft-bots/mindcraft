import process from 'node:process';
import { fork, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, createConnection } from 'node:net';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const version = '3.5.1';
const hash = 'd2e5a69bea90e3b5d9e1c8be182070f9af22b008d1ba2ddae998bd3961be660c';
const root = path.resolve('tmp', 'viaproxy');
const jar = path.join(root, 'ViaProxy-' + version + '.jar');
const valid = bytes => createHash('sha256').update(bytes).digest('hex') === hash;

export async function installBridge() {
    await mkdir(root, { recursive: true });
    const bytes = await readFile(jar).catch(() => null);
    if (bytes && valid(bytes)) return jar;
    if (bytes) throw new Error('ViaProxy checksum mismatch. Check tmp/viaproxy before reinstalling.');
    const response = await fetch('https://github.com/ViaVersion/ViaProxy/releases/download/v' + version + '/ViaProxy-' + version + '.jar',
        { signal: AbortSignal.timeout(180000) });
    if (!response.ok) throw new Error('ViaProxy download failed. HTTP ' + response.status);
    const download = new Uint8Array(await response.arrayBuffer());
    if (!valid(download)) throw new Error('ViaProxy download checksum mismatch.');
    const temp = jar + '.' + process.pid + '.part';
    await writeFile(temp, download);
    await rename(temp, jar);
    return jar;
}

export function proxyArgs({ host, port, version, auth, account }, localPort) {
    if (typeof host !== 'string' || !host || /[\s/\\\0]/.test(host) || host.startsWith('-')) throw new Error('Invalid Minecraft hostname.');
    const remote = host.includes(':') && !host.startsWith('[') ? '[' + host + ']' : host;
    const args = ['-Xms32M', '-Xmx320M', '-XX:ActiveProcessorCount=2', '-XX:+UseSerialGC', '-jar', jar, 'cli',
        '--bind-address', '127.0.0.1:' + localPort, '--backend-address', remote + ':' + port,
        '--backend-version', version, '--log-ips', 'false'];
    if (auth === 'microsoft') {
        if (!Number.isInteger(account) || account < 0)
            throw new Error('Sign in through ViaProxy and set viaproxy_account for this agent. See README.');
        args.push('--auth-method', 'ACCOUNT', '--minecraft-account-index', String(account));
    } else if (auth !== 'offline') throw new Error('Select offline or microsoft authentication.');
    return args;
}

export async function startBridge(options) {
    if (!/^[a-zA-Z0-9_]{1,16}$/.test(options.name)) throw new Error('Invalid proxy profile name.');
    const cwd = path.join(root, options.name);
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = reservation.address().port;
    reservation.close();
    const args = proxyArgs(options, port);
    await installBridge();
    await mkdir(cwd, { recursive: true });
    // A separate IPC owner can stop Java even when the dashboard kills the
    // agent abruptly (Windows does not run JS exit handlers on TerminateProcess).
    const worker = fork(fileURLToPath(import.meta.url), ['--bridge-worker'], {
        execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const close = () => { if (worker.connected) worker.disconnect(); };
    try {
        await new Promise((resolve, reject) => {
            const finish = err => {
                clearTimeout(timer);
                worker.off('exit', failed);
                if (err) reject(err);
                else resolve();
            };
            const failed = () => finish(new Error('ViaProxy could not start. Check Java 21 and the agent proxy logs.'));
            const timer = setTimeout(() => finish(new Error('ViaProxy startup timed out.')), 150000);
            worker.once('error', failed);
            worker.once('exit', failed);
            worker.once('message', msg => finish(msg === 'ready' ? null : new Error('ViaProxy failed to start.')));
            worker.send({ args, cwd, port });
        });
        return { port, close };
    } catch (err) {
        close();
        throw err;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--bridge-worker' && process.send) {
    process.once('message', ({ args, cwd, port }) => {
        const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
            /^(?:PATH|JAVA_HOME|SYSTEMROOT|WINDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG)$/i.test(key)));
        const java = spawn('java', args, { cwd, env, windowsHide: true, stdio: 'ignore' });
        const timer = setInterval(() => {
            const socket = createConnection(port, '127.0.0.1');
            socket.on('error', () => {});
            socket.once('connect', () => {
                socket.destroy();
                clearInterval(timer);
                if (process.connected) process.send('ready');
            });
        }, 500);
        process.once('disconnect', () => { clearInterval(timer); java.kill(); });
        java.once('error', () => process.exit(1));
        java.once('exit', () => process.exit(0));
    });
}
