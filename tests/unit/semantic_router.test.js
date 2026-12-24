import { test } from 'node:test';
import assert from 'node:assert/strict';

import settings from '../../src/agent/settings.js';
import { useVersion } from '../../src/utils/mcdata.js';
import { SemanticRouter, RouteTrace, parseJsonObj, INTENTS, INTENT_ROUTES } from '../../src/agent/semantic_router.js';

useVersion('1.21.1'); // block and item names are checked against the game data
settings.semantic_routing_log = false; // unit tests do not write trace files

// a fake prompter: chat answers are fixed strings, embeddings are not used (word-overlap matching)
const chatModel = (reply) => ({ sendRequest: () => Promise.resolve(reply) });
const fakeAgent = (reply) => ({
    name: 'test',
    prompter: { chat_model: chatModel(reply), embedding_model: null },
    routeResponse() {},
});

test('parses a json object out of model output', () => {
    assert.deepEqual(parseJsonObj('{"intent": "EXECUTE", "confidence": 0.9}'), { intent: 'EXECUTE', confidence: 0.9 });
    assert.deepEqual(parseJsonObj('Sure! ```json\n{"intent": "CHAT"}\n```'), { intent: 'CHAT' });
    assert.deepEqual(parseJsonObj('blah {"num": "5"} blah'), { num: '5' });
    assert.equal(parseJsonObj('no json here'), null);
    assert.equal(parseJsonObj('{"broken": '), null);
    assert.equal(parseJsonObj(null), null);
});

test('every routable intent is one of the known intents', () => {
    for (const intent of Object.keys(INTENT_ROUTES))
        assert.ok(INTENTS.includes(intent), `${intent} is not in INTENTS`);
});

test('a trace records its stages and its routed or fallback decision', () => {
    const trace = new RouteTrace('test', 'steve', 'collect 5 oak logs');
    trace.stage('intent', 10, { intent: 'EXECUTE', confidence: 0.9 });
    trace.stage('execute', 100, { result: 'Collected 5 oak_log.' });
    const result = trace.finish('routed', 'executed collectBlocks type=oak_log num=5');
    assert.equal(result, null); // finish hands back null so route() reports "not handled"
    assert.equal(trace.decision, 'routed');
    assert.deepEqual(trace.stages.map(s => s.name), ['intent', 'execute']);
    assert.ok(trace.summary().includes('EXECUTE'));
    const json = trace.toJSON();
    assert.equal(json.decision, 'routed');
    assert.equal(json.stages.length, 2);
    assert.equal(json.input, 'collect 5 oak logs');
});

test('matchSkill picks the most similar command and respects the threshold', async () => {
    const router = new SemanticRouter(fakeAgent(''));
    router.method = 'word-overlap';
    router.threshold = 0.3;
    router.index = [
        { name: 'collectBlocks', description: '', is_action: true, params: [], embedding: null,
            text: 'collectBlocks: Collect the nearest blocks of a given type. Params: type, num' },
        { name: 'goTo', description: '', is_action: false, params: [], embedding: null,
            text: 'goTo: Go to a target: a player, the nearest entity or block of a type, or the block at a position.' },
    ];
    const match = await router.matchSkill('collect the nearest blocks of oak log type', 'all');
    assert.equal(match.best.name, 'collectBlocks');
    assert.equal(match.accepted, true);
    assert.equal(match.top[0].name, 'collectBlocks');

    // below the threshold, nothing routes: never a wrong command when the match is weak
    router.threshold = 0.9;
    const refused = await router.matchSkill('collect the nearest blocks of oak log type', 'all');
    assert.equal(refused.best.name, 'collectBlocks');
    assert.equal(refused.accepted, false);

    // QUERY_STATE only looks at query commands, even when an action would score higher
    router.threshold = 0.3;
    const scoped = await router.matchSkill('collect the nearest blocks of oak log type', 'query');
    assert.equal(scoped.best.name, 'goTo'); // collectBlocks is an action, out of scope

    // EXECUTE only looks at action commands, never at a read-only query
    const action = await router.matchSkill('collect the nearest blocks of oak log type', 'action');
    assert.equal(action.best.name, 'collectBlocks'); // goTo is a query, out of scope
});

