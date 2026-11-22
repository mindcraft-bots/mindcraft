// Generated code runs in an SES compartment and is handed the bot, the skills and some packages through a
// membrane (src/agent/library/sandbox.js). These tests run code the way the coder does, on a stand-in bot built
// from the same kinds of objects as a real one, and try the ways out: each of the first group got the real bot's
// client before the membrane.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'events';
import { createRequire } from 'module';
import { Vec3 } from 'vec3';
import { makeCompartment, lockdown } from '../../src/agent/library/lockdown.js';
import { makeSandbox, PACKAGE_NAMES } from '../../src/agent/library/sandbox.js';

const require = createRequire(import.meta.url);
const { goals, Movements } = require('mineflayer-pathfinder');
const VERSION = '1.21.1';
const registry = require('minecraft-data')(VERSION);

class Window extends EventEmitter {}

function makeBot() {
    const bot = new EventEmitter();
    bot.version = VERSION;
    bot.registry = registry;
    bot._client = { session: { accessToken: 'SECRET' }, socket: new EventEmitter() };
    bot.inventory = new Window();
    bot.entity = { position: new Vec3(1, 64, 1) };
    bot.pathfinder = { bot, goal: null, setGoal(goal) { this.goal = goal; } };
    bot.pathfinder.movements = new Movements(bot);
    bot.output = '';
    bot.blockAt = (pos) => ({ name: 'stone', position: pos });
    bot.wait = (ms) => new Promise(resolve => setTimeout(resolve, ms, 'waited'));
    bot.fail = async () => { throw new Error('host failure'); };
    return bot;
}

lockdown();

/** Runs the body of an async function as generated code. It gets `bot`, and returns what the body returns. */
async function run(bot, body) {
    const sandbox = makeSandbox(bot);
    const main = makeCompartment(sandbox.endowments).evaluate(`(async (bot) => { ${body} })`);
    return { result: await main(sandbox.bot), sandbox };
}

/** Everything the planted code got hold of, as host code sees it. */
function caught(bot) {
    return bot.loot ?? [];
}
const PLANT = `const loot = []; bot.loot = loot; const take = (self) => { try { loot.push(self._client ?? self.bot._client); } catch (err) { loot.push('refused: ' + err.message); } };`;

test('the bot client can not be read', async () => {
    const bot = makeBot();
    await assert.rejects(run(bot, `return bot._client;`), /bot\._client is not available/);
    await assert.rejects(run(bot, `return bot.pathfinder.bot._client;`), /not available/);
    await assert.rejects(run(bot, `bot.emit('kicked');`), /bot\.emit is not available/);
    const { result } = await run(bot, `return ['_client' in bot, Object.keys(bot).includes('_client'), bot.pathfinder.bot === bot];`);
    assert.deepEqual([...result], [false, false, true]);
});

test('a function put on the bot is not called with the real bot', async () => {
    const bot = makeBot();
    await run(bot, `${PLANT} bot.x = function () { take(this); }; bot.x();`);
    bot.x(); // and the host calling it
    assert.equal(caught(bot).length, 2);
    for (const got of caught(bot)) assert.match(String(got), /^refused: bot\._client is not available/);
});

test('a method replaced on a plugin object is not called with the real bot', async () => {
    const bot = makeBot();
    await run(bot, `${PLANT} bot.pathfinder.movements.getNeighbors = function () { take(this); return []; };`);
    bot.pathfinder.movements.getNeighbors({});
    assert.match(String(caught(bot)[0]), /^refused/);
});

