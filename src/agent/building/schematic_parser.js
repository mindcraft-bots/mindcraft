import { Buffer } from 'node:buffer';
import nbt from 'prismarine-nbt';
import mcDataFactory from 'minecraft-data';
import {
    compileBlueprintToSchematic,
    finalizeVoxelMap,
    normalizeBlockName,
} from './schematic_compiler.js';

const DEFAULT_MC_VERSION = '1.21.11';

function exactBlock(raw, version) {
    const normalized = normalizeBlockName(raw, null, version);
    if (!normalized) throw new Error('Unknown schematic block ' + raw + ' for Java ' + version);
    return normalized;
}

function isAirName(blockSpec) {
    const base = String(blockSpec || '').split('[')[0].replace(/^minecraft:/, '').toLowerCase();
    return base === 'air' || base === 'cave_air' || base === 'void_air';
}

function formatBlockFromNbtState(entry, version) {
    if (!entry) return null;
    if (typeof entry === 'string') {
        return isAirName(entry) ? null : exactBlock(entry, version);
    }
    const name = String(entry.Name || '').replace(/^minecraft:/, '');
    if (!name || isAirName(name)) return null;
    const props = entry.Properties && typeof entry.Properties === 'object'
        ? Object.entries(entry.Properties).map(([k, v]) => `${k}=${v}`)
        : [];
    const spec = props.length > 0 ? `${name}[${props.join(',')}]` : name;
    return exactBlock(spec, version);
}

function decodeVarints(bytes) {
    const out = [];
    let i = 0;
    while (i < bytes.length) {
        let value = 0;
        let shift = 0;
        while (i < bytes.length) {
            const b = bytes[i++] & 0xff;
            value |= (b & 0x7f) << shift;
            if ((b & 0x80) === 0) break;
            shift += 7;
            if (shift > 35) throw new Error('Malformed Sponge schematic varint.');
        }
        out.push(value);
    }
    return out;
}

function toBigUint64Array(rawLongs) {
    return rawLongs.map(entry => {
        if (typeof entry === 'bigint') return BigInt.asUintN(64, entry);
        if (Array.isArray(entry) && entry.length === 2) {
            const hi = BigInt(entry[0] >>> 0);
            const lo = BigInt(entry[1] >>> 0);
            return (hi << 32n) | lo;
        }
        return BigInt.asUintN(64, BigInt(entry || 0));
    });
}

function unpackLitematicIndices(rawLongs, paletteLen, totalBlocks) {
    const bits = Math.max(2, Math.ceil(Math.log2(Math.max(1, paletteLen))));
    const mask = (1n << BigInt(bits)) - 1n;
    if (!Number.isSafeInteger(totalBlocks) || totalBlocks * bits > rawLongs.length * 64)
        throw new Error('Truncated Litematica block data.');
    const longs = toBigUint64Array(rawLongs);
    const out = new Array(totalBlocks);
    for (let i = 0; i < totalBlocks; i++) {
        const bitIndex = BigInt(i) * BigInt(bits);
        const longIdx = Number(bitIndex >> 6n);
        const bitOffset = Number(bitIndex & 63n);
        const lowWord = longs[longIdx] ?? 0n;
        let val = (lowWord >> BigInt(bitOffset)) & mask;
        if (bitOffset + bits > 64) {
            const highWord = longs[longIdx + 1] ?? 0n;
            const spill = BigInt(64 - bitOffset);
            val |= (highWord << spill) & mask;
        }
        out[i] = Number(val);
    }
    return out;
}

