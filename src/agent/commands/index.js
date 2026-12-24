import { getBlockId, getItemId } from "../../utils/mcdata.js";
import { actionsList } from './actions.js';
import { queryList } from './queries.js';
import { convertTarget, describeTargetType, TARGET_DOCS, TARGET_FIELDS } from './target.js';

// 命令以其名字加上前导 "!" 保存，就像玩家输入的那样。模型写命令时不带 "!"。
//
// 模型通过在其回复末尾放一个标为 "command" 的代码块（内含 JSON）来使用命令：
//
//     ```command
//     {"name": "collectBlocks", "params": {"type": "oak_log", "num": 10}}
//     ```
//
// 回复中的其他内容都不会执行，所以模型可以随意谈论命令。玩家仍可在聊天中输入旧形式
// !collectBlocks("oak_log", 10)，参数按定义顺序给出。
//
// 标记为 operatorOnly 的命令是给运行机器人的人用的，例如 !restart。玩家可以输入它，
// MindServer 页面也可以运行它，但它不会出现在给模型的文档里，模型也无法在代码块中使用它。

const commandList = queryList.concat(actionsList);
const commandMap = {};
for (let command of commandList) {
    commandMap[command.name] = command;
}

const withBang = (name) => name.startsWith('!') ? name : '!' + name;
const withoutBang = (name) => name.startsWith('!') ? name.substring(1) : name;

export function getCommand(name) {
    return commandMap[withBang(name)];
}

export function blacklistCommands(commands) {
    const unblockable = ['!stop', '!stats', '!inventory', '!goal'];
    for (let command_name of commands) {
        command_name = withBang(command_name);
        if (unblockable.includes(command_name)){
            console.warn(`Command ${command_name} is unblockable`);
            continue;
        }
        delete commandMap[command_name];
        const index = commandList.findIndex(command => command.name === command_name);
        if (index !== -1)
            commandList.splice(index, 1);
    }
}

export function commandExists(commandName) {
    return getCommand(commandName) !== undefined;
}

export function isAction(name) {
    name = withBang(name);
    return actionsList.find(action => action.name === name) !== undefined;
}

/**
 * 将字符串转换为布尔值。
 * @param {string} input
 * @returns {boolean | null} 布尔值，如果无法解析则返回 `null`。
 * */
function parseBoolean(input) {
    switch(String(input).toLowerCase()) {
        case 'false':
        case 'f':
        case '0':
        case 'off':
            return false;
        case 'true':
        case 't':
        case '1':
        case 'on':
            return true;
        default:
            return null;
    }
}

/**
 * @param {number} value - 要检查的值
 * @param {number} lowerBound - 下界
 * @param {number} upperBound - 上界
 * @param {string} endpointType - 以两个字符的字符串表示的端点类型。`'[)'` `'()'`
 */
function checkInInterval(number, lowerBound, upperBound, endpointType) {
    switch (endpointType) {
        case '[)':
            return lowerBound <= number && number < upperBound;
        case '()':
            return lowerBound < number && number < upperBound;
        case '(]':
            return lowerBound < number && number <= upperBound;
        case '[]':
            return lowerBound <= number && number <= upperBound;
        default:
            throw new Error('Unknown endpoint type:', endpointType)
    }
}

function commandParams(command) {
    return command.params ? Object.entries(command.params) : [];
}

const TYPE_NAMES = {
    'float': 'number',
    'int': 'integer',
    'BlockName': 'string',
    'ItemName': 'string',
    'BlockOrItemName': 'string',
    'boolean': 'boolean',
    'string': 'string',
    'ItemCounts': 'object of item name to count',
};

const fixItemName = (name) => name.endsWith('plank') || name.endsWith('seed') ? name + 's' : name; // 例如 "oak_plank", "wheat_seed"

/**
 * 检查一个物品名与数量的对象，例如 {"oak_log": 5, "cobblestone": 32}。也接受
 * "oak_log 5, cobblestone 32" 这样的文本，这正是表单字段给出的格式。
 * @returns {{value: Object<string, number>} | {error: string}}
 */
