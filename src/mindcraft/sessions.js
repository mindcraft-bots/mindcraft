import { existsSync, mkdirSync, readdirSync, statSync, copyFileSync, utimesSync, rmSync, readFileSync, writeFileSync, renameSync, openSync, readSync, closeSync, appendFileSync } from 'fs';
import path from 'path';

// Sessions: a set of agents and all they have on disk, saved under a name and loaded again later.
//
//   bots/                the working copy. Agents write here as they run, and it is what a load replaces
//   sessions/<name>/     a save. Nothing writes here but a save of that name
//     session.json       its name, when it was saved, the Minecraft world it was in, and every agent's settings
//                        and whether it was connected
//     bots/<agent>/      each agent's folder as it was: memory, histories, code, profile, program output
//     firehose.jsonl     all the agents said
//     conversations.json what they sent each other
//
// The Minecraft world itself is not part of a session: session.json only says where it was.
//
// This file is the part that touches the disk. It starts and stops nothing: the MindServer does that around it.

/** Where the working copy and the saves are. Point them elsewhere with setDirs before anything is saved or loaded. */
export const dirs = { bots: './bots', sessions: './sessions' };
let sessionGeneration = 0;

/** Current in-process session generation; advancing it invalidates session-scoped runtime selections. */
export function getSessionGeneration() {
    return sessionGeneration;
}

export function setDirs({ bots, sessions } = {}) {
    let replaced = false;
    if (bots && bots !== dirs.bots) { dirs.bots = bots; replaced = true; }
    if (sessions && sessions !== dirs.sessions) { dirs.sessions = sessions; replaced = true; }
    if (replaced) sessionGeneration++;
}

/** A session's name is also its folder's: letters, digits, and _ . - inside it. */
export const validName = (name) => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(name) && !name.endsWith('.');
const sessionDir = (name) => {
    if (!validName(name)) throw new Error('A name is letters, digits, _ . and -, starting with a letter or digit.');
    return path.join(dirs.sessions, name);
};
export const sessionExists = (name) => validName(name) && existsSync(path.join(sessionDir(name), 'session.json'));
export const sessionFirehose = (name) => path.join(sessionDir(name), 'firehose.jsonl');
export const sessionBots = (name) => path.join(sessionDir(name), 'bots');

/**
 * Makes to the same as from, touching only what differs: a file is copied when its size or the time it was last
 * written is not the same, and what from no longer has is removed. A save every half minute costs what changed.
 * Returns how many files were copied.
 */
export function syncDir(from, to) {
    mkdirSync(to, { recursive: true });
    let copied = 0;
    const names = new Set(readdirSync(from));
    for (const name of names) {
        const source = path.join(from, name), target = path.join(to, name);
        const stat = statSync(source);
        if (stat.isDirectory()) {
            if (existsSync(target) && !statSync(target).isDirectory()) rmSync(target, { force: true });
            copied += syncDir(source, target);
            continue;
        }
        let have = null;
        try { have = statSync(target); } catch { /* not there yet */ }
        if (have?.isDirectory()) { rmSync(target, { recursive: true, force: true }); have = null; }
        if (have && have.size === stat.size && Math.abs(have.mtimeMs - stat.mtimeMs) < 2) continue;
        // a log that only grows is brought up to date by adding what is new, where the copy is its beginning
        if (APPEND_ONLY.has(name) && have && continues(source, target, have.size, stat.size)) copyGrown(source, target, true);
        else copyFileSync(source, target);
        utimesSync(target, stat.atime, stat.mtime); // a copy is written now, and would look changed next time
        copied++;
    }
    for (const name of readdirSync(to)) {
        if (!names.has(name)) rmSync(path.join(to, name), { recursive: true, force: true });
    }
    return copied;
}

/** Files in an agent's folder that are only ever added to. */
const APPEND_ONLY = new Set(['output.log']);

/**
 * Whether a shorter copy is the beginning of a file: told by the last few thousand bytes of the copy, which have
 * to be the same in the file at the same place. Two logs that are not the same log do not agree there.
 */
function continues(file, copy, copy_size, file_size) {
    if (copy_size === 0 || copy_size > file_size) return false;
    const length = Math.min(4096, copy_size), at = copy_size - length;
    const a = Buffer.alloc(length), b = Buffer.alloc(length);
    const fa = openSync(file, 'r'), fb = openSync(copy, 'r');
    try { return readSync(fa, a, 0, length, at) === length && readSync(fb, b, 0, length, at) === length && a.equals(b); }
    finally { closeSync(fa); closeSync(fb); }
}

/**
 * Brings a copy of a file that only grows up to date by adding what is new. `same` says the copy is of this very
 * log, an earlier and shorter state of it: if it is not, the whole file is copied.
 */
