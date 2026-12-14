// A small RCON client that keeps its connection open and runs commands one at a time.
import net from 'net';

export class Rcon {
    constructor(host, port, password) {
        this.host = host;
        this.port = port;
        this.password = password;
        this.socket = null;
        this.buffer = Buffer.alloc(0);
        this.waiting = new Map(); // packet id -> resolve
        this.next_id = 1;
        this.queue = Promise.resolve();
    }

    async connect() {
        this.socket = net.connect(this.port, this.host);
        this.socket.on('data', (data) => this._onData(data));
        this.socket.on('error', (err) => { this.error = err; });
        this.socket.on('close', () => {
            for (const resolve of this.waiting.values()) resolve(null);
            this.waiting.clear();
            this.socket = null;
        });
        await new Promise((resolve, reject) => {
            this.socket.once('connect', resolve);
            this.socket.once('error', reject);
        });
        const reply = await this._send(3, this.password);
        if (reply === null) throw new Error('RCON login failed. Check the password.');
        return this;
    }

    _onData(data) {
        this.buffer = Buffer.concat([this.buffer, data]);
        while (this.buffer.length >= 4) {
            const length = this.buffer.readInt32LE(0);
            if (this.buffer.length < length + 4) return;
            const id = this.buffer.readInt32LE(4);
            const body = this.buffer.toString('utf8', 12, length + 2);
            this.buffer = this.buffer.subarray(length + 4);
            const key = id === -1 ? [...this.waiting.keys()][0] : id; // -1 is a refused login
            const resolve = this.waiting.get(key);
            this.waiting.delete(key);
            if (resolve) resolve(id === -1 ? null : body);
        }
    }

    _send(type, body) {
        const id = this.next_id++;
        const payload = Buffer.from(body, 'utf8');
        const packet = Buffer.alloc(payload.length + 14);
        packet.writeInt32LE(payload.length + 10, 0);
        packet.writeInt32LE(id, 4);
        packet.writeInt32LE(type, 8);
        payload.copy(packet, 12);
        return new Promise((resolve) => {
            this.waiting.set(id, resolve);
            this.socket.write(packet);
        });
    }

    /** Runs a console command and returns the server's reply. */
    run(command) {
        const result = this.queue.then(async () => {
            if (!this.socket) await this.connect();
            const reply = await this._send(2, command);
            if (reply === null) throw new Error(`RCON connection lost while running: ${command}`);
            return reply;
        });
        this.queue = result.catch(() => {});
        return result;
    }

    close() {
        this.socket?.destroy();
    }
}
