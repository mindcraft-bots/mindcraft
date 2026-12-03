import { Vec3 } from 'vec3';
import { getBlockId, getEntityId } from '../../utils/mcdata.js';
import { log } from '../library/skills.js';

// A target is what a command acts on, when that is one thing in the world and not just the nearest of a kind.
// It is an object with exactly one of these fields:
//
//     {"entity_type": "zombie"}     the nearest entity of that type
//     {"entity_id": 4312}           one entity, by the id the entities command lists
//     {"player": "onyx"}            a player or bot, by name
//     {"block_type": "chest"}       the nearest block of that type
//     {"block_loc": [-34, 67, 5]}   the block at that position, as describeBlocks lists them
//
// A command takes one as a param of type 'Target', made with targetParam, which says which of the fields that
// param accepts and can narrow them further: to some blocks, to some entities. The value is checked when the
// command is parsed (convertTarget), and looked up in the world when it runs (resolveTarget), by the same param.

export const TARGET_FIELDS = ['entity_type', 'entity_id', 'player', 'block_loc', 'block_type'];

const FIELD_DOCS = {
    entity_type: '{"entity_type": "zombie"} is the nearest entity of that type',
    entity_id: '{"entity_id": 4312} is one entity, by the id the entities command lists',
    player: '{"player": "name"} is a player or bot',
    block_type: '{"block_type": "chest"} is the nearest block of that type',
    block_loc: '{"block_loc": [x, y, z]} is the block at that position, in whole numbers, as describeBlocks lists them',
};

/** The part of the command docs that says how a target is written. */
export const TARGET_DOCS = 'A param of type target picks the one thing a command acts on. It is an object with exactly one field: ' +
    TARGET_FIELDS.map(field => FIELD_DOCS[field]).join('; ') + '. ' +
    'Each target param lists the fields it accepts, and takes no others. Nearest means nearest to you. An entity id only lasts while that entity is near you, so get it from entities just before using it.\n';

/**
 * A param that takes a target.
 * @param {object} options
 * @param {string[]} options.accepts - the fields it takes, of TARGET_FIELDS.
 * @param {string} options.description
 * @param {boolean} [options.optional] - whether it can be left out. What a command does without it is the command's own business.
 * @param {string[] | function(string): boolean} [options.blocks] - the blocks it may be, by name. Any block if not given.
 * @param {string[] | function(string): boolean} [options.entities] - the entity types it may be. Any if not given.
 * @param {string} [options.wanted] - what those are, for an error: "a chest or barrel".
 * @param {string[]} [options.bare] - the fields a plain word may stand for, in the order they are tried. Players
 *   type commands with plain arguments, like !attack("sheep"). A number is always an entity_id and "x, y, z" a block_loc.
 * @param {number} [options.range] - how far to look for the nearest of a type, in blocks. 64 if not given.
 */
export function targetParam({ accepts, description, optional = false, blocks = null, entities = null, wanted = null, bare = [], range = 64 }) {
    for (const field of [...accepts, ...bare])
        if (!TARGET_FIELDS.includes(field)) throw new Error(`Unknown target field: ${field}`);
    return { type: 'Target', accepts, description, optional, blocks, entities, wanted, bare, range };
}

/** How the docs name the type of a target param: "target: entity_type or entity_id". */
export function describeTargetType(param) {
    return 'target: ' + param.accepts.join(' or ');
}

const allows = (allowed, name) => !allowed || (typeof allowed === 'function' ? allowed(name) : allowed.includes(name));
const wantedText = (param, allowed) => param.wanted ?? (Array.isArray(allowed) ? allowed.join(' or ') : 'one of the kinds it takes');

