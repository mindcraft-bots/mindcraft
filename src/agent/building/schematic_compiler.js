import mcDataFactory from 'minecraft-data';
import { applyNamedStructurePreset, detectStructurePresetKey } from './structure_presets.js';

const DEFAULT_MC_VERSION = '1.21.11';
const mcDataCache = new Map();

function getMcData(version = DEFAULT_MC_VERSION) {
    const key = version || DEFAULT_MC_VERSION;
    if (!mcDataCache.has(key)) {
        const data = mcDataFactory(key) || mcDataFactory(DEFAULT_MC_VERSION);
        mcDataCache.set(key, data);
    }
    return mcDataCache.get(key);
}

const BLOCK_ALIASES = {
    wood: 'oak_planks',
    planks: 'oak_planks',
    oak_plank: 'oak_planks',
    spruce_plank: 'spruce_planks',
    birch_plank: 'birch_planks',
    dark_oak_plank: 'dark_oak_planks',
    cobble: 'cobblestone',
    stone_brick: 'stone_bricks',
    deepslate_brick: 'deepslate_bricks',
    deepslate_tile: 'deepslate_tiles',
    mud_brick: 'mud_bricks',
    quartz: 'quartz_block',
    copper_stairs: 'waxed_cut_copper_stairs',
    cut_copper_stairs: 'waxed_cut_copper_stairs',
    copper_slab: 'waxed_cut_copper_slab',
    cut_copper_slab: 'waxed_cut_copper_slab',
    copper_block: 'waxed_cut_copper',
    bed: 'red_bed',
    carpet: 'red_carpet',
    flower: 'poppy',
    leaves: 'oak_leaves',
};

const STYLE_PRESETS = {
    medieval: {
        foundation: 'cobblestone',
        frame: 'dark_oak_log',
        wall: 'white_concrete',
        wall_accent: 'stone_bricks',
        floor: 'spruce_planks',
        floor_upper: 'oak_planks',
        roof_stairs: 'deepslate_tile_stairs',
        roof_slab: 'deepslate_tile_slab',
        roof_block: 'deepslate_tiles',
        window: 'glass_pane',
        shutter: 'spruce_trapdoor',
        door: 'spruce_door',
        fence: 'spruce_fence',
        light: 'lantern',
        chimney: 'bricks',
        carpet: 'red_carpet',
        bed: 'red_bed',
        roof_type: 'gable',
    },
    cottage: {
        foundation: 'stone_bricks',
        frame: 'stripped_spruce_log',
        wall: 'oak_planks',
        wall_accent: 'stripped_oak_log',
        floor: 'spruce_planks',
        floor_upper: 'oak_planks',
        roof_stairs: 'spruce_stairs',
        roof_slab: 'spruce_slab',
        roof_block: 'spruce_planks',
        window: 'glass_pane',
        shutter: 'oak_trapdoor',
        door: 'oak_door',
        fence: 'oak_fence',
        light: 'lantern',
        chimney: 'cobblestone',
        carpet: 'green_carpet',
        bed: 'green_bed',
        roof_type: 'gable',
    },
    modern: {
        foundation: 'polished_andesite',
        frame: 'quartz_pillar',
        wall: 'white_concrete',
        wall_accent: 'gray_concrete',
        floor: 'dark_oak_planks',
        floor_upper: 'birch_planks',
        roof_stairs: 'quartz_stairs',
        roof_slab: 'smooth_quartz_slab',
        roof_block: 'smooth_quartz',
        window: 'light_gray_stained_glass_pane',
        shutter: 'dark_oak_trapdoor',
        door: 'dark_oak_door',
        fence: 'dark_oak_fence',
        light: 'sea_lantern',
        chimney: 'gray_concrete',
        carpet: 'light_gray_carpet',
        bed: 'white_bed',
        roof_type: 'modern_flat',
    },
    japanese: {
        foundation: 'polished_deepslate',
        frame: 'dark_oak_log',
        wall: 'calcite',
        wall_accent: 'stripped_birch_log',
        floor: 'bamboo_planks',
        floor_upper: 'birch_planks',
        roof_stairs: 'deepslate_brick_stairs',
        roof_slab: 'deepslate_brick_slab',
        roof_block: 'deepslate_bricks',
        window: 'white_stained_glass_pane',
        shutter: 'bamboo_trapdoor',
        door: 'bamboo_door',
        fence: 'dark_oak_fence',
        light: 'lantern',
        chimney: 'polished_deepslate',
        carpet: 'red_carpet',
        bed: 'red_bed',
        roof_type: 'pagoda',
    },
    desert: {
        foundation: 'smooth_sandstone',
        frame: 'cut_sandstone',
        wall: 'sandstone',
        wall_accent: 'terracotta',
        floor: 'smooth_sandstone',
        floor_upper: 'birch_planks',
        roof_stairs: 'sandstone_stairs',
        roof_slab: 'smooth_sandstone_slab',
        roof_block: 'cut_sandstone',
        window: 'orange_stained_glass_pane',
        shutter: 'acacia_trapdoor',
        door: 'acacia_door',
        fence: 'acacia_fence',
        light: 'lantern',
        chimney: 'terracotta',
        carpet: 'orange_carpet',
        bed: 'orange_bed',
        roof_type: 'modern_flat',
    },
    nordic: {
        foundation: 'deepslate_bricks',
        frame: 'spruce_log',
        wall: 'spruce_planks',
        wall_accent: 'stone_bricks',
        floor: 'dark_oak_planks',
        floor_upper: 'spruce_planks',
        roof_stairs: 'waxed_cut_copper_stairs',
        roof_slab: 'waxed_cut_copper_slab',
        roof_block: 'waxed_cut_copper',
        window: 'glass_pane',
        shutter: 'spruce_trapdoor',
        door: 'spruce_door',
        fence: 'spruce_fence',
        light: 'lantern',
        chimney: 'deepslate_bricks',
        carpet: 'blue_carpet',
        bed: 'blue_bed',
        roof_type: 'a_frame',
    },
};

const VALID_ROOF_TYPES = new Set(['gable', 'hip', 'modern_flat', 'pagoda', 'a_frame']);
const VALID_FOOTPRINTS = new Set(['rectangle', 'L_shape', 'T_shape', 'stepped_modern']);
const VALID_DIRS = new Set(['north', 'south', 'east', 'west']);