function copyGrown(from, to, same) {
    const size = statSync(from).size;
    const have = existsSync(to) ? statSync(to).size : -1;
    if (!same || have < 0 || have > size) { copyFileSync(from, to); return; }
    if (have === size) return;
    const fd = openSync(from, 'r');
    try {
        const buffer = Buffer.alloc(Math.min(size - have, 1 << 20));
        for (let at = have; at < size;) {
            const read = readSync(fd, buffer, 0, Math.min(buffer.length, size - at), at);
            if (read <= 0) break;
            appendFileSync(to, buffer.subarray(0, read));
            at += read;
        }
    } finally { closeSync(fd); }
}

function writeJson(file, value) {
    writeFileSync(file + '.tmp', JSON.stringify(value, null, 2));
    renameSync(file + '.tmp', file); // whole or not at all: a save cut short leaves the last session.json
}

/**
 * Saves a session, over the one of that name if there is one.
 *   agents         [{name, settings, connected}]: every agent, the settings the MindServer holds for it, and
 *                  whether it is connected, which is anything but false
 *   world          {host, port, minecraft_version, auth}: the Minecraft server the session is in
 *   conversations  the bot messages, as the MindServer keeps them
 *   firehose       {file, id}: the working firehose log, and the id of the log it is
 *   meta           anything else to keep in session.json, like {autosave}: whether the session saves itself
 * Returns the session as it is now in session.json.
 */
export function saveSession({ name, agents = [], world = null, conversations = {}, firehose = null, meta = {} }) {
    const dir = sessionDir(name);
    mkdirSync(path.join(dir, 'bots'), { recursive: true });
    const before = readSession(name, false);
    for (const agent of agents) {
        const working = path.join(dirs.bots, agent.name), saved = path.join(dir, 'bots', agent.name);
        if (existsSync(working)) syncDir(working, saved);
        else mkdirSync(saved, { recursive: true });
    }
    // an agent that is no longer in the session is no longer in its save
    const kept = new Set(agents.map(agent => agent.name));
    for (const folder of readdirSync(path.join(dir, 'bots'))) {
        if (!kept.has(folder)) rmSync(path.join(dir, 'bots', folder), { recursive: true, force: true });
    }
    if (firehose?.file && existsSync(firehose.file)) copyGrown(firehose.file, path.join(dir, 'firehose.jsonl'), !!firehose.id && before?.firehose_id === firehose.id);
    writeJson(path.join(dir, 'conversations.json'), conversations);
    const session = {
        ...meta,
        name,
        saved: Date.now(),
        world,
        firehose_id: firehose?.id ?? null,
        agents: agents.map(agent => ({ name: agent.name, settings: agent.settings, connected: agent.connected !== false })),
    };
    writeJson(path.join(dir, 'session.json'), session);
    return session;
}

/** A session's session.json, or with must_exist false, null when there is none. */
export function readSession(name, must_exist = true) {
    const file = path.join(sessionDir(name), 'session.json');
    if (!existsSync(file)) {
        if (must_exist) throw new Error(`There is no session named ${name}.`);
        return null;
    }
    return JSON.parse(readFileSync(file, 'utf8'));
}

/** The conversations a session was saved with, without loading it: {group: [messages]}. */
export function readConversations(name) {
    readSession(name);
    try { return JSON.parse(readFileSync(path.join(sessionDir(name), 'conversations.json'), 'utf8')); } catch { return {}; }
}

/** Every session, newest first: [{name, saved, world, agents: [names]}]. */
export function listSessions() {
    if (!existsSync(dirs.sessions)) return [];
    const sessions = [];
    for (const name of readdirSync(dirs.sessions)) {
        try {
            const session = readSession(name, false);
            if (session) sessions.push({ name, saved: session.saved, world: session.world, agents: session.agents.map(agent => agent.name) });
        } catch { /* not a session, or one that can not be read */ }
    }
    return sessions.sort((a, b) => b.saved - a.saved);
}

/** The name a copy of a session gets: the name with a count after it, the first that is free. run, run_2, run_3. */
export function nextCopyName(name) {
    const base = name.replace(/_\d+$/, '');
    for (let count = 2; ; count++) {
        const copy = `${base}_${count}`;
        if (!existsSync(path.join(dirs.sessions, copy))) return copy;
    }
}

/** Copies a whole session under another name. */
export function copySession(from, to) {
    readSession(from);
    syncDir(sessionDir(from), sessionDir(to));
    const file = path.join(sessionDir(to), 'session.json');
    writeJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), name: to, copied_from: from });
    return to;
}

/**
 * Puts a session's agents back in the working copy: each one's folder becomes what was saved, and what it held
 * that the save does not is gone. The folders of other agents are left alone. Nothing may be running in them.
 * Returns {session, conversations}.
 */
export function restoreSession(name) {
    const session = readSession(name);
    sessionGeneration++;
    const dir = sessionDir(name);
    for (const agent of session.agents) {
        const saved = path.join(dir, 'bots', agent.name), working = path.join(dirs.bots, agent.name);
        if (existsSync(saved)) syncDir(saved, working);
    }
    let conversations = {};
    try { conversations = JSON.parse(readFileSync(path.join(dir, 'conversations.json'), 'utf8')); } catch { /* none were saved */ }
    return { session, conversations };
}
