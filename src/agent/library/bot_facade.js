// A pass-through wrapper around the mineflayer bot, given to generated code instead of the
// real bot object. The real bot is reachable from the wrapper nowhere: property access all
// flows through the trap, and the wrapper's own prototype is a plain, inert object.
//
// This is deliberately a DENY list, not a whitelist. newAction exists to do things we did
// not think of, so nearly everything forwards to the real bot unchanged, and only properties
// with no benign use for generated code are blocked:
//
//   _client, socket, session, options - the raw protocol client: arbitrary packets,
//       the connection socket, and the account's session/access token
//   loadPlugin, loadPlugins            - loading host code as a "plugin"
//   end, quit, connect                 - connection control
//   emit, _events, _eventsCount        - faking lifecycle events like 'kicked' or 'idle'
//       confuses the agent; listening with on/once still works
//
// The real bot also hides in a few other places, which are covered here:
//   - plugins keep it, like bot.collectBlock.bot and bot.pathfinder.movements.bot. Plugin objects
//     are wrapped too, and anything read through them is, so the bot comes back as the facade.
//   - methods that return `this`, like bot.on(), return the facade.
//   - listeners added through the facade are called with the facade as `this`.
// tests/agent/facade.tests.js walks everything reachable from the facade on a real bot to check
// this, so run it after adding a plugin.
//
// Process-level confinement (reaching process, fs, network) is the SES lockdown's job,
// see lockdown.js. This only trims the bot's own authority.

const BLOCKED = new Set([
    '_client', 'socket', 'session', 'options',
    'loadPlugin', 'loadPlugins',
    'end', 'quit', 'connect',
    'emit', '_events', '_eventsCount',
]);

// bot properties that are plugins, which keep the real bot somewhere inside them
const PLUGINS = new Set(['pathfinder', 'pvp', 'collectBlock', 'tool', 'armorManager', 'autoEat']);

const ADD_LISTENER = new Set(['on', 'once', 'addListener', 'prependListener', 'prependOnceListener']);
const REMOVE_LISTENER = new Set(['removeListener', 'off']);

const blockedError = (prop) =>
    new Error(`bot.${String(prop)} is not available in generated code.`);

const isObject = (value) => typeof value === 'object' && value !== null;

/**
 * Wraps the real bot so generated code can use everything except the blocked properties.
 * Methods come back bound to the real bot and are cached, so the same function is returned
 * on every access (so removeListener(bot.on(...)) and identity checks keep working).
 * @param {import('mineflayer').Bot} bot the real mineflayer bot.
 * @returns {object} the facade to pass to generated code as its `bot`.
 */