async function parseBinaryNbtSchematic(buffer, filename = '', version = DEFAULT_MC_VERSION) {
    const { parsed } = await nbt.parse(buffer);
    const root = nbt.simplify(parsed);
    const voxels = new Map();
    const put = (x, y, z, block) => {
        if (!block || isAirName(block)) return;
        voxels.set(`${x},${y},${z}`, { x, y, z, block });
    };

    // 1. Sponge .schem v3 (root.Schematic) or v2 (root.Width + Palette + BlockData)
    const sponge = root?.Schematic?.Blocks ? root.Schematic : root;
    if (sponge?.Width != null && sponge?.Height != null && sponge?.Length != null && (sponge.Palette || sponge.Blocks?.Palette)) {
        const width = Number(sponge.Width);
        const height = Number(sponge.Height);
        const length = Number(sponge.Length);
        const rawPalette = sponge.Blocks?.Palette || sponge.Palette;
        const rawData = sponge.Blocks?.Data || sponge.BlockData;
        const idToBlock = {};
        for (const [blockStr, id] of Object.entries(rawPalette || {})) {
            idToBlock[Number(id)] = isAirName(blockStr) ? null : exactBlock(blockStr, version);
        }
        const indices = decodeVarints(rawData || []);
        if (indices.length !== width * height * length || indices.some(id => !Object.hasOwn(idToBlock, id)))
            throw new Error('Incomplete schematic or unknown palette index.');
        for (let y = 0; y < height; y++) {
            for (let z = 0; z < length; z++) {
                for (let x = 0; x < width; x++) {
                    const idx = (y * length + z) * width + x;
                    const blk = idToBlock[indices[idx]];
                    if (blk) put(x, y, z, blk);
                }
            }
        }
        return finalizeVoxelMap(voxels, {
            title: filename ? filename.replace(/\.[^.]+$/, '') : 'Imported Sponge Schematic',
            category: 'imported',
            style: 'schem',
            version,
        }, {}, 0, null, false, true);
    }

    // 2. Litematica .litematic (root.Regions)
    if (root?.Regions && typeof root.Regions === 'object') {
        for (const region of Object.values(root.Regions)) {
            const sx = Math.abs(Number(region?.Size?.x ?? 0));
            const sy = Math.abs(Number(region?.Size?.y ?? 0));
            const sz = Math.abs(Number(region?.Size?.z ?? 0));
            // Litematica stores the selection corner, which can be the maximum.
            const minCorner = axis => Number(region.Position?.[axis] ?? 0) + Math.min(0, Number(region.Size[axis]) + 1);
            const ox = minCorner('x'), oy = minCorner('y'), oz = minCorner('z');
            const palette = (region?.BlockStatePalette || []).map(entry => formatBlockFromNbtState(entry, version));
            const total = sx * sy * sz;
            if (!total || !region?.BlockStates) throw new Error('Incomplete Litematica region.');
            const indices = unpackLitematicIndices(region.BlockStates, palette.length, total);
            for (let y = 0; y < sy; y++) {
                for (let z = 0; z < sz; z++) {
                    for (let x = 0; x < sx; x++) {
                        const idx = (y * sz + z) * sx + x;
                        if (indices[idx] >= palette.length) throw new Error('Unknown Litematica palette index.');
                        const blk = palette[indices[idx]];
                        if (blk) put(ox + x, oy + y, oz + z, blk);
                    }
                }
            }
        }
        return finalizeVoxelMap(voxels, {
            title: String(root?.Metadata?.Name || filename.replace(/\.[^.]+$/, '') || 'Imported Litematic'),
            category: 'imported',
            style: 'litematic',
            version,
        }, {}, 0, null, false, true);
    }

    // 3. Legacy MCEdit .schematic (Blocks byte array + Data byte array)
    if (root?.Width != null && root?.Height != null && root?.Length != null && root?.Blocks) {
        const width = Number(root.Width);
        const height = Number(root.Height);
        const length = Number(root.Length);
        const legacyData = mcDataFactory('1.12.2') || mcDataFactory(version);
        const blocksArr = root.Blocks;
        if (blocksArr.length !== width * height * length) throw new Error('Incomplete legacy schematic.');
        for (let y = 0; y < height; y++) {
            for (let z = 0; z < length; z++) {
                for (let x = 0; x < width; x++) {
                    const idx = (y * length + z) * width + x;
                    const id = blocksArr[idx] & 0xff;
                    if (id === 0) continue;
                    const blkInfo = legacyData.blocks?.[id];
                    const name = exactBlock(blkInfo?.name, version);
                    put(x, y, z, name);
                }
            }
        }
        return finalizeVoxelMap(voxels, {
            title: filename ? filename.replace(/\.[^.]+$/, '') : 'Imported Legacy Schematic',
            category: 'imported',
            style: 'schematic',
            version,
        }, {}, 0, null, false, true);
    }

    throw new Error('Unrecognized NBT schematic format (expected Sponge .schem, Litematica .litematic, or MCEdit .schematic).');
}

