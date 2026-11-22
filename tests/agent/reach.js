// Finds which objects can be reached from a starting object the way code holding it could: through properties
// (getters are called), prototypes, and the contents of Maps and Sets. It can't find values that only come back
// from calling a function, like a method that returns `this`; those need their own tests.

const TYPED_ARRAY = Object.getPrototypeOf(Uint8Array);

/** The built-in objects, like Object.prototype and Array, which every object reaches and which are never a leak. */
function builtins() {
    const found = new Set();
    for (const name of Object.getOwnPropertyNames(globalThis)) {
        const value = globalThis[name];
        if (typeof value !== 'function' && (typeof value !== 'object' || value === null)) continue;
        if (value === globalThis) continue;
        found.add(value);
        if (typeof value === 'function' && value.prototype) found.add(value.prototype);
    }
    found.add(Function.prototype);
    for (const fn of [async function () {}, function* () {}, async function* () {}]) {
        found.add(Object.getPrototypeOf(fn));
        if (fn.prototype) found.add(Object.getPrototypeOf(fn.prototype));
    }
    found.add(TYPED_ARRAY);
    found.add(TYPED_ARRAY.prototype);
    return found;
}

/** Writes a property key as it would appear in code. */
function step(key) {
    if (typeof key === 'symbol') return `[${String(key)}]`;
    return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

/**
 * Walks everything reachable from root, breadth first, so the paths found are the shortest.
 * @param {object} root - where to start, like the bot given to generated code.
 * @param {Map<object, string>} targets - objects that must not be reachable, with a name for each.
 * @param {object} options - rootName for the paths, maxDepth, maxNodes, maxPaths (per target), and skip: objects not to enter.
 * @returns {{found: {target: string, path: string}[], visited: number, truncated: boolean}}
 */
export function findReachable(root, targets, options = {}) {
    const { rootName = 'bot', maxDepth = 8, maxNodes = 500000, maxPaths = 5, skip = [] } = options;
    const skipped = builtins();
    for (const s of skip) skipped.add(s);
    const seen = new Set([root]);
    const is_proto = new WeakSet();
    const found = [];
    const per_target = new Map();
    let queue = [{ value: root, path: rootName }];
    let truncated = false;

    const visit = (value, path, next) => {
        if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return;
        const target = targets.get(value);
        if (target) {
            const count = per_target.get(target) ?? 0;
            if (count < maxPaths) found.push({ target, path });
            per_target.set(target, count + 1);
            return; // past a target everything is reachable anyway
        }
        if (seen.has(value) || skipped.has(value)) return;
        seen.add(value);
        next.push({ value, path });
    };

    for (let depth = 0; depth < maxDepth && queue.length > 0; depth++) {
        const next = [];
        for (const { value, path } of queue) {
            if (seen.size > maxNodes) { truncated = true; break; }
            let keys = [];
            try { keys = Reflect.ownKeys(value); } catch { /* a proxy can refuse */ }
            const skip_indices = ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
            for (const key of keys) {
                if (skip_indices && typeof key === 'string' && /^\d+$/.test(key)) continue;
                let child;
                try {
                    // a prototype's getters only make sense with an instance as `this`, which the chain walk below does
                    if (is_proto.has(value) && Reflect.getOwnPropertyDescriptor(value, key)?.get) continue;
                    child = Reflect.get(value, key);
                } catch { continue; }
                visit(child, path + step(key), next);
                // a proxy can answer differently when asked for the property's descriptor
                let descriptor;
                try { descriptor = Reflect.getOwnPropertyDescriptor(value, key); } catch { continue; }
                if (descriptor && 'value' in descriptor && descriptor.value !== child)
                    visit(descriptor.value, `Object.getOwnPropertyDescriptor(${path}, ${JSON.stringify(String(key))}).value`, next);
            }
            // the prototype chain: what it inherits reads as value.key, and getters run with value as `this`,
            // so each object's own getters are tried even when its class's prototype was already walked
            let proto = null;
            try { proto = Reflect.getPrototypeOf(value); } catch { /* ignore */ }
            let proto_path = `Object.getPrototypeOf(${path})`;
            while (proto && !skipped.has(proto)) {
                let proto_keys = [];
                try { proto_keys = Reflect.ownKeys(proto); } catch { /* ignore */ }
                for (const key of proto_keys) {
                    if (key === 'constructor' || Object.prototype.hasOwnProperty.call(value, key)) continue;
                    let descriptor;
                    try { descriptor = Reflect.getOwnPropertyDescriptor(proto, key); } catch { continue; }
                    if (!descriptor?.get) continue;
                    let child;
                    try { child = Reflect.get(proto, key, value); } catch { continue; }
                    visit(child, path + step(key), next);
                }
                is_proto.add(proto);
                visit(proto, proto_path, next); // its methods and other values, once
                try { proto = Reflect.getPrototypeOf(proto); } catch { proto = null; }
                proto_path = `Object.getPrototypeOf(${proto_path})`;
            }
            try {
                if (value instanceof Map) {
                    let i = 0;
                    for (const [k, v] of value) {
                        visit(k, `[...${path}.keys()][${i}]`, next);
                        visit(v, `[...${path}.values()][${i}]`, next);
                        i++;
                    }
                }
                else if (value instanceof Set) {
                    let i = 0;
                    for (const v of value) visit(v, `[...${path}][${i++}]`, next);
                }
            } catch { /* ignore */ }
        }
        if (truncated) break;
        queue = next;
    }
    return { found, visited: seen.size, truncated };
}
