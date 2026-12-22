const EXACT_JAVA_RELEASE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?(?![\s\S])/;
const ACTIVE_REGISTRY_ADAPTERS = new WeakSet();

/** Accept canonical numeric Java release numbers, not aliases, snapshots, or protocol versions. */
export function requireExactJavaRelease(version) {
    if (typeof version !== 'string' || !EXACT_JAVA_RELEASE.test(version)) {
        throw new TypeError(`exact Java release required; received ${String(version)}`);
    }
    return version;
}

/** Adapt the connected bot's own release and registry without loading or substituting another registry. */
export function createActiveRegistryAdapter(bot) {
    if (!bot || typeof bot !== 'object') throw new TypeError('active bot required');
    const release = requireExactJavaRelease(bot.version);
    const registry = bot.registry;
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        throw new TypeError('active bot registry required');
    }

    const adapter = Object.freeze({
        release,
        registry,
        getBlockByName(name) {
            if (typeof name !== 'string' || !name) return undefined;
            const blocksByName = registry.blocksByName;
            return blocksByName && Object.hasOwn(blocksByName, name) ? blocksByName[name] : undefined;
        },
        getBlockByStateId(stateId) {
            if (!Number.isSafeInteger(stateId) || stateId < 0) return undefined;
            const blocksByStateId = registry.blocksByStateId;
            return blocksByStateId && Object.hasOwn(blocksByStateId, stateId)
                ? blocksByStateId[stateId]
                : undefined;
        },
    });
    ACTIVE_REGISTRY_ADAPTERS.add(adapter);
    return adapter;
}

/** True only for adapters created from an active bot's exact registry object. */
export function isActiveRegistryAdapter(adapter) {
    return ACTIVE_REGISTRY_ADAPTERS.has(adapter);
}

const SCHEMATIC_AIR = new Set(['air', 'cave_air', 'void_air']);

function sameProperties(left, right) {
    const leftKeys = Object.keys(left ?? {}).sort();
    const rightKeys = Object.keys(right ?? {}).sort();
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) =>
        key === rightKeys[index] && String(left[key]) === String(right[key]));
}

function describeState(cell) {
    const properties = Object.entries(cell.properties ?? {}).sort(([left], [right]) => left.localeCompare(right));
    return `${cell.name}${properties.length ? `[${properties.map(([key, value]) => `${key}=${value}`).join(',')}]` : ''}`;
}

function resolveCellMaterial(cell, adapter) {
    if (!cell || typeof cell.name !== 'string' || SCHEMATIC_AIR.has(cell.name)) return { air: true };
    const unresolved = (reason) => ({ unresolved: { state: describeState(cell), reason } });
    const definition = adapter.getBlockByName(cell.name);
    const states = definition?.schematicStates;
    const canonical = Array.isArray(states) ? states.find((candidate) => candidate?.stateId === cell.stateId &&
        sameProperties(candidate.properties, cell.properties)) : undefined;
    if (!definition || definition.name !== cell.name || !canonical || adapter.getBlockByStateId(cell.stateId) !== definition) {
        return unresolved('active canonical block state is unavailable');
    }
    if (states.length !== 1 || Object.keys(canonical.properties ?? {}).length !== 0) {
        return unresolved('variant or multipart consumption is not proven by the active registry');
    }
    if (!Array.isArray(definition.drops) || definition.drops.length !== 1) {
        return unresolved('a single gatherable item drop is not proven by the active registry');
    }
    const itemId = definition.drops[0];
    const item = Number.isSafeInteger(itemId) ? adapter.registry.items?.[itemId] : undefined;
    if (!item || item.id !== itemId || typeof item.name !== 'string' || adapter.registry.itemsByName?.[item.name] !== item ||
        item.name !== cell.name) {
        return unresolved('drop identity does not prove the exact placement inventory item');
    }
    return { itemId };
}