function parseJsonSchematicObject(parsed, filename = '', version = DEFAULT_MC_VERSION) {
    // 1. Mindcraft saved wrapper { blueprint, schematic }
    if (parsed?.schematic?.blocks && Array.isArray(parsed.schematic.blocks)) {
        return parseJsonSchematicObject(parsed.schematic, filename, version);
    }

    // 2. Direct schematic object with blocks array (or palette + blocks)
    if (Array.isArray(parsed?.blocks)) {
        const voxels = new Map();
        const palette = Array.isArray(parsed.palette) ? parsed.palette : null;
        for (const item of parsed.blocks) {
            let x, y, z, rawBlock;
            if (Array.isArray(item)) {
                [x, y, z, rawBlock] = item;
                if (typeof rawBlock === 'number' && palette) rawBlock = palette[rawBlock];
            } else if (item && typeof item === 'object') {
                x = item.x; y = item.y; z = item.z;
                rawBlock = item.block ?? item.name ?? item.id ?? (typeof item.p === 'number' && palette ? palette[item.p] : null);
            }
            if (![x, y, z].every(v => v != null && Number.isSafeInteger(Number(v))) || !rawBlock)
                throw new Error('Each block needs integer coordinates and a valid palette entry or block ID.');
            if (isAirName(rawBlock)) continue;
            const blk = exactBlock(String(rawBlock), version);
            const ix = Math.round(Number(x)), iy = Math.round(Number(y)), iz = Math.round(Number(z));
            voxels.set(`${ix},${iy},${iz}`, { x: ix, y: iy, z: iz, block: blk, stilt: item.stilt === true });
        }
        return finalizeVoxelMap(voxels, {
            title: String(parsed.meta?.title || filename.replace(/\.[^.]+$/, '') || 'Pasted JSON Schematic'),
            category: parsed.meta?.category || 'imported',
            style: parsed.meta?.style || 'json',
            version,
        }, parsed.palette || {}, 0, null, !!parsed.clearBox, true);
    }

    // 3. Array at root: [{x, y, z, block}, ...] or [[x, y, z, block], ...]
    if (Array.isArray(parsed)) {
        return parseJsonSchematicObject({ blocks: parsed }, filename, version);
    }

    // 4. Blueprint JSON ({ category, footprint, ops, farm_type, palette, ... })
    if (parsed && typeof parsed === 'object') {
        const bp = parsed.blueprint && typeof parsed.blueprint === 'object' ? parsed.blueprint : parsed;
        if (bp.category || bp.footprint || bp.farm_type || bp.ops || bp.palette || bp.roof_type) {
            return compileBlueprintToSchematic(bp, { version });
        }
    }

    throw new Error('JSON did not match a recognized schematic or blueprint structure.');
}

function parseCoordToken(tok) {
    const t = String(tok || '').trim();
    if (t.startsWith('~')) {
        const rest = t.slice(1);
        return rest === '' ? 0 : Math.round(Number(rest));
    }
    return Math.round(Number(t));
}