function convertItemCounts(commandName, name, value) {
    const wanted = `Param '${name}' of ${commandName} must be an object of item names and how many of each, like {"oak_log": 5, "cobblestone": 32}`;
    let counts = value;
    if (typeof counts === 'string') {
        const text = counts.trim();
        if (text.startsWith('{')) {
            try { counts = JSON.parse(text); } catch (err) { return { error: `${wanted}, but was given ${JSON.stringify(value)}.` }; }
        } else {
            counts = {};
            for (const part of text.split(',').map(part => part.trim()).filter(part => part !== '')) {
                const match = part.match(/^["']?(\w+)["']?\s*[:=\s]\s*(-?[\d.]+)$/);
                if (!match)
                    return { error: `${wanted}, but was given ${JSON.stringify(value)}.` };
                counts[match[1]] = (counts[match[1]] ?? 0) + Number(match[2]);
            }
        }
    }
    if (counts === null || typeof counts !== 'object' || Array.isArray(counts))
        return { error: `${wanted}, but was given ${JSON.stringify(value)}.` };
    const checked = {};
    for (let [item, count] of Object.entries(counts)) {
        const given = count;
        item = fixItemName(item.trim());
        if (getItemId(item) == null)
            return { error: `Invalid item type: ${item}.` };
        if (typeof count === 'string' && count.trim() !== '')
            count = Number(count.trim());
        if (typeof count !== 'number' || !Number.isInteger(count) || count < 1)
            return { error: `The count of ${item} in param '${name}' of ${commandName} must be a whole number of 1 or more, but was given ${JSON.stringify(given)}.` };
        checked[item] = (checked[item] ?? 0) + count;
    }
    if (Object.keys(checked).length === 0)
        return { error: `${wanted}, but it was empty.` };
    return { value: checked };
}

function describeType(param) {
    let text = param.type === 'Target' ? describeTargetType(param) : TYPE_NAMES[param.type] ?? param.type;
    if (param.optional)
        text += param.default !== undefined ? `, optional, default ${JSON.stringify(param.default)}` : ', optional';
    return text;
}

/**
 * 检查一个参数并将其转换为对应类型。数字和布尔值可能以字符串形式来自玩家。
 * @returns {{value: any} | {error: string}}
 */
function convertArg(command, name, param, value) {
    const commandName = withoutBang(command.name);
    let arg = value;
    switch (param.type) {
        case 'int':
        case 'float': {
            if (typeof arg === 'string' && arg.trim() !== '')
                arg = Number(arg.trim());
            if (typeof arg !== 'number' || Number.isNaN(arg))
                return { error: `Param '${name}' of ${commandName} must be a ${TYPE_NAMES[param.type]}, but was given ${JSON.stringify(value)}.` };
            if (param.type === 'int' && !Number.isInteger(arg))
                return { error: `Param '${name}' of ${commandName} must be a whole number, but was given ${value}.` };
            const domain = param.domain;
            if (domain) {
                const endpoints = domain[2] ?? '[)'; // 默认包含下界、不包含上界。
                if (!checkInInterval(arg, domain[0], domain[1], endpoints))
                    return { error: `Param '${name}' of ${commandName} must be in ${endpoints[0]}${domain[0]}, ${domain[1]}${endpoints[1]}, but was given ${arg}.` };
            }
            return { value: arg };
        }
        case 'boolean': {
            arg = typeof arg === 'boolean' ? arg : parseBoolean(arg);
            if (arg === null)
                return { error: `Param '${name}' of ${commandName} must be true or false, but was given ${JSON.stringify(value)}.` };
            return { value: arg };
        }
        case 'BlockName':
        case 'ItemName':
        case 'BlockOrItemName':
        case 'string': {
            if (typeof arg === 'number' || typeof arg === 'boolean')
                arg = String(arg);
            if (typeof arg !== 'string')
                return { error: `Param '${name}' of ${commandName} must be a string, but was given ${JSON.stringify(value)}.` };
            if (param.type === 'string')
                return { value: arg };
            arg = fixItemName(arg);
            if (param.type === 'BlockName' && getBlockId(arg) == null)
                return { error: `Invalid block type: ${arg}.` };
            if (param.type === 'ItemName' && getItemId(arg) == null)
                return { error: `Invalid item type: ${arg}.` };
            if (param.type === 'BlockOrItemName' && getBlockId(arg) == null && getItemId(arg) == null)
                return { error: `Invalid block or item type: ${arg}.` };
            return { value: arg };
        }
        case 'ItemCounts':
            return convertItemCounts(commandName, name, value);
        case 'Target':
            return convertTarget(commandName, name, param, value);
        default:
            throw new Error(`Command '${command.name}' parameter '${name}' has an unknown type: ${param.type}`);
    }
}

function describeParams(command) {
    const params = commandParams(command);
    if (params.length === 0)
        return `${withoutBang(command.name)} takes no params.`;
    return `The params of ${withoutBang(command.name)} are: ` +
        params.map(([name, param]) => `${name} (${describeType(param)})`).join(', ') + '.';
}

/**
 * 按名字检查命令的参数，并按 perform 函数接收它们的顺序排列。
 * @param {string} name - 命令的名字，带或不带 "!"。
 * @param {Object} params - 按参数名给出的参数。
 * @returns {{commandName: string, args: any[], params: Object} | {error: string}}
 */
export function buildCommand(name, params = {}) {
    if (typeof name !== 'string' || name.trim() === '')
        return { error: 'The command has no "name".' };
    const command = getCommand(name.trim());
    if (!command)
        return { error: `${withoutBang(name.trim())} is not a command.` };
    if (params === null || params === undefined)
        params = {};
    if (typeof params !== 'object' || Array.isArray(params))
        return { error: `"params" must be an object of param names and values. ${describeParams(command)}` };

    const defined = commandParams(command);
    const unknown = Object.keys(params).filter(key => !command.params || !(key in command.params));
    if (unknown.length > 0)
        return { error: `${withoutBang(command.name)} has no param ${unknown.map(key => `'${key}'`).join(', ')}. ${describeParams(command)}` };

    const args = [];
    const checked = {};
    for (const [param_name, param] of defined) {
        // 可省略的目标也可以用 "nothing" 表示，玩家输入它表示没有目标
        const no_target = param.type === 'Target' && typeof params[param_name] === 'string' && /^(nothing|none|)$/i.test(params[param_name].trim());
        if (!(param_name in params) || params[param_name] === null || no_target) {
            if (param.optional) {
                args.push(param.default);
                continue;
            }
            return { error: `${withoutBang(command.name)} is missing param '${param_name}'. ${describeParams(command)}` };
        }
        const converted = convertArg(command, param_name, param, params[param_name]);
        if (converted.error)
            return { error: converted.error };
        args.push(converted.value);
        checked[param_name] = converted.value;
    }
    return { commandName: command.name, args, params: checked };
}

const FENCE = /```([^\n`]*)\n?([\s\S]*?)```/g;
const COMMAND_LABEL = 'command';

/**
 * 找到模型回复末尾的命令：最后一个标为 "command" 的代码块。标为 "json" 或没有标签的代码块，
 * 只要其 JSON 里命名了一条命令，也算数，因为模型会回退到这些。
 * @param {string} message - 模型的回复。
 * @returns {null | {start: number, end: number} & ({commandName: string, args: any[], params: Object} | {error: string})}
 *   没有命令时为 null。start 和 end 是代码块在消息中的位置。
 */
export function parseCommandBlock(message) {
    if (typeof message !== 'string' || !message.includes('```'))
        return null;
    let found = null;
    for (const match of message.matchAll(FENCE)) {
        const label = match[1].trim().toLowerCase();
        const body = match[2].trim();
        const position = { start: match.index, end: match.index + match[0].length };
        const labeled = label === COMMAND_LABEL;
        if (!labeled && label !== 'json' && label !== '')
            continue;
        let json;
        try {
            json = JSON.parse(body);
        } catch (err) {
            if (labeled)
                found = { ...position, error: `The command block is not valid JSON (${err.message}). Write it like this:\n` + commandBlock('collectBlocks', { type: 'oak_log', num: 10 }) };
            continue;
        }
        if (json === null || typeof json !== 'object' || Array.isArray(json)) {
            if (labeled)
                found = { ...position, error: 'The command block must hold one JSON object, with a "name" and "params".' };
            continue;
        }
        // 其他键名也足够常见，可以接受
        const name = json.name ?? json.command;
        const params = json.params ?? json.parameters ?? json.args ?? json.arguments;
        if (!labeled && (typeof name !== 'string' || !commandExists(name.trim())))
            continue;
        // 只有模型会写这些代码块，而有些命令是给运行机器人的人用的
        if (typeof name === 'string' && getCommand(name.trim())?.operatorOnly)
            found = { ...position, error: `${withoutBang(name.trim())} can only be used by a player, not by you.` };
        else
            found = { ...position, ...buildCommand(name, params) };
    }
    return found;
}

