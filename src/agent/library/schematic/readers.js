import { validateMcEditStructure, validateSpongeStructure } from './formats.js';
import { isIsolatedNbtTree } from './nbt.js';
import { requireExactJavaRelease } from './registry.js';

const SUPPORTED_FORMATS = new Set(['sponge', 'mcedit']);

function requireOptions(options) {
    if (options === undefined) return {};
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
        throw new TypeError('schematic reader options must be an object');
    }
    return options;
}

function readRegistryVersion(registry) {
    if (typeof registry?.release === 'string') return registry.release;
    return null;
}

function readRegistryDataVersion(registry) {
    const candidates = [registry?.dataVersion, registry?.registry?.version?.dataVersion,
        registry?.version?.dataVersion];
    const defined = candidates.filter((value) => value !== undefined);
    if (defined.some((value) => !Number.isSafeInteger(value) || value <= 0 || value > 0x7fffffff)
        || defined.some((value) => value !== defined[0])) {
        throw new TypeError('active registry DataVersion must be one consistent positive integer');
    }
    return defined[0] ?? null;
}

function requireActiveRegistry(registry, release, declaredDataVersion) {
    if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
        throw new TypeError('active release-matched block registry required');
    }
    if (readRegistryVersion(registry) !== release) {
        throw new Error(`active registry release must exactly match ${release}`);
    }
    const registryDataVersion = readRegistryDataVersion(registry);
    if (declaredDataVersion !== undefined
        && (!Number.isSafeInteger(declaredDataVersion) || declaredDataVersion <= 0 || declaredDataVersion > 0x7fffffff)) {
        throw new TypeError('active DataVersion must be a positive integer');
    }
    if (registryDataVersion !== null && declaredDataVersion !== undefined
        && registryDataVersion !== declaredDataVersion) {
        throw new Error('active registry DataVersion conflicts with the supplied DataVersion');
    }
    const dataVersion = registryDataVersion ?? declaredDataVersion;
    if (dataVersion === undefined || dataVersion === null) {
        throw new Error('active registry DataVersion is required; release aliases cannot establish it');
    }
    return { dataVersion, registry: registry.registry ?? registry };
}

function blockFromRegistry(active, name) {
    if (typeof active.getBlockByName === 'function') return active.getBlockByName(name);
    const blocks = active.blocksByName;
    if (blocks && Object.hasOwn(blocks, name)) return blocks[name];
    return undefined;
}

function parseStateName(rawName, format) {
    if (typeof rawName !== 'string') throw new Error(`${format} palette contains a non-string block state`);
    const match = /^([a-z0-9_.-]+):([a-z0-9_./-]+)(?:\[(.*)\])?$/.exec(rawName);
    if (!match || match[1] !== 'minecraft') {
        throw new Error(`${format} palette contains an unsupported or malformed state "${rawName}"`);
    }
    const properties = Object.create(null);
    const propertyText = match[3] ?? '';
    if (propertyText) {
        for (const entry of propertyText.split(',')) {
            const equals = entry.indexOf('=');
            if (equals <= 0 || equals === entry.length - 1) {
                throw new Error(`${format} palette contains malformed property "${entry}"`);
            }
            const key = entry.slice(0, equals);
            const value = entry.slice(equals + 1);
            if (!/^[a-z0-9_]+$/.test(key) || !/^[a-z0-9_]+$/.test(value) || Object.hasOwn(properties, key)) {
                throw new Error(`${format} palette contains invalid or repeated property "${key}"`);
            }
            properties[key] = value;
        }
    }
    return { name: match[2], properties };
}

function propertyAllowed(definition, value) {
    if (Array.isArray(definition.values)) return definition.values.some((candidate) => String(candidate) === value);
    if (definition.type === 'bool') return value === 'true' || value === 'false';
    return definition.type === 'int' && /^(0|[1-9]\d*)$/.test(value)
        && Number.isSafeInteger(Number(value)) && Number.isSafeInteger(definition.num_values)
        && Number(value) < definition.num_values;
}

function validateActiveState(active, state, sourceLabel) {
    const block = blockFromRegistry(active, state.name);
    if (!block || typeof block !== 'object') {
        throw new Error(`${sourceLabel} uses block minecraft:${state.name} absent from the active registry`);
    }
    const definitions = new Map();
    if (Array.isArray(block.states)) {
        for (const definition of block.states) {
            if (definition && typeof definition.name === 'string' && !definitions.has(definition.name)) {
                definitions.set(definition.name, definition);
            }
        }
    }
    for (const [key, value] of Object.entries(state.properties)) {
        const definition = definitions.get(key);
        if (!definition || !propertyAllowed(definition, value)) {
            throw new Error(`${sourceLabel} block minecraft:${state.name} has an inactive or invalid state ${key}=${value}`);
        }
    }
    return Object.freeze({ name: state.name, properties: Object.freeze({ ...state.properties }) });
}

function ownLegacyMapping(legacyBlocks, id, metadata) {
    if (!legacyBlocks || typeof legacyBlocks !== 'object' || Array.isArray(legacyBlocks)) {
        throw new TypeError('explicit legacy block mapping table required for MCEdit schematics');
    }
    const exactKey = `${id}:${metadata}`;
    if (Object.hasOwn(legacyBlocks, exactKey)) {
        return { value: legacyBlocks[exactKey], uncertain: false };
    }
    const zeroKey = `${id}:0`;
    if (!Object.hasOwn(legacyBlocks, zeroKey)) return { value: undefined, uncertain: false };
    return { value: legacyBlocks[zeroKey], uncertain: true };
}

