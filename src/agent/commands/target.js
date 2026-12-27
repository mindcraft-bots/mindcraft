import { Vec3 } from 'vec3';
import { getBlockId, getEntityId } from '../../utils/mcdata.js';
import { log } from '../library/skills.js';

// 目标是命令作用的对象，当它是世界中的某一个事物、而不只是某类事物中最近的那个时使用。
// 它是一个恰好包含以下字段之一的对象：
//
//     {"entity_type": "zombie"}     最近的该类型实体
//     {"entity_id": 4312}          一个实体，按 entities 命令列出的 ID 指定
//     {"player": "onyx"}           一名玩家或机器人，按名字指定
//     {"block_type": "chest"}      最近的该类型方块
//     {"block_loc": [-34, 67, 5]}  该坐标处的方块，正如 describeBlocks 列出的那样
//
// 命令会用一个类型为 'Target' 的参数来接收目标，参数由 targetParam 创建，它说明该参数接受其中哪些字段，
// 并可以进一步收窄它们：限定到某些方块、某些实体。值在命令被解析时检查（convertTarget），
// 并在命令运行时由同一个参数在世界中查找（resolveTarget）。

export const TARGET_FIELDS = ['entity_type', 'entity_id', 'player', 'block_loc', 'block_type'];

const FIELD_DOCS = {
    entity_type: '{"entity_type": "zombie"} 表示最近的该类型实体',
    entity_id: '{"entity_id": 4312} 表示一个实体，按 entities 命令列出的 ID 指定',
    player: '{"player": "name"} 表示一名玩家或机器人',
    block_type: '{"block_type": "chest"} 表示最近的该类型方块',
    block_loc: '{"block_loc": [x, y, z]} 表示该坐标处的方块，坐标用整数，正如 describeBlocks 列出的那样',
};

/** 命令文档中说明目标如何书写的那部分。 */
export const TARGET_DOCS = '类型为 target 的参数用于指定命令作用的那一个事物。它是一个只含一个字段的对象：' +
    TARGET_FIELDS.map(field => FIELD_DOCS[field]).join('; ') + '。' +
    '每个 target 参数都会列出它接受的字段，不接受其他字段。Nearest 表示离你最近。实体 ID 只在该实体靠近你时有效，所以请在使用前刚刚从 entities 命令获取它。\n';

/**
 * 一个接受目标的参数。
 * @param {object} options
 * @param {string[]} options.accepts - 它接受的字段，取自 TARGET_FIELDS。
 * @param {string} options.description
 * @param {boolean} [options.optional] - 是否可以省略。没有它时命令做什么由命令自身决定。
 * @param {string[] | function(string): boolean} [options.blocks] - 它可能是的方块，按名字。不给出则任意方块。
 * @param {string[] | function(string): boolean} [options.entities] - 它可能是的实体类型。不给出则任意。
 * @param {string} [options.wanted] - 这些是什么，用于报错："a chest or barrel"。
 * @param {string[]} [options.bare] - 一个普通单词可以代表的字段，按尝试顺序。玩家
 *   用普通参数输入命令，例如 !attack("sheep")。数字始终是 entity_id，"x, y, z" 是 block_loc。
 * @param {number} [options.range] - 寻找最近的某种类型的范围，以方块计。不给出则为 64。
 */
export function targetParam({ accepts, description, optional = false, blocks = null, entities = null, wanted = null, bare = [], range = 64 }) {
    for (const field of [...accepts, ...bare])
        if (!TARGET_FIELDS.includes(field)) throw new Error(`Unknown target field: ${field}`);
    return { type: 'Target', accepts, description, optional, blocks, entities, wanted, bare, range };
}

/** 文档如何命名一个 target 参数的类型："target: entity_type or entity_id"。 */
export function describeTargetType(param) {
    return 'target: ' + param.accepts.join(' or ');
}

const allows = (allowed, name) => !allowed || (typeof allowed === 'function' ? allowed(name) : allowed.includes(name));
const wantedText = (param, allowed) => param.wanted ?? (Array.isArray(allowed) ? allowed.join(' or ') : 'one of the kinds it takes');

/** 将 "1, 2, 3"、[1, 2, 3] 或 {x, y, z} 读取为方块坐标。 */
function readPosition(value) {
    let parts = value;
    if (typeof parts === 'string') parts = parts.trim().replace(/^[[(]|[\])]$/g, '').split(/[\s,]+/).filter(part => part !== '');
    else if (parts && typeof parts === 'object' && !Array.isArray(parts)) parts = [parts.x, parts.y, parts.z];
    if (!Array.isArray(parts) || parts.length !== 3) return null;
    const numbers = parts.map(part => typeof part === 'string' && part.trim() !== '' ? Number(part) : part);
    if (!numbers.every(number => typeof number === 'number' && Number.isFinite(number))) return null;
    return numbers.map(Math.floor);
}