// 单行 JSON，保留人们输入的格式：{"name": "stats"}
function oneLineJson(value) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value))
        return '{' + Object.entries(value).map(([key, v]) => JSON.stringify(key) + ': ' + oneLineJson(v)).join(', ') + '}';
    return JSON.stringify(value);
}

/** 以要求模型使用的方式写一条命令，即带标签的代码块。 */
export function commandBlock(name, params = {}) {
    const json = Object.keys(params).length > 0 ? { name, params } : { name };
    return '```' + COMMAND_LABEL + '\n' + oneLineJson(json) + '\n```';
}

const MAX_SHOWN_PARAM_LENGTH = 250;

/**
 * 参数值以人们会说的方式呈现：目标就是它所指的事物，如 zombie、实体 4312 或 (1, 64, -3)，
 * 物品及其数量则是 "5 oak_log, 32 cobblestone"。其他内容按原样保留。
 */
function readableValue(value) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length === 1 && TARGET_FIELDS.includes(keys[0])) {
            const inner = value[keys[0]];
            if (keys[0] === 'block_loc') return `(${[].concat(inner).join(', ')})`;
            return keys[0] === 'entity_id' ? `entity ${inner}` : String(inner);
        }
        if (keys.length > 0 && keys.every(key => typeof value[key] === 'number'))
            return keys.map(key => `${value[key]} ${key}`).join(', ');
    }
    return JSON.stringify(value);
}