function clampInt(val, min, max, fallback) {
    const n = Number(val);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeBlockName(raw, fallback = 'oak_planks', version = DEFAULT_MC_VERSION) {
    if (!raw || typeof raw !== 'string') return fallback;
    const mc = getMcData(version);
    const [baseRaw, statePart] = raw.trim().toLowerCase().split('[');
    let base = baseRaw.replace(/^minecraft:/, '').replace(/\s+/g, '_');
    if (BLOCK_ALIASES[base]) base = BLOCK_ALIASES[base];
    if (base === 'air' || mc.blocksByName[base]) {
        return statePart ? `${base}[${statePart}` : base;
    }
    if (mc.blocksByName[base + 's']) {
        const plural = base + 's';
        return statePart ? `${plural}[${statePart}` : plural;
    }
    return fallback;
}

function baseBlockOf(blockSpec) {
    return String(blockSpec).split('[')[0];
}

function hasProp(blockSpec, propName, version = DEFAULT_MC_VERSION) {
    const mc = getMcData(version);
    const block = mc.blocksByName[baseBlockOf(blockSpec)];
    return !!block?.states?.some(s => s.name === propName);
}

function withState(blockSpec, props, version = DEFAULT_MC_VERSION) {
    const base = baseBlockOf(blockSpec);
    const existing = {};
    const idx = blockSpec.indexOf('[');
    if (idx !== -1) {
        const raw = blockSpec.slice(idx + 1, blockSpec.endsWith(']') ? -1 : undefined);
        for (const pair of raw.split(',')) {
            const [k, v] = pair.split('=').map(s => s.trim());
            if (k && v !== undefined) existing[k] = v;
        }
    }
    for (const [k, v] of Object.entries(props || {})) {
        if (v !== undefined && v !== null && hasProp(base, k, version)) {
            existing[k] = String(v);
        }
    }
    const entries = Object.entries(existing);
    return entries.length > 0 ? `${base}[${entries.map(([k, v]) => `${k}=${v}`).join(',')}]` : base;
}

function oppositeDir(dir) {
    return { north: 'south', south: 'north', east: 'west', west: 'east' }[dir] || 'south';
}

function dirDelta(dir) {
    return {
        north: [0, -1],
        south: [0, 1],
        east: [1, 0],
        west: [-1, 0],
    }[dir] || [0, 1];
}

function classifyPhase(blockSpec) {
    const b = baseBlockOf(blockSpec);
    if (b === 'air') return 0;
    if (
        b.endsWith('_door') || b.endsWith('_bed') || b.endsWith('_trapdoor') ||
        b.endsWith('_carpet') || b.endsWith('_gate') || b.endsWith('_sapling') ||
        b.endsWith('_stem') || b.endsWith('_banner') || b.endsWith('_button') ||
        b.startsWith('potted_') || b === 'flower_pot' || b === 'lantern' ||
        b === 'soul_lantern' || b === 'torch' || b === 'wall_torch' ||
        b === 'soul_torch' || b === 'campfire' || b === 'soul_campfire' ||
        b === 'poppy' || b === 'dandelion' || b === 'oxeye_daisy' || b === 'cornflower' ||
        b === 'lectern' || b === 'wheat' || b === 'carrots' || b === 'potatoes' ||
        b === 'beetroots' || b === 'sugar_cane' || b === 'bamboo' || b === 'cactus' ||
        b === 'nether_wart' || b === 'sweet_berry_bush' || b === 'nether_portal' ||
        b === 'vine' || b === 'bell' || b === 'redstone_wire' || b === 'lever'
    ) {
        return 3;
    }
    if (
        b === 'water' || b === 'lava' ||
        b.endsWith('_stairs') || b.endsWith('_slab') || b.endsWith('_pane') ||
        b.endsWith('_fence') || b.endsWith('_wall') || b === 'iron_bars' ||
        b === 'chest' || b === 'furnace' || b === 'smoker' || b === 'blast_furnace' ||
        b === 'crafting_table' || b === 'barrel' || b === 'bookshelf' ||
        b === 'hopper' || b === 'composter' || b === 'cauldron' || b === 'water_cauldron' ||
        b === 'oak_leaves' || b === 'azalea_leaves' || b === 'flowering_azalea_leaves'
    ) {
        return 2;
    }
    return 1;
}

function pickPreset(styleRaw = '') {
    const s = String(styleRaw || '').toLowerCase();
    if (/modern|villa|minimal|quartz|concrete|glass|luxury|contemporary/.test(s)) return STYLE_PRESETS.modern;
    if (/japan|pagoda|zen|tea|oriental|asian|cherry|bamboo/.test(s)) return STYLE_PRESETS.japanese;
    if (/desert|sand|adobe|mesa|oasis|egypt/.test(s)) return STYLE_PRESETS.desert;
    if (/nordic|viking|a_frame|a-frame|alpine|cabin|mountain|copper/.test(s)) return STYLE_PRESETS.nordic;
    if (/medieval|manor|castle|tudor|tavern|gothic|stone/.test(s)) return STYLE_PRESETS.medieval;
    return STYLE_PRESETS.cottage;
}

function resolvePalette(blueprint = {}, version = DEFAULT_MC_VERSION) {
    const preset = pickPreset(blueprint.style || blueprint.title || '');
    const p = blueprint.palette || {};
    const out = {};
    for (const key of Object.keys(preset)) {
        if (key === 'roof_type') continue;
        out[key] = baseBlockOf(normalizeBlockName(p[key], preset[key], version));
    }
    // Ensure roof_stairs and roof_slab are actually stairs / slabs, not plain blocks
    if (!out.roof_stairs.endsWith('_stairs')) out.roof_stairs = preset.roof_stairs;
    if (!out.roof_slab.endsWith('_slab')) out.roof_slab = preset.roof_slab;
    if (!out.door.endsWith('_door')) out.door = preset.door;
    if (!out.bed.endsWith('_bed')) out.bed = preset.bed;
    if (!out.shutter.endsWith('_trapdoor')) out.shutter = preset.shutter;
    if (!out.fence.endsWith('_fence')) out.fence = preset.fence;
    if (!out.carpet.endsWith('_carpet')) out.carpet = preset.carpet;
    if (!out.window.includes('glass')) out.window = preset.window;
    return { palette: out, preset };
}

export function finalizeVoxelMap(voxels, meta = {}, palette = {}, clearMinY = 1, estMaxY = null, includeClearBox = true, normalizeY = false) {
    const allVoxels = Array.from(voxels.values());
    if (allVoxels.length === 0) {
        throw new Error('Schematic has no blocks to build.');
    }
    const minX = Math.min(...allVoxels.map(v => v.x));
    const maxX = Math.max(...allVoxels.map(v => v.x));
    const minZ = Math.min(...allVoxels.map(v => v.z));
    const maxZ = Math.max(...allVoxels.map(v => v.z));
    const minY = Math.min(...allVoxels.map(v => v.y));
    const maxY = Math.max(...allVoxels.map(v => v.y));
    const nonStilts = allVoxels.filter(v => !v.stilt);
    const yShift = normalizeY && nonStilts.length > 0 ? Math.min(...nonStilts.map(v => v.y)) : 0;

    const normalizedBlocks = allVoxels.map(v => ({
        x: v.x - minX,
        y: v.y - yShift,
        z: v.z - minZ,
        block: v.block,
        phase: classifyPhase(v.block),
        ...(v.stilt ? { stilt: true } : {}),
    }));

    normalizedBlocks.sort((a, b) =>
        a.phase - b.phase || a.y - b.y || a.z - b.z || a.x - b.x
    );

    const materialCounts = {};
    for (const v of normalizedBlocks) {
        if (v.block === 'air' || v.stilt) continue;
        const base = baseBlockOf(v.block);
        materialCounts[base] = (materialCounts[base] || 0) + 1;
    }

    const result = {
        meta,
        size: {
            x: maxX - minX + 1,
            y: maxY - minY + 1,
            z: maxZ - minZ + 1,
        },
        palette,
        materialCounts,
        totalPlacedBlocks: normalizedBlocks.filter(v => v.block !== 'air' && !v.stilt).length,
        blocks: normalizedBlocks,
    };

    if (includeClearBox) {
        result.clearBox = {
            x1: 0,
            y1: clearMinY,
            z1: 0,
            x2: maxX - minX,
            y2: Math.max(maxY + 2, estMaxY ?? (maxY + 2)),
            z2: maxZ - minZ,
        };
    }

    return result;
}

function createVoxelWriter(version, airClearFloorY = 1) {
    const voxels = new Map();
    const keyOf = (x, y, z) => `${x},${y},${z}`;
    const set = (x, y, z, block, extra = {}) => {
        const ix = Math.round(x), iy = Math.round(y), iz = Math.round(z);
        const valid = normalizeBlockName(block, 'oak_planks', version);
        const k = keyOf(ix, iy, iz);
        if (valid === 'air' && iy >= airClearFloorY) {
            voxels.delete(k);
            return;
        }
        voxels.set(k, { x: ix, y: iy, z: iz, block: valid, ...extra });
    };
    const fill = (x1, y1, z1, x2, y2, z2, block, extra = {}) => {
        const [ax, bx] = [Math.min(Math.round(x1), Math.round(x2)), Math.max(Math.round(x1), Math.round(x2))];
        const [ay, by] = [Math.min(Math.round(y1), Math.round(y2)), Math.max(Math.round(y1), Math.round(y2))];
        const [az, bz] = [Math.min(Math.round(z1), Math.round(z2)), Math.max(Math.round(z1), Math.round(z2))];
        for (let y = ay; y <= by; y++) {
            for (let x = ax; x <= bx; x++) {
                for (let z = az; z <= bz; z++) {
                    set(x, y, z, block, extra);
                }
            }
        }
    };
    return { voxels, set, fill };
}

function applySingleGeometricOp(writer, op, version, defaultBlock = 'stone_bricks') {
    if (!op || !op.op) return;
    const { set, fill } = writer;
    const rawBlk = op.block ? normalizeBlockName(op.block, defaultBlock, version) : defaultBlock;
    const x1 = clampInt(op.x1 ?? op.cx, -8, 64, 0);
    const y1 = clampInt(op.y1 ?? (op.cy !== undefined && op.ry !== undefined ? Number(op.cy) - Number(op.ry) : 0), -4, 64, 0);
    const z1 = clampInt(op.z1 ?? op.cz, -8, 64, 0);
    const x2 = clampInt(op.x2 ?? x1, -8, 64, x1);
    const y2 = clampInt(op.y2 ?? (op.height ? y1 + Number(op.height) - 1 : y1), -4, 64, y1);
    const z2 = clampInt(op.z2 ?? z1, -8, 64, z1);

    switch (op.op) {
        case 'set':
            if (baseBlockOf(rawBlk).endsWith('_door') && !rawBlk.includes('half=')) {
                set(x1, y1, z1, withState(rawBlk, { half: 'lower' }, version));
                set(x1, y1 + 1, z1, withState(rawBlk, { half: 'upper' }, version));
            } else {
                set(x1, y1, z1, rawBlk);
            }
            break;
        case 'fill':
        case 'box':
            fill(x1, y1, z1, x2, y2, z2, rawBlk);
            break;
        case 'ellipsoid':
        case 'sphere': {
            const cx = Number(op.cx ?? x1);
            const cz = Number(op.cz ?? z1);
            const rx = Math.max(0.5, Math.min(18, Number(op.rx ?? op.radius ?? 2)));
            const ry = Math.max(0.5, Math.min(18, Number(op.ry ?? op.radius ?? rx)));
            const rz = Math.max(0.5, Math.min(18, Number(op.rz ?? op.radius ?? rx)));
            const cy = Number(op.cy ?? (y1 + ry));
            const hollow = op.hollow === true;
            for (let x = Math.floor(cx - rx - 1); x <= Math.ceil(cx + rx + 1); x++) {
                for (let y = Math.floor(cy - ry - 1); y <= Math.ceil(cy + ry + 1); y++) {
                    for (let z = Math.floor(cz - rz - 1); z <= Math.ceil(cz + rz + 1); z++) {
                        const d = Math.hypot((x - cx) / rx, (y - cy) / ry, (z - cz) / rz);
                        if (d <= 1.0 && (!hollow || d >= 0.72)) {
                            set(x, y, z, rawBlk);
                        }
                    }
                }
            }
            break;
        }
        case 'tapered_cylinder':
        case 'frustum': {
            const cx = Number(op.cx ?? x1);
            const cz = Number(op.cz ?? z1);
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const rb = Math.max(0.5, Math.min(20, Number(op.r_bottom ?? op.radius ?? 4)));
            const rt = Math.max(0.5, Math.min(20, Number(op.r_top ?? Math.max(0.5, rb * 0.5))));
            const hollow = op.hollow === true;
            const span = Math.max(1, by - ay);
            for (let y = ay; y <= by; y++) {
                const t = (y - ay) / span;
                const r = rb + (rt - rb) * t;
                const ir = Math.ceil(r + 0.5);
                for (let dx = -ir; dx <= ir; dx++) {
                    for (let dz = -ir; dz <= ir; dz++) {
                        const d = Math.hypot(dx, dz);
                        if (d <= r + 0.3 && (!hollow || d >= Math.max(0, r - 1.1))) {
                            set(cx + dx, y, cz + dz, rawBlk);
                        }
                    }
                }
            }
            break;
        }
        case 'tube':
        case 'capsule': {
            const rad = Math.max(0.5, Math.min(6, Number(op.radius ?? 1.2)));
            const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), Math.abs(z2 - z1), 1) * 2;
            const ir = Math.ceil(rad);
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                const px = x1 + (x2 - x1) * t;
                const py = y1 + (y2 - y1) * t;
                const pz = z1 + (z2 - z1) * t;
                for (let dx = -ir; dx <= ir; dx++) {
                    for (let dy = -ir; dy <= ir; dy++) {
                        for (let dz = -ir; dz <= ir; dz++) {
                            if (Math.hypot(dx, dy, dz) <= rad) {
                                set(Math.round(px + dx), Math.round(py + dy), Math.round(pz + dz), rawBlk);
                            }
                        }
                    }
                }
            }
            break;
        }
        case 'volcano_mound': {
            const cx = Number(op.cx ?? x1);
            const cz = Number(op.cz ?? z1);
            const baseY = clampInt(op.y1, 0, 16, 0);
            const radius = clampInt(op.radius, 6, 22, 13);
            const height = clampInt(op.height, 6, 34, 18);
            const craterR = Math.max(2, Math.min(radius - 3, Number(op.crater_radius ?? Math.max(3, radius * 0.3))));
            const rimBlk = normalizeBlockName(op.rim_block || 'obsidian', 'obsidian', version);
            const lavaBlk = normalizeBlockName(op.lava_block || 'lava', 'lava', version);
            for (let dx = -radius; dx <= radius; dx++) {
                for (let dz = -radius; dz <= radius; dz++) {
                    const dist = Math.hypot(dx, dz);
                    if (dist > radius + 0.5) continue;
                    const angle = Math.atan2(dz, dx);
                    const ridge = Math.sin(angle * 5) * 0.9 + Math.cos(angle * 3 + 0.8) * 0.7;
                    const noise = (Math.sin((cx + dx) * 0.9 + (cz + dz) * 1.3) * 0.5);
                    if (dist <= craterR) {
                        const floorY = baseY + Math.max(2, Math.round(height - 4));
                        for (let y = baseY; y <= floorY; y++) set(cx + dx, y, cz + dz, y === floorY ? lavaBlk : rawBlk);
                    } else {
                        const t = Math.max(0, Math.min(1, (dist - craterR) / Math.max(1, radius - craterR)));
                        const slopeY = baseY + Math.max(0, Math.round(height * Math.pow(1 - t, 1.35) + ridge * (1 - t) + noise));
                        for (let y = baseY; y <= slopeY; y++) {
                            let blk = rawBlk;
                            if (y >= slopeY - 1) {
                                if (dist <= craterR + 1.8) blk = rimBlk;
                                else if ((dx + dz) % 7 === 0) blk = 'deepslate';
                                else if ((dx * 3 - dz) % 11 === 0) blk = 'magma_block';
                                else if (t > 0.72) blk = 'blackstone';
                            }
                            set(cx + dx, y, cz + dz, blk);
                        }
                    }
                }
            }
            break;
        }
        case 'pillar':
            fill(x1, y1, z1, x1, y2, z1, withState(rawBlk, { axis: 'y' }, version));
            break;
        case 'hollow': {
            const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
            for (let y = ay; y <= by; y++) {
                for (let x = ax; x <= bx; x++) {
                    for (let z = az; z <= bz; z++) {
                        const shell = x === ax || x === bx || y === ay || y === by || z === az || z === bz;
                        set(x, y, z, shell ? rawBlk : 'air');
                    }
                }
            }
            break;
        }
        case 'wall_ring': {
            const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
            for (let y = ay; y <= by; y++) {
                for (let x = ax; x <= bx; x++) {
                    for (let z = az; z <= bz; z++) {
                        if (x === ax || x === bx || z === az || z === bz) {
                            set(x, y, z, rawBlk);
                        }
                    }
                }
            }
            if (op.crenellated) {
                for (let x = ax; x <= bx; x++) {
                    for (let z = az; z <= bz; z++) {
                        if ((x === ax || x === bx || z === az || z === bz) && ((x + z) % 2 === 0)) {
                            set(x, by + 1, z, rawBlk);
                        }
                    }
                }
            }
            break;
        }
        case 'line': {
            const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), Math.abs(z2 - z1), 1);
            for (let i = 0; i <= steps; i++) {
                const t = i / steps;
                set(Math.round(x1 + (x2 - x1) * t), Math.round(y1 + (y2 - y1) * t), Math.round(z1 + (z2 - z1) * t), rawBlk);
            }
            break;
        }
        case 'cylinder': {
            const cx = clampInt(op.cx ?? op.x1 ?? op.cz, -8, 64, 0);
            const cz = clampInt(op.cz ?? op.z1 ?? op.cx, -8, 64, 0);
            const r = clampInt(op.radius, 1, 20, 4);
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const hollow = op.hollow !== false;
            for (let y = ay; y <= by; y++) {
                for (let dx = -r; dx <= r; dx++) {
                    for (let dz = -r; dz <= r; dz++) {
                        const d = Math.hypot(dx, dz);
                        if (d <= r + 0.35) {
                            if (hollow && d < r - 0.85) set(cx + dx, y, cz + dz, 'air');
                            else set(cx + dx, y, cz + dz, rawBlk);
                        }
                    }
                }
            }
            break;
        }
        case 'cone': {
            const cx = clampInt(op.cx ?? x1, -8, 64, 0);
            const cz = clampInt(op.cz ?? z1, -8, 64, 0);
            const r = clampInt(op.radius, 1, 20, 4);
            const h = clampInt(op.height, 2, 24, r + 2);
            const hollow = op.hollow !== false;
            for (let dy = 0; dy <= h; dy++) {
                const curR = r * (1 - dy / h);
                const ir = Math.ceil(curR + 0.5);
                for (let dx = -ir; dx <= ir; dx++) {
                    for (let dz = -ir; dz <= ir; dz++) {
                        const d = Math.hypot(dx, dz);
                        if (d <= curR + 0.35) {
                            if (!hollow || d >= Math.max(0, curR - 1.05) || dy === h) {
                                set(cx + dx, y1 + dy, cz + dz, rawBlk);
                            }
                        }
                    }
                }
            }
            break;
        }
        case 'dome': {
            const cx = clampInt(op.cx ?? x1, -8, 64, 0);
            const cz = clampInt(op.cz ?? z1, -8, 64, 0);
            const r = clampInt(op.radius, 2, 18, 4);
            const h = clampInt(op.height, 2, 18, r);
            const hollow = op.hollow !== false;
            for (let dy = 0; dy <= h; dy++) {
                const ny = dy / h;
                const sliceR = r * Math.sqrt(Math.max(0, 1 - ny * ny));
                const ir = Math.ceil(sliceR + 0.5);
                for (let dx = -ir; dx <= ir; dx++) {
                    for (let dz = -ir; dz <= ir; dz++) {
                        const d = Math.hypot(dx, dz);
                        if (d <= sliceR + 0.35) {
                            if (!hollow || d >= Math.max(0, sliceR - 1.1) || dy >= h - 1) {
                                set(cx + dx, y1 + dy, cz + dz, rawBlk);
                            }
                        }
                    }
                }
            }
            break;
        }
        case 'arch': {
            const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const axis = op.axis === 'z' ? 'z' : 'x';
            if (axis === 'x') {
                const span = Math.max(2, bx - ax);
                const mid = (ax + bx) / 2;
                const rad = span / 2;
                for (let x = ax; x <= bx; x++) {
                    const norm = (x - mid) / rad;
                    const archY = ay + Math.round((by - ay) * Math.sqrt(Math.max(0, 1 - norm * norm)));
                    for (let z = az; z <= bz; z++) {
                        for (let y = archY; y <= by; y++) {
                            set(x, y, z, rawBlk);
                        }
                    }
                }
            } else {
                const span = Math.max(2, bz - az);
                const mid = (az + bz) / 2;
                const rad = span / 2;
                for (let z = az; z <= bz; z++) {
                    const norm = (z - mid) / rad;
                    const archY = ay + Math.round((by - ay) * Math.sqrt(Math.max(0, 1 - norm * norm)));
                    for (let x = ax; x <= bx; x++) {
                        for (let y = archY; y <= by; y++) {
                            set(x, y, z, rawBlk);
                        }
                    }
                }
            }
            break;
        }
        case 'spiral_stairs': {
            const cx = clampInt(op.cx ?? op.x1 ?? op.cz, -8, 64, 0);
            const cz = clampInt(op.cz ?? op.z1 ?? op.cx, -8, 64, 0);
            const r = clampInt(op.radius, 1, 6, 2);
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const steps = Math.max(1, by - ay + 1);
            for (let i = 0; i < steps; i++) {
                const angle = (i * Math.PI) / 4;
                const sx = Math.round(cx + Math.cos(angle) * r);
                const sz = Math.round(cz + Math.sin(angle) * r);
                set(sx, ay + i, sz, rawBlk);
                set(sx, ay + i + 1, sz, 'air');
                set(sx, ay + i + 2, sz, 'air');
            }
            break;
        }
        case 'stairs_run': {
            const count = clampInt(op.count, 1, 32, 6);
            const dx = clampInt(op.dx, -1, 1, 0);
            const dy = clampInt(op.dy, -1, 1, 1);
            const dz = clampInt(op.dz, -1, 1, 1);
            for (let i = 0; i < count; i++) {
                set(x1 + dx * i, y1 + dy * i, z1 + dz * i, rawBlk);
            }
            break;
        }
        case 'roof_gable': {
            const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
            const baseY = y1;
            const stairs = normalizeBlockName(op.stairs || op.block, 'spruce_stairs', version);
            const slab = normalizeBlockName(op.slab, 'spruce_slab', version);
            const wall = normalizeBlockName(op.wall, 'oak_planks', version);
            const spanX = bx - ax + 1;
            const spanZ = bz - az + 1;
            if (spanX <= spanZ) {
                const half = Math.floor((spanX - 1) / 2);
                for (let layer = 0; layer <= half; layer++) {
                    const lx = ax + layer, rx = bx - layer, ry = baseY + layer;
                    for (let z = az; z <= bz; z++) {
                        if (lx < rx) {
                            set(lx, ry, z, withState(stairs, { facing: 'east', half: 'bottom' }, version));
                            set(rx, ry, z, withState(stairs, { facing: 'west', half: 'bottom' }, version));
                            if (layer > 0 && (z === az + 1 || z === bz - 1)) {
                                for (let ix = lx + 1; ix < rx; ix++) set(ix, ry, z, wall);
                            }
                        } else {
                            set(lx, ry, z, withState(slab, { type: 'bottom' }, version));
                        }
                    }
                }
            } else {
                const half = Math.floor((spanZ - 1) / 2);
                for (let layer = 0; layer <= half; layer++) {
                    const nz = az + layer, sz = bz - layer, ry = baseY + layer;
                    for (let x = ax; x <= bx; x++) {
                        if (nz < sz) {
                            set(x, ry, nz, withState(stairs, { facing: 'south', half: 'bottom' }, version));
                            set(x, ry, sz, withState(stairs, { facing: 'north', half: 'bottom' }, version));
                            if (layer > 0 && (x === ax + 1 || x === bx - 1)) {
                                for (let iz = nz + 1; iz < sz; iz++) set(x, ry, iz, wall);
                            }
                        } else {
                            set(x, ry, nz, withState(slab, { type: 'bottom' }, version));
                        }
                    }
                }
            }
            break;
        }
    }
}

