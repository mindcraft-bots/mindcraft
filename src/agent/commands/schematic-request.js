import { resolveSchematicPlacementOptions } from '../library/schematic/placement-options.js';

const ADDRESS = /^([^,\r\n]{1,64}),\s*(.*)$/s;
const hasControl = (value) => Array.from(value).some((character) => {
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
});
const FORBIDDEN_PUNCTUATION = new Set(['"', '`', '(', ')', '{', '}', '[', ']', ';', '|', '&', '<', '>', '\\']);
const FORBIDDEN = /\b(?:find\s*(?:schematic\s*site|a\s+(?:flat\s+)?spot|sites?)|where\s+can\s+you\s+build|option(?:s)?|maxTier|tier|grading|grade|flatten(?:ing)?|destructive|demolish(?:ing)?|demolition|tear\s+down|replace\s+existing|clear\s+site)\b/i;
const SEGMENT = /^[\p{L}\p{N}_.-]+$/u;
const DIRECTIONS = new Set(['north', 'east', 'south', 'west']);
const MODES = new Set(['delicate', 'raise', 'clearing']);
const ALLOWED_ASSIGNMENTS = new Set(['mode', 'orientation', 'search', 'radius', 'threshold', 'strategy', 'step', 'selection', 'bisectDepth', 'elevation', 'lift', 'x', 'y', 'z']);

const refused = (message) => ({ kind: 'error', message: `Schematic request refused: ${message}` });
const segment = (value) => SEGMENT.test(value) && value !== '.' && value !== '..';

function parseNumber(value, label) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
        return { error: `${label} must be a finite number.` };
    }
    const number = Number(value);
    return Number.isFinite(number) ? { value: number } : { error: `${label} must be a finite number.` };
}

function setElevation(value, params, alias = 'elevation') {
    let elevation;
    try {
        elevation = resolveSchematicPlacementOptions({ [alias]: value }, {}).elevation;
    } catch (error) {
        return refused(error.message);
    }
    if (params.elevation !== undefined && params.elevation !== elevation) {
        return refused('conflicting elevation phrases or elevation/lift aliases were supplied.');
    }
    params.elevation = elevation;
    return null;
}

function assign(token, params, seen) {
    const equals = token.indexOf('=');
    if (equals <= 0 || equals !== token.lastIndexOf('=')) return refused(`unsupported or trailing syntax '${token}'.`);
    const key = token.slice(0, equals);
    const value = token.slice(equals + 1);
    if (!ALLOWED_ASSIGNMENTS.has(key)) return refused(`unsupported option '${key}'.`);
    if (seen.has(key)) return refused(`option '${key}' was supplied more than once.`);
    seen.add(key);
    if (!value) return refused(`option '${key}' requires a value.`);
    if (key === 'elevation' || key === 'lift') {
        return setElevation(value, params, key);
    } else if (['x', 'y', 'z'].includes(key)) {
        const parsed = parseNumber(value, `coordinate '${key}'`);
        if (parsed.error) return refused(parsed.error);
        params[key] = parsed.value;
    } else if (['radius', 'threshold', 'step', 'bisectDepth'].includes(key)) {
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return refused(`option '${key}' must be a safe whole number.`);
        params[key] = Number(value);
    } else if (key === 'mode') {
        if (!MODES.has(value)) return refused('mode must be delicate, raise, or clearing.');
        params.mode = value;
    } else if (key === 'orientation') {
        if (!DIRECTIONS.has(value)) return refused('orientation must be north, east, south, or west.');
        params.orientation = value;
    } else if (key === 'search') {
        if (value !== 'true' && value !== 'false') return refused('search must be true or false.');
        params.search = value === 'true';
    } else if (key === 'strategy') {
        if (!['all', 'stepped', 'bisect'].includes(value)) return refused('strategy must be all, stepped, or bisect.');
        params.strategy = value;
    } else if (key === 'selection') {
        if (!['first_valid', 'exhaustive'].includes(value)) return refused('selection must be first_valid or exhaustive.');
        params.selection = value;
    }
    return null;
}

