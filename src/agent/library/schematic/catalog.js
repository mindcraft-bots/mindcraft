import fs from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { resolveSchematicsDirectory } from './config.js';
import { parseBoundedNbt, SCHEMATIC_NBT_LIMIT } from './nbt.js';
import { validateMcEditStructure, validateSpongeStructure } from './formats.js';
import { requireExactJavaRelease } from './registry.js';

const FORMAT_EXTENSIONS = Object.freeze({
    '.schem': 'sponge',
    '.schematic': 'mcedit',
});
function requireSafeSegment(value, label) {
    if (typeof value !== 'string' || !value || value === '.' || value === '..'
        || /[<>:"/\\|?*]/.test(value)
        || value.split('').some((character) => character.charCodeAt(0) <= 0x1f || character.charCodeAt(0) === 0x7f)) {
        throw new TypeError(`safe ${label} required`);
    }
    return value;
}

function containedBy(root, candidate) {
    const relative = path.relative(root, candidate);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function assertNoSymlinkComponents(absolutePath) {
    const parsed = path.parse(absolutePath);
    let current = parsed.root;
    let stat;
    const components = absolutePath.slice(parsed.root.length).split(path.sep).filter(Boolean);
    if (components.length === 0) components.push('');
    for (const component of components) {
        current = path.join(current, component);
        stat = await fs.lstat(current);
        if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${current}`);
    }
    return stat;
}

async function checkedPath(root, candidate) {
    if (!containedBy(root, candidate)) throw new Error('schematic path escapes configured directory');
    const stat = await fs.lstat(candidate);
    if (stat.isSymbolicLink()) throw new Error(`schematic path contains a symbolic link: ${candidate}`);
    const canonical = await fs.realpath(candidate);
    if (!containedBy(root, canonical) || canonical !== candidate) {
        throw new Error(`schematic path is not canonical within configured directory: ${candidate}`);
    }
    return stat;
}

function warning(code, message, directory) {
    return Object.freeze({ code, message, directory });
}

async function readSchematicFile(filePath) {
    const noFollow = fsConstants.O_NOFOLLOW ?? 0;
    const file = await fs.open(filePath, fsConstants.O_RDONLY | noFollow);
    try {
        const stat = await file.stat();
        if (!stat.isFile()) throw new Error('catalogue schematic path is not a regular file');
        if (stat.size > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
        const chunks = [];
        let total = 0;
        while (total <= SCHEMATIC_NBT_LIMIT) {
            const chunk = Buffer.alloc(Math.min(64 * 1024, SCHEMATIC_NBT_LIMIT + 1 - total));
            const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) break;
            total += bytesRead;
            if (total > SCHEMATIC_NBT_LIMIT) throw new RangeError('schematic file exceeds the 32 MiB input limit');
            chunks.push(chunk.subarray(0, bytesRead));
        }
        return Buffer.concat(chunks, total);
    } finally {
        await file.close();
    }
}

async function readDeclaredDimensions(filePath, format) {
    const parsed = await parseBoundedNbt(await readSchematicFile(filePath), 'big');
    const structure = format === 'sponge'
        ? validateSpongeStructure(parsed.parsed)
        : validateMcEditStructure(parsed.parsed);
    const [width, height, depth] = structure.dims;
    return Object.freeze({ width, height, depth });
}

/** Discover version-suffixed compiled files at SCHEMATICS_DIR/<pack>/<name>/<release>.<format>. */
export async function discoverSchematics(options = {}) {
    const configuredDirectory = resolveSchematicsDirectory(options);
    let rootStat;
    try {
        rootStat = await assertNoSymlinkComponents(configuredDirectory);
    } catch (error) {
        if (error?.code === 'ENOENT') {
            return Object.freeze({
                directory: configuredDirectory,
                entries: Object.freeze([]),
                warnings: Object.freeze([warning('missing-directory', 'No local compiled schematics directory is present.', configuredDirectory)]),
            });
        }
        throw error;
    }
    if (!rootStat.isDirectory()) throw new Error(`schematic directory must be a directory: ${configuredDirectory}`);

    const root = await fs.realpath(configuredDirectory);
    if (root !== configuredDirectory) throw new Error(`schematic directory is not canonical: ${configuredDirectory}`);
    const entries = [];

    for (const packName of await fs.readdir(root)) {
        const packPath = path.join(root, packName);
        if (!(await checkedPath(root, packPath)).isDirectory()) continue;
        const pack = requireSafeSegment(packName, 'pack name');

        for (const assetName of await fs.readdir(packPath)) {
            const assetPath = path.join(packPath, assetName);
            if (!(await checkedPath(root, assetPath)).isDirectory()) continue;
            const name = requireSafeSegment(assetName, 'schematic name');

            for (const versionName of await fs.readdir(assetPath)) {
                const filePath = path.join(assetPath, versionName);
                if (!(await checkedPath(root, filePath)).isFile()) continue;
                const extension = path.extname(versionName);
                const format = FORMAT_EXTENSIONS[extension];
                if (!format) continue;
                const version = versionName.slice(0, -extension.length);
                requireExactJavaRelease(version);
                const dimensions = await readDeclaredDimensions(filePath, format);
                entries.push(Object.freeze({ pack, name, version, format, path: filePath, dimensions }));
            }
        }
    }

    entries.sort((left, right) => left.pack.localeCompare(right.pack)
        || left.name.localeCompare(right.name)
        || left.version.localeCompare(right.version)
        || left.format.localeCompare(right.format));
    const warnings = entries.length === 0
        ? [warning('empty-directory', 'The compiled schematics directory contains no versioned schematic files.', root)]
        : [];
    return Object.freeze({
        directory: root,
        entries: Object.freeze(entries),
        warnings: Object.freeze(warnings),
    });
}

function requireSupportedFormat(format) {
    if (format !== undefined && !Object.values(FORMAT_EXTENSIONS).includes(format)) {
        throw new TypeError('supported schematic format required');
    }
    return format;
}

function describeVariants(entries) {
    return [...new Set(entries.map((entry) => `${entry.name}@${entry.version} (${entry.format})`))].join(', ');
}

/** Select one exact pack/name/release; never guess a pack or fall back to another release/format. */
export function selectSchematic(catalog, selection) {
    if (!catalog || !Array.isArray(catalog.entries)) throw new TypeError('schematic catalogue required');
    if (!selection || typeof selection !== 'object') throw new TypeError('schematic selection required');
    const pack = requireSafeSegment(selection.pack, 'pack name');
    const name = requireSafeSegment(selection.name, 'schematic name');
    const version = requireExactJavaRelease(selection.version);
    const format = requireSupportedFormat(selection.format);

    const matches = catalog.entries.filter((entry) => entry.pack === pack
        && entry.name === name
        && entry.version === version
        && (format === undefined || entry.format === format));
    if (matches.length === 0) throw new Error(`schematic variant unavailable: ${pack}/${name}@${version}`);
    if (matches.length > 1) throw new Error(`schematic selection is ambiguous; specify a format: ${pack}/${name}@${version}`);
    return matches[0];
}

/** Resolve one numeric filename prefix inside an explicitly selected pack. */
export function selectSchematicByPrefix(catalog, selection) {
    if (!catalog || !Array.isArray(catalog.entries)) throw new TypeError('schematic catalogue required');
    if (!selection || typeof selection !== 'object') throw new TypeError('schematic selection required');
    const pack = requireSafeSegment(selection.pack, 'pack name');
    if (typeof selection.prefix !== 'string' || !/^\d+$/.test(selection.prefix)) {
        throw new TypeError('numeric schematic filename prefix required as a string');
    }
    const release = selection.release === undefined ? undefined : requireExactJavaRelease(selection.release);
    const format = requireSupportedFormat(selection.format);
    const filenamePrefix = `${selection.prefix}_`;
    const matches = catalog.entries.filter((entry) => entry.pack === pack
        && entry.name.startsWith(filenamePrefix)
        && entry.name.length > filenamePrefix.length
        && (release === undefined || entry.version === release)
        && (format === undefined || entry.format === format));

    if (matches.length === 0) {
        const filters = [release ? `release ${release}` : null, format ? `format ${format}` : null].filter(Boolean).join(' and ');
        throw new Error(`no schematic filename beginning with ${filenamePrefix} in pack ${pack}${filters ? ` for ${filters}` : ''}; check the pack, prefix, release, and format`);
    }
    if (matches.length > 1) {
        const variants = describeVariants(matches);
        const identities = new Set(matches.map((entry) => `${entry.name}\0${entry.version}\0${entry.format}`));
        if (identities.size === 1) {
            throw new Error(`multiple schematic files match prefix ${selection.prefix} in pack ${pack}; remove duplicate catalogue files and retry`);
        }
        throw new Error(`schematic prefix ${selection.prefix} is ambiguous in pack ${pack}${release ? ` at release ${release}` : ''}${format ? ` in format ${format}` : ''}; specify a release and/or format to select one of: ${variants}`);
    }
    return matches[0];
}