function applyGeometricOp(writer, op, version, defaultBlock = 'stone_bricks') {
    applySingleGeometricOp(writer, op, version, defaultBlock);
    if (op?.mirror_x) {
        const axis = Number.isFinite(Number(op.mirror_axis_x)) ? Number(op.mirror_axis_x) : 12;
        const mirrorCoord = (v) => v === undefined ? undefined : Math.round(axis * 2 - Number(v));
        const mirrored = {
            ...op,
            mirror_x: false,
            ...(op.x1 !== undefined && { x1: mirrorCoord(op.x1) }),
            ...(op.x2 !== undefined && { x2: mirrorCoord(op.x2) }),
            ...(op.cx !== undefined && { cx: mirrorCoord(op.cx) }),
        };
        applySingleGeometricOp(writer, mirrored, version, defaultBlock);
    }
}

function addFoundationStilts(voxels, block = 'stone_bricks') {
    const lowestByCol = new Map();
    for (const v of voxels.values()) {
        if (v.block === 'air' || v.y > 1) continue;
        const k = `${v.x},${v.z}`;
        const prev = lowestByCol.get(k);
        if (prev === undefined || v.y < prev) lowestByCol.set(k, v.y);
    }
    for (const [k, minY] of lowestByCol.entries()) {
        if (minY > 0) continue;
        const [x, z] = k.split(',').map(Number);
        for (let sy = -3; sy < 0; sy++) {
            const sk = `${x},${sy},${z}`;
            if (!voxels.has(sk)) {
                voxels.set(sk, { x, y: sy, z, block, stilt: true });
            }
        }
    }
}

