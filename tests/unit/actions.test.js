// How one action takes over from another, with the real ActionManager, ModeController, Coder and the Agent's own
// update loop on a stand-in bot. No server and no model. The tests share one agent and run one after another,
// since the modes are one set per process.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { mkdtempSync } from 'fs';
import os from 'os';
import path from 'path';
import { Vec3 } from 'vec3';

// the coder writes the code it runs under ./bots
process.chdir(mkdtempSync(path.join(os.tmpdir(), 'mindcraft-actions-')));
if (!globalThis.assert) globalThis.assert = (ok, message) => { if (!ok) throw new Error(message); };

const { Agent } = await import('../../src/agent/agent.js');
const { ActionManager } = await import('../../src/agent/action_manager.js');
const { initModes } = await import('../../src/agent/modes.js');
const { SelfPrompter } = await import('../../src/agent/self_prompter.js');
const { Coder } = await import('../../src/agent/coder.js');

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
for (const method of ['log', 'warn', 'error']) console[method] = () => {};

/** A bot that is under water and short of air while `submerged`, which keeps self_preservation busy. */
function makeAgent() {
    const bot = new EventEmitter();
    bot.submerged = false;
    bot.entity = { position: new Vec3(0, 64, 0), onGround: true, isInWater: false };
    bot.oxygenLevel = 20;
    bot.health = 20;
    bot.blockAt = (pos) => ({ name: bot.submerged && pos.y >= 64 && pos.y < 67 ? 'water' : 'air', boundingBox: 'empty', position: pos });
    bot.setControlState = () => {};
    bot.clearControlStates = () => {};
    bot.stopDigging = () => {};
    bot.chat = () => {};
    bot.targetDigBlock = null;
    bot.pathfinder = { goal: null, stop() {}, isBuilding: () => false };
    bot.collectBlock = { cancelTask() {} };
    bot.pvp = { stop() {} };
    bot.entities = {};
    bot.nearestEntity = () => null;
    bot.inventory = { items: () => [], emptySlotCount: () => 36 };
    bot.time = { timeOfDay: 1 };
    bot.game = { dimension: 'overworld' };
    bot.output = '';
    bot.interrupt_code = false;

    const agent = new Agent();
    agent.name = 'unit_test_actions';
    agent.bot = bot;
    agent.kills = [];
    agent.messages = [];
    agent.cleanKill = (msg) => { agent.kills.push(msg); };
    agent.handleMessage = async (source, message) => { agent.messages.push(message); return false; };
    agent.openChat = () => {};
    agent.history = { add() {}, save() {}, getHistory: () => [] };
    agent.prompter = { getInitModes: () => null, skill_libary: { getAllSkillDocs: async () => [] } };
    agent.task = { data: null };
    agent.npc = { init() {} };
    agent.memory_bank = { rememberPlace() {} };
    agent.shut_up = true;
    agent.actions = new ActionManager(agent);
    agent.self_prompter = new SelfPrompter(agent);
    agent.coder = new Coder(agent);
    initModes(agent);
    for (const name of ['unstuck', 'cowardice', 'self_defense', 'hunting', 'item_collecting', 'torch_placing', 'elbow_room', 'idle_staring'])
        bot.modes.setOn(name, false);
    agent.startEvents(); // the real 'idle' handler and the real 300 ms update loop
    return agent;
}

/** An action that runs until it is interrupted, or for `ms`. Records when it ran. */
function action(agent, log, name, ms, { pause = null } = {}) {
    return async () => {
        log.push(`start ${name}`);
        log.running = (log.running || 0) + 1;
        log.most = Math.max(log.most || 0, log.running);
        if (pause) agent.bot.modes.pause(pause);
        const began = Date.now();
        try {
            while (Date.now() - began < ms && !agent.bot.interrupt_code) await sleep(20);
        } finally {
            log.running--;
            log.push(`end ${name}${agent.bot.interrupt_code ? ' (interrupted)' : ''}`);
        }
    };
}

const agent = makeAgent();
let failed = false;
// the agent's update loop never ends, so the process is ended once the tests are done
after(() => { setTimeout(() => process.exit(failed ? 1 : 0), 50); });

