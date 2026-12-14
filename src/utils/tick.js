// The one loop on the physics tick.
//
// Anything that has to act on every tick registers with onTick() and is run from here. Nothing else should put its
// own listener on 'physicsTick': the order of those listeners decides who has the last word on the controls and
// the speed in a tick, and it is only kept in one place if there is one place.
//
// A tick has two phases, because the pathfinder is a listener on the same event:
//   early  runs before the pathfinder and the other plugins. What it does to the controls, the pathfinder may undo
//          in the same tick while it is walking a path.
//   late   runs after them, and so has the last word. The default.
// Within a phase the handlers run in the order they registered.
//
// KEEP IT CHEAP. This runs 20 times a second for every bot, in the same thread as its physics. A handler should
// return at once when it has nothing to do, look only at the bot and the few blocks around it, wait for nothing,
// and allocate as little as it can. Work that can wait 300 ms belongs in a mode's update, not here.

const PHASES = ['early', 'late'];

/**
 * Starts one phase of the loop, as a listener at this point in the order. Called twice by initBot, around the
 * loading of the plugins, and by nothing else.
 * @param {MinecraftBot} bot
 * @param {'early' | 'late'} phase
 */
export function startTickPhase(bot, phase) {
    if (!PHASES.includes(phase)) throw new Error(`No tick phase "${phase}".`);
    bot.tick_handlers ??= { early: [], late: [] };
    const handlers = bot.tick_handlers[phase];
    bot.on('physicsTick', () => {
        for (let i = 0; i < handlers.length; i++) {
            const handler = handlers[i];
            try {
                handler.fn();
            } catch (err) {
                // a handler that throws is told about once, and the others still run
                if (!handler.quiet && !handler.warned) {
                    handler.warned = true;
                    console.warn(`Tick handler "${handler.name}" threw:`, err);
                }
            }
        }
    });
}

/**
 * Runs a function on every physics tick. See the note on cost at the top of this file.
 * @param {MinecraftBot} bot - from initBot.
 * @param {string} name - what it is, for the warning if it throws.
 * @param {() => void} fn - not async: the loop does not wait.
 * @param {{phase?: 'early' | 'late', quiet?: boolean}} options - quiet for a handler that is expected to throw now
 *   and then (a chunk not loaded yet) and should say nothing.
 * @returns {() => void} call it to stop.
 */
export function onTick(bot, name, fn, { phase = 'late', quiet = false } = {}) {
    const handlers = bot.tick_handlers?.[phase];
    if (!handlers) throw new Error(`No tick phase "${phase}" on this bot: it has to come from initBot.`);
    const handler = { name, fn, quiet, warned: false };
    handlers.push(handler);
    return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
    };
}
