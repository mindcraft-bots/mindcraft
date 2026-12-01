import { openSync, writeSync, readSync, closeSync, mkdirSync, copyFileSync, existsSync, fstatSync, statSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

// The firehose: everything the agents say, in the order they said it, one JSON object a line:
//   {"n": 0, "time": 1764547200000, "from": "andy", "text": "On my way."}
// The MindServer writes it to a file in the bots folder. It starts again when the MindServer does, unless a
// session is loaded, which carries on the log it was saved with.
//
// A line is only ever added at the end, so writing costs the same however long the file is. Where each line
// starts is remembered (one number an event), so any stretch of the log is read with one small read of just those
// bytes, and the file is never read whole except by a search, and once when a saved log is opened.

let fd = null;
let file = null;
let id = null; // which log this is: a save of the same log is brought up to date by adding to it
let size = 0;
const offsets = []; // offsets[n] is the byte event n starts at
const senders = new Set();

function open(to, flags) {
    if (fd !== null) closeSync(fd);
    mkdirSync(path.dirname(to), { recursive: true });
    fd = openSync(to, flags);
    file = to;
    size = 0;
    offsets.length = 0;
    senders.clear();
}

/** Starts a new log in a file, over what is there. */
export function startFirehose(to = './bots/firehose.jsonl') {
    open(to, 'w+');
    id = randomUUID();
}

/**
 * Carries on a saved log: the file becomes a copy of the saved one, and new events are added after its last.
 * `log_id` is the id the log was saved with. With no saved log there, a new one is started.
 */
export function resumeFirehose(to, saved, log_id = null) {
    if (!saved || !existsSync(saved)) { startFirehose(to); return; }
    if (fd !== null) { closeSync(fd); fd = null; }
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(saved, to);
    open(to, 'r+');
    id = log_id ?? randomUUID();
    size = indexLog(fd, offsets, senders); // a last line with no end is written over
}

/** One pass over a log for where its lines start and who is in it. Returns the byte its last whole line ends at. */
function indexLog(fd, offsets, senders) {
    const total = fstatSync(fd).size;
    const buffer = Buffer.alloc(1 << 20);
    let line_start = 0, rest = Buffer.alloc(0);
    for (let at = 0; at < total;) {
        const read = readSync(fd, buffer, 0, buffer.length, at);
        if (read <= 0) break;
        const chunk = Buffer.concat([rest, buffer.subarray(0, read)]);
        let from = 0;
        for (let end = chunk.indexOf(10, from); end >= 0; end = chunk.indexOf(10, from)) {
            try { senders.add(JSON.parse(chunk.toString('utf8', from, end)).from); offsets.push(line_start); } catch { /* a line cut short: left out */ }
            line_start += end + 1 - from;
            from = end + 1;
        }
        rest = chunk.subarray(from);
        at += read;
    }
    return line_start;
}

/** The file the log is in, the id of the log, and how many events it has. */
export const firehoseInfo = () => ({ file, id, count: offsets.length });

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

/** Events start to end (end not included) of a log {fd, offsets, size}, read from its file. */
function readEvents(log, start, end) {
    const { fd, offsets, size } = log;
    start = Math.max(0, start);
    end = Math.min(offsets.length, end);
    if (fd === null || end <= start) return [];
    const from = offsets[start], to = end < offsets.length ? offsets[end] : size;
    const buffer = Buffer.alloc(to - from);
    readSync(fd, buffer, 0, buffer.length, from);
    // numbered by where they are in this file, whatever number they were written with
    return buffer.toString('utf8').split('\n').filter(line => line).map((line, i) => ({ ...JSON.parse(line), n: start + i }));
}

/**
 * A page of the log, going back from an event: the last `limit` events before `before` (the end of the log if
 * it is not given) that are from one of `from` (anyone if empty) and have `text` in them (any case).
 * Returns {events, next, total, senders}: the events oldest first, and `next` to pass as `before` for the page
 * before this one, 0 when the start of the log has been reached.
 */
export function firehosePage(options = {}) {
    return pageOf({ fd, offsets, size, senders }, options);
}

// saved logs that were asked for: where their lines start, kept until the file changes. The few last asked for
const saved_logs = new Map();

/**
 * A page of a log that is not the one being written, like a session's saved one: the same as firehosePage, of
 * the file. Nothing follows such a log: its events are as they were when it was saved.
 */
export function savedFirehosePage(saved, options = {}) {
    if (!existsSync(saved)) return { events: [], next: 0, total: 0, senders: [] };
    const stat = statSync(saved);
    let log = saved_logs.get(saved);
    const read = openSync(saved, 'r');
    try {
        if (!log || log.mtime !== stat.mtimeMs || log.bytes !== stat.size) {
            log = { offsets: [], senders: new Set(), mtime: stat.mtimeMs, bytes: stat.size };
            log.size = indexLog(read, log.offsets, log.senders);
            saved_logs.delete(saved);
            saved_logs.set(saved, log);
            while (saved_logs.size > 4) saved_logs.delete(saved_logs.keys().next().value);
        }
        // the file is open only for as long as the page takes: a save may write it over at any time
        return pageOf({ ...log, fd: read }, options);
    } finally { closeSync(read); }
}

function pageOf(log, { before, limit = 200, from = [], text = '' } = {}) {
    const { offsets, senders } = log;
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
        const events = readEvents(log, start, end);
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