/** A test on the shared agent, which is left idle and dry for the next one. */
function agentTest(name, run) {
    test(name, { timeout: 60000 }, async () => {
        agent.kills.length = 0;
        agent.messages.length = 0;
        try {
            await run();
            assert.deepEqual(agent.kills, [], 'the agent was killed');
        } catch (err) {
            failed = true;
            throw err;
        } finally {
            agent.bot.submerged = false;
            agent.bot.oxygenLevel = 20;
            await agent.actions.stop();
            await sleep(700);
        }
    });
}

agentTest('actions asked for at once run one at a time, in the order they were asked for', async () => {
    const log = [];
    await sleep(350);
    const a = agent.actions.runAction('action:A', action(agent, log, 'A', 3000));
    await sleep(400);
    const rest = ['B', 'C'].map(name => agent.actions.runAction(`action:${name}`, action(agent, log, name, 3000)));
    const d = agent.actions.runAction('action:D', action(agent, log, 'D', 200));
    assert.equal(agent.isIdle(), false, 'idle with actions waiting');
    const results = await Promise.all([a, ...rest, d]);
    assert.equal(log.most, 1, 'two actions ran at the same time');
    assert.equal(log.filter(line => line.startsWith('start')).join(), 'start A,start B,start C,start D');
    assert.deepEqual(results.map(result => result.interrupted), [true, true, true, false]);
    assert.equal(agent.actions.waiting, 0);
    assert.equal(agent.isIdle(), true);
});

agentTest('a mode an action paused is not still paused for the action that takes over from it', async () => {
    const log = [];
    const a = agent.actions.runAction('action:A', action(agent, log, 'A', 5000, { pause: 'self_preservation' }));
    await sleep(400);
    const b = agent.actions.runAction('action:B', action(agent, log, 'B', 2500));
    await sleep(700); // B has taken over
    agent.bot.submerged = true; agent.bot.oxygenLevel = 5;
    await sleep(800);
    assert.equal(agent.actions.currentActionLabel, 'mode:self_preservation');
    agent.bot.submerged = false; agent.bot.oxygenLevel = 20;
    await Promise.all([a, b]);
});

// self_preservation is acting and still wants to when a command arrives. Whenever the mode gets back in, the
// command has either run to its end or the model is told what interrupted it, by name
for (const delay of [0, 100, 200]) {
    agentTest(`a command given while a mode is acting is not lost without a word (timing ${delay})`, async () => {
        const log = [];
        await sleep(delay);
        agent.bot.submerged = true; agent.bot.oxygenLevel = 5;
        await sleep(700 + delay / 4);
        const result = await agent.actions.runAction('action:B', action(agent, log, 'B', 1500));
        await sleep(400);
        agent.bot.submerged = false; agent.bot.oxygenLevel = 20;
        await sleep(1200);
        const told = agent.messages.some(message => message.includes("'action:B' was interrupted by self_preservation"));
        assert.ok(!result.interrupted || told, `action B was interrupted and the model was not told: ${log.join(' | ')}`);
    });
}

agentTest('a new action does not wait for the model to finish writing code', async () => {
    // the model takes longer to write code than this test waits. In play it takes longer than the 10 seconds an
    // action gets to stop in, which got the agent killed
    let asked = 0;
    agent.prompter.promptCoding = async () => { asked++; await sleep(2500); return '```log(bot, "written " + ' + asked + ');```'; };
    let first = 'unset';
    const writing = agent.actions.runAction('action:newAction', async () => { first = await agent.coder.generateCode(agent.history); });
    await sleep(500);
    const began = Date.now();
    const b = await agent.actions.runAction('action:B', action(agent, [], 'B', 200));
    const took = Date.now() - began;
    await writing;
    assert.ok(took < 1500, `the next action took ${took} ms`);
    assert.equal(b.interrupted, false);
    assert.equal(first, null);
    assert.equal(asked, 1);

    // asked for code again while the first answer is still on its way: it waits for that, then asks anew
    let second = 'unset';
    await agent.actions.runAction('action:newAction', async () => { second = await agent.coder.generateCode(agent.history); });
    assert.equal(asked, 2);
    assert.match(second, /written 2/);
});
