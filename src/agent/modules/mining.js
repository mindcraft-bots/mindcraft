import { Vec3 } from 'vec3';
import settings from '../settings.js';
import { collectBlock, collectFromTarget } from '../library/skills.js';
import { queryReference, startReference } from './seed.js';

export function oreNames(input, registry) {
    const name = input.toLowerCase().replace(/^minecraft:/, '').replace(/^diamonds$/, 'diamond');
    const block = name === 'ancient_debris' ? name :
        name.endsWith('_ore') ? name : name + '_ore';
    const names = [block, 'deepslate_' + block].filter(n => registry.blocksByName[n]);
    if (!names.length) throw new Error('Unknown ore. Use diamond, iron, gold, coal, ancient_debris or a Java ore ID.');
    return new Set(names);
}

async function lookup(bot, query) {
    bot.searchingSeed = true;
    try {
        return await lookupWorld(bot, query);
    } finally {
        bot.searchingSeed = false;
    }
}

async function lookupWorld(bot, query) {
    if ((bot.targetVersion ?? bot.version) !== '1.21.11') throw new Error('Seed lookup supports vanilla Java 1.21.11 only.');
    const cancelled = () => bot.interrupt_code || !bot.entity || bot.game.dimension !== dimension;
    const pos = bot.entity.position.floored();
    const dimension = bot.game.dimension;
    const reference = await startReference(settings.world_seed, { cancelled });
    try {
        return await queryReference(reference, dimension, pos, query, cancelled);
    } finally {
        // Let the server finish saving after Stop without blocking the agent's action watchdog.
        const closed = reference.close();
        if (cancelled()) closed.catch(() => console.warn('Seed server cleanup failed.'));
        else await closed;
    }
}

export async function locateStructure({ bot }, structure) {
    const hit = await lookup(bot, { structure });
    return 'Predicted ' + structure + ' in ' + bot.game.dimension + ' at X ' + hit.x + ', Z ' + hit.z + '.';
}

export async function mine({ bot }, ore, amount, mode) {
    const ores = oreNames(ore, bot.registry);
    const normal = [...ores][0];
    if (mode !== 'locate' && bot.game.gameMode === 'survival') {
        const tools = bot.registry.blocksByName[normal].harvestTools;
        if (tools && !bot.inventory.items().some(i => tools[i.type]))
            return 'Missing a suitable pickaxe for ' + normal + '. Bring ' + Object.keys(tools).map(id => bot.registry.items[id]?.name).filter(Boolean).join(' or ') + '.';
    }
    if (mode === 'nearby') {
        await collectBlock(bot, normal, amount);
        return '';
    }
    if (!['locate', 'seed'].includes(mode)) return 'Use nearby, locate or seed mode.';
    const predicted = await lookup(bot, { ores });
    if (!predicted.length) return 'No matching ore generated in the surrounding nine chunks.';
    const coords = predicted.slice(0, mode === 'locate' ? Math.min(amount, 50) : 5).map(p => [p.x, p.y, p.z].join(' ')).join(' / ');
    if (mode === 'locate') return 'Predicted ' + ore + ' (nearest ' + Math.min(amount, 50, predicted.length) + ' of ' + predicted.length + ')' + ' • ' + coords;
    const target = predicted.find(p => ores.has(bot.blockAt(new Vec3(p.x, p.y, p.z))?.name));
    if (!target) return 'No predicted vein confirmed in loaded chunks. First predictions • ' + coords;
    await collectFromTarget(bot, normal, amount, null, new Vec3(target.x, target.y, target.z));
    return 'Seed target confirmed at ' + [target.x, target.y, target.z].join(' ') + '.';
}
