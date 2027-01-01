import { io } from 'socket.io-client';
import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { redact } from './config.js';

export function connectDashboard(port, log, chat = () => {}) {
    const socket = io('http://127.0.0.1:' + port, { autoConnect: false });
    const dashboard = {
        socket,
        agents: [],
        chat: new Map(),
        async ask(event, ...args) {
            if (!socket.connected) throw new Error('MindServer offline. Start Mindcraft and refresh.');
            const long = ['run-command', 'run-task'].includes(event);
            let reply;
            try {
                reply = await socket.timeout(long ? 725000 : 9000).emitWithAck(event, ...args);
            } catch {
                throw new Error('No reply from MindServer. Check Logs before retrying.');
            }
            if (reply?.error) throw new Error(reply.error);
            return reply;
        },
    };
    socket.on('connect', () => {
        socket.emit('watch-game-chat');
        log('MindServer connected.');
    });
    socket.on('game-chat', (name, message) => {
        const line = redact(message);
        const recent = dashboard.chat.get(name) ?? [];
        dashboard.chat.set(name, [...recent.slice(-9), line]);
        chat(name + '  |  ' + line);
    });
    socket.on('disconnect', () => {
        dashboard.agents = [];
        dashboard.chat.clear();
        log('MindServer disconnected.');
    });
    socket.on('agents-status', agents => {
        for (const a of agents) {
            const previous = dashboard.agents.find(p => p.name === a.name);
            if (!previous || previous.in_game !== a.in_game)
                log(a.name + (a.in_game ? ' joined the game.' : ' is offline.'));
        }
        dashboard.agents = agents;
    });
    socket.on('firehose', event => log(event.from + '  |  ' + event.text));
    socket.on('firehose-reset', () => log('Session log changed.'));
    socket.connect();
    return dashboard;
}

// Read backwards in bounded chunks, including while the agent is disconnected.
export async function consolePage(name, before) {
    if (!/^[\w-]{1,32}$/.test(name)) throw new Error('Invalid agent name.');
    const file = await open('./bots/' + name + '/output.log', 'r');
    try {
        const { size } = await file.stat();
        const end = Math.min(before ?? size, size);
        const next = Math.max(0, end - 3000);
        const { buffer } = await file.read(Buffer.alloc(end - next), 0, end - next, next);
        return { text: buffer.toString(), next };
    } finally {
        await file.close();
    }
}

// Never let a burst of chat grow an unbounded backlog of Discord requests.
export function logStream(send) {
    let pending = [], skipped = 0, sending = false;
    return {
        push(line) {
            if (pending.length === 100) { pending.shift(); skipped++; }
            pending.push(redact(line).slice(0, 1700).replaceAll('§', '').replaceAll('\x60', "'"));
        },
        async flush() {
            if (sending || !pending.length) return;
            let batch = skipped ? skipped + ' lines omitted.\n' : '';
            skipped = 0;
            while (pending.length && batch.length + pending[0].length <= 1950) batch += pending.shift() + '\n';
            sending = true;
            try {
                await send({ content: '\x60\x60\x60\n' + batch + '\x60\x60\x60', allowedMentions: { parse: [] } });
            } catch {
                console.warn('Discord log delivery failed. Check channel permissions.');
            } finally {
                sending = false;
            }
        },
    };
}