const VALID_FARM_TYPES = new Set([
    'crop_farm', 'greenhouse', 'sugarcane_farm', 'bamboo_farm',
    'melon_pumpkin_farm', 'animal_barn', 'cactus_farm', 'tree_farm', 'mob_farm',
]);

export function compileFarmBlueprint(blueprint = {}, options = {}) {
    const version = options.version || DEFAULT_MC_VERSION;
    const farmType = VALID_FARM_TYPES.has(blueprint.farm_type) ? blueprint.farm_type : 'crop_farm';
    const crop = normalizeBlockName(blueprint.crop || 'wheat', 'wheat', version);
    const frame = baseBlockOf(normalizeBlockName(blueprint.palette?.frame, 'stripped_oak_log', version));
    const border = baseBlockOf(normalizeBlockName(blueprint.palette?.foundation, 'stone_bricks', version));
    const fence = baseBlockOf(normalizeBlockName(blueprint.palette?.fence, 'oak_fence', version));
    const light = baseBlockOf(normalizeBlockName(blueprint.palette?.light, 'lantern', version));

    const writer = createVoxelWriter(version, 0);
    const { voxels, set, fill } = writer;

    if (farmType === 'greenhouse') {
        const w = clampInt(blueprint.width, 9, 15, 11);
        const d = clampInt(blueprint.depth, 9, 15, 11);
        fill(0, 0, 0, w - 1, 0, d - 1, border);
        fill(1, 0, 1, w - 2, 0, d - 2, 'farmland[moisture=7]');
        // Water channel down middle
        const mx = Math.floor(w / 2);
        for (let z = 1; z < d - 1; z++) {
            if (z === 1 || z === d - 2) set(mx, 0, z, 'oak_planks');
            else {
                set(mx, 0, z, 'water');
                set(mx, 1, z, 'oak_slab[type=bottom]');
            }
        }
        // Plant crops inside
        for (let x = 1; x < w - 1; x++) {
            if (x === mx) continue;
            for (let z = 1; z < d - 1; z++) {
                set(x, 1, z, crop);
            }
        }
        // Glass walls & gable roof
        for (let x = 0; x < w; x++) {
            for (let z = 0; z < d; z++) {
                const perim = x === 0 || x === w - 1 || z === 0 || z === d - 1;
                const corner = (x === 0 || x === w - 1) && (z === 0 || z === d - 1);
                if (!perim) continue;
                for (let y = 1; y <= 3; y++) {
                    set(x, y, z, corner ? withState(frame, { axis: 'y' }, version) : (y === 1 ? border : 'glass'));
                }
            }
        }
        applyGeometricOp(writer, {
            op: 'roof_gable',
            x1: 0, y1: 4, z1: 0, x2: w - 1, z2: d - 1,
            stairs: 'spruce_stairs', slab: 'oak_slab', wall: 'glass',
        }, version);
        // Entrance door + chests + lanterns
        set(mx, 1, d - 1, 'oak_door[facing=north,half=lower]');
        set(mx, 2, d - 1, 'oak_door[facing=north,half=upper]');
        set(mx - 1, 1, d - 2, 'composter');
        set(mx + 1, 1, d - 2, 'chest[facing=north]');
        set(mx, 3, 2, withState(light, { hanging: true }, version));
        set(mx, 3, d - 3, withState(light, { hanging: true }, version));
    } else if (farmType === 'sugarcane_farm' || farmType === 'bamboo_farm') {
        const w = clampInt(blueprint.width, 9, 15, 11);
        const d = clampInt(blueprint.depth, 9, 15, 11);
        const isCane = farmType === 'sugarcane_farm';
        fill(0, 0, 0, w - 1, 0, d - 1, border);
        for (let x = 1; x < w - 1; x++) {
            for (let z = 1; z < d - 1; z++) {
                if (x % 3 === 2) {
                    set(x, 0, z, 'water');
                    set(x, 1, z, 'oak_slab[type=top]');
                } else {
                    set(x, 0, z, isCane ? 'sand' : 'grass_block');
                    set(x, 1, z, isCane ? 'sugar_cane' : 'bamboo');
                    set(x, 2, z, isCane ? 'sugar_cane' : 'bamboo');
                    if (!isCane) set(x, 3, z, 'bamboo');
                }
            }
        }
        for (const [cx, cz] of [[0, 0], [w - 1, 0], [0, d - 1], [w - 1, d - 1]]) {
            set(cx, 1, cz, fence);
            set(cx, 2, cz, light);
        }
        set(1, 1, 0, 'chest[facing=south]');
        set(2, 1, 0, 'barrel[facing=up]');
    } else if (farmType === 'melon_pumpkin_farm') {
        const w = clampInt(blueprint.width, 9, 13, 11);
        const d = clampInt(blueprint.depth, 9, 13, 11);
        fill(0, 0, 0, w - 1, 0, d - 1, border);
        const stem = /pumpkin/i.test(String(blueprint.crop || blueprint.title || '')) ? 'pumpkin_stem' : 'melon_stem';
        for (let x = 1; x < w - 1; x++) {
            for (let z = 1; z < d - 1; z++) {
                if (x === Math.floor(w / 2) && z === Math.floor(d / 2)) {
                    set(x, 0, z, 'water');
                    set(x, 1, z, 'oak_slab[type=bottom]');
                } else if (x % 2 === 1) {
                    set(x, 0, z, 'farmland[moisture=7]');
                    set(x, 1, z, stem);
                } else {
                    set(x, 0, z, 'grass_block');
                }
            }
        }
        for (const [cx, cz] of [[0, 0], [w - 1, 0], [0, d - 1], [w - 1, d - 1]]) {
            set(cx, 1, cz, fence);
            set(cx, 2, cz, light);
        }
        set(Math.floor(w / 2), 1, d - 1, 'oak_fence_gate[facing=north]');
        set(1, 1, d - 1, 'chest[facing=north]');
    } else if (farmType === 'animal_barn') {
        // Timber barn + attached fenced pasture
        const bw = 9, bd = 9;
        fill(0, 0, 0, bw - 1, 0, bd - 1, 'cobblestone');
        fill(1, 0, 1, bw - 2, 0, bd - 2, 'spruce_planks');
        for (let y = 1; y <= 4; y++) {
            for (let x = 0; x < bw; x++) {
                for (let z = 0; z < bd; z++) {
                    if (x === 0 || x === bw - 1 || z === 0 || z === bd - 1) {
                        const corner = (x === 0 || x === bw - 1) && (z === 0 || z === bd - 1);
                        set(x, y, z, corner ? withState(frame, { axis: 'y' }, version) : (y === 1 ? 'cobblestone' : 'spruce_planks'));
                    }
                }
            }
        }
        // Wide barn doorway opening facing south
        fill(3, 1, bd - 1, 5, 3, bd - 1, 'air');
        set(4, 1, bd - 1, 'oak_fence_gate[facing=north]');
        set(3, 1, bd - 1, 'oak_fence');
        set(5, 1, bd - 1, 'oak_fence');
        // Roof
        applyGeometricOp(writer, {
            op: 'roof_gable',
            x1: -1, y1: 5, z1: -1, x2: bw, z2: bd,
            stairs: 'dark_oak_stairs', slab: 'dark_oak_slab', wall: 'spruce_planks',
        }, version);
        // Hay bales, trough, chest, lanterns
        fill(1, 1, 1, 2, 2, 2, 'hay_block');
        set(bw - 2, 1, 1, 'water_cauldron');
        set(bw - 2, 1, 2, 'chest[facing=west]');
        set(4, 4, 4, withState(light, { hanging: true }, version));
        // Attached fenced paddock in front
        fill(0, 0, bd, bw - 1, 0, bd + 6, 'grass_block');
        for (let x = 0; x < bw; x++) {
            for (let z = bd; z <= bd + 6; z++) {
                if (x === 0 || x === bw - 1 || z === bd + 6) {
                    set(x, 1, z, fence);
                }
            }
        }
        set(4, 1, bd + 6, 'oak_fence_gate[facing=north]');
        set(0, 2, bd + 6, light);
        set(bw - 1, 2, bd + 6, light);
    } else if (farmType === 'cactus_farm') {
        const w = 11, d = 11;
        fill(0, 0, 0, w - 1, 0, d - 1, border);
        fill(1, 1, 1, w - 2, 1, d - 2, 'water');
        fill(1, 0, 1, w - 2, 0, d - 2, border);
        // Leave central collection outlet
        set(Math.floor(w / 2), 1, d - 2, 'hopper');
        set(Math.floor(w / 2), 1, d - 1, 'chest[facing=north]');
        for (let x = 2; x <= w - 3; x += 2) {
            for (let z = 2; z <= d - 3; z += 2) {
                set(x, 1, z, border);
                set(x, 2, z, 'sand');
                set(x, 3, z, 'cactus');
                set(x, 4, z, 'cactus');
                if (x + 1 <= w - 3) set(x + 1, 4, z, fence);
            }
        }
    } else if (farmType === 'tree_farm') {
        const w = 13, d = 13;
        fill(0, 0, 0, w - 1, 0, d - 1, 'stone_bricks');
        for (const px of [2, 6, 10]) {
            for (const pz of [2, 6, 10]) {
                set(px, 0, pz, 'grass_block');
                set(px, 1, pz, 'oak_sapling');
            }
        }
        for (const [lx, lz] of [[0, 0], [w - 1, 0], [0, d - 1], [w - 1, d - 1]]) {
            set(lx, 1, lz, fence);
            set(lx, 2, lz, light);
        }
        set(Math.floor(w / 2), 1, d - 1, 'chest[facing=north]');
    } else if (farmType === 'mob_farm') {
        // Classic elevated dark-room mob grinder tower
        // Collection room at base (y = 0..3)
        fill(4, 0, 4, 9, 0, 9, 'cobblestone');
        fill(5, 1, 5, 8, 1, 8, 'hopper');
        set(6, 1, 9, 'chest[facing=south]');
        set(7, 1, 9, 'chest[facing=south]');
        // 2x2 drop chute up to y=19
        for (let y = 1; y <= 19; y++) {
            for (let x = 5; x <= 8; x++) {
                for (let z = 5; z <= 8; z++) {
                    const edge = x === 5 || x === 8 || z === 5 || z === 8;
                    if (edge) set(x, y, z, 'cobblestone');
                }
            }
        }
        // Keep slab gap at y=2 so player can hit safely
        fill(5, 2, 9, 8, 2, 9, 'stone_brick_slab[type=top]');
        // Spawning chamber at y=19..23 (14x14)
        fill(0, 19, 0, 13, 19, 13, 'cobblestone');
        fill(6, 19, 6, 7, 19, 7, 'air'); // drop hole
        // 4 flushing water channels
        fill(6, 19, 1, 7, 19, 5, 'cobblestone');
        fill(6, 20, 1, 7, 20, 1, 'water');
        fill(6, 19, 8, 7, 19, 12, 'cobblestone');
        fill(6, 20, 12, 7, 20, 12, 'water');
        fill(1, 19, 6, 5, 19, 7, 'cobblestone');
        fill(1, 20, 6, 1, 20, 7, 'water');
        fill(8, 19, 6, 12, 19, 7, 'cobblestone');
        fill(12, 20, 6, 12, 20, 7, 'water');
        // Walls & dark ceiling + roof torches
        applyGeometricOp(writer, { op: 'wall_ring', x1: 0, y1: 20, z1: 0, x2: 13, y2: 22, z2: 13, block: 'cobblestone' }, version);
        fill(0, 23, 0, 13, 23, 13, 'cobblestone');
        for (const [tx, tz] of [[1, 1], [12, 1], [1, 12], [12, 12], [6, 6]]) {
            set(tx, 24, tz, 'torch');
        }
    } else {
        // Default: irrigated 9x9 (or 11x11 multi-crop) crop farm with raised border & workstation
        const w = 11, d = 11;
        fill(0, 0, 0, w - 1, 0, d - 1, border);
        fill(1, 0, 1, w - 2, 0, d - 2, 'farmland[moisture=7]');
        const mx = 5, mz = 5;
        set(mx, 0, mz, 'water');
        set(mx, 1, mz, 'oak_slab[type=bottom]');
        const multiCrops = ['wheat', 'carrots', 'potatoes', 'beetroots'];
        const isMixed = !blueprint.crop || /mixed|crop/i.test(String(blueprint.crop));
        for (let x = 1; x < w - 1; x++) {
            for (let z = 1; z < d - 1; z++) {
                if (x === mx && z === mz) continue;
                const plant = isMixed ? multiCrops[Math.floor((x - 1) / 3) % multiCrops.length] : crop;
                set(x, 1, z, plant);
            }
        }
        // Timber border posts, lanterns, fence gate, composter & chest
        for (let x = 0; x < w; x++) {
            for (let z = 0; z < d; z++) {
                if (x === 0 || x === w - 1 || z === 0 || z === d - 1) {
                    const corner = (x === 0 || x === w - 1) && (z === 0 || z === d - 1);
                    set(x, 1, z, corner ? withState(frame, { axis: 'y' }, version) : fence);
                    if (corner) {
                        set(x, 2, z, fence);
                        set(x, 3, z, light);
                    }
                }
            }
        }
        set(mx, 1, d - 1, 'oak_fence_gate[facing=north]');
        set(mx - 1, 1, d - 1, 'composter');
        set(mx + 1, 1, d - 1, 'chest[facing=north]');
        set(mx, 0, d, border);
        set(mx, 0, d + 1, border);
    }

    if (Array.isArray(blueprint.custom_ops)) {
        for (const op of blueprint.custom_ops.slice(0, 32)) {
            applyGeometricOp(writer, op, version, border);
        }
    }

    addFoundationStilts(voxels, border);

    return finalizeVoxelMap(voxels, {
        title: String(blueprint.title || `${farmType.replace('_', ' ')}`),
        category: 'farm',
        style: farmType,
        footprint: farmType,
        roof_type: 'none',
        stories: 1,
        entrance_side: blueprint.entrance_side || 'south',
        version,
    }, { foundation: border, frame, fence, light, crop }, 1);
}