function parseCommandsText(text, filename = '', version = DEFAULT_MC_VERSION) {
    const voxels = new Map();
    const lines = text.split(/\r?\n/);
    let matched = 0;

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#') || line.startsWith('//')) continue;

        const setMatch = line.match(/^\/?(?:execute\s+.*?\s+run\s+)?setblock\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/i);
        if (setMatch) {
            const x = parseCoordToken(setMatch[1]);
            const y = parseCoordToken(setMatch[2]);
            const z = parseCoordToken(setMatch[3]);
            const rawBlk = setMatch[4];
            if ([x, y, z].every(Number.isFinite)) {
                matched++;
                if (isAirName(rawBlk)) {
                    voxels.delete(`${x},${y},${z}`);
                } else {
                    const blk = exactBlock(rawBlk, version);
                    voxels.set(`${x},${y},${z}`, { x, y, z, block: blk });
                }
            }
            continue;
        }

        const fillMatch = line.match(/^\/?(?:execute\s+.*?\s+run\s+)?fill\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/i);
        if (fillMatch) {
            const x1 = parseCoordToken(fillMatch[1]), y1 = parseCoordToken(fillMatch[2]), z1 = parseCoordToken(fillMatch[3]);
            const x2 = parseCoordToken(fillMatch[4]), y2 = parseCoordToken(fillMatch[5]), z2 = parseCoordToken(fillMatch[6]);
            const rawBlk = fillMatch[7];
            if (![x1, y1, z1, x2, y2, z2].every(Number.isSafeInteger)) throw new Error('Invalid fill coordinates.');
            const [ax, bx] = [Math.min(x1, x2), Math.max(x1, x2)];
            const [ay, by] = [Math.min(y1, y2), Math.max(y1, y2)];
            const [az, bz] = [Math.min(z1, z2), Math.max(z1, z2)];
            if ((bx - ax + 1) * (by - ay + 1) * (bz - az + 1) > 40000) {
                throw new Error(`Fill region on line "${line.slice(0, 50)}" exceeds 40,000 blocks.`);
            }
            matched++;
            const air = isAirName(rawBlk);
            const blk = air ? 'air' : exactBlock(rawBlk, version);
            for (let y = ay; y <= by; y++) {
                for (let x = ax; x <= bx; x++) {
                    for (let z = az; z <= bz; z++) {
                        if (air) voxels.delete(`${x},${y},${z}`);
                        else voxels.set(`${x},${y},${z}`, { x, y, z, block: blk });
                    }
                }
            }
        }
    }

    if (matched === 0) return null;
    return finalizeVoxelMap(voxels, {
        title: filename ? filename.replace(/\.[^.]+$/, '') : 'Imported Commands Schematic',
        category: 'imported',
        style: 'mcfunction',
        version,
    }, {}, 0, null, false, true);
}

/**
 * Parses a pasted or uploaded schematic in any supported format:
 * - Binary/Base64 NBT (.schem, .litematic, .schematic)
 * - Mindcraft Schematic JSON / Blueprint JSON / Voxel array JSON
 * - /setblock & /fill command lists (.mcfunction / pasted commands)
 */
export async function parseAnySchematic(input, filename = '', version = DEFAULT_MC_VERSION) {
    if (Buffer.isBuffer(input)) {
        // Check gzip magic bytes (1f 8b) or raw NBT
        if ((input[0] === 0x1f && input[1] === 0x8b) || (input[0] === 0x0a && input[1] === 0x00)) {
            return await parseBinaryNbtSchematic(input, filename, version);
        }
        input = input.toString('utf8');
    }

    const raw = String(input || '').trim();
    if (!raw) throw new Error('Schematic input is empty.');

    // Data URI or base64 gzipped NBT
    if (raw.startsWith('data:') && raw.includes('base64,')) {
        const b64 = raw.slice(raw.indexOf('base64,') + 7).trim();
        const buf = Buffer.from(b64, 'base64');
        if (buf[0] === 0x1f && buf[1] === 0x8b || /\.(schem|litematic|schematic)$/i.test(filename)) {
            return await parseBinaryNbtSchematic(buf, filename, version);
        }
        return await parseAnySchematic(buf.toString('utf8'), filename, version);
    }

    if (/^base64:/i.test(raw) || /^H4sI[A-Za-z0-9+/=]+$/.test(raw.replace(/\s+/g, ''))) {
        const b64 = raw.replace(/^base64:/i, '').replace(/\s+/g, '');
        const buf = Buffer.from(b64, 'base64');
        return await parseBinaryNbtSchematic(buf, filename, version);
    }

    // Try JSON (strip optional markdown fences)
    let jsonText = raw;
    if (jsonText.startsWith('```')) {
        jsonText = jsonText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    }
    if (jsonText.startsWith('{') || jsonText.startsWith('[')) {
        try {
            const parsed = JSON.parse(jsonText);
            return parseJsonSchematicObject(parsed, filename, version);
        } catch (err) {
            throw new Error(`Invalid schematic JSON: ${err.message}`);
        }
    }

    // Try /setblock and /fill command list (.mcfunction)
    const cmdSchematic = parseCommandsText(raw, filename, version);
    if (cmdSchematic) return cmdSchematic;

    throw new Error('Could not recognize schematic format. Paste Mindcraft schematic JSON, a blueprint JSON, /setblock or /fill commands, or upload a .json / .mcfunction / .schem / .litematic / .schematic file.');
}