test('Chinese word-overlap does not fabricate ties into a wrong match', async () => {
    // regression: "帮我挖几个石头可以嘛" used to be cut to an empty string and tie stats/inventory at 0.5
    const router = new SemanticRouter(fakeAgent(''));
    router.method = 'word-overlap';
    router.threshold = 0.45;
    router.index = [
        { name: 'stats', description: '', is_action: false, params: [], embedding: null,
            text: 'stats: 获取机器人的位置、生命值、饥饿值和一天中的时间。' },
        { name: 'inventory', description: '', is_action: false, params: [], embedding: null,
            text: 'inventory: 获取机器人的背包。' },
        { name: 'collectBlocks', description: '', is_action: true, embedding: null,
            params: [{ name: 'type', type: 'BlockName' }, { name: 'num', type: 'int' }],
            text: 'collectBlocks: 收集最近的给定类型的方块。 Params: type, num' },
    ];
    // EXECUTE 范围里只有动作命令，且中文与"收集方块"没有字面重合 → 得分低，不路由，回落对话循环
    const match = await router.matchSkill('帮我挖几个石头可以嘛', 'action');
    assert.equal(match.accepted, false);
    assert.ok(match.best.score < router.threshold, `expected low score, got ${match.best.score}`);

    // 全范围（含查询命令）也不会再出现 0.5 平局
    const all = await router.matchSkill('帮我挖几个石头可以嘛', 'all');
    assert.ok(all.top.filter(c => c.score >= 0.45).length === 0, 'no command should clear the threshold');
});

test('extractParams keeps only the params the command defines', async () => {
    const router = new SemanticRouter(fakeAgent('```json\n{"type": "oak_log", "num": "5", "bogus": 1}\n```'));
    router.method = 'word-overlap';
    const entry = {
        name: 'collectBlocks',
        params: [
            { name: 'type', type: 'BlockName', description: 'The block type to collect.' },
            { name: 'num', type: 'int', description: 'The number of blocks to collect.', optional: true, default: 1 },
        ],
    };
    const params = await router.extractParams('collect 5 oak logs', entry);
    assert.deepEqual(params, { type: 'oak_log', num: '5' }); // "bogus" is dropped
    assert.deepEqual(await router.extractParams('collect 5 oak logs', { name: 'stats', params: [] }), {});
});

test('classifyIntent parses the intent json and tolerates model failures', async () => {
    const ok = new SemanticRouter(fakeAgent('Sure! {"intent": "EXECUTE", "confidence": "0.9"}'));
    assert.deepEqual(await ok.classifyIntent('collect 5 oak logs'), { intent: 'EXECUTE', confidence: 0.9 });

    const unknown = new SemanticRouter(fakeAgent('I cannot tell.'));
    assert.deepEqual(await unknown.classifyIntent('blah'), { intent: 'UNKNOWN', confidence: 0 });

    const down = new SemanticRouter(fakeAgent('')); // the fake model's answer is the empty string
    down.agent.prompter.chat_model = { sendRequest: () => Promise.reject(new Error('api down')) };
    assert.equal(await down.classifyIntent('collect 5 oak logs'), null);
});

test('route falls back for intents that are not routable and keeps the trace', async () => {
    const router = new SemanticRouter(fakeAgent('{"intent": "CHAT", "confidence": 0.9}'));
    router.enabled = true;
    const routed = await router.route('steve', 'how are you?');
    assert.equal(routed, null);
    assert.equal(router.recent_traces.length, 1);
    assert.equal(router.recent_traces[0].decision, 'fallback');
    assert.match(router.recent_traces[0].reason, /not routable/);
    assert.ok(router.getRecentTraces(5).includes('[fallback]'));
});

