import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import process from 'node:process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { Agent } from '../../src/agent/agent.js';
import { Prompter } from '../../src/models/prompter.js';
import { SelfPrompter } from '../../src/agent/self_prompter.js';
import { History } from '../../src/agent/history.js';
import { buildCommand, commandBlock } from '../../src/agent/commands/index.js';
import { setSettings } from '../../src/agent/settings.js';
import { TaskPolicy, routeTask } from '../../src/agent/task_policy.js';

process.chdir(mkdtempSync(join(tmpdir(), 'mindcraft-task-')));
setSettings({ max_messages: 4, max_memory_chars: 80, max_commands: -1, base_profile: 'assistant', num_examples: 1 });

test('routes only the five request types and ignores conversational mentions', () => {
    const examples = {
        'please farm wheat': 'farming', 'plant carrots': 'farming',
        'Andy, can you build a house?': 'building', 'Make a castle': 'building',
        'Mine 12 iron': 'mining', 'collect diamond ore': 'mining',
        'get wood': 'woodcutting', 'cut down oak trees': 'woodcutting',
        'trade with the nearest villager': 'trading', 'villager trade': 'trading',
    };
    for (const [text, kind] of Object.entries(examples))
        assert.equal(routeTask(text, 'Alex', 'Andy')?.task, kind, text);
    for (const text of ['hello', 'I like mining', 'do not build a house', 'come here', 'stop mining',
        'status', 'inventory', 'craft 4 sticks', 'where is the farm?', 'go to 2 64 9', 'trade with Alex'])
        assert.equal(routeTask(text, 'Alex', 'Andy')?.task, undefined, text);
    assert.deepEqual(routeTask('follow me', 'Alex', 'Andy').params.target, { player: 'Alex' });
});

test('rolling window, independent task caps, overlapping work and cancellation', async () => {
    let now = 0;
    const gate = new TaskPolicy({ ai_requests_per_task: 2, ai_requests_per_minute: 3 }, () => now);
    assert.throws(() => gate.spend(), /cancelled/);
    await gate.run('mining', async () => {
        gate.spend();
        await assert.rejects(gate.run('building', () => gate.spend()), /running/);
        gate.spend();
        assert.throws(() => gate.spend(), /task limit/);
    });
    now = 20000;
    await gate.run('building', () => gate.spend());
    await assert.rejects(gate.run('mining', () => gate.spend()), /40s/);
    now = 60000;
    await gate.run('mining', () => {
        gate.spend();
        gate.cancel();
        assert.throws(() => gate.spend(), /cancelled/);
    });
    await assert.rejects(new TaskPolicy({ ai_requests_per_minute: 0 }).run('mining', () => {}), /disabled/);
});

function fixture() {
    const agent = Object.assign(new Agent(), {
        name: 'Andy', taskPolicy: new TaskPolicy({}), bot_messages: [],
        prompting: 0, prompts_started: 0, prompts_finished: 0,
        actions: { stop: async () => {}, cancelResume() {} },
        bot: { modes: { behavior_log: '', flushBehaviorLog: () => '' }, emit() {} },
        replies: [], routeResponse(source, text) { this.replies.push(text); },
    });
    agent.self_prompter = new SelfPrompter(agent);
    agent.history = new History(agent);
    agent.prompter = new Prompter(agent, {
        name: 'Andy', model: { api: 'mock' }, conversing: 'task', cooldown: 0,
    });
    return agent;
}

test('local controls start without a usable model configuration', async () => {
    const agent = fixture();
    agent.prompter = new Prompter(agent, { name: 'Andy', model: { api: 'missing-provider' } });
    await agent.prompter.initExamples();
    await agent.handleMessage('Alex', 'stop');
    assert.equal(agent.taskPolicy.times.length, 0);
    assert.throws(() => agent.prompter.chat_model, /Unknown api/);
});

test('startup, ordinary messages, interrupts, direct commands and compaction make no model requests', async () => {
    const agent = fixture();
    let calls = 0;
    agent.prompter.chat_model.sendRequest = () => { calls++; return 'done'; };
    await agent.prompter.initExamples();
    assert.equal(agent.prompter.embedding_model, null);
    await agent.handleMessage('system', 'Mine gold');
    await agent.gatherMessage('Alex', 'hello');
    await agent.gatherMessage('Alex', '!stop');
    await agent.gatherMessage('Alex', 'stop');
    await agent.runUserCommand('Alex', buildCommand('goal', { prompt: 'mine stone' }));
    assert.equal(agent.self_prompter.isActive(), false);
    for (let i = 0; i < 6; i++) await agent.history.add('Alex', 'history ' + i);
    assert.ok(agent.history.memory.length > 0 && agent.history.memory.length <= 80);
    assert.equal(calls, 0);
    await agent.gatherMessage('Alex', 'mine gold');
    assert.equal(calls, 1);
    assert.equal(agent.taskPolicy.times.length, 1);
});

test('direct designs enter the building budget once while an uploaded file stays local', async () => {
    const agent = fixture();
    agent.executeUserCommand = (_, command) => {
        if (command.params.schematic_file) return 'file';
        assert.equal(agent.taskPolicy.current().kind, 'building');
        agent.taskPolicy.spend();
        return 'design';
    };
    await agent.handleMessage('Alex', 'build a barn');
    await agent.runUserCommand('Alex', buildCommand('buildSchematic', { prompt: 'tower' }));
    await agent.runUserCommand('Alex', buildCommand('buildSchematic', { prompt: 'barn', schematic_file: 'barn.json' }));
    assert.equal(agent.taskPolicy.times.length, 2);
});

test('stop during inference discards the late answer and failed attempts do not retry', async () => {
    const agent = fixture();
    let release;
    const started = new Promise(resolve => {
        agent.prompter.chat_model.sendRequest = () => new Promise(done => { release = done; resolve(); });
    });
    const task = agent.handleMessage('Alex', 'mine gold');
    await started;
    await agent.handleMessage('Alex', 'stop');
    release('late answer');
    await task;
    assert.ok(!agent.replies.includes('late answer'));
    agent.prompter.chat_model.sendRequest = () => { throw new Error('offline'); };
    await agent.handleMessage('Alex', 'farm potatoes');
    assert.equal(agent.taskPolicy.times.length, 2);
    agent.prompter.chat_model.sendRequest = () => commandBlock('badCommand');
    await agent.handleMessage('Alex', 'trade with villager');
    assert.equal(agent.taskPolicy.times.length, 5);
});