function parseSummaryState(rawState, adapter) {
    if (typeof rawState !== 'string') return null;
    const match = /^minecraft:([a-z0-9_./-]+)(?:\[([a-z0-9_]+=[a-z0-9_]+(?:,[a-z0-9_]+=[a-z0-9_]+)*)\])?$/.exec(rawState);
    if (!match) return null;
    const properties = Object.create(null);
    if (match[2]) {
        for (const pair of match[2].split(',')) {
            const [key, value] = pair.split('=');
            if (Object.hasOwn(properties, key)) return null;
            properties[key] = value;
        }
    }
    const name = match[1];
    const definition = adapter.getBlockByName(name);
    const canonical = definition?.schematicStates?.find((candidate) => sameProperties(candidate?.properties, properties));
    if (!canonical) return null;
    return { name, stateId: canonical.stateId, properties };
}

function aggregateRequirements(requirements, adapter, inventoryItems) {
    const registry = adapter.registry;
    const availableById = new Map();
    for (const stack of inventoryItems ?? []) {
        const id = stack?.type;
        const item = Number.isSafeInteger(id) && id >= 0 ? registry.items?.[id] : undefined;
        if (!item || item.id !== id || typeof item.name !== 'string' || registry.itemsByName?.[item.name] !== item ||
            !Number.isSafeInteger(stack.count) || stack.count < 0) continue;
        availableById.set(id, (availableById.get(id) ?? 0) + stack.count);
    }

    const requiredById = new Map();
    const unresolvedByState = new Map();
    for (const { cell, count } of requirements) {
        const resolved = resolveCellMaterial(cell, adapter);
        if (resolved.air) continue;
        if (resolved.unresolved) {
            unresolvedByState.set(resolved.unresolved.state, resolved.unresolved);
            continue;
        }
        requiredById.set(resolved.itemId, (requiredById.get(resolved.itemId) ?? 0) + count);
    }

    const items = [...requiredById.entries()].sort(([left], [right]) => left - right).map(([itemId, required]) => {
        const available = inventoryItems === null ? null : (availableById.get(itemId) ?? 0);
        return { itemId, itemName: registry.items[itemId].name, required, available,
            shortfall: available === null ? null : Math.max(0, required - available) };
    });
    return { items, unresolved: [...unresolvedByState.values()].sort((left, right) => left.state.localeCompare(right.state)) };
}

/**
 * Preview simple, registry-proven survival item requirements without modifying
 * the schematic, inventory, or world. Variant and multipart consumption is
 * unresolved unless the active registry proves the one-state/one-drop case.
 */
export function previewSchematicMaterials(schematic, adapter, inventoryItems) {
    if (!isActiveRegistryAdapter(adapter)) throw new TypeError('active registry adapter required');
    if (!schematic || !Array.isArray(schematic.cells)) throw new TypeError('schematic cells required');
    if (inventoryItems !== null && !Array.isArray(inventoryItems)) throw new TypeError('inventory item snapshot must be an array or unavailable');

    return aggregateRequirements(schematic.cells.map((cell) => ({ cell, count: 1 })), adapter, inventoryItems);
}

/** Resolve an already validated compiler summary; null means the caller must use the complete grid scanner. */
export function previewSchematicShoppingList(shoppingList, adapter, inventoryItems) {
    if (!isActiveRegistryAdapter(adapter)) throw new TypeError('active registry adapter required');
    if (inventoryItems !== null && !Array.isArray(inventoryItems)) throw new TypeError('inventory item snapshot must be an array or unavailable');
    if (!shoppingList || !Array.isArray(shoppingList.entries)) return null;
    const requirements = [];
    for (const entry of shoppingList.entries) {
        if (!entry || !Number.isSafeInteger(entry.count) || entry.count <= 0) return null;
        const cell = parseSummaryState(entry.state, adapter);
        if (!cell) return null;
        requirements.push({ cell, count: entry.count });
    }
    const preview = aggregateRequirements(requirements, adapter, inventoryItems);
    return preview.unresolved.length === 0 ? preview : null;
}