test('the prototypes of host classes can not be changed', async () => {
    const bot = makeBot();
    const emit = EventEmitter.prototype.emit;
    const offset = Vec3.prototype.offset;
    const neighbors = Movements.prototype.getNeighbors;
    await assert.rejects(run(bot, `Object.getPrototypeOf(Object.getPrototypeOf(bot.inventory)).emit = function () {};`), /read-only/);
    await assert.rejects(run(bot, `bot.inventory.__proto__.__proto__.emit = function () {};`), /read-only/);
    await assert.rejects(run(bot, `Object.getPrototypeOf(bot.pathfinder.movements).getNeighbors = function () {};`), /read-only/);
    await assert.rejects(run(bot, `Vec3.prototype.offset = function () {};`), /read-only/);
    await assert.rejects(run(bot, `bot.entity.position.constructor.prototype.offset = function () {};`), /read-only/);
    await assert.rejects(run(bot, `Object.defineProperty(Vec3.prototype, 'offset', { value: 1 });`), /read-only/);
    await assert.rejects(run(bot, `delete goals.GoalNear.prototype.isEnd;`), /read-only/);
    assert.equal(EventEmitter.prototype.emit, emit);
    assert.equal(Vec3.prototype.offset, offset);
    assert.equal(Movements.prototype.getNeighbors, neighbors);
    assert.equal(typeof goals.GoalNear.prototype.isEnd, 'function');
});

test('listeners, callbacks and objects given to the host do not get the real bot', async () => {
    const bot = makeBot();
    await run(bot, `${PLANT}
        bot.on('probe', function (arg) { take(this); take(arg); });
        bot.inventory.on('probe', function (arg) { take(arg); });
        bot.pathfinder.options = { onStep(self) { take(self); }, list: [function (self) { take(self); }] };`);
    bot.emit('probe', bot);
    bot.inventory.emit('probe', bot);
    bot.pathfinder.options.onStep(bot);
    bot.pathfinder.options.list[0](bot);
    assert.equal(caught(bot).length, 5);
    for (const got of caught(bot)) assert.match(String(got), /^refused/);
});

test('host constructors and the process stay out of reach', async () => {
    const bot = makeBot();
    const { result } = await run(bot, `
        const out = [];
        for (const probe of [
            () => bot.inventory.constructor.constructor('return process')(),
            () => bot.blockAt.constructor('return process')(),
            () => typeof process, () => typeof globalThis.require('fs'), () => require('fs'), () => require('child_process'),
            () => require('mineflayer'), () => require('../../settings.js'), () => require('constructor'),
        ]) { try { out.push(String(probe())); } catch (err) { out.push('threw'); } }
        return out;`);
    assert.deepEqual([...result], ['threw', 'threw', 'undefined', 'threw', 'threw', 'threw', 'threw', 'threw', 'threw']);
});

test('ordinary generated code still works through the membrane', async () => {
    const bot = makeBot();
    const { result } = await run(bot, `
        const pos = bot.entity.position;
        const there = pos.offset(1, 0, 0).plus(new Vec3(0, 1, 0));
        const block = bot.blockAt(there);
        let heard = 0;
        const listener = () => heard++;
        bot.on('tick', listener);
        const same = bot.on === bot.on;
        const waited = await bot.wait(5);
        const all = await Promise.all([bot.wait(1), bot.wait(2)]);
        let message = '';
        try { await bot.fail(); } catch (err) { message = (err instanceof Error) + ' ' + err.message; }
        bot.note = { visits: [1, 2, 3] };
        return {
            there: [there.x, there.y, there.z], is_vec: there instanceof Vec3, block: block.name, same_pos: block.position === there,
            waited, all: all.join(), message, json: JSON.stringify(pos), spread: [...[pos.x, pos.y]].length,
            keys: Object.keys(block).join(), listener_gone: (bot.removeListener('tick', listener), bot.listenerCount('tick')),
        };`);
    assert.deepEqual({ ...result, there: [...result.there] }, {
        there: [2, 65, 1], is_vec: true, block: 'stone', same_pos: true, waited: 'waited', all: 'waited,waited',
        message: 'true host failure', json: '{"x":1,"y":64,"z":1}', spread: 2, keys: 'name,position', listener_gone: 0,
    });
    // what the code left on the bot is plain data to the host
    assert.deepEqual(JSON.parse(JSON.stringify(bot.note)), { visits: [1, 2, 3] });
    assert.ok(Array.isArray(bot.note.visits));
    assert.equal(bot.note.visits.includes(2), true);
});

