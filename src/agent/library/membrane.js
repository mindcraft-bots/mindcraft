// The boundary between generated code and the rest of the process. Everything generated code is given goes
// through it: the bot, the skills, and the packages it can use.
//
// The SES compartment (lockdown.js) keeps generated code away from process, fs and the network. That is not
// enough on its own, because the objects it is handed are the host's own. Given a real host object, generated code
// can put a function of its own where the host will call it, on the object or on a prototype it shares with
// everything else of its class, and the host then calls that function with the real bot, or a socket, as `this`.
//
// So nothing crosses bare, in either direction:
//   - a host object reaches generated code as a proxy. What is read through it is wrapped the same way, so there
//     is no path from it to a bare host object.
//   - an object or function of generated code reaches the host as a proxy too. When the host calls such a
//     function, `this` and the arguments it gets are wrapped first. So a function planted on a host object gets
//     the wrapped bot, never the real one.
//   - going back the way it came, a proxy is taken off again: the host always works with its own real objects.
//
// On top of that:
//   - `blocked` names properties of one object, the bot, that can not be read or written at all.
//   - the prototype of a class can be read but not changed, since every object of the class shares it.
//   - objects marked readOnly, and what is read from them, can not be changed. That is a guard against a model
//     "fixing" shared game data, not a security boundary: copies handed out by host functions are not covered.
//
// What passes bare: primitives, the language's own frozen prototypes (Object.prototype and the like, hardened by
// lockdown), and from generated code to the host the built-in value types that only work as themselves (Date,
// RegExp, Map, Set, typed arrays, errors).

const isObject = (value) => (typeof value === 'object' && value !== null) || typeof value === 'function';

const VALUE_TYPES = [Date, RegExp, Map, Set, WeakMap, WeakSet, ArrayBuffer, DataView, Error, Object.getPrototypeOf(Uint8Array)];

/** True for the prototype object of a class or constructor function. */
function isClassPrototype(object) {
    const descriptor = Reflect.getOwnPropertyDescriptor(object, 'constructor');
    if (!descriptor || typeof descriptor.value !== 'function') return false;
    try { return descriptor.value.prototype === object; } catch (err) { return false; }
}

/**
 * @param {object} [options]
 * @param {object} [options.guarded] - the object `blocked` applies to: the bot.
 * @param {Iterable<string>} [options.blocked] - properties of it that generated code can not use.
 * @param {string} [options.name] - what to call it in errors.
 * @returns {{ wrap: Function, unwrap: Function, readOnly: Function }}
 *   wrap(value) is what generated code gets for a host value, unwrap(value) what the host gets for a value from
 *   generated code, readOnly(object) marks a host object as not to be changed and returns it.
 */