function selectSchematic(tokens, bang) {
    const working = tokens.slice();
    if (working[0]?.toLowerCase() === 'schematic') working.shift();
    let pack;
    let name;
    let prefix;
    if (working[0]?.includes('/')) {
        const parts = working[0].split('/');
        if (parts.length !== 2 || !parts.every(segment)) return { error: 'selector must be an exact pack/name.' };
        [pack, name] = parts;
        working.shift();
    } else if (bang) {
        pack = working.shift();
        if (!segment(pack ?? '')) return { error: 'build requires an exact pack and schematic name or numeric prefix.' };
        const selector = working.shift();
        if (selector?.startsWith('prefix=')) prefix = selector.slice('prefix='.length);
        else name = selector;
    } else {
        let index = 0;
        if (working[index]?.startsWith('#')) working[index] = working[index].slice(1);
        if (/^\d+$/.test(working[index] ?? '') && ['of', 'from'].includes(working[index + 1]?.toLowerCase())) {
            prefix = working[index];
            pack = working[index + 2];
            working.splice(index, 3);
        } else {
            const slash = working[0]?.indexOf('/') ?? -1;
            if (slash < 1 || slash === working[0].length - 1) return { error: 'build requires one exact pack/name or a numeric prefix from a pack.' };
        }
    }
    if (!pack && !name && !prefix) {
        const first = working.shift();
        const slash = first?.indexOf('/') ?? -1;
        if (slash > 0 && slash < first.length - 1) {
            pack = first.slice(0, slash);
            name = first.slice(slash + 1);
        }
    }
    if (!pack && name === undefined) {
        const selector = working.shift();
        const slash = selector?.indexOf('/') ?? -1;
        if (slash > 0 && slash < selector.length - 1) {
            pack = selector.slice(0, slash);
            name = selector.slice(slash + 1);
        }
    }
    if (!pack || !segment(pack) || (Boolean(name) === Boolean(prefix)) || (name && !segment(name)) ||
        (prefix && !/^\d+$/.test(prefix))) return { error: 'build requires an exact pack and exactly one schematic name or numeric prefix.' };
    return { pack, ...(name ? { name } : { prefix }), remaining: working };
}

const ELEVATION_PREFIXES = Object.freeze([
    ['at', 'height'], ['lift'], ['elevate'], ['elevation'], ['altitude'],
    ['in', 'the', 'air'], ['на', 'висоті'], ['підніми', 'на'], ['підняти', 'на'],
    ['висота'], ['у', 'повітрі', 'на'],
]);

function readElevationPhrase(tokens, index) {
    const lower = tokens.map((token) => token.toLowerCase());
    for (const prefix of ELEVATION_PREFIXES) {
        if (!prefix.every((word, offset) => lower[index + offset] === word)) continue;
        const numberIndex = index + prefix.length;
        if (tokens[numberIndex] === undefined) return { matched: true, error: 'elevation phrase requires a number.' };
        return { matched: true, value: tokens[numberIndex], consumed: prefix.length + 1 };
    }

    if (lower[index] === 'на' && lower[index + 2] === 'блоків' && lower[index + 3] === 'вгору') {
        if (tokens[index + 1] === undefined) return { matched: true, error: 'elevation phrase requires a number.' };
        return { matched: true, value: tokens[index + 1], consumed: 4 };
    }
    if (lower[index + 1] === 'blocks' &&
        (lower[index + 2] === 'high' || (lower[index + 2] === 'above' && lower[index + 3] === 'ground'))) {
        return { matched: true, value: tokens[index], consumed: lower[index + 2] === 'high' ? 3 : 4 };
    }
    return null;
}

function parseBuild(body, bang, commandName = '!buildSchematic') {
    if (FORBIDDEN.test(body)) return refused('finder, option/tier, grading, and destructive requests are not supported.');
    if (Array.from(body).some((character) => FORBIDDEN_PUNCTUATION.has(character)) || hasControl(body)) {
        return refused('quotes, control characters, programming punctuation, and command fragments are not supported.');
    }
    let tokens = body.trim().split(/\s+/).filter(Boolean);
    if (!bang && /^build$/i.test(tokens[0] ?? '')) tokens.shift();
    const selector = selectSchematic(tokens, bang);
    if (selector.error) return refused(selector.error);
    tokens = selector.remaining;
    const params = { pack: selector.pack, ...(selector.name ? { name: selector.name } : { prefix: selector.prefix }) };
    const seen = new Set();
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const lower = token.toLowerCase();
        const elevationPhrase = readElevationPhrase(tokens, index);
        if (elevationPhrase) {
            if (elevationPhrase.error) return refused(elevationPhrase.error);
            const failure = setElevation(elevationPhrase.value, params);
            if (failure) return failure;
            index += elevationPhrase.consumed - 1;
        } else if (lower === 'at') {
            const coords = tokens.slice(index + 1, index + 4);
            const labeled = coords.every((part, offset) => part.startsWith(`${['x', 'y', 'z'][offset]}=`));
            const positional = coords.every((part) => !part.includes('='));
            if (coords.length !== 3 || (!labeled && !positional)) return refused('at requires exactly three finite coordinates.');
            for (let offset = 0; offset < 3; offset++) {
                const failure = assign(labeled ? coords[offset] : `${['x', 'y', 'z'][offset]}=${coords[offset]}`, params, seen);
                if (failure) return failure;
            }
            index += 3;
        } else if (MODES.has(lower)) {
            if (seen.has('mode')) return refused('placement policy was supplied more than once.');
            seen.add('mode');
            params.mode = lower;
        } else if (DIRECTIONS.has(lower) || ['facing', 'rotated'].includes(lower)) {
            const direction = ['facing', 'rotated'].includes(lower) ? tokens[++index]?.toLowerCase() : lower;
            if (!DIRECTIONS.has(direction)) return refused('orientation must be north, east, south, or west.');
            if (seen.has('orientation')) return refused('orientation was supplied more than once.');
            seen.add('orientation');
            params.orientation = direction;
        } else if (['search', 'nearby'].includes(lower)) {
            if (seen.has('search')) return refused('search was supplied more than once.');
            seen.add('search');
            params.search = true;
        } else if (token.includes('=')) {
            const failure = assign(token, params, seen);
            if (failure) return failure;
        } else if (['please', 'the', 'schematic'].includes(lower)) {
            continue;
        } else {
            return refused(`unsupported or trailing syntax '${token}'.`);
        }
    }
    const coordinateCount = ['x', 'y', 'z'].filter((key) => seen.has(key)).length;
    if (coordinateCount !== 0 && coordinateCount !== 3) return refused('coordinates x, y, and z must be supplied together.');
    return { kind: 'request', commandName, params };
}

