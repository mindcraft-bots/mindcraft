import pf from 'mineflayer-pathfinder';
import { walk, waitUntil } from './navigation.js';

export function itemSelector(text, registry) {
    const m = /^(?:minecraft:)?([a-z0-9_]+)(?:\[(?:minecraft:)?([a-z0-9_]+)=(\d{1,3})\])?$/.exec(text.toLowerCase());
    if (!m || !Object.hasOwn(registry.itemsByName, m[1])) throw new Error('Use a valid item ID, e.g. minecraft:bread or enchanted_book[mending=1].');
    if (m[2] && !Object.hasOwn(registry.enchantmentsByName, m[2])) throw new Error('Unknown enchantment.');
    return item => {
        if (item?.name !== m[1]) return false;
        if (!m[2]) return true;
        const tag = item.componentMap?.get('stored_enchantments') ?? item.componentMap?.get('enchantments');
        const entries = tag?.data?.enchantments ?? item.enchants ?? [];
        return Array.isArray(entries) && entries.some(e =>
            (e.name ?? registry.enchantments[e.id]?.name) === m[2] && (e.level ?? e.lvl) === Number(m[3]));
    };
}

// Mineflayer registers its trade_list listener before a window exists. A
// jobless villager never opens one, so its rejected promise would otherwise
// be awaited again on the next merchant's packet.
export async function openMerchant(bot, entity) {
    const client = bot._client;
    const event = bot.supportFeature('useMCTrList') ? 'MC|TrList'
        : bot.supportFeature('usetraderlist') ? 'minecraft:trader_list' : 'trade_list';
    const previous = new Set(client.listeners(event));
    const opening = bot.openVillager(entity);
    const added = client.listeners(event).filter(fn => !previous.has(fn));
    try {
        return await opening;
    } catch (error) {
        for (const fn of added) client.off(event, fn);
        if (['minecraft:merchant', 'minecraft:villager'].includes(bot.currentWindow?.type)) bot.currentWindow.close();
        throw error;
    }
}

function available(villager, matches, pay, limit) {
    return villager.trades.map((t, index) => ({ t, index, price: t.realPrice ?? t.inputItem1.count }))
        .filter(({ t, price }) => !t.tradeDisabled && t.nbTradeUses < t.maximumNbTradeUses &&
            matches(t.outputItem) && t.inputItem1.name === pay && price <= limit &&
            (!t.hasItem2 || (t.inputItem2.name === 'book' && t.inputItem2.count === 1 && t.outputItem.name === 'enchanted_book')) &&
            villager.count(t.inputItem1.type, t.inputItem1.metadata) >= price &&
            (!t.hasItem2 || villager.count(t.inputItem2.type, t.inputItem2.metadata) >= t.inputItem2.count))
        .sort((a, b) => a.price - b.price)[0];
}

const countOutput = (window, matches) => window.slots.slice(window.inventoryStart, window.inventoryEnd)
    .reduce((sum, item) => sum + (item && matches(item) ? item.count : 0), 0);

export async function trade({ bot }, item, amount, pay, limit, continuous) {
    const matches = itemSelector(item, bot.registry);
    pay = pay.replace(/^minecraft:/, '');
    if (!Object.hasOwn(bot.registry.itemsByName, pay)) return 'Unknown payment item.';
    const visited = new Set();
    let completed = 0, received = 0, spent = 0, books = 0;
    let reason = '';
    while (completed < amount && !bot.interrupt_code && visited.size < 32) {
        const distance = e => bot.entity.position.distanceTo(e.position);
        const entity = Object.values(bot.entities).filter(e => e.name === 'villager' && e.isValid &&
            !visited.has(e.id) && distance(e) <= 48 && !e.isBaby)
            .sort((a, b) => distance(a) - distance(b))[0];
        if (!entity) break;
        visited.add(entity.id);
        if (distance(entity) > 2.8) await walk(bot, new pf.goals.GoalFollow(entity, 2));
        if (!entity.isValid || distance(entity) > 3 || bot.interrupt_code) continue;
        let window;
        let trading = false;
        try {
            const target = entity.position.offset(0, 1.3, 0);
            const eye = bot.entity.position.offset(0, 1.62, 0);
            const ray = target.minus(eye);
            if (bot.world.raycast(eye, ray.normalize(), ray.norm())) continue;
            await bot.lookAt(target);
            if (bot.interrupt_code) break;
            window = await openMerchant(bot, entity);
            while (completed < amount && !bot.interrupt_code && bot.currentWindow === window) {
                const offer = available(window, matches, pay, limit);
                if (!offer) break;
                if (!window.emptySlotCount()) { reason = 'Inventory full.'; break; }
                const before = countOutput(window, matches);
                trading = true;
                await bot.trade(window, offer.index, 1);
                if (!await waitUntil(() => countOutput(window, matches) >= before + offer.t.outputItem.count, 1800, bot)) {
                    reason = 'Output unconfirmed. Check inventory before retrying.';
                    break;
                }
                completed++;
                received += offer.t.outputItem.count;
                spent += offer.price;
                if (offer.t.hasItem2) books += offer.t.inputItem2.count;
                trading = false;
            }
        } catch {
            if (trading) reason = 'Trade interrupted. Check inventory before retrying.';
        } finally {
            if (window && bot.currentWindow === window) window.close();
        }
        if (reason || (!continuous && completed)) break;
    }
    return completed + '/' + amount + ' trades, received ' + received + ' ' + item + ', spent ' + spent + ' ' +
        pay + (books ? ' and ' + books + ' books' : '') + ' across ' + visited.size + ' villagers. ' +
        (reason || (completed < amount ? 'No more eligible offers in reach.' : ''));
}
