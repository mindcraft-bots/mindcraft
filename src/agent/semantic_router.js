// 语义路由（Semantic Routing）
//
// 依据《我的世界AI陪玩技术方案》：玩家的大部分请求不需要进入完整对话大模型。
// 本模块在对话循环之外完成四步路由：
//
//     玩家消息 → ① 意图分类（小模型调用，识别 EXECUTE/CANCEL/…）
//             → ② 语义匹配（本地 Embedding，对预建的技能索引查表，0 token）
//             → ③ 参数提取（小模型调用，只携带命中技能的参数定义）
//             → ④ 校验（buildCommand）并执行（executeCommand → ActionManager）
//
// 语义相似不等于执行意图（"你会剪羊毛吗？"不是"去剪羊毛"），所以意图分类交给大模型，
// 而技能匹配用本地 Embedding 完成；系统提示词可以随之精简（semantic_routing_strip_docs）。
// 任何一步未命中都会回落到原有对话循环（fallback），行为不变。
//
// 日志追踪：每次路由决策记录 ①~④ 每一步的耗时与结果，
// 控制台输出 [SemanticRouter][名字] 前缀日志，并追加 JSON 行到
// bots/<名字>/logs/semantic_router_traces.jsonl；最近的决策也留在内存里，
// 可用 !routingTraces 命令查询。

import { mkdirSync, appendFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import settings from './settings.js';
import { cosineSimilarity } from '../utils/math.js';
import { wordOverlapScore } from '../utils/text.js';
import { getCommandSpec, getCommand, buildCommand, executeCommand, formatCommand } from './commands/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MAX_REMEMBERED_TRACES = 100;

/** 意图分类的全部类别，与《技术方案》中的意图表一致。 */
export const INTENTS = [
    'EXECUTE',      // 要求执行任务
    'CANCEL',       // 取消/停止/禁止当前任务
    'PAUSE',        // 暂停任务
    'RESUME',       // 继续任务
    'QUESTION',     // 询问问题
    'CHAT',         // 普通聊天
    'QUERY_STATE',  // 查询游戏状态
    'CONDITIONAL',  // 条件任务
    'MULTI_TASK',   // 多个任务
    'UNKNOWN',      // 无法判断
];

/**
 * 可路由的意图及路由方式：
 *   'skill' — 走语义匹配，scope 限定候选范围（'all' 全部命令，'query' 只查查询类）。
 *   'fixed' — 直接映射到固定命令，无需语义匹配。
 * 不在表里的意图（QUESTION/CHAT/CONDITIONAL/MULTI_TASK/PAUSE/RESUME/UNKNOWN）回落对话循环。
 */
export const INTENT_ROUTES = {
    EXECUTE: { mode: 'skill', scope: 'all' },
    QUERY_STATE: { mode: 'skill', scope: 'query' },
    CANCEL: { mode: 'fixed', command: '!stop' },
};

/** 意图分类的系统提示词：只识别意图，不执行任何任务，输出 JSON。 */
const INTENT_SYSTEM =
    'You are the intent classifier of a Minecraft bot. Classify what the player wants with their message, ' +
    'and reply with ONLY one JSON object like {"intent": "EXECUTE", "confidence": 0.9}, nothing else.\n' +
    'Intents:\n' +
    'EXECUTE: a direct request to do a task now. Collecting, crafting, building, going, following, attacking, placing, smelting, giving, sleeping and the like.\n' +
    'CANCEL: stop or cancel what the bot is doing, or forbid it. "stop", "don\'t do that", "never attack zombies".\n' +
    'PAUSE: pause the current task and wait.\n' +
    'RESUME: continue the paused task.\n' +
    'QUESTION: a question ("can you...?", "why...?", "what...?").\n' +
    'CHAT: chat with no task in it.\n' +
    'QUERY_STATE: a request for information about the bot or the world right now: position, health, inventory, nearby blocks or entities, time, craftable items.\n' +
    'CONDITIONAL: do something only on a condition ("if it rains, ...").\n' +
    'MULTI_TASK: several different tasks asked at once.\n' +
    'UNKNOWN: cannot tell.';

/** 参数提取的系统提示词：只带命中命令的参数定义，输出 JSON。 */
const PARAMS_SYSTEM =
    'You extract parameters for one command of a Minecraft bot. You are given the command\'s params and what the ' +
    'player said. Reply with ONLY one JSON object mapping param names to values, nothing else.\n' +
    'Omit any param the message does not say, so its default is used. Use exact Minecraft item and block names. ' +
    'Numbers are JSON numbers. A Target param takes an object with exactly one of the fields it accepts, like ' +
    '{"entity_type": "sheep"}, {"player": "name"}, {"block_type": "chest"} or {"block_loc": [x, y, z]}. ' +
    'Reply {} when no params can be extracted.';

/**
 * 系统提示词精简后 $COMMAND_DOCS 的替身：命令由路由系统执行，对话只处理疑问、闲聊与兜底。
 * 由 settings.semantic_routing_strip_docs 开启。
 */
export const STRIPPED_COMMAND_DOCS =
    '*COMMAND DOCS\n' +
    'Most player requests are handled by the Semantic Routing system before they reach you: direct commands never ' +
    'appear in this conversation. You handle questions, chat, planning and unclear requests. If a player\'s direct ' +
    'request reached you anyway (a system message will say so), tell the player to rephrase it, or handle it with ' +
    'newAction when it cannot be done with an existing command:\n' +
    '```command\n' +
    '{"name": "newAction", "params": {"prompt": "short description of what to do"}}\n' +
    '```\n' +
    'newAction writes and runs javascript code, and needs code writing to be allowed in settings. ' +
    'Do not attempt to write any other command block.*\n';

/** 从模型的回复里挖出一个 JSON 对象，容忍代码块围栏和前后多余文字。取不到返回 null。 */
export function parseJsonObj(text) {
    if (typeof text !== 'string')
        return null;
    let body = text.trim();
    const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (fence)
        body = fence[1].trim();
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start === -1 || end <= start)
        return null;
    try {
        return JSON.parse(body.substring(start, end + 1));
    } catch (err) {
        return null;
    }
}