function applyStructurePreset(writer, blueprint, version) {
    applyNamedStructurePreset(writer, applyGeometricOp, blueprint, version);
}

function hasVerticalDiscontinuity(voxels) {
    const ys = new Set();
    let maxY = 0;
    for (const v of voxels.values()) {
        if (v.block === 'air' || v.stilt) continue;
        ys.add(v.y);
        if (v.y > maxY) maxY = v.y;
    }
    if (!ys.has(0) && !ys.has(1)) return true;
    let gap = 0;
    for (let y = 0; y <= maxY; y++) {
        if (ys.has(y)) gap = 0;
        else if (++gap >= 4) return true;
    }
    return false;
}

export function compileStructureBlueprint(blueprint = {}, options = {}) {
    const version = options.version || DEFAULT_MC_VERSION;
    const presetKey = detectStructurePresetKey(`${blueprint.structure_type || ''} ${blueprint.style || ''} ${blueprint.title || ''}`);
    const ops = Array.isArray(blueprint.ops) && blueprint.ops.length > 0
        ? blueprint.ops
        : Array.isArray(blueprint.custom_ops) && blueprint.custom_ops.length > 0
            ? blueprint.custom_ops
            : null;

    let writer = createVoxelWriter(version, 1);
    let usedPreset = false;

    if (ops && blueprint.prefer_preset !== true) {
        for (const op of ops.slice(0, 120)) {
            applyGeometricOp(writer, op, version, 'stone_bricks');
        }
        const solidCount = Array.from(writer.voxels.values()).filter(v => v.block !== 'air').length;
        // Reject collapsed/disconnected LLM ops (e.g. missing y1 on cylinders) and use the MATCHING preset instead
        const hasCollapsedVertical = ops.some(o =>
            ['cylinder', 'cone', 'dome', 'spiral_stairs', 'tapered_cylinder'].includes(o?.op) &&
            o.y1 === undefined && o.y2 === undefined && o.cy === undefined
        );
        if (solidCount < 60 || hasCollapsedVertical || hasVerticalDiscontinuity(writer.voxels)) {
            writer = createVoxelWriter(version, 1);
            applyStructurePreset(writer, blueprint, version);
            usedPreset = true;
        }
    } else {
        applyStructurePreset(writer, blueprint, version);
        usedPreset = true;
    }

    const voxels = writer.voxels;

    if (blueprint.ground_stilts !== false) {
        addFoundationStilts(voxels, 'stone_bricks');
    }

    return finalizeVoxelMap(voxels, {
        title: String(blueprint.title || 'Custom Structure'),
        category: 'structure',
        style: String(blueprint.style || blueprint.structure_type || presetKey),
        structure_type: usedPreset ? presetKey : String(blueprint.structure_type || presetKey),
        footprint: 'custom',
        roof_type: usedPreset ? presetKey : 'custom',
        stories: 1,
        entrance_side: blueprint.entrance_side || 'south',
        version,
    }, blueprint.palette || {}, 1);
}

/**
 * Compiles a high-level blueprint (house, farm, or arbitrary 3D structure) into a validated 3D voxel schematic.
 * Local coordinates: x in [0..size.x-1], y in [-3..size.y-1] (y < 0 are foundation stilts), z in [0..size.z-1].
 */
export function compileBlueprintToSchematic(blueprint = {}, options = {}) {
    const cat = String(blueprint.category || '').toLowerCase();
    if (cat === 'farm' || blueprint.farm_type) {
        return compileFarmBlueprint(blueprint, options);
    }
    if (cat === 'structure' || (Array.isArray(blueprint.ops) && blueprint.ops.length > 0)) {
        return compileStructureBlueprint(blueprint, options);
    }
    return compileHouseBlueprint(blueprint, options);
}