export function makeBotFacade(bot) {
    const wrappers = new WeakMap(); // plugin object -> its wrapper
    const unwrapped = new WeakMap(); // wrapper -> the plugin object
    const methods = new WeakMap(); // object -> (function -> the function called on that object)
    const listeners = new WeakMap(); // listener from generated code -> the one given to the bot
    let facade;

    // values going into the host get their real objects back, so mineflayer never sees a wrapper
    const unwrap = (value) => unwrapped.get(value) ?? value;

    /** What generated code gets for a value read from holder. */
    const outgoing = (value, holder, in_plugin, prop) => {
        if (value === bot) return facade;
        if (typeof value === 'function') return method(value, holder, in_plugin);
        if (!isObject(value) || value instanceof Promise) return value;
        if (in_plugin || (holder === bot && PLUGINS.has(prop)) || value.bot === bot) return wrap(value);
        return value;
    };

    /** A function that runs fn on holder, and keeps the real bot and plugin objects out of what it returns. */
    const method = (fn, holder, in_plugin) => {
        let cache = methods.get(holder);
        if (!cache) methods.set(holder, cache = new WeakMap());
        let called = cache.get(fn);
        if (called) return called;
        const on_bot = holder === bot;
        called = function (...args) {
            args = args.map(unwrap);
            if (on_bot && typeof args[1] === 'function') {
                const name = bot_method_names.get(fn);
                if (ADD_LISTENER.has(name)) args[1] = listenerFor(args[1]);
                else if (REMOVE_LISTENER.has(name)) args[1] = listeners.get(args[1]) ?? args[1];
            }
            const result = new.target ? Reflect.construct(fn, args) : Reflect.apply(fn, holder, args);
            if (result === bot) return facade;
            if (result === holder || (in_plugin && isObject(result) && !(result instanceof Promise))) return wrap(result);
            return result;
        };
        cache.set(fn, called);
        return called;
    };

    // the bot's emitter methods, found by the function, since a function's own name can differ from the one it is read as
    const bot_method_names = new WeakMap();
    for (const name of [...ADD_LISTENER, ...REMOVE_LISTENER]) {
        if (typeof bot[name] === 'function' && !bot_method_names.has(bot[name])) bot_method_names.set(bot[name], name);
    }

    /** The listener given to the bot for one from generated code: the same function, but with the facade as `this`. */
    const listenerFor = (listener) => {
        let wrapped = listeners.get(listener);
        if (!wrapped) {
            wrapped = function (...args) { return listener.apply(facade, args); };
            listeners.set(listener, wrapped);
        }
        return wrapped;
    };

    /** The traps for a wrapper of real. Its proxy target is an empty stand-in, so the proxy invariants never pin real's properties. */
    const handler = (real, in_plugin) => ({
        get(_target, prop) {
            if (real === bot && BLOCKED.has(prop)) throw blockedError(prop);
            return outgoing(Reflect.get(real, prop), real, in_plugin, prop);
        },
        set(_target, prop, value) {
            if (real === bot && BLOCKED.has(prop)) throw blockedError(prop);
            return Reflect.set(real, prop, unwrap(value));
        },
        has(_target, prop) {
            if (real === bot && BLOCKED.has(prop)) return false;
            return Reflect.has(real, prop);
        },
        deleteProperty(_target, prop) {
            if (real === bot && BLOCKED.has(prop)) throw blockedError(prop);
            return Reflect.deleteProperty(real, prop);
        },
        defineProperty(_target, prop, descriptor) {
            if (real === bot && BLOCKED.has(prop)) throw blockedError(prop);
            if ('value' in descriptor) descriptor = { ...descriptor, value: unwrap(descriptor.value) };
            return Reflect.defineProperty(real, prop, descriptor);
        },
        ownKeys(target) {
            const keys = Reflect.ownKeys(real).filter((key) => !(real === bot && BLOCKED.has(key)));
            for (const key of Reflect.ownKeys(target)) if (!keys.includes(key)) keys.push(key); // an array stand-in's length
            return keys;
        },
        getOwnPropertyDescriptor(target, prop) {
            if (real === bot && BLOCKED.has(prop)) return undefined;
            const descriptor = Reflect.getOwnPropertyDescriptor(real, prop);
            if (!descriptor) return undefined;
            if ('value' in descriptor) descriptor.value = outgoing(descriptor.value, real, in_plugin, prop);
            // proxy invariant: only a property the stand-in has as non-configurable (an array's length) may be reported so
            descriptor.configurable = Reflect.getOwnPropertyDescriptor(target, prop)?.configurable ?? true;
            return descriptor;
        },
        getPrototypeOf() {
            // plugin objects keep their class, so instanceof works. The bot's prototype is not needed.
            return in_plugin ? Reflect.getPrototypeOf(real) : Object.prototype;
        },
        setPrototypeOf() { return false; },
        // freezing a wrapper would freeze the real object's properties and break the agent, like harden
        preventExtensions() { return false; },
    });

    const wrap = (real) => {
        let wrapper = wrappers.get(real);
        if (!wrapper) {
            wrapper = new Proxy(Array.isArray(real) ? [] : {}, handler(real, true));
            wrappers.set(real, wrapper);
            unwrapped.set(wrapper, real);
        }
        return wrapper;
    };

    facade = new Proxy({}, handler(bot, false));
    return facade;
}