function truncate(text, max = 120) {
    text = String(text);
    return text.length > max ? text.substring(0, max - 3) + '...' : text;
}

function commandIndexText(spec) {
    // 语义索引的文本：命令名 + 描述 + 参数名，向量化只发生一次，运行期只查表。
    let text = `${spec.name}: ${spec.description}`;
    if (spec.params && spec.params.length > 0)
        text += ' Params: ' + spec.params.map(p => p.name).join(', ');
    return text;
}

/**
 * 一次路由决策的全程追踪：①~④ 每步的名称、耗时和结果，最后是 routed/fallback 的结论。
 * trace.toJSON() 逐行写入 bots/<名字>/logs/semantic_router_traces.jsonl。
 */
export class RouteTrace {
    constructor(agent_name, source, input) {
        this.id = ++RouteTrace.counter;
        this.time = new Date().toISOString();
        this.agent = agent_name;
        this.source = source;
        this.input = input;
        this.stages = [];
        this.decision = null; // 'routed' | 'fallback'
        this.reason = '';
        this.started_at = Date.now();
        this.duration_ms = 0;
    }

    /** 记录一步：name 是 intent/match/params/validate/execute，detail 是这一步的关键结果。 */
    stage(name, ms, detail = {}) {
        this.stages.push({ name, ms, ...detail });
    }

    /** 结束一次路由。返回 null，方便 `return trace.finish(...)` 直接以"未路由"结束。 */
    finish(decision, reason = '') {
        this.decision = decision;
        this.reason = reason;
        this.duration_ms = Date.now() - this.started_at;
        return null;
    }