/** Reads "1, 2, 3", [1, 2, 3] or {x, y, z} as a block position. */
function readPosition(value) {
    let parts = value;
    if (typeof parts === 'string') parts = parts.trim().replace(/^[[(]|[\])]$/g, '').split(/[\s,]+/).filter(part => part !== '');
    else if (parts && typeof parts === 'object' && !Array.isArray(parts)) parts = [parts.x, parts.y, parts.z];
    if (!Array.isArray(parts) || parts.length !== 3) return null;
    const numbers = parts.map(part => typeof part === 'string' && part.trim() !== '' ? Number(part) : part);
    if (!numbers.every(number => typeof number === 'number' && Number.isFinite(number))) return null;
    return numbers.map(Math.floor);
}

/** Text a player or a form gave, as a target object: JSON, "field: value", or a plain word, number or position. */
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
 * Checks a target given for a param, and returns it with its one field in its proper form.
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
 * Finds a target in the world, as the bot sees it now.
 * @param {MinecraftBot} bot
 * @param {object} target - a target as convertTarget returns it.
 * @param {object} param - the param it was given for: its blocks, entities and range are held to here too.
 * @returns {{block: Block} | {entity: Entity} | {error: string}} the block or entity, or why there is none.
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
        // a liquid is taken from its source, which is what a bucket fills from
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

// ---- the targets the commands take ----
// Each is the param of one or more commands: it says which fields of a target that command accepts, and what the
// target may turn out to be. A command imports the one it needs, for its params and to find the target with.
export const CHEST = targetParam({
    accepts: ['block_loc'], optional: true, blocks: ['chest', 'trapped_chest', 'barrel'], wanted: 'a chest or barrel',
    description: 'Which chest. The nearest chest if left out.',
});
export const FURNACE = targetParam({
    accepts: ['block_loc'], optional: true, blocks: ['furnace', 'blast_furnace', 'smoker'], wanted: 'a furnace',
    description: 'Which furnace. The nearest furnace if left out.',
});
export const BED = targetParam({
    accepts: ['block_loc'], optional: true, blocks: (name) => name.endsWith('_bed'), wanted: 'a bed',
    description: 'Which bed. The nearest bed if left out.',
});
export const ATTACKED = targetParam({
    accepts: ['entity_type', 'entity_id', 'player'], bare: ['entity_type'], range: 48,
    description: 'What to attack: the nearest entity of a type, one entity by its id, or a player by name.',
});
export const VILLAGER = targetParam({
    accepts: ['entity_id'], entities: ['villager', 'wandering_trader'], wanted: 'a villager',
    description: 'The villager, by the id the entities command lists.',
});
export const USED_ON = targetParam({
    accepts: ['entity_type', 'entity_id', 'player', 'block_type', 'block_loc'], optional: true, bare: ['entity_type', 'block_type'],
    description: 'What to use it on. Leave out to use it on nothing.',
});

export const EVERY_FIELD = ['player', 'entity_type', 'entity_id', 'block_type', 'block_loc'];
export const DESTINATION = targetParam({
    accepts: EVERY_FIELD, bare: ['entity_type', 'block_type', 'player'],
    description: 'Where to go: a player, the nearest entity or block of a type, one entity by its id, or the block at a position.',
});
export const FOLLOWED = targetParam({
    accepts: ['player', 'entity_type', 'entity_id'], bare: ['entity_type', 'player'],
    description: 'Who or what to follow: a player, the nearest entity of a type, or one entity by its id.',
});
export const LOOKED_AT = targetParam({
    accepts: EVERY_FIELD, bare: ['entity_type', 'block_type', 'player'],
    description: 'What to look at.',
});

/** The block or entity a target names, as {block} or {entity}. When there is none the bot is told why, and this is null. */
export function findTarget(agent, target, param) {
    const found = resolveTarget(agent.bot, target, param);
    if (!found.error) return found;
    log(agent.bot, found.error);
    return null;
}

export const LOCATED = targetParam({
    accepts: ['player', 'entity_type', 'entity_id', 'block_type', 'block_loc'], bare: ['entity_type', 'block_type', 'player'],
    description: 'What to find: a player, the nearest entity or block of a type, one entity by its id, or the block at a position.',
});
