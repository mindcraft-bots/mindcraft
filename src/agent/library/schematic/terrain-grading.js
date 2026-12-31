import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import { assertSchematicAttemptCurrent, captureSchematicBlockState, isSafeGradingSiteCell,
    isUnsafeSchematicPreparationHazard, schematicAirNames, schematicCellMatches,
    schematicSiteLimits, snapshotSchematicPlan, applySchematicElevation,
    assertSchematicGridWithinDimensionBounds, resolveSchematicCapabilities } from './site-validation.js';

function gradingError(code, message) {
    return Object.assign(new Error(message), { code });
}

const pointKey = ({ x, y, z }) => `${x},${y},${z}`;
const naturalTag = /(?:natural|terrain|base_stone|dirt|sand|gravel|snow)/i;
const placedTag = /(?:placed|player|construction|building|artificial|structure)/i;
const gravityTag = /(?:falling|gravity)/i;
const unstableFill = /(?:^|_)(?:sand|gravel|concrete_powder|anvil)(?:_|$)/i;
const adjacent = Object.freeze([[1, 0], [-1, 0], [0, 1], [0, -1]]);

function naturalTagged(snapshot) {
    return Array.isArray(snapshot?.tags) && snapshot.tags.some((tag) => naturalTag.test(tag)) &&
        !snapshot.tags.some((tag) => placedTag.test(tag));
}

function stableFill(snapshot) {
    return snapshot.boundingBox === 'block' && snapshot.attached === '[null,null,null,null]' &&
        Object.keys(snapshot.properties).length === 0 &&
        !snapshot.tags.some((tag) => /(?:falling|gravity)/i.test(tag)) && !unstableFill.test(snapshot.name);
}

function gravityAffected(snapshot) {
    return Array.isArray(snapshot?.tags) && snapshot.tags.some((tag) => gravityTag.test(tag));
}

function rejectIsolatedLandforms(surfaceByKey) {
    const visited = new Set();
    const surfaces = [...surfaceByKey].map(([key, y]) => {
        const [x, z] = key.split(',').map(Number);
        return { x, y, z, key };
    });
    for (const start of surfaces) {
        if (visited.has(start.key)) continue;
        const component = [];
        const pending = [start];
        visited.add(start.key);
        while (pending.length) {
            const current = pending.pop();
            component.push(current);
            for (const [dx, dz] of adjacent) {
                const key = `${current.x + dx},${current.z + dz}`;
                if (!visited.has(key) && surfaceByKey.get(key) === start.y) {
                    visited.add(key);
                    pending.push({ x: current.x + dx, y: start.y, z: current.z + dz, key });
                }
            }
        }
        const xs = component.map(({ x }) => x);
        const zs = component.map(({ z }) => z);
        const widthX = Math.max(...xs) - Math.min(...xs) + 1;
        const widthZ = Math.max(...zs) - Math.min(...zs) + 1;
        if (component.length >= 3 && (widthX === 1 || widthZ === 1)) {
            const narrowX = widthX === 1;
            const flankOffsets = narrowX ? [[-1, 0], [1, 0]] : [[0, -1], [0, 1]];
            const isolatedFlanks = component.every(({ x, z, y }) => flankOffsets.every(([dx, dz]) => {
                const flank = surfaceByKey.get(`${x + dx},${z + dz}`);
                return Number.isSafeInteger(flank) && y - flank >= 2;
            }));
            const flankLevels = new Set(component.flatMap(({ x, z }) => flankOffsets.map(([dx, dz]) =>
                surfaceByKey.get(`${x + dx},${z + dz}`))));
            const backgroundLevels = new Set(surfaces.filter(({ key }) => !component.some((cell) => cell.key === key))
                .map(({ y }) => y));
            if (isolatedFlanks && flankLevels.size === 1 && backgroundLevels.size === 1) {
                throw gradingError('SCHEMATIC_SITE_UNSAFE',
                    `Natural-terrain context is ambiguous: isolated wall or ridge at ${start.x},${start.y},${start.z}`);
            }
        }
        if (component.length >= 9 && widthX >= 3 && widthZ >= 3) {
            const members = new Set(component.map(({ key }) => key));
            const lowerNeighbors = [];
            for (const { x, y, z } of component) for (const [dx, dz] of adjacent) {
                const key = `${x + dx},${z + dz}`;
                if (members.has(key)) continue;
                const neighbor = surfaceByKey.get(key);
                if (Number.isSafeInteger(neighbor)) lowerNeighbors.push(y - neighbor);
            }
            if (lowerNeighbors.length >= 4 && lowerNeighbors.every((difference) => difference === 1)) {
                throw gradingError('SCHEMATIC_SITE_UNSAFE',
                    `Natural-terrain context is ambiguous: isolated flat platform at ${start.x},${start.y},${start.z}`);
            }
        }
    }
}