    /** 一行人类可读的结论，用于控制台与 !routingTraces。 */
    summary() {
        const intent = this.stages.find(s => s.name === 'intent');
        const match = this.stages.find(s => s.name === 'match');
        const execute = this.stages.find(s => s.name === 'execute');
        let text;
        if (this.decision === 'routed')
            text = `${match && match.command ? match.command : '?'} via ${intent ? intent.intent : '?'} intent` +
                (execute ? `, executed in ${(execute.ms / 1000).toFixed(1)}s` : '');
        else
            text = `fallback via ${intent ? intent.intent : 'no'} intent`;
        if (this.reason)
            text += ` (${this.reason})`;
        return `${text}, total ${(this.duration_ms / 1000).toFixed(1)}s`;
    }

    toJSON() {
        return {
            id: this.id,
            time: this.time,
            agent: this.agent,
            source: this.source,
            input: this.input,
            stages: this.stages,
            decision: this.decision,
            reason: this.reason,
            duration_ms: this.duration_ms,
        };
    }
}
RouteTrace.counter = 0;

export class SemanticRouter {
    constructor(agent) {
        this.agent = agent;
        this.threshold = settings.semantic_routing_threshold ?? 0.45;
        this.min_confidence = settings.semantic_routing_min_confidence ?? 0.5;
        this.index = []; // { name, description, is_action, params, text, embedding }
        this.method = 'embedding'; // 'embedding' | 'word-overlap'
        this.enabled = false;
        this.recent_traces = [];
        this.log_dir = path.join(__dirname, `../../bots/${agent.name}/logs`);
        this.trace_file = path.join(this.log_dir, 'semantic_router_traces.jsonl');
    }

    /**
     * 预建语义索引：技能（命令）定义时就向量化，运行期只查表。全部向量化成功才用
     * embedding 匹配，任何一条失败（或没有 embedding 模型）就退回词重叠打分。
     */
    async init() {
        const specs = getCommandSpec().filter(spec => {
            const command = getCommand(spec.name);
            return command && !command.operatorOnly;
        });
        this.index = specs.map(spec => ({
            name: spec.name,
            description: spec.description,
            is_action: spec.action,
            params: spec.params || [],
            text: commandIndexText(spec),
            embedding: null,
        }));
        const results = await Promise.allSettled(
            this.index.map(entry => this.agent.prompter.embedding_model.embed(entry.text)));
        let embedded = 0;
        results.forEach((res, i) => {
            if (res.status === 'fulfilled') {
                this.index[i].embedding = res.value;
                embedded++;
            }
        });
        this.method = embedded > 0 && embedded === this.index.length ? 'embedding' : 'word-overlap';
        mkdirSync(this.log_dir, { recursive: true });
        this.enabled = true;
        this.log(`initialized: ${this.index.length} commands indexed, match method: ${this.method}, threshold ${this.threshold}`);
        return true;
    }

    /**
     * 路由一条玩家消息。返回 { handled: true, command, result, trace } 表示已直接执行，
     * 返回 null 表示未命中，调用方回落对话循环。每次调用都有全程日志追踪。
     * @param {string} source - 玩家名。
     * @param {string} message - 已翻译为英文的玩家消息。
     */
    async route(source, message) {
        if (!this.enabled)
            return null;
        const trace = new RouteTrace(this.agent.name, source, message);
        let result = null;
        try {
            result = await this._route(trace, message);
        } catch (err) {
            this.log(`routing error: ${String(err && err.message ? err.message : err)}`);
            if (!trace.decision)
                trace.finish('fallback', `error: ${String(err && err.message ? err.message : err)}`);
        }
        this.recent_traces.push(trace);
        if (this.recent_traces.length > MAX_REMEMBERED_TRACES)
            this.recent_traces.shift();
        this.writeTrace(trace);
        this.log(`${trace.decision === 'routed' ? 'ROUTED' : 'fallback'} "${truncate(message)}" -> ${trace.summary()}`);
        return result;
    }