/** 解析后的命令的简短可读形式，用于聊天。*/
export function formatCommand(parsed) {
    const params = Object.entries(parsed.params ?? {}).map(([name, value]) => {
        if (typeof value === 'string' && value.length > MAX_SHOWN_PARAM_LENGTH)
            value = value.substring(0, MAX_SHOWN_PARAM_LENGTH) + '...';
        return `${name}=${readableValue(value)}`;
    });
    return [withoutBang(parsed.commandName), ...params].join(' ');
}

// 旧语法，玩家仍可在聊天中输入：!commandName 或 !commandName("arg", 1.2, true)
const legacyRegex = /!(\w+)(?:\(((?:-?\d+(?:\.\d+)?|true|false|"[^"]*"|'[^']*')(?:\s*,\s*(?:-?\d+(?:\.\d+)?|true|false|"[^"]*"|'[^']*'))*)\))?/
const legacyArgRegex = /-?\d+(?:\.\d+)?|true|false|"[^"]*"|'[^']*'/g;

/** 返回玩家消息中的旧式命令名称，例如 "!stop"，或返回 null。 */
export function containsLegacyCommand(message) {
    const match = message.match(legacyRegex);
    return match ? '!' + match[1] : null;
}

/**
 * 从玩家消息中解析旧式命令。参数按定义顺序与形参匹配。
 * @returns {{commandName: string, args: any[], params: Object} | {error: string}}
 */
export function parseLegacyCommand(message) {
    const match = message.match(legacyRegex);
    if (!match)
        return { error: 'Command is incorrectly formatted.' };
    const command = getCommand(match[1]);
    if (!command)
        return { error: `${match[1]} is not a command.` };
    const args = (match[2] ? match[2].match(legacyArgRegex) : []).map(arg => {
        arg = arg.trim();
        if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'")))
            arg = arg.substring(1, arg.length - 1);
        return arg;
    });
    let defined = commandParams(command);
    const params = {};
    // 物品及数量类型的参数会接收剩余参数，成对出现："oak_log", 5, "cobblestone", 32。
    // 其后的可选参数（如指定哪个箱子）在此形式下无法给出
    const counts_at = defined.findIndex(([, param]) => param.type === 'ItemCounts');
    if (counts_at >= 0 && defined.slice(counts_at + 1).every(([, param]) => param.optional))
        defined = defined.slice(0, counts_at + 1);
    const last = defined[defined.length - 1];
    if (last && last[1].type === 'ItemCounts') {
        const pairs = args.splice(defined.length - 1);
        if (args.length < defined.length - 1 || pairs.length < 2 || pairs.length % 2 !== 0)
            return { error: `Command ${command.name} takes ${defined.slice(0, -1).map(([name]) => name + ', ').join('')}then an item name and a count, any number of times. Like ${command.name}(${defined.slice(0, -1).map(([name]) => `"${name}", `).join('')}"oak_log", 5, "cobblestone", 32)` };
        const counts = {};
        for (let i = 0; i < pairs.length; i += 2) {
            const count = Number(pairs[i + 1]);
            if (Number.isNaN(count) || pairs[i + 1] === '')
                return { error: `Command ${command.name} was given ${JSON.stringify(pairs[i + 1])} as the count of ${pairs[i]}.` };
            counts[pairs[i]] = (counts[pairs[i]] ?? 0) + count;
        }
        params[last[0]] = counts;
    }
    const required = defined.filter(([, param]) => !param.optional).length;
    if (!(last && last[0] in params) && (args.length < required || args.length > defined.length)) {
        const wanted = required === defined.length ? `${defined.length}` : `${required} to ${defined.length}`;
        return { error: `Command ${command.name} was given ${args.length} args, but requires ${wanted} args. ${describeParams(command)}` };
    }
    args.forEach((arg, i) => { params[defined[i][0]] = arg; });
    return buildCommand(command.name, params);
}

/**
 * 执行一条命令。
 * @param {Agent} agent
 * @param {{commandName: string, args: any[]} | {error: string} | {name: string, params: Object}} command -
 *   来自 parseCommandBlock、parseLegacyCommand 或 buildCommand 的命令，或用于构建命令的名字和参数。
 * @returns {Promise<string | undefined>} 命令报告的返回内容，或一条错误消息。
 */
export async function executeCommand(agent, command) {
    if (command.name !== undefined && command.commandName === undefined)
        command = buildCommand(command.name, command.params);
    if (command.error)
        return command.error;
    console.log('executing command:', command.commandName, command.params);
    return await getCommand(command.commandName).perform(agent, ...command.args);
}

/**
 * agent 可用的每一条命令，以数据形式描述，用于在 MindServer 页面为每条命令构建表单。
 * @returns {{name: string, description: string, action: boolean,
 *   params: {name: string, type: string, description: string, optional: boolean, default?: any, domain?: Array}[]}[]}
 */
export function getCommandSpec() {
    return commandList.map(command => ({
        name: withoutBang(command.name),
        description: command.description,
        action: isAction(command.name),
        params: commandParams(command).map(([name, param]) => ({
            name,
            type: param.type,
            description: param.description,
            optional: !!param.optional,
            ...(param.default !== undefined && { default: param.default }),
            ...(param.domain && { domain: param.domain }),
            ...(param.type === 'Target' && { accepts: param.accepts }),
        })),
    }));
}

export function getCommandDocs(agent) {
    let docs = `\n*COMMAND DOCS\n你可以使用以下命令来执行动作并获取世界信息。\n` +
        `要使用命令，请在你的回复末尾放一个标为 "command" 的代码块，其中包含一个带有命令名和参数的 JSON 对象，就像这样：\n` +
        commandBlock('collectBlocks', { type: 'oak_log', num: 10 }) + '\n' +
        `没有参数的命令省略 "params"；可选参数可以省略以使用其默认值。每次回复只使用一条命令，且必须放在回复的最末尾：其后的任何内容都会被忽略。 ` +
        `只有这些代码块才会执行命令。在消息里写出命令名不会产生任何效果，所以你可以随意提及命令， ` +
        `但不要在没有代码块的情况下说你正在做某事。绝不要使用带感叹号的旧形式。\n` +
        TARGET_DOCS;
    for (let command of commandList) {
        if (command.operatorOnly || agent.blocked_actions?.map(withBang).includes(command.name)) {
            continue;
        }
        docs += withoutBang(command.name) + ': ' + command.description + '\n';
        const params = commandParams(command);
        if (params.length > 0) {
            docs += '参数：\n';
            for (const [name, param] of params) {
                docs += `${name}: (${describeType(param)}) ${param.description}\n`;
            }
        }
    }
    return docs + '*\n';
}
