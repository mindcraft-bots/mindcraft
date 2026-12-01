import { openSync, writeSync, readSync, closeSync, mkdirSync } from 'fs';

// The firehose: everything the agents say, in the order they said it, one JSON object a line:
//   {"n": 0, "time": 1764547200000, "from": "andy", "text": "On my way."}
// It is written to bots/firehose.jsonl and starts again when the MindServer does.
//
// A line is only ever added at the end, so writing costs the same however long the file is. Where each line
// starts is remembered (one number an event), so any stretch of the log is read with one small read of just those
// bytes, and the file is never read whole except by a search.

let fd = null;
let size = 0;
const offsets = []; // offsets[n] is the byte event n starts at
const senders = new Set();

/** Starts a new log, over the last one. A MindServer on another port than the usual one keeps a file of its own. */
export function startFirehose(port = 8080) {
    if (fd !== null) closeSync(fd);
    mkdirSync('./bots', { recursive: true });
    fd = openSync(port === 8080 ? './bots/firehose.jsonl' : `./bots/firehose_${port}.jsonl`, 'w+');
    size = 0;
    offsets.length = 0;
    senders.clear();
}

/** Adds an event to the end of the log and returns it. */
export function logEvent(from, text) {
    if (fd === null) startFirehose();
    const event = { n: offsets.length, time: Date.now(), from: String(from), text: String(text ?? '') };
    const line = Buffer.from(JSON.stringify(event) + '\n');
    writeSync(fd, line, 0, line.length, size);
    offsets.push(size);
    size += line.length;
    senders.add(event.from);
    return event;
}

/** Events start to end (end not included), read from the file. */
function readEvents(start, end) {
    start = Math.max(0, start);
    end = Math.min(offsets.length, end);
    if (fd === null || end <= start) return [];
    const from = offsets[start], to = end < offsets.length ? offsets[end] : size;
    const buffer = Buffer.alloc(to - from);
    readSync(fd, buffer, 0, buffer.length, from);
    return buffer.toString('utf8').split('\n').filter(line => line).map(line => JSON.parse(line));
}

/**
 * A page of the log, going back from an event: the last `limit` events before `before` (the end of the log if
 * it is not given) that are from one of `from` (anyone if empty) and have `text` in them (any case).
 * Returns {events, next, total, senders}: the events oldest first, and `next` to pass as `before` for the page
 * before this one, 0 when the start of the log has been reached.
 */
export function firehosePage({ before, limit = 200, from = [], text = '' } = {}) {
    const total = offsets.length;
    limit = Math.max(1, Math.min(1000, Math.floor(limit) || 200));
    let end = Math.max(0, Math.min(total, Number.isInteger(before) ? before : total));
    const wanted = Array.isArray(from) && from.length ? new Set(from) : null;
    const needle = String(text ?? '').toLowerCase();
    const filtered = wanted || needle;
    const found = [];
    // without a filter this is one read. with one, the log is read backwards a stretch at a time until the page is full
    while (end > 0 && found.length < limit) {
        const start = Math.max(0, end - (filtered ? 2000 : limit - found.length));
        const events = readEvents(start, end);
        for (let i = events.length - 1; i >= 0 && found.length < limit; i--) {
            const event = events[i];
            end = event.n;
            if (wanted && !wanted.has(event.from)) continue;
            if (needle && !event.text.toLowerCase().includes(needle)) continue;
            found.push(event);
        }
        if (!events.length) break;
    }
    return { events: found.reverse(), next: end, total, senders: [...senders].sort() };
}