    /** 路由主流程：① 意图 → ② 匹配 → ③ 参数 → ④ 校验执行。 */
    async _route(trace, message) {
        // ① 意图分类（小模型调用）
        let t = Date.now();
        const intent = await this.classifyIntent(message);
        if (!intent)
            return trace.finish('fallback', 'intent classifier unavailable');
        trace.stage('intent', Date.now() - t, { intent: intent.intent, confidence: intent.confidence });
        this.log(`intent: ${intent.intent} (confidence ${intent.confidence})`);

        const route_def = INTENT_ROUTES[intent.intent];
        if (!route_def)
            return trace.finish('fallback', `intent ${intent.intent} is not routable`);
        if (intent.confidence < this.min_confidence)
            return trace.finish('fallback', `confidence ${intent.confidence} below ${this.min_confidence}`);

        // 固定映射（CANCEL → !stop）不做语义匹配，也不提参数
        if (route_def.mode === 'fixed')
            return await this._executeCommand(trace, route_def.command, {});

        // ② 语义匹配（本地 Embedding，0 token）
        t = Date.now();
        const match = await this.matchSkill(message, route_def.scope);
        trace.stage('match', Date.now() - t, {
            method: match.method,
            command: match.best ? match.best.name : null,
            similarity: match.best ? Math.round(match.best.score * 1000) / 1000 : 0,
            threshold: match.threshold,
            accepted: match.accepted,
            top: match.top.slice(0, 3),
        });
        this.log(`match: ${match.best ? match.best.name + ' sim=' + match.best.score.toFixed(2) : 'none'} ` +
            `(threshold ${match.threshold}, ${match.method})`);
        if (!match.accepted)
            return trace.finish('fallback', match.best
                ? `best match ${match.best.name} score ${match.best.score.toFixed(2)} below threshold ${match.threshold}`
                : 'no candidate commands');

        // ③ 参数提取（只带命中命令的参数定义，小模型调用）
        t = Date.now();
        const params = await this.extractParams(message, match.best.entry);
        trace.stage('params', Date.now() - t, { params });
        this.log(`params: ${JSON.stringify(params)}`);

        return await this._executeCommand(trace, match.best.name, params);
    }

    /**
     * ④ 校验并执行。buildCommand 检查参数类型、取值范围和目标合法性，
     * executeCommand 走原有命令系统（ActionManager 的超时/中断/恢复）。
     */
    async _executeCommand(trace, name, params) {
        let t = Date.now();
        const command = buildCommand(name, params);
        if (command.error) {
            trace.stage('validate', Date.now() - t, { ok: false, error: truncate(command.error) });
            this.log(`validate failed: ${command.error}`);
            return trace.finish('fallback', `invalid params for ${name}: ${truncate(command.error)}`);
        }
        trace.stage('validate', Date.now() - t, { ok: true, command: formatCommand(command) });

        // 立刻向玩家回显命中的命令（执行可能耗时数分钟，先给出反馈）
        this.agent.routeResponse(trace.source, null, command);

        t = Date.now();
        const result = await executeCommand(this.agent, command);
        trace.stage('execute', Date.now() - t, { result: truncate(result ? String(result) : 'Done.') });
        trace.finish('routed', `executed ${formatCommand(command)}`);
        return { handled: true, command, result: result || null, trace };
    }

    /**
     * ① 意图分类：小模型调用。大模型不可用时返回 null，由 route() 回落对话循环。
     * @returns {Promise<{intent: string, confidence: number} | null>}
     */
    async classifyIntent(message) {
        let res;
        try {
            res = await this.agent.prompter.chat_model.sendRequest(
                [{ role: 'user', content: `Player's message: "${message}"` }],
                INTENT_SYSTEM
            );
        } catch (err) {
            this.log(`intent classifier error: ${String(err && err.message ? err.message : err)}`);
            return null;
        }
        const parsed = parseJsonObj(res);
        if (!parsed || typeof parsed.intent !== 'string')
            return { intent: 'UNKNOWN', confidence: 0 };
        const intent = INTENTS.includes(parsed.intent.toUpperCase()) ? parsed.intent.toUpperCase() : 'UNKNOWN';
        const confidence = Number(parsed.confidence);
        return {
            intent,
            confidence: Number.isFinite(confidence) ? Math.min(Math.max(confidence, 0), 1) : 0,
        };
    }