function parseAddressedFinder(body) {
    const prefixes = [
        /^where\s+can\s+you\s+build\s+/i,
        /^find\s+(?:a\s+)?(?:flat\s+)?spot\s+for\s+/i,
        /^find\s+for\s+/i,
        /^find\s+/i,
        /^check\s+(?:site\s+)?(?:for\s+)?/i,
    ];
    for (const prefix of prefixes) {
        if (prefix.test(body)) return parseBuild(body.replace(prefix, ''), false, '!findSchematicSite');
    }
    return refused('finder request requires an exact schematic selector.');
}

function parseNaturalRequest(body) {
    const beginsSchematicIntent = /^(?:build|continue|resume|finish|find|check|where\s+can\s+you\s+build)\b/i.test(body);
    if (!beginsSchematicIntent) return { kind: 'no-match' };
    if (/^(?:find|check|where\s+can\s+you\s+build)\b/i.test(body)) return parseAddressedFinder(body);
    if (hasControl(body)) return refused('control characters are not supported.');
    if (/^(?:continue|resume|finish)\b/i.test(body)) return parseContinue(body, false);
    if (/^build\b/i.test(body)) body = body.replace(/^build\s*/i, '');
    return parseBuild(body, false);
}

function parseContinue(body, bang) {
    const text = body.trim().toLowerCase();
    if (bang ? text !== '' : !/^(?:(?:continue|resume|finish)(?:\s+(?:the\s+last\s+schematic|building|the\s+build|the\s+schematic))?)$/.test(text)) {
        return refused('continuation accepts no coordinates, options, or trailing syntax.');
    }
    return { kind: 'request', commandName: '!continueSchematic', params: {} };
}

/** Parse public requests only when addressed; direct-channel requests may omit this bot's name. */
export function parseSchematicRequest(message, { botName = '', knownBotNames = [], direct = false } = {}) {
    if (typeof message !== 'string' || !message.length) return { kind: 'no-match' };
    const trimmed = message.trim();
    const bang = /^!(buildSchematic|continueSchematic|findSchematicSite)\b/i.exec(trimmed);
    if (bang) {
        if (bang[1].toLowerCase() === 'continueschematic') return parseContinue(trimmed.slice(bang[0].length), true);
        return parseBuild(trimmed.slice(bang[0].length), true,
            bang[1].toLowerCase() === 'findschematicsite' ? '!findSchematicSite' : '!buildSchematic');
    }
    const address = ADDRESS.exec(message);
    if (!address) return direct ? parseNaturalRequest(trimmed) : { kind: 'no-match' };
    const addressedName = address[1].trim();
    let body = address[2].trimStart();
    while (body && hasControl(body[0])) body = body.slice(1).trimStart();
    const beginsSchematicIntent = /^(?:build|continue|resume|finish|find|check|where\s+can\s+you\s+build)\b/i.test(body);
    if (!beginsSchematicIntent) return { kind: 'no-match' };
    const knownNames = new Set([botName, ...knownBotNames].filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));
    if (!knownNames.has(addressedName.toLowerCase())) return { kind: 'no-match' };
    if (addressedName.toLowerCase() !== String(botName).toLowerCase()) return { kind: 'other-bot' };
    return parseNaturalRequest(body);
}