export function compileHouseBlueprint(blueprint = {}, options = {}) {
    const version = options.version || DEFAULT_MC_VERSION;
    const { palette, preset } = resolvePalette(blueprint, version);

    const footprint = VALID_FOOTPRINTS.has(blueprint.footprint) ? blueprint.footprint : 'L_shape';
    const roofType = VALID_ROOF_TYPES.has(blueprint.roof_type) ? blueprint.roof_type : preset.roof_type;
    const entranceSide = VALID_DIRS.has(blueprint.entrance_side) ? blueprint.entrance_side : 'south';

    let width = clampInt(blueprint.width, 9, 19, 13);
    let depth = clampInt(blueprint.depth, 9, 17, 11);
    if (roofType === 'a_frame' && width < 9) width = 9;
    const stories = clampInt(blueprint.stories, 1, 2, 1);
    const storyHeight = clampInt(blueprint.story_height, 4, 5, 4);
    const foundationH = clampInt(blueprint.foundation_height, 1, 2, 1);
    const hasPorch = blueprint.has_porch !== false;
    const hasChimney = blueprint.has_chimney !== false && roofType !== 'modern_flat';
    const hasBalcony = Boolean(blueprint.has_balcony) && stories >= 2;
    const hasGarden = blueprint.has_garden !== false;

    const voxels = new Map(); // "x,y,z" -> { x, y, z, block, stilt? }
    const keyOf = (x, y, z) => `${x},${y},${z}`;
    const set = (x, y, z, block, extra = {}) => {
        const ix = Math.round(x), iy = Math.round(y), iz = Math.round(z);
        const valid = normalizeBlockName(block, 'oak_planks', version);
        const k = keyOf(ix, iy, iz);
        if (valid === 'air' && iy >= foundationH) {
            voxels.delete(k);
            return;
        }
        voxels.set(k, { x: ix, y: iy, z: iz, block: valid, ...extra });
    };
    const get = (x, y, z) => voxels.get(keyOf(Math.round(x), Math.round(y), Math.round(z)));
    const fill = (x1, y1, z1, x2, y2, z2, block, extra = {}) => {
        const [ax, bx] = [Math.min(Math.round(x1), Math.round(x2)), Math.max(Math.round(x1), Math.round(x2))];
        const [ay, by] = [Math.min(Math.round(y1), Math.round(y2)), Math.max(Math.round(y1), Math.round(y2))];
        const [az, bz] = [Math.min(Math.round(z1), Math.round(z2)), Math.max(Math.round(z1), Math.round(z2))];
        for (let y = ay; y <= by; y++) {
            for (let x = ax; x <= bx; x++) {
                for (let z = az; z <= bz; z++) {
                    set(x, y, z, block, extra);
                }
            }
        }
    };

    // Reserve outer margins for roof overhang (1), porch (3), yard/pathway (3)
    const padX = 2;
    const padZFront = hasPorch || hasGarden ? 4 : 2;
    const padZBack = 2;
    const originX = padX;
    const originZ = entranceSide === 'north' ? padZFront : padZBack;

    // Define footprint rectangles in local coords: mainRect + optional wingRect
    const main = {
        x1: originX,
        x2: originX + width - 1,
        z1: originZ,
        z2: originZ + depth - 1,
    };

    const rects = [main];
    let wing = null;
    if (footprint === 'L_shape' && width >= 11 && depth >= 9) {
        // Carve front-right or back-right corner into a true L-shape by keeping main + side wing
        const mainW = Math.max(7, Math.floor(width * 0.62));
        const wingD = Math.max(6, Math.floor(depth * 0.64));
        main.x2 = main.x1 + mainW - 1;
        wing = {
            x1: main.x2,
            x2: originX + width - 1,
            z1: entranceSide === 'north' ? main.z2 - wingD + 1 : main.z1,
            z2: entranceSide === 'north' ? main.z2 : main.z1 + wingD - 1,
        };
        rects.push(wing);
    } else if (footprint === 'T_shape' && width >= 11 && depth >= 9) {
        const wingW = Math.max(6, Math.floor(width * 0.56));
        const barD = Math.max(6, Math.floor(depth * 0.55));
        main.z2 = main.z1 + barD - 1;
        const wx1 = originX + Math.floor((width - wingW) / 2);
        wing = {
            x1: wx1,
            x2: wx1 + wingW - 1,
            z1: main.z2,
            z2: originZ + depth - 1,
        };
        rects.push(wing);
    }

    const insideFootprint = (x, z) =>
        rects.some(r => x >= r.x1 && x <= r.x2 && z >= r.z1 && z <= r.z2);

    const isInterior = (x, z) =>
        insideFootprint(x, z) &&
        (!insideFootprint(x - 1, z) || !insideFootprint(x + 1, z) ||
         !insideFootprint(x, z - 1) || !insideFootprint(x, z + 1) ? false : true);

    const isPerimeter = (x, z) => insideFootprint(x, z) && !isInterior(x, z);

    const isCorner = (x, z) => {
        if (!isPerimeter(x, z)) return false;
        return rects.some(r => (x === r.x1 || x === r.x2) && (z === r.z1 || z === r.z2));
    };

    const allX = rects.flatMap(r => [r.x1, r.x2]);
    const allZ = rects.flatMap(r => [r.z1, r.z2]);
    const minBX = Math.min(...allX), maxBX = Math.max(...allX);
    const minBZ = Math.min(...allZ), maxBZ = Math.max(...allZ);

    const totalWallTop = foundationH + stories * storyHeight + (stories > 1 ? 1 : 0) - 1;
    const estRoofPeak = roofType === 'modern_flat' ? totalWallTop + 4 : totalWallTop + Math.ceil(Math.max(width, depth) / 2) + 4;

    // 1. Air envelope is cleared in one batched clearBox command at build time (avoids bloating schematic JSON)

    // 2. Foundation plinth + stilts (down to y = -3 for sloped ground)
    for (let x = minBX; x <= maxBX; x++) {
        for (let z = minBZ; z <= maxBZ; z++) {
            if (!insideFootprint(x, z)) continue;
            for (let y = 0; y < foundationH; y++) {
                set(x, y, z, y === foundationH - 1 && isInterior(x, z) ? palette.floor : palette.foundation);
            }
            if (isPerimeter(x, z)) {
                for (let sy = -3; sy < 0; sy++) {
                    set(x, sy, z, palette.foundation, { stilt: true });
                }
            }
        }
    }

    // 3. Build each story's walls, timber framing, floor/ceiling
    const storyRanges = [];
    let curY = foundationH;
    for (let s = 0; s < stories; s++) {
        const floorY = curY;
        const wallStart = floorY;
        const wallEnd = floorY + storyHeight - 1;
        storyRanges.push({ story: s + 1, floorY, wallStart, wallEnd });

        // Upper floor deck
        if (s > 0) {
            for (let x = minBX; x <= maxBX; x++) {
                for (let z = minBZ; z <= maxBZ; z++) {
                    if (!insideFootprint(x, z)) continue;
                    // For stepped_modern story 2, shrink upper floor footprint into an open 2nd-story terrace deck
                    if (footprint === 'stepped_modern' && s === 1 && z > main.z1 + Math.floor(depth * 0.68)) {
                        set(x, floorY - 1, z, palette.floor_upper);
                        if (isPerimeter(x, z)) {
                            set(x, floorY, z, palette.fence);
                        }
                        continue;
                    }
                    set(x, floorY - 1, z, isPerimeter(x, z) ? palette.wall_accent : palette.floor_upper);
                }
            }
        }

        // Walls & pillars
        for (let x = minBX; x <= maxBX; x++) {
            for (let z = minBZ; z <= maxBZ; z++) {
                if (!isPerimeter(x, z)) continue;
                // Stepped modern story 2 setback
                if (footprint === 'stepped_modern' && s === 1 && z > main.z1 + Math.floor(depth * 0.68)) continue;

                const corner = isCorner(x, z);
                for (let y = wallStart; y <= wallEnd; y++) {
                    let blk;
                    if (corner) {
                        blk = withState(palette.frame, { axis: 'y' }, version);
                    } else if (y === wallStart) {
                        blk = palette.wall_accent;
                    } else if (y === wallEnd) {
                        const alongX = insideFootprint(x - 1, z) && insideFootprint(x + 1, z);
                        blk = withState(palette.frame, { axis: alongX ? 'x' : 'z' }, version);
                    } else {
                        blk = palette.wall;
                    }
                    set(x, y, z, blk);
                }
            }
        }

        // Carve framed windows on exterior walls (story 1 & 2)
        const carveWindowAt = (x, z, axis, outDir) => {
            const wy1 = wallStart + 1;
            const wy2 = Math.min(wallEnd - 1, wallStart + 2);
            if (wy2 < wy1) return;
            for (let y = wy1; y <= wy2; y++) {
                set(x, y, z, palette.window);
            }
            // Add exterior sill + flower pot on ground floor
            const [dx, dz] = dirDelta(outDir);
            if (s === 0 && wy1 - 1 >= wallStart) {
                set(x + dx, wy1 - 1, z + dz, withState(palette.roof_slab, { type: 'top' }, version));
                if ((x + z) % 2 === 0) {
                    set(x + dx, wy1, z + dz, 'potted_poppy');
                }
            }
        };

        // Place windows along straight outer walls away from corners
        for (const r of rects) {
            // North & South walls of rect
            for (const [z, dir] of [[r.z1, 'north'], [r.z2, 'south']]) {
                for (let x = r.x1 + 2; x <= r.x2 - 2; x++) {
                    if (!isPerimeter(x, z) || isCorner(x, z)) continue;
                    // Leave interior junction clear if adjacent inside
                    if (insideFootprint(x, z + dirDelta(dir)[1])) continue;
                    // Keep window every 3 blocks with 2-wide panes
                    const offset = (x - r.x1) % 4;
                    if (offset === 2 || offset === 3) {
                        carveWindowAt(x, z, 'x', dir);
                    }
                }
            }
            // West & East walls of rect
            for (const [x, dir] of [[r.x1, 'west'], [r.x2, 'east']]) {
                for (let z = r.z1 + 2; z <= r.z2 - 2; z++) {
                    if (!isPerimeter(x, z) || isCorner(x, z)) continue;
                    if (insideFootprint(x + dirDelta(dir)[0], z)) continue;
                    const offset = (z - r.z1) % 4;
                    if (offset === 2 || offset === 3) {
                        carveWindowAt(x, z, 'z', dir);
                    }
                }
            }
        }

        curY = wallEnd + 2; // leaves 1 layer for upper floor/ceiling joists
    }

    // Ceiling / attic floor above top story
    const topWallEnd = storyRanges[storyRanges.length - 1].wallEnd;
    const roofBaseY = topWallEnd + 1;
    for (let x = minBX; x <= maxBX; x++) {
        for (let z = minBZ; z <= maxBZ; z++) {
            if (!insideFootprint(x, z)) continue;
            if (footprint === 'stepped_modern' && stories > 1 && z > main.z1 + Math.floor(depth * 0.68)) continue;
            set(x, roofBaseY, z, isPerimeter(x, z) ? palette.frame : palette.floor_upper);
        }
    }

    // 4. Grand Entrance, Door & Covered Porch
    const doorRect = main;
    let doorX, doorZ;
    if (entranceSide === 'south') {
        doorX = Math.floor((doorRect.x1 + doorRect.x2) / 2);
        doorZ = doorRect.z2;
    } else if (entranceSide === 'north') {
        doorX = Math.floor((doorRect.x1 + doorRect.x2) / 2);
        doorZ = doorRect.z1;
    } else if (entranceSide === 'east') {
        doorX = doorRect.x2;
        doorZ = Math.floor((doorRect.z1 + doorRect.z2) / 2);
    } else {
        doorX = doorRect.x1;
        doorZ = Math.floor((doorRect.z1 + doorRect.z2) / 2);
    }

    const [edx, edz] = dirDelta(entranceSide);
    const doorY = foundationH;
    // Frame around doorway (replace nearby window panes so door is cleanly framed!)
    const perp = edx === 0 ? [1, 0] : [0, 1];
    for (let y = doorY; y <= doorY + 2; y++) {
        set(doorX - perp[0], y, doorZ - perp[1], withState(palette.frame, { axis: 'y' }, version));
        set(doorX + perp[0], y, doorZ + perp[1], withState(palette.frame, { axis: 'y' }, version));
    }
    set(doorX, doorY + 2, doorZ, palette.frame);
    // Clear any window sill/pot right in front of door
    set(doorX + edx, doorY, doorZ + edz, 'air');
    set(doorX + edx, doorY + 1, doorZ + edz, 'air');
    set(doorX + edx, doorY + 2, doorZ + edz, 'air');
    // Double or single door (wide main door with proper facing)
    const doorFacing = oppositeDir(entranceSide);
    set(doorX, doorY, doorZ, withState(palette.door, { facing: doorFacing, half: 'lower', hinge: 'left' }, version));
    set(doorX, doorY + 1, doorZ, withState(palette.door, { facing: doorFacing, half: 'upper', hinge: 'left' }, version));
    // Clear block immediately inside entrance
    set(doorX - edx, doorY, doorZ - edz, 'air');
    set(doorX - edx, doorY + 1, doorZ - edz, 'air');

    if (hasPorch) {
        const porchLen = 2;
        for (let step = 1; step <= porchLen; step++) {
            for (let w = -2; w <= 2; w++) {
                const px = doorX + edx * step + perp[0] * w;
                const pz = doorZ + edz * step + perp[1] * w;
                // Porch deck
                for (let py = 0; py < foundationH; py++) {
                    set(px, py, pz, py === foundationH - 1 ? palette.floor : palette.foundation);
                }
                if (step === porchLen && (w === -2 || w === 2)) {
                    for (let sy = -3; sy < 0; sy++) set(px, sy, pz, palette.foundation, { stilt: true });
                }
                // Clear headroom above porch
                for (let cy = doorY; cy <= doorY + 3; cy++) set(px, cy, pz, 'air');

                // Porch columns & railings on outer corners
                if (Math.abs(w) === 2) {
                    if (step === porchLen) {
                        for (let py = doorY; py <= doorY + 2; py++) {
                            set(px, py, pz, palette.fence);
                        }
                    } else {
                        set(px, doorY, pz, palette.fence);
                    }
                }
                // Porch canopy roof
                set(px, doorY + 3, pz, withState(palette.roof_slab, { type: step === 1 ? 'top' : 'bottom' }, version));
            }
        }
        // Entrance stair + hanging lanterns
        const stepX = doorX + edx * (porchLen + 1);
        const stepZ = doorZ + edz * (porchLen + 1);
        set(stepX, Math.max(0, foundationH - 1), stepZ, withState(palette.roof_stairs, { facing: oppositeDir(entranceSide), half: 'bottom' }, version));
        set(doorX + edx * porchLen + perp[0] * 2, doorY + 2, doorZ + edz * porchLen + perp[1] * 2, withState(palette.light, { hanging: true }, version));
        set(doorX + edx * porchLen - perp[0] * 2, doorY + 2, doorZ + edz * porchLen - perp[1] * 2, withState(palette.light, { hanging: true }, version));

        if (hasGarden) {
            // Front walkway + flower beds flanking porch
            for (let d = porchLen + 2; d <= porchLen + 4; d++) {
                set(doorX + edx * d, 0, doorZ + edz * d, palette.foundation);
            }
            for (const side of [-2, 2]) {
                const gx = doorX + edx * (porchLen + 2) + perp[0] * side;
                const gz = doorZ + edz * (porchLen + 2) + perp[1] * side;
                set(gx, 0, gz, 'grass_block');
                set(gx, 1, gz, side > 0 ? 'poppy' : 'oxeye_daisy');
            }
        }
    }

    // 5. Roof Geometry per box
    const buildGableRoof = (box, baseY) => {
        const bx1 = box.x1 - 1, bx2 = box.x2 + 1;
        const bz1 = box.z1 - 1, bz2 = box.z2 + 1;
        const spanX = bx2 - bx1 + 1;
        const spanZ = bz2 - bz1 + 1;
        const alongZ = spanX <= spanZ; // ridge runs along longer axis

        if (alongZ) {
            const half = Math.floor((spanX - 1) / 2);
            for (let layer = 0; layer <= half; layer++) {
                const ry = baseY + layer;
                const lx = bx1 + layer;
                const rx = bx2 - layer;
                for (let z = bz1; z <= bz2; z++) {
                    if (lx < rx) {
                        set(lx, ry, z, withState(palette.roof_stairs, { facing: 'east', half: 'bottom' }, version));
                        set(rx, ry, z, withState(palette.roof_stairs, { facing: 'west', half: 'bottom' }, version));
                        // Under-eave trim & gable infill
                        if (layer > 0 && (z === bz1 + 1 || z === bz2 - 1)) {
                            for (let ix = lx + 1; ix < rx; ix++) {
                                set(ix, ry, z, layer === 1 && ix === Math.floor((lx + rx) / 2) ? palette.window : palette.wall_accent);
                            }
                        }
                    } else {
                        // Ridge peak
                        set(lx, ry, z, withState(palette.roof_slab, { type: 'bottom' }, version));
                    }
                }
            }
            // If even width, cap the 2-wide peak cleanly
            if (spanX % 2 === 0) {
                const ry = baseY + half + 1;
                const midL = bx1 + half;
                const midR = bx2 - half;
                for (let z = bz1; z <= bz2; z++) {
                    set(midL, ry, z, withState(palette.roof_slab, { type: 'bottom' }, version));
                    set(midR, ry, z, withState(palette.roof_slab, { type: 'bottom' }, version));
                }
            }
        } else {
            const half = Math.floor((spanZ - 1) / 2);
            for (let layer = 0; layer <= half; layer++) {
                const ry = baseY + layer;
                const nz = bz1 + layer;
                const sz = bz2 - layer;
                for (let x = bx1; x <= bx2; x++) {
                    if (nz < sz) {
                        set(x, ry, nz, withState(palette.roof_stairs, { facing: 'south', half: 'bottom' }, version));
                        set(x, ry, sz, withState(palette.roof_stairs, { facing: 'north', half: 'bottom' }, version));
                        if (layer > 0 && (x === bx1 + 1 || x === bx2 - 1)) {
                            for (let iz = nz + 1; iz < sz; iz++) {
                                set(x, ry, iz, layer === 1 && iz === Math.floor((nz + sz) / 2) ? palette.window : palette.wall_accent);
                            }
                        }
                    } else {
                        set(x, ry, nz, withState(palette.roof_slab, { type: 'bottom' }, version));
                    }
                }
            }
            if (spanZ % 2 === 0) {
                const ry = baseY + half + 1;
                const midN = bz1 + half;
                const midS = bz2 - half;
                for (let x = bx1; x <= bx2; x++) {
                    set(x, ry, midN, withState(palette.roof_slab, { type: 'bottom' }, version));
                    set(x, ry, midS, withState(palette.roof_slab, { type: 'bottom' }, version));
                }
            }
        }
    };

    const buildHipRoof = (box, baseY) => {
        let bx1 = box.x1 - 1, bx2 = box.x2 + 1;
        let bz1 = box.z1 - 1, bz2 = box.z2 + 1;
        let layer = 0;
        while (bx2 - bx1 >= 2 && bz2 - bz1 >= 2) {
            const ry = baseY + layer;
            for (let x = bx1; x <= bx2; x++) {
                set(x, ry, bz1, withState(palette.roof_stairs, { facing: 'south', half: 'bottom' }, version));
                set(x, ry, bz2, withState(palette.roof_stairs, { facing: 'north', half: 'bottom' }, version));
            }
            for (let z = bz1 + 1; z < bz2; z++) {
                set(bx1, ry, z, withState(palette.roof_stairs, { facing: 'east', half: 'bottom' }, version));
                set(bx2, ry, z, withState(palette.roof_stairs, { facing: 'west', half: 'bottom' }, version));
            }
            bx1++; bx2--; bz1++; bz2--; layer++;
        }
        // Cap ridge
        const ry = baseY + layer;
        for (let x = bx1; x <= bx2; x++) {
            for (let z = bz1; z <= bz2; z++) {
                set(x, ry, z, withState(palette.roof_slab, { type: 'bottom' }, version));
            }
        }
    };

    const buildPagodaRoof = (box, baseY) => {
        const bx1 = box.x1 - 2, bx2 = box.x2 + 2;
        const bz1 = box.z1 - 2, bz2 = box.z2 + 2;
        // Tier 1 overhanging upturned eaves
        for (let x = bx1; x <= bx2; x++) {
            for (let z = bz1; z <= bz2; z++) {
                const onEdge = x === bx1 || x === bx2 || z === bz1 || z === bz2;
                const onCorner = (x === bx1 || x === bx2) && (z === bz1 || z === bz2);
                if (onCorner) {
                    set(x, baseY + 1, z, withState(palette.roof_slab, { type: 'bottom' }, version));
                } else if (onEdge) {
                    set(x, baseY, z, withState(palette.roof_slab, { type: 'top' }, version));
                }
            }
        }
        buildHipRoof({ x1: box.x1, x2: box.x2, z1: box.z1, z2: box.z2 }, baseY);
        const mx = Math.floor((box.x1 + box.x2) / 2);
        const mz = Math.floor((box.z1 + box.z2) / 2);
        const top = baseY + Math.ceil(Math.min(box.x2 - box.x1, box.z2 - box.z1) / 2) + 1;
        set(mx, top, mz, palette.roof_block);
        set(mx, top + 1, mz, palette.fence);
        set(mx, top + 2, mz, palette.light);
    };

    const buildModernRoof = () => {
        // Overhanging modern parapet + glass skylight + terrace seating
        const rBase = roofBaseY;
        const inUpper = (x, z) => {
            if (!insideFootprint(x, z)) return false;
            if (footprint === 'stepped_modern' && stories > 1 && z > main.z1 + Math.floor(depth * 0.68)) return false;
            return true;
        };
        for (let x = minBX - 1; x <= maxBX + 1; x++) {
            for (let z = minBZ - 1; z <= maxBZ + 1; z++) {
                const inR = inUpper(x, z);
                const nearR = inUpper(x - 1, z) || inUpper(x + 1, z) || inUpper(x, z - 1) || inUpper(x, z + 1);
                if (!inR && !nearR) continue;
                set(x, rBase, z, inR ? palette.roof_block : withState(palette.roof_slab, { type: 'top' }, version));
                if (!inR) {
                    set(x, rBase + 1, z, palette.fence);
                }
            }
        }
        // Central skylight over main room
        const cx = Math.floor((main.x1 + main.x2) / 2);
        const cz = Math.floor((main.z1 + main.z2) / 2);
        for (let dx = -1; dx <= 1; dx++) {
            for (let dz = -1; dz <= 1; dz++) {
                if (inUpper(cx + dx, cz + dz)) set(cx + dx, rBase, cz + dz, 'tinted_glass');
            }
        }
        // Rooftop planters
        set(main.x1 + 1, rBase + 1, main.z1 + 1, 'oak_leaves');
        set(main.x2 - 1, rBase + 1, main.z1 + 1, 'oak_leaves');
    };

    if (roofType === 'modern_flat') {
        buildModernRoof();
    } else if (roofType === 'pagoda') {
        for (const r of rects) buildPagodaRoof(r, roofBaseY);
    } else if (roofType === 'hip') {
        for (const r of rects) buildHipRoof(r, roofBaseY);
    } else {
        // gable or a_frame
        for (const r of rects) buildGableRoof(r, roofBaseY);
    }

    // 6. Chimney + Fireplace (if enabled)
    if (hasChimney) {
        const chX = main.x1;
        const chZ = main.z1 + Math.max(2, Math.floor((main.z2 - main.z1) / 2));
        const chTop = roofBaseY + Math.ceil((main.x2 - main.x1) / 2) + 3;
        for (let y = 0; y <= chTop; y++) {
            set(chX, y, chZ, palette.chimney);
            if (y < roofBaseY) {
                set(chX + 1, y, chZ, palette.chimney);
            }
        }
        // Interior fireplace hearth + smoke at top
        set(chX + 1, foundationH, chZ, withState('campfire', { lit: true }, version));
        set(chX + 1, foundationH + 1, chZ, 'air');
        set(chX, chTop + 1, chZ, withState('campfire', { lit: true }, version));
        set(chX, chTop + 2, chZ, withState(palette.roof_slab, { type: 'bottom' }, version));
    }

    // 7. 2nd-Floor Staircase & Balcony
    if (stories >= 2 && storyRanges.length >= 2) {
        const f1 = storyRanges[0];
        const f2 = storyRanges[1];
        const stairZ = main.z1 + 1;
        const stairStartX = Math.max(main.x1 + 2, main.x2 - storyHeight - 2);
        for (let i = 0; i <= storyHeight; i++) {
            const sx = stairStartX + i;
            const sy = f1.floorY + i;
            if (sx < main.x2) {
                set(sx, sy, stairZ, withState(palette.roof_stairs, { facing: 'east', half: 'bottom' }, version));
                // Clear stairwell opening in ceiling above
                for (let cy = f2.floorY - 1; cy <= f2.floorY + 2; cy++) {
                    set(sx, cy, stairZ, 'air');
                }
            }
        }
        if (hasBalcony) {
            const bZ = main.z2 + 1;
            for (let bx = main.x1 + 1; bx <= main.x2 - 1; bx++) {
                set(bx, f2.floorY - 1, bZ, palette.floor_upper);
                set(bx, f2.floorY - 1, bZ + 1, palette.floor_upper);
                set(bx, f2.floorY, bZ + 1, palette.fence);
            }
            set(doorX, f2.floorY, main.z2, withState(palette.door, { facing: 'north', half: 'lower' }, version));
            set(doorX, f2.floorY + 1, main.z2, withState(palette.door, { facing: 'north', half: 'upper' }, version));
        }
    }

    // 8. Rich Interior Furnishings (never empty!)
    const intX1 = main.x1 + 1;
    const intX2 = main.x2 - 1;
    const intZ1 = main.z1 + 1;
    const intZ2 = main.z2 - 1;
    const fy = foundationH;

    // Central carpet rug
    for (let x = intX1 + 1; x <= intX2 - 1; x++) {
        for (let z = intZ1 + 1; z <= intZ2 - 1; z++) {
            if (Math.abs(x - doorX) <= 1 && Math.abs(z - doorZ) <= 1) continue;
            if (x > intX1 + 1 && x < intX2 - 1 && z > intZ1 + 1 && z < intZ2 - 1) {
                set(x, fy, z, palette.carpet);
            }
        }
    }

    // Bedroom corner (back right)
    if (intX2 - intX1 >= 4 && intZ2 - intZ1 >= 4) {
        const bedX = intX2;
        const bedZ = entranceSide === 'south' ? intZ1 + 1 : intZ2 - 1;
        const bedHeadZ = entranceSide === 'south' ? intZ1 : intZ2;
        const bedFacing = entranceSide === 'south' ? 'north' : 'south';
        set(bedX, fy, bedZ, withState(palette.bed, { facing: bedFacing, part: 'foot' }, version));
        set(bedX, fy, bedHeadZ, withState(palette.bed, { facing: bedFacing, part: 'head' }, version));
        set(bedX - 1, fy, bedHeadZ, withState('barrel', { facing: 'up' }, version));
        set(bedX - 1, fy + 1, bedHeadZ, palette.light);

        // Work / Kitchen corner (back left)
        const wkX = intX1 + 1;
        const wkZ = entranceSide === 'south' ? intZ1 : intZ2;
        const wkFacing = entranceSide === 'south' ? 'south' : 'north';
        set(wkX, fy, wkZ, 'crafting_table');
        set(wkX + 1, fy, wkZ, withState('furnace', { facing: wkFacing }, version));
        set(wkX + 2, fy, wkZ, withState('chest', { facing: wkFacing, type: 'single' }, version));

        // Bookshelf & ceiling lantern lighting
        if (intX2 - intX1 >= 4) {
            const bkZ = Math.min(intZ2 - 1, Math.floor((intZ1 + intZ2) / 2));
            set(intX2, fy, bkZ, 'bookshelf');
            set(intX2, fy + 1, bkZ, 'bookshelf');
            set(intX2, fy + 2, bkZ, 'potted_poppy');
        }
        const midX = Math.floor((intX1 + intX2) / 2);
        const midZ = Math.floor((intZ1 + intZ2) / 2);
        set(midX, fy + storyHeight - 1, midZ, withState(palette.light, { hanging: true }, version));
    }

    // 9. Apply optional LLM custom_ops for imaginative unique features
    if (Array.isArray(blueprint.custom_ops)) {
        for (const op of blueprint.custom_ops.slice(0, 32)) {
            if (!op || !op.block) continue;
            const blk = normalizeBlockName(op.block, palette.wall_accent, version);
            const x1 = clampInt(op.x1, -2, width + 6, 0);
            const y1 = clampInt(op.y1, 0, estRoofPeak + 4, foundationH);
            const z1 = clampInt(op.z1, -4, depth + 6, 0);
            const x2 = clampInt(op.x2 ?? x1, -2, width + 6, x1);
            const y2 = clampInt(op.y2 ?? y1, 0, estRoofPeak + 4, y1);
            const z2 = clampInt(op.z2 ?? z1, -4, depth + 6, z1);
            if (op.op === 'fill') {
                fill(x1, y1, z1, x2, y2, z2, blk);
            } else if (op.op === 'pillar') {
                fill(x1, y1, z1, x1, y2, z1, withState(blk, { axis: 'y' }, version));
            } else if (op.op === 'hollow') {
                for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) {
                    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) {
                        for (let z = Math.min(z1, z2); z <= Math.max(z1, z2); z++) {
                            const onShell = x === x1 || x === x2 || y === y1 || y === y2 || z === z1 || z === z2;
                            set(x, y, z, onShell ? blk : 'air');
                        }
                    }
                }
            } else {
                set(x1, y1, z1, blk);
            }
        }
    }

    return finalizeVoxelMap(
        voxels,
        {
            title: String(blueprint.title || 'Architectural House'),
            category: 'house',
            style: String(blueprint.style || 'cottage'),
            footprint,
            roof_type: roofType,
            stories,
            entrance_side: entranceSide,
            version,
        },
        palette,
        foundationH,
        estRoofPeak,
        true
    );
}