    /**
     * ② 语义匹配：把玩家消息向量化，在技能索引里查最相似的命令。Embedding 不可用时
     * 用词重叠打分。相似度低于 threshold 则不路由（宁可回落，不可误操作）。
     * @param {string} scope - 'all' 或 'query'（只查查询类命令）。
     */
    async matchSkill(message, scope = 'all') {
        const candidates = this.index.filter(entry => scope === 'query' ? !entry.is_action : true);
        let scored;
        if (this.method === 'embedding') {
            const query = await this.agent.prompter.embedding_model.embed(message);
            scored = candidates.map(entry => ({
                name: entry.name,
                entry,
                score: entry.embedding ? cosineSimilarity(query, entry.embedding) : -1,
            }));
        } else {
            scored = candidates.map(entry => ({
                name: entry.name,
                entry,
                score: wordOverlapScore(message, entry.text),
            }));
        }
        scored.sort((a, b) => b.score - a.score);
        const best = scored.length > 0 ? scored[0] : null;
        return {
            best: best ? { name: best.name, score: best.score, entry: best.entry } : null,
            top: scored.map(c => ({ name: c.name, score: Math.round(c.score * 1000) / 1000 })),
            accepted: best !== null && best.score >= this.threshold,
            threshold: this.threshold,
            method: this.method,
        };
    }

    /**
     * ③ 参数提取：小模型调用，提示词里只有命中命令的参数定义（不暴露其他技能）。
     * 只保留该命令定义过的参数名，其余丢弃；模型不可用时返回 {}，由默认值兜底。
     */
    async extractParams(message, entry) {
        if (!entry.params || entry.params.length === 0)
            return {};
        const param_docs = entry.params.map(p => {
            let line = `${p.name} (${p.type}`;
            if (p.optional)
                line += `, optional, default ${JSON.stringify(p.default)}`;
            line += `): ${p.description}`;
            if (p.accepts)
                line += ` Accepts one of: ${p.accepts.map(f => `"${f}"`).join(', ')}.`;
            return line;
        }).join('\n');
        let res;
        try {
            res = await this.agent.prompter.chat_model.sendRequest(
                [{ role: 'user', content: `Command: ${entry.name}\nParams:\n${param_docs}\n\nPlayer's message: "${message}"` }],
                PARAMS_SYSTEM
            );
        } catch (err) {
            this.log(`param extraction error: ${String(err && err.message ? err.message : err)}`);
            return {};
        }
        const parsed = parseJsonObj(res);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
            return {};
        const known = new Set(entry.params.map(p => p.name));
        const params = {};
        for (const [key, value] of Object.entries(parsed))
            if (known.has(key))
                params[key] = value;
        return params;
    }

    /** 最近 num 次路由决策的人类可读摘要，供 !routingTraces 命令查询。 */
    getRecentTraces(num = 5) {
        if (this.recent_traces.length === 0)
            return 'SEMANTIC_ROUTING_TRACES\n- No routing decisions yet.';
        const lines = this.recent_traces.slice(-num).reverse().map(t =>
            `#${t.id} [${t.decision}] "${truncate(t.input)}" -> ${t.summary()}`);
        return 'SEMANTIC_ROUTING_TRACES\n' + lines.join('\n');
    }

    /** 日志追踪：每次路由决策追加一行 JSON 到 bots/<名字>/logs/semantic_router_traces.jsonl。 */
    writeTrace(trace) {
        if (settings.semantic_routing_log === false)
            return;
        try {
            appendFileSync(this.trace_file, JSON.stringify(trace.toJSON()) + '\n');
        } catch (err) {
            console.warn('[SemanticRouter] failed to write trace log:', String(err && err.message ? err.message : err));
        }
    }

    log(text) {
        console.log(`[SemanticRouter][${this.agent.name}] ${text}`);
    }
}