function asCell(snapshot, position, index) {
    return Object.freeze({ index, position: Object.freeze({ ...position }), name: snapshot.name,
        stateId: snapshot.stateId, properties: snapshot.properties });
}

function hasReadOnlyDigTool(bot, block) {
    if (bot.game?.gameMode === 'creative') return true;
    if (!block?.diggable || typeof bot.inventory?.items !== 'function') return false;
    let items;
    try { items = bot.inventory.items(); } catch { return false; }
    if (!Array.isArray(items)) return false;
    if (typeof block.canHarvest === 'function') return items.some((item) => item && block.canHarvest(item.type));
    const harvestTools = block.harvestTools;
    if (!harvestTools || typeof harvestTools !== 'object') return true;
    return items.some((item) => item && Object.hasOwn(harvestTools, item.type) && harvestTools[item.type]);
}

/** Build one immutable, fixed-origin grading plan from a single bounded read set. */
export async function planTerrainGradingSite(bot, schematic, options = {}) {
    const { Vec3Class, attemptIdentity, isInterrupted = () => Boolean(bot?.interrupt_code), now,
        yieldControl, maxDurationMs = schematicSiteLimits.maxDurationMs, gradingMaxCut = 2,
        gradingMaxFill = 2, gradingMaxReads = 16_384, gradingMaxEdits = 128, scanContext = null,
        elevation = 0, allowMidAir } = options;
    const elevatedSchematic = applySchematicElevation(schematic, elevation);
    const plan = snapshotSchematicPlan(elevatedSchematic);
    const capabilities = resolveSchematicCapabilities(bot, Object.hasOwn(options, 'allowMidAir')
        ? { allowMidAir } : {});
    if (typeof Vec3Class !== 'function') throw new TypeError('vector implementation required for grading inspection');
    for (const [name, value, minimum] of [['gradingMaxCut', gradingMaxCut, 0],
        ['gradingMaxFill', gradingMaxFill, 0], ['gradingMaxReads', gradingMaxReads, 1],
        ['gradingMaxEdits', gradingMaxEdits, 1]]) {
        if (!Number.isSafeInteger(value) || value < minimum) {
            throw gradingError('SCHEMATIC_SITE_BUDGET',
                `${name} must be a finite ${minimum ? 'positive' : 'nonnegative'} safe integer`);
        }
    }
    if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > schematicSiteLimits.maxDurationMs) {
        throw gradingError('SCHEMATIC_SITE_BUDGET', 'Terrain-grading inspection duration must stay within the runtime bound');
    }
    const identity = scanContext?.identity ?? attemptIdentity;
    if (scanContext && (typeof scanContext.readWorld !== 'function' || identity !== (attemptIdentity ?? identity))) {
        throw new TypeError('a valid shared schematic scan context is required');
    }
    const origin = plan.origin;
    const dimensionBounds = assertSchematicGridWithinDimensionBounds(bot, elevatedSchematic);
    if (elevation > 0 && !dimensionBounds) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE', 'Elevated grading requires verified active-dimension bounds');
    }
    const foundationY = origin.y - 1;
    if (!Number.isSafeInteger(foundationY)) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE', 'Grading foundation elevation is outside safe coordinates');
    }
    const lowestY = foundationY - gradingMaxFill - 1;
    const terrainTopY = foundationY + gradingMaxCut;
    const schematicTopY = origin.y + plan.size.y - 1;
    const highestY = Math.max(terrainTopY + 1, schematicTopY + 1);
    if (![lowestY, highestY].every(Number.isSafeInteger)) {
        throw gradingError('SCHEMATIC_SITE_BUDGET', 'Grading vertical envelope exceeds safe coordinates');
    }
    if (dimensionBounds && (lowestY < dimensionBounds.minY || highestY >= dimensionBounds.maxYExclusive)) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE',
            `Terrain-grading envelope exceeds verified dimension bounds [${dimensionBounds.minY},${dimensionBounds.maxYExclusive - 1}]`);
    }
    const feet = bot.entity?.position;
    if (!feet || ![feet.x, feet.y, feet.z].every(Number.isFinite)) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE', 'Cannot protect live bot footing for terrain grading');
    }
    const footingPosition = Object.freeze({ x: Math.floor(feet.x), y: Math.floor(feet.y) - 1, z: Math.floor(feet.z) });

    const width = plan.size.x + 2;
    const depth = plan.size.z + 2;
    const height = highestY - lowestY + 1;
    const footingInsideEnvelope = footingPosition.x >= origin.x - 1 && footingPosition.x <= origin.x + plan.size.x &&
        footingPosition.z >= origin.z - 1 && footingPosition.z <= origin.z + plan.size.z &&
        footingPosition.y >= lowestY && footingPosition.y <= highestY;
    const requiredCount = width * depth * height + (footingInsideEnvelope ? 0 : 1);
    if (!Number.isSafeInteger(requiredCount) || requiredCount > gradingMaxReads ||
        requiredCount > schematicSiteLimits.maxWorldReads) {
        throw gradingError('SCHEMATIC_SITE_BUDGET',
            `Terrain-grading inspection requires ${requiredCount} unique reads; gradingMaxReads is ${gradingMaxReads}`);
    }

    const required = new Map();
    for (let z = origin.z - 1; z <= origin.z + plan.size.z; z++) {
        for (let x = origin.x - 1; x <= origin.x + plan.size.x; x++) {
            for (let y = lowestY; y <= highestY; y++) {
                const position = Object.freeze({ x, y, z });
                required.set(pointKey(position), position);
            }
        }
    }
    required.set(pointKey(footingPosition), footingPosition);
    if (required.size !== requiredCount) {
        throw gradingError('SCHEMATIC_SITE_BUDGET',
            `Terrain-grading inspection bounds are inconsistent (${required.size} reads; expected ${requiredCount})`);
    }

    const clock = now ?? (() => performance.now());
    const yieldEvents = yieldControl ?? yieldToEvents;
    const started = clock();
    let reads = 0;
    const snapshots = new Map();
    const blocks = new Map();
    const check = () => {
        if (scanContext) scanContext.check();
        else assertSchematicAttemptCurrent(bot, identity, isInterrupted);
        const current = clock();
        if (!Number.isFinite(current)) throw new TypeError('monotonic clock must return a finite number');
        if (current - started >= maxDurationMs) {
            throw gradingError('SCHEMATIC_SITE_BUDGET', 'Terrain-grading inspection exceeded its time budget');
        }
    };
    for (const [key, position] of required) {
        check();
        if (reads >= gradingMaxReads) {
            throw gradingError('SCHEMATIC_SITE_BUDGET', `Terrain-grading inspection exceeded gradingMaxReads (${gradingMaxReads})`);
        }
        let block;
        let snapshot;
        if (scanContext) {
            ({ block, snapshot } = await scanContext.readWorld(Vec3Class, position));
        } else {
            try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
            catch { block = null; }
        }
        reads++;
        check();
        snapshot ??= captureSchematicBlockState(bot, block, position);
        snapshots.set(key, snapshot);
        blocks.set(key, block);
        if (reads % 128 === 0 && reads < required.size) {
            await yieldEvents();
            check();
        }
    }
    const read = (position) => snapshots.get(pointKey(position));
    const readDependency = async (position) => {
        const key = pointKey(position);
        if (snapshots.has(key)) return snapshots.get(key);
        check();
        if (reads >= gradingMaxReads || reads >= schematicSiteLimits.maxWorldReads) {
            throw gradingError('SCHEMATIC_SITE_BUDGET',
                `Terrain-grading gravity dependency exceeds gradingMaxReads (${gradingMaxReads})`);
        }
        let block;
        let snapshot;
        if (scanContext) {
            ({ block, snapshot } = await scanContext.readWorld(Vec3Class, position));
        } else {
            try { block = bot.blockAt(new Vec3Class(position.x, position.y, position.z)); }
            catch { block = null; }
        }
        reads++;
        check();
        snapshot ??= captureSchematicBlockState(bot, block, position);
        snapshots.set(key, snapshot);
        blocks.set(key, block);
        return snapshot;
    };
    const air = (snapshot) => schematicAirNames.has(snapshot?.name);
    const columns = [];
    const surfaceByKey = new Map();
    for (let z = origin.z - 1; z <= origin.z + plan.size.z; z++) {
        for (let x = origin.x - 1; x <= origin.x + plan.size.x; x++) {
            const perimeter = x < origin.x || x >= origin.x + plan.size.x || z < origin.z || z >= origin.z + plan.size.z;
            const topBoundary = read({ x, y: terrainTopY + 1, z });
            if (!air(topBoundary)) throw gradingError('SCHEMATIC_SITE_UNSAFE',
                `Terrain exceeds gradingMaxCut at ${x},${terrainTopY + 1},${z}`);
            let surfaceY = null;
            for (let y = terrainTopY; y >= lowestY; y--) {
                const snapshot = read({ x, y, z });
                if (isUnsafeSchematicPreparationHazard(snapshot)) {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE', `Unsafe terrain or fluid at ${x},${y},${z}`);
                }
                if (!air(snapshot)) { surfaceY = y; break; }
            }
            if (surfaceY === null && capabilities.canPlaceMidAir) continue;
            if (surfaceY === null || surfaceY < foundationY - gradingMaxFill) {
                throw gradingError('SCHEMATIC_SITE_UNSAFE', `No stable terrain support within gradingMaxFill at ${x},${z}`);
            }
            for (let y = surfaceY; y >= lowestY; y--) {
                const snapshot = read({ x, y, z });
                if (air(snapshot)) throw gradingError('SCHEMATIC_SITE_UNSAFE', `Cavity or unsupported terrain at ${x},${y},${z}`);
                if (!naturalTagged(snapshot) || isUnsafeSchematicPreparationHazard(snapshot) || snapshot.boundingBox !== 'block') {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE',
                        `Terrain provenance or registry classification is ambiguous at ${x},${y},${z}`);
                }
            }
            surfaceByKey.set(`${x},${z}`, surfaceY);
            if (!perimeter) columns.push(Object.freeze({ x, z, surfaceY }));
        }
    }
    const maximumSlope = Math.max(1, gradingMaxCut, gradingMaxFill);
    for (const column of columns) for (const [dx, dz] of adjacent) {
        const neighbor = surfaceByKey.get(`${column.x + dx},${column.z + dz}`);
        if (capabilities.canPlaceMidAir && !Number.isSafeInteger(neighbor)) continue;
        if (!Number.isSafeInteger(neighbor) || Math.abs(neighbor - column.surfaceY) > maximumSlope) {
            throw gradingError('SCHEMATIC_SITE_UNSAFE', `Out-of-bound or ambiguous natural slope at ${column.x},${column.z}`);
        }
    }

    rejectIsolatedLandforms(surfaceByKey);

    const gravityDependencyDepth = Math.max(1, gradingMaxCut + gradingMaxFill + 1);
    for (let z = origin.z - 1; z <= origin.z + plan.size.z; z++) {
        for (let x = origin.x - 1; x <= origin.x + plan.size.x; x++) {
            let hasGravity = false;
            for (let y = surfaceByKey.get(`${x},${z}`); y >= lowestY; y--) {
                if (gravityAffected(read({ x, y, z }))) { hasGravity = true; break; }
            }
            if (!hasGravity) continue;
            let supportY = lowestY;
            let dependencies = 0;
            while (gravityAffected(read({ x, y: supportY, z }))) {
                if (dependencies >= gravityDependencyDepth) {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE',
                        `Gravity support chain exceeds the bounded dependency depth at ${x},${supportY},${z}`);
                }
                const below = await readDependency({ x, y: supportY - 1, z });
                dependencies++;
                if (air(below) || below.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(below)) {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE',
                        `Gravity-affected terrain lacks verified support at ${x},${supportY - 1},${z}`);
                }
                supportY--;
                if (!gravityAffected(below)) break;
            }
        }
    }

    const cuts = [];
    const fills = [];
    const naturalCells = new Set();
    for (const column of columns) {
        const { x, z, surfaceY } = column;
        for (let y = surfaceY; y >= lowestY; y--) naturalCells.add(pointKey({ x, y, z }));
        if (surfaceY > foundationY) {
            for (let y = surfaceY; y > foundationY; y--) {
                const position = Object.freeze({ x, y, z });
                const snapshot = read(position);
                if (!isSafeGradingSiteCell(snapshot, { bot, position, naturalContext: true, continuousSupport: true })) {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE', `Cut target is not verified natural terrain at ${x},${y},${z}`);
                }
                const block = blocks.get(pointKey(position));
                if (!hasReadOnlyDigTool(bot, block)) {
                    throw gradingError('SCHEMATIC_SITE_UNSAFE',
                        `Required digging tool is unavailable for grading at ${x},${y},${z}`);
                }
                check();
                const dependencies = [];
                if (gravityAffected(snapshot)) dependencies.push(Object.freeze({ x, y: y - 1, z }));
                for (let aboveY = y + 1; aboveY <= surfaceY; aboveY++) {
                    const above = read({ x, y: aboveY, z });
                    if (gravityAffected(above)) dependencies.push(Object.freeze({ x, y: aboveY, z }));
                }
                cuts.push(Object.freeze({ position, snapshot, dependencies: Object.freeze(dependencies) }));
            }
        } else if (surfaceY < foundationY) {
            const support = read({ x, y: surfaceY, z });
            if (!stableFill(support) || !isSafeGradingSiteCell(support, { bot, position: support.position,
                naturalContext: true, continuousSupport: true })) {
                throw gradingError('SCHEMATIC_SITE_UNSAFE',
                    `Natural support is not safe as stable fill at ${x},${surfaceY},${z}`);
            }
            for (let y = surfaceY + 1; y <= foundationY; y++) {
                const position = Object.freeze({ x, y, z });
                const cell = asCell(support, position, plan.cells.length + fills.length);
                fills.push(Object.freeze({ position, before: read(position), cell, support: read({ x, y: y - 1, z }) }));
            }
        }
    }
    const editCount = cuts.length + fills.length;
    if (editCount > gradingMaxEdits) throw gradingError('SCHEMATIC_SITE_BUDGET',
        `Terrain grading requires ${editCount} edits; gradingMaxEdits is ${gradingMaxEdits}`);
    const targetSnapshots = plan.cells.map((cell) => read(cell.position));
    const cutKeys = new Set(cuts.map(({ position }) => pointKey(position)));
    const requiredMaterials = new Map();
    for (let index = 0; index < plan.cells.length; index++) {
        const cell = plan.cells[index];
        const snapshot = targetSnapshots[index];
        if (!schematicAirNames.has(cell.name)) {
            const definition = bot.registry?.blocksByName?.[cell.name];
            if (!definition || definition !== bot.registry?.blocksByStateId?.[cell.stateId] || definition.name !== cell.name) {
                throw gradingError('SCHEMATIC_SITE_UNSAFE', `Active registry cannot resolve schematic material ${cell.name}`);
            }
            if (!schematicCellMatches(snapshot, cell) || cutKeys.has(pointKey(cell.position))) {
                requiredMaterials.set(cell.name, (requiredMaterials.get(cell.name) ?? 0) + 1);
            }
        }
        if (schematicCellMatches(snapshot, cell)) continue;
        if (air(snapshot) || cutKeys.has(pointKey(cell.position))) continue;
        throw gradingError('SCHEMATIC_SITE_UNSAFE',
            `Grading cannot clear an unplanned schematic obstruction at ${cell.position.x},${cell.position.y},${cell.position.z}`);
    }
    const footing = read(footingPosition);
    if (footing.boundingBox !== 'block' || isUnsafeSchematicPreparationHazard(footing)) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE', 'Live bot footing is not a verified safe solid support');
    }
    if ([...cuts, ...fills].some(({ position }) => pointKey(position) === pointKey(footingPosition))) {
        throw gradingError('SCHEMATIC_SITE_UNSAFE',
            `Terrain grading would remove or cover bot support at ${pointKey(footingPosition)}`);
    }
    for (const { cell } of fills) requiredMaterials.set(cell.name, (requiredMaterials.get(cell.name) ?? 0) + 1);
    if (requiredMaterials.size) {
        const inventoryItems = typeof bot.inventory?.items === 'function' ? bot.inventory.items() : null;
        const available = new Map();
        for (const item of inventoryItems ?? []) if (item && typeof item.name === 'string' && Number.isSafeInteger(item.count)) {
            available.set(item.name, (available.get(item.name) ?? 0) + item.count);
        }
        const creative = bot.game?.gameMode === 'creative' && typeof bot.creative?.setInventorySlot === 'function';
        const cheat = bot.modes?.isOn?.('cheat') === true;
        if (!creative && !cheat && (!Array.isArray(inventoryItems) || [...requiredMaterials].some(([name, count]) =>
            (available.get(name) ?? 0) < count))) {
            const label = fills.length ? 'Stable grading fill or schematic material' : 'Schematic material';
            throw gradingError('SCHEMATIC_SITE_UNSAFE',
                `${label} supply is unavailable; required materials: ${[...requiredMaterials].map(([name, count]) => `${count} ${name}`).join(', ')}`);
        }
    }
    check();
    cuts.sort((left, right) => right.position.y - left.position.y || left.position.x - right.position.x || left.position.z - right.position.z);
    fills.sort((left, right) => left.position.y - right.position.y || left.position.x - right.position.x || left.position.z - right.position.z);
    const inspection = Object.freeze([...snapshots.values()]);
    const site = Object.freeze({ plan, attemptIdentity: identity, snapshots: Object.freeze(targetSnapshots), complete: true,
        footing, footingPosition, columns: Object.freeze(columns), inspection,
        grading: Object.freeze({ foundationY, maxCut: gradingMaxCut, maxFill: gradingMaxFill,
            cuts: Object.freeze(cuts), fills: Object.freeze(fills), reads, editCount,
            preparationPositions: Object.freeze([...cuts, ...fills].map(({ position }) => position)),
            naturalCells: Object.freeze([...naturalCells]) }) });
    return Object.freeze({ dx: 0, dz: 0, complete: true, site,
        search: Object.freeze({ reads, candidatesVisited: 1, candidatesTotal: 1, strategy: 'fixed', selection: 'first_valid' }) });
}