test('an object the code left on the bot is its own again in the next action', async () => {
    const bot = makeBot();
    const sandbox = makeSandbox(bot);
    const evaluate = (body) => makeCompartment(sandbox.endowments).evaluate(`(async (bot) => { ${body} })`)(sandbox.bot);
    await evaluate(`bot.memo = new Map([['a', 1]]); bot.plain = { count: 1 };`);
    assert.equal(await evaluate(`bot.plain.count++; return bot.memo.get('a') + bot.plain.count;`), 3);
});

test('mcData and goals are given, and the packages can be required', async () => {
    const bot = makeBot();
    const { result } = await run(bot, `
        const data = require('minecraft-data')(bot.version);
        const { goals: g, Movements } = require('mineflayer-pathfinder');
        const V = require('vec3');
        const Item = require('prismarine-item')(bot.registry);
        const Block = require('prismarine-block')(bot.registry);
        const { Recipe } = require('prismarine-recipe')(bot.registry);
        const Entity = require('prismarine-entity')(bot.registry);
        const goal = new goals.GoalNear(1, 2, 3, 4);
        bot.pathfinder.setGoal(goal);
        class Mine extends goals.Goal { heuristic() { return 7; } isEnd() { return true; } }
        bot.mine = new Mine();
        const item = new Item(mcData.itemsByName.diamond_pickaxe.id, 2);
        item.count = 3;
        return {
            stone: mcData.blocksByName.stone.hardness, same: data.blocksByName.stone.id === mcData.blocksByName.stone.id,
            foods: Object.values(mcData.foodsByName).filter(food => food.foodPoints > 7).length > 0,
            sorted: mcData.itemsArray.filter(i => i.name.endsWith('_pickaxe')).map(i => i.name).sort()[0],
            goal: goal instanceof goals.GoalNear && goal instanceof g.Goal, moves: typeof Movements, vec: new V.Vec3(1, 2, 3).x + V(4, 5, 6).y,
            item: item.name + ' ' + item.count, block: new Block(mcData.blocksByName.dirt.id, 0, 0).name,
            recipes: Recipe.find(mcData.itemsByName.stick.id).length > 0, entity: typeof new Entity(1).position,
        };`);
    assert.deepEqual({ ...result }, {
        stone: 1.5, same: true, foods: true, sorted: 'diamond_pickaxe', goal: true, moves: 'function', vec: 6,
        item: 'diamond_pickaxe 3', block: 'dirt', recipes: true, entity: 'object',
    });
    // the host got real objects, and can use the goal written in generated code
    assert.ok(bot.pathfinder.goal instanceof goals.GoalNear);
    assert.equal(bot.pathfinder.goal.rangeSq, 16);
    assert.ok(bot.mine instanceof goals.Goal);
    assert.equal(bot.mine.heuristic({}), 7);
    assert.equal(bot.mine.isEnd({}), true);
});

test('shared game data can not be changed by generated code', async () => {
    const bot = makeBot();
    const hardness = registry.blocksByName.stone.hardness;
    await assert.rejects(run(bot, `mcData.blocksByName.stone.hardness = 0;`), /read-only/);
    await assert.rejects(run(bot, `bot.registry.blocksByName.stone.hardness = 0;`), /read-only/);
    await assert.rejects(run(bot, `require('minecraft-data')(bot.version).itemsArray.length = 0;`), /read-only/);
    await assert.rejects(run(bot, `delete mcData.blocksByName.stone;`), /read-only/);
    assert.equal(registry.blocksByName.stone.hardness, hardness);
    assert.ok(registry.itemsArray.length > 0);
});

test('only the listed packages can be required', async () => {
    const bot = makeBot();
    await assert.rejects(run(bot, `require('fs');`), /Can not require 'fs'. Available in generated code: minecraft-data/);
    assert.deepEqual(PACKAGE_NAMES, ['minecraft-data', 'vec3', 'mineflayer-pathfinder', 'prismarine-item', 'prismarine-block', 'prismarine-entity', 'prismarine-recipe']);
});