function parseLegacyMapping(value, id, metadata) {
    if (typeof value !== 'string') {
        throw new Error(`MCEdit block ID/data ${id}:${metadata} has no own supported legacy mapping`);
    }
    const match = /^minecraft:([a-z0-9_./-]+)(?:\[(.*)\])?$/.exec(value);
    if (!match) throw new Error(`MCEdit block ID/data ${id}:${metadata} maps to an unsupported state`);
    const full = `${match[1]}${match[2] === undefined ? '' : `[${match[2]}]`}`;
    return parseStateName(`minecraft:${full}`, 'MCEdit');
}

function legacyStates(structure, options, active) {
    const states = [];
    const indices = [];
    let uncertainCells = 0;
    for (let index = 0; index < structure.volume; index++) {
        let id = structure.blocks[index] & 0xff;
        if (structure.addBlocks) {
            const packed = structure.addBlocks[index >> 1] & 0xff;
            id += (index & 1) ? (packed & 0x0f) << 8 : (packed & 0xf0) << 4;
        }
        const metadata = structure.data[index] & 0xff;
        const mapping = ownLegacyMapping(options.legacyBlocks, id, metadata);
        const state = parseLegacyMapping(mapping.value, id, metadata);
        const checked = validateActiveState(active, state, `MCEdit block ID/data ${id}:${metadata}`);
        let paletteIndex = states.findIndex((candidate) => candidate.name === checked.name
            && JSON.stringify(candidate.properties) === JSON.stringify(checked.properties));
        if (paletteIndex < 0) {
            paletteIndex = states.length;
            states.push(checked);
        }
        indices.push(paletteIndex);
        if (mapping.uncertain) uncertainCells++;
    }
    return { states: Object.freeze(states), indices: Object.freeze(indices), uncertainCells };
}

function validateSponge(parsed, active, options) {
    const structure = validateSpongeStructure(parsed, {
        compilerShape: options.compilerShape ?? false,
        release: options.release,
    });
    if (structure.dataVersion !== active.dataVersion) {
        throw new Error(`Sponge DataVersion ${structure.dataVersion} does not match active registry DataVersion ${active.dataVersion}`);
    }
    const states = structure.states.map((raw) => validateActiveState(active.registry,
        parseStateName(raw, 'Sponge'), 'Sponge'));
    const warnings = structure.shoppingListWarning ? [structure.shoppingListWarning] : [];
    return Object.freeze({ format: 'sponge', version: options.release, dataVersion: structure.dataVersion,
        dims: structure.dims, states: Object.freeze(states), indices: structure.indices,
        ...(structure.offsetPresent ? { offset: structure.offset } : {}),
        ...(structure.anchor === null ? {} : { anchor: structure.anchor }),
        ...(structure.shoppingList ? { shoppingList: structure.shoppingList } : {}),
        warnings: Object.freeze(warnings) });
}

function validateMcEdit(parsed, active, options) {
    const structure = validateMcEditStructure(parsed);
    if (structure.dataVersion === null) {
        throw new Error('MCEdit schematic is missing DataVersion; exact active-release compatibility cannot be established');
    }
    if (structure.dataVersion !== active.dataVersion) {
        throw new Error(`MCEdit DataVersion ${structure.dataVersion} does not match active registry DataVersion ${active.dataVersion}`);
    }
    const mapped = legacyStates(structure, options, active.registry);
    const warnings = mapped.uncertainCells
        ? [Object.freeze({ code: 'legacy-metadata-zero-fallback', uncertainCells: mapped.uncertainCells,
            message: `${mapped.uncertainCells} MCEdit cell(s) used own ID/zero metadata fallback; semantic equivalence is unverified` })]
        : [];
    return Object.freeze({ format: 'mcedit', version: options.release, dataVersion: structure.dataVersion,
        dims: structure.dims, states: mapped.states, indices: mapped.indices,
        warnings: Object.freeze(warnings) });
}

/**
 * Consume only a parsed tree branded by parseBoundedNbt. The caller selects one
 * format and supplies the exact active release registry and DataVersion; the
 * optional injected reader is called only after selected-format validation.
 */
export function readValidatedSchematicTree(tree, version, format, options = {}) {
    if (arguments.length < 3 || arguments.length > 4) {
        throw new TypeError('Expected an isolated NBT tree, exact Java release, selected format, and optional options');
    }
    if (!isIsolatedNbtTree(tree)) {
        throw new TypeError('Expected an isolated tree returned by parseBoundedNbt');
    }
    const release = requireExactJavaRelease(version);
    if (!SUPPORTED_FORMATS.has(format)) throw new TypeError('selected format must be sponge or mcedit');
    const supplied = requireOptions(options);
    const active = requireActiveRegistry(supplied.registry, release, supplied.dataVersion);
    const readerOptions = { ...supplied, release };
    const validated = format === 'sponge'
        ? validateSponge(tree, active, readerOptions)
        : validateMcEdit(tree, active, readerOptions);
    const readers = supplied.readers;
    if (readers !== undefined && (!readers || typeof readers !== 'object' || Array.isArray(readers))) {
        throw new TypeError('injected format readers must be an object');
    }
    const selectedReader = readers && Object.hasOwn(readers, format) ? readers[format] : undefined;
    if (selectedReader === undefined) return validated;
    if (typeof selectedReader !== 'function') throw new TypeError(`injected ${format} reader must be a function`);
    return selectedReader(validated, Object.freeze({ release, dataVersion: active.dataVersion, format }));
}