export function makeMembrane({ guarded = null, blocked = [], name = 'bot' } = {}) {
    blocked = new Set(blocked);
    const sealed = new WeakSet();
    // for each direction: real object -> its proxy, and proxy -> the real object
    const outside = { proxies: new WeakMap(), reals: new WeakMap() }; // host objects, as generated code sees them
    const inside = { proxies: new WeakMap(), reals: new WeakMap() }; // generated code's objects, as the host sees them

    const check = (real, prop, writing) => {
        if (real === guarded && blocked.has(prop))
            throw new Error(`${name}.${String(prop)} is not available in generated code.`);
        if (writing && (sealed.has(real) || isClassPrototype(real)))
            throw new TypeError(`Can not change ${String(prop)}: this object is shared and is read-only in generated code.`);
    };

    /** The proxy that stands for `real` on the other side. `to` wraps what leaves through it, `from` what enters. */
    const proxyFor = (real, side, to, from, is_host) => {
        let proxy = side.proxies.get(real);
        if (proxy) return proxy;
        // a stand-in target, so the proxy invariants never pin the real object's properties. A bound function
        // can be called and constructed and has no fixed properties of its own
        const target = typeof real === 'function' ? function () {}.bind() : Array.isArray(real) ? [] : {};
        const guard = is_host ? check : () => {};
        proxy = new Proxy(target, {
            get(_target, prop) {
                guard(real, prop, false);
                const value = Reflect.get(real, prop);
                if (is_host && sealed.has(real) && isObject(value)) sealed.add(value);
                return to(value);
            },
            set(_target, prop, value) {
                guard(real, prop, true);
                Reflect.set(real, prop, from(value));
                return true;
            },
            has(_target, prop) {
                if (is_host && real === guarded && blocked.has(prop)) return false;
                return Reflect.has(real, prop);
            },
            deleteProperty(_target, prop) {
                guard(real, prop, true);
                return Reflect.deleteProperty(real, prop);
            },
            defineProperty(_target, prop, descriptor) {
                guard(real, prop, true);
                const copy = { ...descriptor };
                for (const key of ['value', 'get', 'set']) if (key in copy) copy[key] = from(copy[key]);
                return Reflect.defineProperty(real, prop, copy);
            },
            ownKeys(target) {
                const keys = Reflect.ownKeys(real).filter(key => !(is_host && real === guarded && blocked.has(key)));
                for (const key of Reflect.ownKeys(target)) if (!keys.includes(key)) keys.push(key); // an array's length
                return keys;
            },
            getOwnPropertyDescriptor(target, prop) {
                if (is_host && real === guarded && blocked.has(prop)) return undefined;
                const descriptor = Reflect.getOwnPropertyDescriptor(real, prop);
                const fixed = Reflect.getOwnPropertyDescriptor(target, prop);
                if (!descriptor) return fixed;
                for (const key of ['value', 'get', 'set']) if (key in descriptor) descriptor[key] = to(descriptor[key]);
                // proxy invariants: only what the stand-in has as fixed (an array's length) may be reported so
                descriptor.configurable = fixed?.configurable ?? true;
                if (fixed && !fixed.configurable && 'writable' in descriptor) descriptor.writable = fixed.writable;
                return descriptor;
            },
            getPrototypeOf() {
                const proto = Reflect.getPrototypeOf(real);
                // the language's own prototypes are frozen and shared by both sides
                return proto === null || Object.isFrozen(proto) ? proto : to(proto);
            },
            setPrototypeOf() { return false; },
            // freezing a proxy would freeze nothing real, and must not be reported as done
            preventExtensions() { return false; },
            apply(_target, self, args) {
                let result;
                try { result = Reflect.apply(real, from(self), args.map(from)); }
                catch (err) { throw to(err); }
                return to(result);
            },
            construct(_target, args, new_target) {
                let result;
                try { result = Reflect.construct(real, args.map(from), new_target === proxy ? real : from(new_target)); }
                catch (err) { throw to(err); }
                return to(result);
            },
        });
        side.proxies.set(real, proxy);
        side.reals.set(proxy, real);
        return proxy;
    };

    /** A host value, for generated code. */
    function wrap(value) {
        if (!isObject(value)) return value;
        if (inside.reals.has(value)) return inside.reals.get(value); // generated code's own, coming home
        if (outside.reals.has(value)) return value; // already wrapped
        return proxyFor(value, outside, wrap, unwrap, true);
    }

    /** A value from generated code, for the host. */
    function unwrap(value) {
        if (!isObject(value)) return value;
        if (outside.reals.has(value)) return outside.reals.get(value); // the host's own, coming home
        if (inside.reals.has(value)) return value;
        if (value instanceof Promise) return value.then(unwrap, (err) => { throw unwrap(err); });
        if (VALUE_TYPES.some(type => value instanceof type)) return value;
        return proxyFor(value, inside, unwrap, wrap, false);
    }

    function readOnly(object) {
        if (isObject(object)) sealed.add(object);
        return object;
    }

    return { wrap, unwrap, readOnly };
}