/** 玩家或表单给出的文本，作为目标对象：JSON、"field: value"，或一个普通单词、数字或坐标。 */
function readText(param, text) {
    text = text.trim();
    if (text.startsWith('{')) {
        try { return JSON.parse(text); } catch { return null; }
    }
    const named = text.match(/^(\w+)\s*[:=]\s*(.+)$/);
    if (named && TARGET_FIELDS.includes(named[1])) return { [named[1]]: named[2].trim().replace(/^["']|["']$/g, '') };
    if (/^-?\d+$/.test(text)) return { entity_id: Number(text) };
    if (readPosition(text)) return { block_loc: text };
    for (const field of param.bare) {
        if (field === 'entity_type' && (getEntityId(text) == null || !allows(param.entities, text))) continue;
        if (field === 'block_type' && (getBlockId(text) == null || !allows(param.blocks, text))) continue;
        return { [field]: text };
    }
    return param.bare.length ? { [param.bare[0]]: text } : null;
}

/**
 * 检查为某参数给出的目标，并以其唯一字段的合适形式返回它。
 * @returns {{value: object} | {error: string}}
 */
export function convertTarget(commandName, name, param, value) {
    const fields = param.accepts.map(field => `"${field}"`).join(' or ');
    const wanted = `Param '${name}' of ${commandName} is a target: an object with one field, ${fields}`;
    let target = value;
    if (typeof target === 'number') target = { entity_id: target };
    if (typeof target === 'string') target = readText(param, target);
    if (target === null || typeof target !== 'object' || Array.isArray(target))
        return { error: `${wanted}, but was given ${JSON.stringify(value)}.` };
    const given = Object.keys(target).filter(key => target[key] !== null && target[key] !== undefined);
    const unknown = given.filter(key => !TARGET_FIELDS.includes(key));
    if (unknown.length)
        return { error: `${wanted}. It has no field ${unknown.map(key => `"${key}"`).join(', ')}.` };
    if (given.length !== 1)
        return { error: `${wanted}, and only one, but was given ${given.length ? given.map(key => `"${key}"`).join(' and ') : 'none'}.` };
    const field = given[0];
    if (!param.accepts.includes(field))
        return { error: `Param '${name}' of ${commandName} does not take "${field}". It takes ${fields}.` };

    let inner = target[field];
    switch (field) {
        case 'entity_id':
            if (typeof inner === 'string' && /^\s*-?\d+\s*$/.test(inner)) inner = Number(inner);
            if (!Number.isInteger(inner))
                return { error: `"entity_id" must be the whole number that the entities command lists for an entity, but was given ${JSON.stringify(target[field])}.` };
            break;
        case 'entity_type':
            if (typeof inner !== 'string' || getEntityId(inner.trim()) == null)
                return { error: `Invalid entity type: ${typeof inner === 'string' ? inner : JSON.stringify(inner)}.` };
            inner = inner.trim();
            if (!allows(param.entities, inner))
                return { error: `Param '${name}' of ${commandName} must be ${wantedText(param, param.entities)}, not ${inner}.` };
            break;
        case 'player':
            if (typeof inner !== 'string' || inner.trim() === '')
                return { error: `"player" must be the name of a player, but was given ${JSON.stringify(inner)}.` };
            inner = inner.trim();
            break;
        case 'block_type':
            if (typeof inner !== 'string' || getBlockId(inner.trim()) == null)
                return { error: `Invalid block type: ${typeof inner === 'string' ? inner : JSON.stringify(inner)}.` };
            inner = inner.trim();
            if (!allows(param.blocks, inner))
                return { error: `Param '${name}' of ${commandName} must be ${wantedText(param, param.blocks)}, not ${inner}.` };
            break;
        case 'block_loc':
            inner = readPosition(inner);
            if (!inner)
                return { error: `"block_loc" must be a position as [x, y, z], but was given ${JSON.stringify(target[field])}.` };
            break;
    }
    return { value: { [field]: inner } };
}

const at = (position) => `(${position.x}, ${position.y}, ${position.z})`;

/**
 * 在世界中查找目标，就像机器人现在看到的那样。
 * @param {MinecraftBot} bot
 * @param {object} target - convertTarget 返回的目标。
 * @param {object} param - 为其给出的参数：它的方块、实体和范围在这里同样生效。
 * @returns {{block: Block} | {entity: Entity} | {error: string}} 找到的方块或实体，或没有找到的原因。
 */
export function resolveTarget(bot, target, param = {}) {
    const range = param.range ?? 64;
    const here = bot.entity.position;
    if (target.block_loc) {
        const position = new Vec3(...target.block_loc);
        const block = bot.blockAt(position);
        if (!block) return { error: `The block at ${at(position)} is too far away to see.` };
        if (!allows(param.blocks, block.name))
            return { error: `The block at ${at(position)} is ${block.name}, not ${wantedText(param, param.blocks)}.` };
        return { block };
    }
    if (target.block_type) {
        // 液体要从其源头取，水桶正是从源头装水的
        const liquid = target.block_type === 'water' || target.block_type === 'lava';
        const id = getBlockId(target.block_type);
        const found = bot.findBlocks({ matching: liquid ? (block) => block.type === id && block.metadata === 0 : id, maxDistance: range, count: 1 });
        if (!found.length) return { error: `Could not find any ${liquid ? 'source ' : ''}${target.block_type} within ${range} blocks.` };
        return { block: bot.blockAt(found[0]) };
    }
    if (target.player) {
        const entity = bot.players[target.player]?.entity;
        if (!entity) return { error: `Could not find player ${target.player} nearby.` };
        return { entity };
    }
    if (target.entity_id !== undefined) {
        const entity = bot.entities[target.entity_id];
        if (!entity || entity === bot.entity)
            return { error: `No entity with id ${target.entity_id} is near you. It may have died, or gone too far away. The entities command lists the ids there are now.` };
        if (entity.type === 'player' && !param.accepts?.includes('player'))
            return { error: `Entity ${target.entity_id} is the player ${entity.username}, which this does not take.` };
        if (entity.type !== 'player' && !allows(param.entities, entity.name))
            return { error: `Entity ${target.entity_id} is a ${entity.name}, not ${wantedText(param, param.entities)}.` };
        return { entity };
    }
    if (target.entity_type) {
        const entity = bot.nearestEntity(e => e.name === target.entity_type && e.position.distanceTo(here) < range);
        if (!entity) return { error: `Could not find any ${target.entity_type} within ${range} blocks.` };
        return { entity };
    }
    return { error: 'The target names nothing.' };
}

// ---- 命令所采用的目标 ----
// 每个都是某个或某些命令的参数：它说明该命令接受目标的哪些字段，以及目标可能是什么。
// 命令会导入它需要的那个，用于其参数以及用它来查找目标。
export const CHEST = targetParam({
    accepts: ['block_loc'], optional: true, blocks: ['chest', 'trapped_chest', 'barrel'], wanted: 'a chest or barrel',
    description: '指定哪个箱子。省略则使用最近的箱子。',
});
export const FURNACE = targetParam({
    accepts: ['block_loc'], optional: true, blocks: ['furnace', 'blast_furnace', 'smoker'], wanted: 'a furnace',
    description: '指定哪个熔炉。省略则使用最近的熔炉。',
});
export const BED = targetParam({
    accepts: ['block_loc'], optional: true, blocks: (name) => name.endsWith('_bed'), wanted: 'a bed',
    description: '指定哪张床。省略则使用最近的床。',
});
export const ATTACKED = targetParam({
    accepts: ['entity_type', 'entity_id', 'player'], bare: ['entity_type'], range: 48,
    description: '要攻击什么：最近的某种实体、按 ID 指定的实体，或按名字指定的玩家。',
});
export const VILLAGER = targetParam({
    accepts: ['entity_id'], entities: ['villager', 'wandering_trader'], wanted: 'a villager',
    description: '村民，按 entities 命令列出的 ID 指定。',
});
export const USED_ON = targetParam({
    accepts: ['entity_type', 'entity_id', 'player', 'block_type', 'block_loc'], optional: true, bare: ['entity_type', 'block_type'],
    description: '要对什么使用它。省略则不针对任何目标使用。',
});

export const EVERY_FIELD = ['player', 'entity_type', 'entity_id', 'block_type', 'block_loc'];
export const DESTINATION = targetParam({
    accepts: EVERY_FIELD, bare: ['entity_type', 'block_type', 'player'],
    description: '前往哪里：一名玩家、最近的某种实体或方块、按 ID 指定的实体，或某个坐标处的方块。',
});
export const FOLLOWED = targetParam({
    accepts: ['player', 'entity_type', 'entity_id'], bare: ['entity_type', 'player'],
    description: '跟随谁或什么：一名玩家、最近的某种实体，或按 ID 指定的实体。',
});
export const LOOKED_AT = targetParam({
    accepts: EVERY_FIELD, bare: ['entity_type', 'block_type', 'player'],
    description: '要看向什么。',
});

/** 目标所指的方块或实体，以 {block} 或 {entity} 返回。当没有时，会告知机器人原因，并返回 null。 */
export function findTarget(agent, target, param) {
    const found = resolveTarget(agent.bot, target, param);
    if (!found.error) return found;
    log(agent.bot, found.error);
    return null;
}

export const LOCATED = targetParam({
    accepts: ['player', 'entity_type', 'entity_id', 'block_type', 'block_loc'], bare: ['entity_type', 'block_type', 'player'],
    description: '要寻找什么：一名玩家、最近的某种实体或方块、按 ID 指定的实体，或某个坐标处的方块。',
});
