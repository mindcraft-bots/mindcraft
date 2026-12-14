// Which mobs the bot hunts, and which it fights: a hostile one always, a neutral one only once it has turned on
// the bot. That takes remembering what each has done, which is kept here for the life of the process (one bot).

export function isHuntable(mob) {
    if (!mob || !mob.name) return false;
    const animals = ['chicken', 'cow', 'llama', 'mooshroom', 'pig', 'rabbit', 'sheep'];
    return animals.includes(mob.name.toLowerCase()) && !mob.metadata[16]; // metadata 16 is not baby
}

// ---- neutral mobs ----
// A neutral mob is no enemy until it turns on the bot: a zombified piglin that is struck brings its whole group,
// an enderman attacks when looked at, a piglin attacks a bot with no gold on. Striking one that is calm is how
// most bots died in the nether. What the server tells the client, tried on a server:
//   - who hurt the bot ("entityHurt" with its source): exact, and the surest sign
//   - the "aggressive" bit of a mob's flags (metadata 15, bit 4): on while it runs at its target, but off again
//     between its swings, so it is remembered for a while when seen
//   - an enderman's "creepy" field (metadata 17): on for as long as it is angry
// Never sent: whom a mob is after. An angry one near the bot is taken to be after the bot.
const NEUTRAL = new Set(['zombified_piglin', 'enderman', 'piglin', 'wolf', 'bee', 'polar_bear', 'llama', 'trader_llama', 'panda', 'dolphin', 'goat']);
const angry_until = new Map(); // entity id -> the time until which it counts as angry
let wearing_gold = false; // piglins leave a bot with gold on alone

/** Marks a mob as after the bot for a while: it hurt the bot, was seen charging, or the bot struck it. */
export function noteAggro(entity, ms = 45000) {
    if (entity?.id === undefined) return;
    angry_until.set(entity.id, Math.max(angry_until.get(entity.id) ?? 0, Date.now() + ms));
}

function isAngry(mob) {
    if ((angry_until.get(mob.id) ?? 0) > Date.now()) return true;
    if ((Number(mob.metadata?.[15] ?? 0) & 4) !== 0) return true;
    return mob.name === 'enderman' && mob.metadata?.[17] === true;
}

/** True for a mob that only fights when provoked. A piglin is one for a bot that wears gold. */
export function isNeutral(mob) {
    if (!mob || !NEUTRAL.has(mob.name)) return false;
    return mob.name !== 'piglin' || wearing_gold;
}

/** Keeps track of which mobs have turned on the bot. Called once, right after initBot. */
export function watchAggro(bot) {
    bot.on('entityHurt', (entity, source) => {
        if (entity === bot.entity && source && source !== bot.entity && source.type !== 'player') noteAggro(source);
    });
    bot.on('entityUpdate', (entity) => {
        if (NEUTRAL.has(entity?.name) && (Number(entity.metadata?.[15] ?? 0) & 4) !== 0) noteAggro(entity, 15000);
    });
    bot.on('entityGone', (entity) => angry_until.delete(entity?.id));
    const gold = setInterval(() => {
        const slots = bot.inventory?.slots;
        wearing_gold = !!slots && [5, 6, 7, 8].some(slot => slots[slot]?.name?.startsWith('golden_'));
    }, 2000);
    bot.once('end', () => clearInterval(gold));
}

/**
 * (y1b) True for a mob that can do the bot no harm whatever is done to it: the animals that run when hit, and the
 * like. Not the neutral ones (a wolf, a bee, a llama), and not what was marked as an enemy only because the bot
 * was told to attack it.
 */
const HARMLESS_TYPES = new Set(['animal', 'passive', 'water_creature', 'ambient']);
const HARMFUL_ANIMALS = new Set(['hoglin', 'pufferfish']);
export function isHarmless(mob) {
    if (!mob || !mob.name || mob.type === 'player') return false;
    if (NEUTRAL.has(mob.name) || HARMFUL_ANIMALS.has(mob.name)) return false;
    return HARMLESS_TYPES.has(mob.type);
}

/** A baby piglin: it plays, takes gold and never fights (metadata 17, read off a server). */
export function isBabyPiglin(mob) {
    return mob?.name === 'piglin' && mob.metadata?.[17] === true;
}

export function isHostile(mob) {
    if (!mob || !mob.name) return false;
    if (isBabyPiglin(mob)) return false; // it does no harm, whatever was done to it
    // whatever has hurt the bot is an enemy, a wolf or a llama too. not a golem: that fight is not won
    const provoked = (angry_until.get(mob.id) ?? 0) > Date.now();
    if (provoked && mob.type !== 'player' && mob.name !== 'iron_golem') return true;
    if (!((mob.type === 'mob' || mob.type === 'hostile') && mob.name !== 'iron_golem' && mob.name !== 'snow_golem')) return false;
    // a neutral mob is one only once it has turned on the bot
    if (isNeutral(mob)) return isAngry(mob);
    return true;
}
