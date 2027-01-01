import { AsyncLocalStorage } from 'node:async_hooks';

export const taskVerbs = {
    farming: 'Farm',
    building: 'Build',
    mining: 'Mine',
    woodcutting: 'Chop wood',
    trading: 'Trade with a villager',
};

export const taskHints = {
    farming: 'Harvest crops using collectBlocks with the crop block name. It skips unripe crops and replants when seeds are available.',
    mining: 'Use collectBlocks with the ore or block name and requested count. Check tools first if necessary.',
    woodcutting: 'Use collectBlocks on the appropriate log block, e.g. oak_log, with the full count.',
    trading: 'Use showVillagerTrades before tradeWithVillager. Verify the villager, requested price and 1-based offer index.',
};

const simple = new Map([
    ['stop', 'stop'], ['cancel', 'stop'], ['halt', 'stop'], ['stop following', 'stop'],
    ['stay', 'stay'], ['wait', 'stay'], ['stay here', 'stay'], ['wait here', 'stay'],
    ['sleep', 'goToBed'], ['go to bed', 'goToBed'], ['quiet', 'stfu'],
    ['stats', 'stats'], ['status', 'stats'], ['health', 'stats'], ['coords', 'stats'],
    ['where are you', 'stats'], ['position', 'stats'], ['inventory', 'inventory'],
    ['inv', 'inventory'], ['show inventory', 'inventory'], ['what do you have', 'inventory'],
    ['modes', 'modes'], ['entities', 'entities'], ['nearby mobs', 'entities'],
    ['nearby blocks', 'nearbyBlocks'], ['craftable', 'craftable'], ['open chest', 'viewChest'],
]);

// Match requests at the start. A mention of a task in ordinary chat is not a request.
export function routeTask(message, source, botName) {
    let input = message.trim().replace(/[.?!]+$/, '').trim();
    if (input.toLowerCase().startsWith(botName.toLowerCase() + ' ') ||
        input.toLowerCase().startsWith(botName.toLowerCase() + ','))
        input = input.slice(botName.length).replace(/^[,\s]+/, '');
    input = input.replace(/^(?:please[ ,]+)?(?:(?:can|could|would|will) (?:you|u) )?(?:please )?/i, '')
        .replace(/,? please$/i, '').trim();
    const text = input.toLowerCase().replace(/\s+/g, ' ');
    const name = simple.get(text);
    if (name) return { name, params: name === 'stay' ? { seconds: -1 } : {} };
    if (/^(?:stop|cancel|abort) (?:mining|building|farming|chopping|trading|everything|task)$/.test(text))
        return { name: 'stop' };
    const move = /^(follow|come to|go to|goto|come|come here)(?: (\w{1,16}))?$/i.exec(input);
    if (move) {
        const player = !move[2] || /^(me|here)$/i.test(move[2]) ? source : move[2];
        const target = { player };
        return /^follow$/i.test(move[1]) ? { name: 'follow', params: { target, seconds: -1 } }
            : { name: 'goTo', params: { target } };
    }
    const xyz = /^(?:go to|goto|walk to) (-?\d+) +(-?\d+) +(-?\d+)$/.exec(text);
    if (xyz) return { name: 'goTo', params: { target: { block_loc: xyz.slice(1).map(Number) } } };
    const item = /^(equip|eat|drink|consume|craft|smelt) (?:(\d+) )?([a-z_ ]+)$/.exec(text);
    if (item) {
        const [, verb, count, raw] = item;
        const item_name = raw.replaceAll(' ', '_');
        const num = Number(count || 1);
        if (verb === 'craft') return { name: 'craftRecipe', params: { recipe_name: item_name, num } };
        if (verb === 'smelt') return { name: 'smeltItem', params: { item_name, num } };
        return { name: verb === 'equip' ? 'equip' : 'consume', params: { item_name } };
    }
    if (/^\w+ (?:is|was|are|looks|seems|sounds|has|will|can|should|does|did|isn't|wasn't)\b/.test(text)) return null;
    if (/^(?:build|construct|design|rebuild|building) .+|^(?:make|create) .*\b(?:farm|house|base|bridge|tower|hut|castle|wall|barn|shelter|cabin)\b/.test(text))
        return { task: 'building' };
    if (/^(?:farm|farming|harvest|replant|plant|till|grow)\b|^(?:collect|gather|get)\b.*\b(?:wheat|crops|carrots?|potatoes|beetroots?)\b/.test(text))
        return { task: 'farming' };
    if (/^(?:wood[ -]?cutting|chop down trees?)\b|^(?:chop|cut|collect|gather|get|fetch|fell|mine)\b.*\b(?:wood|trees?|logs?|timber|[a-z_]+_log)\b/.test(text))
        return { task: 'woodcutting' };
    if (/^(?:mine|mining|strip mine|quarry)\b|^(?:dig|collect|gather|get)\b.*\b(?:ores?|coal|iron|gold|diamonds?|stone|cobblestone|[a-z_]+_ore)\b/.test(text))
        return { task: 'mining' };
    if (/^(?:villager trad(?:e|es|ing)|trad(?:e|ing)\b.*\bvillagers?|(?:buy|sell)\b.*\bvillagers?)\b/.test(text))
        return { task: 'trading' };
    return null;
}

export class TaskLimit extends Error {}

function limit(value, fallback) {
    return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

// The task context follows awaited work, so an overlapping manual command cannot
// spend another request's budget. A stop invalidates even a pending model reply.
export class TaskPolicy {
    constructor(settings, now = Date.now) {
        this.context = new AsyncLocalStorage();
        this.times = [];
        this.active = null;
        this.perMinute = limit(settings.ai_requests_per_minute, 6);
        this.perTask = limit(settings.ai_requests_per_task, 3);
        this.now = now;
    }

    cancel() { this.active = null; }

    current() {
        const task = this.context.getStore();
        return task && task === this.active ? task : null;
    }

    check() {
        const task = this.current();
        if (!task) throw new TaskLimit('AI task cancelled.');
        if (!this.perMinute || !this.perTask) throw new TaskLimit('Task AI is disabled.');
        if (task.calls >= this.perTask) throw new TaskLimit('AI task limit reached.');
        const now = this.now();
        this.times = this.times.filter(at => at > now - 60000);
        if (this.times.length >= this.perMinute)
            throw new TaskLimit('AI rate limit reached. Retry in ' + Math.ceil((this.times[0] + 60000 - now) / 1000) + 's.');
    }

    spend() {
        this.check();
        this.current().calls++;
        this.times.push(this.now());
    }

    async run(kind, fn) {
        if (!Object.hasOwn(taskVerbs, kind)) throw new TaskLimit('Unsupported task.');
        if (this.active) throw new TaskLimit('An AI task is running. Stop it first.');
        const task = { kind, calls: 0 };
        this.active = task;
        try {
            return await this.context.run(task, () => {
                this.check();
                return fn();
            });
        } finally {
            if (task === this.active) this.active = null;
        }
    }
}