test('route falls back when the extracted params do not validate', async () => {
    const router = new SemanticRouter(fakeAgent('{"intent": "EXECUTE", "confidence": 1}'));
    router.enabled = true;
    router.threshold = 0;
    router.method = 'word-overlap';
    router.index = [
        { name: 'goTo', description: '', is_action: true, embedding: null,
            text: 'goTo: Go to a target: a player, the nearest entity or block of a type, or the block at a position.',
            params: [{ name: 'target', type: 'Target', description: 'Where to go.', accepts: ['player', 'block_loc'] }] },
    ];
    // goTo without its required target param does not build: routing must fall back, not act
    router.extractParams = () => Promise.resolve({});
    const routed = await router.route('steve', 'go over there');
    assert.equal(routed, null);
    const trace = router.recent_traces[0];
    assert.equal(trace.decision, 'fallback');
    assert.match(trace.reason, /missing param 'target'/);
    assert.ok(trace.stages.some(s => s.name === 'validate' && s.ok === false));
});

test('rerankSkill picks the command the model chooses', async () => {
    const router = new SemanticRouter(fakeAgent('{"command": "craftRecipe"}'));
    const candidates = [
        { name: 'goToBed', score: 0.4, entry: { name: 'goToBed', description: '前往一张床并躺下睡觉。' } },
        { name: 'craftRecipe', score: 0.39, entry: { name: 'craftRecipe', description: '按配方合成/制作物品。' } },
    ];
    const res = await router.rerankSkill('给我做一张床', candidates);
    assert.deepEqual(res, { command: 'craftRecipe', reason: 'picked craftRecipe' });
});

test('rerankSkill hands back null when the model rejects all candidates', async () => {
    const router = new SemanticRouter(fakeAgent('{"command": null}'));
    const candidates = [
        { name: 'goToBed', score: 0.4, entry: { name: 'goToBed', description: '睡觉。' } },
        { name: 'fillBlocks', score: 0.39, entry: { name: 'fillBlocks', description: '填充方块。' } },
    ];
    const res = await router.rerankSkill('随便聊聊', candidates);
    assert.equal(res.command, null);
    assert.match(res.reason, /none of/);
});

test('only reranks when the top score still has signal', () => {
    const router = new SemanticRouter(fakeAgent(''));
    assert.equal(router._worthReranking({ best: { score: 0.4 } }), true);
    assert.equal(router._worthReranking({ best: { score: 0.1 } }), false);
    assert.equal(router._worthReranking({ best: null }), false);
});

test('route reranks a near-tie before validating the chosen command', async () => {
    const router = new SemanticRouter(fakeAgent('{"intent": "EXECUTE", "confidence": 1}'));
    router.enabled = true;
    router.threshold = 0.45;
    const goToEntry = { name: 'goTo', params: [{ name: 'target', type: 'Target', description: 'Where to go.', accepts: ['player', 'block_loc'] }] };
    // near-tie: not directly routed (accepted=false) but above the rerank floor
    router.matchSkill = () => Promise.resolve({
        best: { name: 'goTo', score: 0.4, entry: goToEntry },
        top: [
            { name: 'goTo', score: 0.4, entry: goToEntry },
            { name: 'attack', score: 0.39, entry: { name: 'attack', params: [] } },
        ],
        accepted: false,
        threshold: 0.45,
        method: 'word-overlap',
    });
    router.rerankSkill = () => Promise.resolve({ command: 'goTo', reason: 'picked goTo' });
    router.extractParams = () => Promise.resolve({}); // goTo 缺 target → 校验失败，安全回落
    const routed = await router.route('steve', '过去那里');
    assert.equal(routed, null);
    const trace = router.recent_traces[0];
    assert.equal(trace.decision, 'fallback');
    assert.ok(trace.stages.some(s => s.name === 'rerank' && s.command === 'goTo'), 'a rerank stage picked goTo');
    assert.match(trace.reason, /missing param 'target'/);
});