/**
 * 3D greedy cuboid merger per phase: merges contiguous blocks of identical block string
 * into `/fill` boxes so hundreds of structural blocks become a few dozen commands.
 */
export function compressPhaseToCommands(blocks, phase) {
    const items = blocks.filter(b => b.phase === phase && !b.stilt);
    if (items.length === 0) return { fills: [], singles: [] };

    // Do not box-merge multi-part/attached blocks in phase 3
    if (phase >= 3) {
        return { fills: [], singles: items };
    }

    const map = new Map();
    const key = (x, y, z) => `${x},${y},${z}`;
    for (const b of items) {
        map.set(key(b.x, b.y, b.z), b);
    }

    const visited = new Set();
    const fills = [];
    const singles = [];

    for (const b of items) {
        const startKey = key(b.x, b.y, b.z);
        if (visited.has(startKey)) continue;

        // Grow X
        let x2 = b.x;
        while (true) {
            const k = key(x2 + 1, b.y, b.z);
            const nb = map.get(k);
            if (!nb || visited.has(k) || nb.block !== b.block) break;
            x2++;
        }

        // Grow Z across [b.x .. x2]
        let z2 = b.z;
        outerZ: while (true) {
            for (let x = b.x; x <= x2; x++) {
                const k = key(x, b.y, z2 + 1);
                const nb = map.get(k);
                if (!nb || visited.has(k) || nb.block !== b.block) break outerZ;
            }
            z2++;
        }

        // Grow Y across [b.x .. x2] x [b.z .. z2]
        let y2 = b.y;
        outerY: while (true) {
            for (let x = b.x; x <= x2; x++) {
                for (let z = b.z; z <= z2; z++) {
                    const k = key(x, y2 + 1, z);
                    const nb = map.get(k);
                    if (!nb || visited.has(k) || nb.block !== b.block) break outerY;
                }
            }
            y2++;
        }

        const vol = (x2 - b.x + 1) * (y2 - b.y + 1) * (z2 - b.z + 1);
        for (let y = b.y; y <= y2; y++) {
            for (let x = b.x; x <= x2; x++) {
                for (let z = b.z; z <= z2; z++) {
                    visited.add(key(x, y, z));
                }
            }
        }

        if (vol > 1) {
            fills.push({ x1: b.x, y1: b.y, z1: b.z, x2, y2, z2, block: b.block });
        } else {
            singles.push(b);
        }
    }

    return { fills, singles };
}
