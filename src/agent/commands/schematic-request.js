import { resolveSchematicPlacementOptions } from '../library/schematic/placement-options.js';

const ADDRESS = /^([^,\r\n]{1,64}),\s*(.*)$/s;
const hasControl = (value) => Array.from(value).some((character) => {
    const code = character.codePointAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f);
});
const FORBIDDEN_PUNCTUATION = new Set(['"', '`', '(', ')', '{', '}', '[', ']', ';', '|', '&', '<', '>', '\\']);
const SEGMENT = /^[\p{L}\p{N}_.-]+$/u;
const DIRECTIONS = new Set(['north', 'east', 'south', 'west']);
const MODES = new Set(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
const COMMON_ASSIGNMENTS = new Set(['orientation', 'search', 'radius', 'strategy', 'step', 'bisectDepth', 'x', 'y', 'z',
    'gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits', 'format', 'prefix', 'elevation', 'lift']);
const FIND_ASSIGNMENTS = new Set([...COMMON_ASSIGNMENTS, 'maxTier', 'options', 'minSpacing']);
const BUILD_ASSIGNMENTS = new Set([...COMMON_ASSIGNMENTS, 'mode', 'threshold', 'selection', 'option']);

const POLICY_PHRASES = Object.freeze([
    { phrase: ['demolish', 'and', 'rebuild'], value: 'destructive' },
    { phrase: ['tear', 'down', 'and', 'build'], value: 'destructive' },
    { phrase: ['replace', 'existing'], value: 'destructive' },
    { phrase: ['level', 'the', 'ground'], value: 'grading' },
    { phrase: ['flatten', 'terrain'], value: 'grading' },
    { phrase: ['grade', 'the', 'slope'], value: 'grading' },
    { phrase: ['clear', 'vegetation'], value: 'clearing' },
    { phrase: ['clear', 'plants'], value: 'clearing' },
    { phrase: ['clear', 'grass'], value: 'clearing' },
    { phrase: ['with', 'a', 'foundation'], value: 'raise' },
    { phrase: ['above', 'ground'], value: 'raise' },
    { phrase: ["don't", 'dig'], value: 'delicate' },
    { phrase: ['without', 'clearing'], value: 'delicate' },
    { phrase: ['exact'], value: 'delicate' },
    { phrase: ['delicate'], value: 'delicate' },
    { phrase: ['clearing'], value: 'clearing' },
    { phrase: ['raise'], value: 'raise' },
    { phrase: ['grading'], value: 'grading' },
    { phrase: ['destructive'], value: 'destructive' },
]);
const FILLER_PHRASES = Object.freeze([
    ['could', 'you', 'please'], ['a', 'cozy', 'cottage'], ['cozy', 'cottage'],
    ['a', 'small', 'house'], ['around', 'here'], ['please'], ['for'],
]);

const refused = (message) => ({ kind: 'error', message: `Schematic request refused: ${message}` });
const segment = (value) => typeof value === 'string' && SEGMENT.test(value) && value !== '.' && value !== '..';
const samePhrase = (tokens, index, phrase) => phrase.every((word, offset) => tokens[index + offset]?.toLowerCase() === word);

function parseNumber(value, label) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) {
        return { error: `${label} must be a finite number.` };
    }
    const number = Number(value);
    return Number.isFinite(number) ? { value: number } : { error: `${label} must be a finite number.` };
}

function setElevation(value, params, alias = 'elevation') {
    if (!/^\d+$/.test(value)) return 'elevation must be a nonnegative whole number.';
    let elevation;
    try {
        elevation = resolveSchematicPlacementOptions({ [alias]: Number(value) }, {}).elevation;
    } catch (error) {
        return error.message;
    }
    if (params.elevation !== undefined && params.elevation !== elevation) {
        return 'conflicting elevation phrases or elevation/lift aliases were supplied.';
    }
    params.elevation = elevation;
    return null;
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

function parseInteger(value, key) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) return `option '${key}' must be a safe whole number.`;
    const number = Number(value);
    const valid = {
        radius: () => number <= 16,
        threshold: () => number >= 1 && number <= 4097,
        step: () => number >= 1 && number <= 16,
        bisectDepth: () => number <= 3,
        options: () => number >= 1 && number <= 5,
        minSpacing: () => number >= 2 && number <= 32,
        gradingMaxCut: () => true,
        gradingMaxFill: () => true,
        gradingMaxReads: () => number > 0,
        gradingMaxEdits: () => number > 0,
        option: () => number >= 1 && number <= 5,
    }[key];
    if (!valid?.()) {
        const range = {
            radius: '0 to 16', threshold: '1 to 4097', step: '1 to 16', bisectDepth: '0 to 3',
            options: '1 to 5', minSpacing: '2 to 32', gradingMaxCut: 'a nonnegative safe integer',
            gradingMaxFill: 'a nonnegative safe integer', gradingMaxReads: 'a positive safe integer',
            gradingMaxEdits: 'a positive safe integer', option: '1 to 5',
        }[key];
        return `option '${key}' must be ${range}.`;
    }
    return null;
}

function assign(token, params, seen, action) {
    const equals = token.indexOf('=');
    if (equals <= 0 || equals !== token.lastIndexOf('=')) return `unsupported or trailing syntax '${token}'.`;
    const key = token.slice(0, equals);
    const value = token.slice(equals + 1);
    const allowed = action === 'find' ? FIND_ASSIGNMENTS : BUILD_ASSIGNMENTS;
    if (!allowed.has(key)) return `unsupported option '${key}'.`;
    if (seen.has(key)) return `option '${key}' was supplied more than once.`;
    if (!value) return `option '${key}' requires a value.`;
    if (key === 'elevation' || key === 'lift') {
        const error = setElevation(value, params, key);
        if (error) return error;
        seen.add(key);
        return null;
    }
    seen.add(key);
    if (['x', 'y', 'z'].includes(key)) {
        const parsed = parseNumber(value, `coordinate '${key}'`);
        if (parsed.error) return parsed.error;
        params[key] = parsed.value;
    } else if (['radius', 'threshold', 'step', 'bisectDepth', 'options', 'minSpacing', 'gradingMaxCut',
        'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits', 'option'].includes(key)) {
        const error = parseInteger(value, key);
        if (error) return error;
        params[key] = Number(value);
    } else if (key === 'mode' || key === 'maxTier') {
        if (!MODES.has(value)) return `${key} must be delicate, clearing, raise, grading, or destructive.`;
        params[key] = value;
    } else if (key === 'orientation') {
        if (!DIRECTIONS.has(value)) return 'orientation must be north, east, south, or west.';
        params.orientation = value;
    } else if (key === 'search') {
        if (value !== 'true' && value !== 'false') return 'search must be true or false.';
        params.search = value === 'true';
    } else if (key === 'strategy') {
        if (!['all', 'stepped', 'bisect'].includes(value)) return 'strategy must be all, stepped, or bisect.';
        params.strategy = value;
    } else if (key === 'selection') {
        if (!['first_valid', 'exhaustive'].includes(value)) return 'selection must be first_valid or exhaustive.';
        params.selection = value;
    } else if (key === 'format') {
        if (!['sponge', 'mcedit'].includes(value)) return "format must be 'sponge' or 'mcedit'.";
        params.format = value;
    } else if (key === 'prefix') {
        if (!/^\d+$/.test(value)) return 'prefix must contain only decimal digits.';
        if (params.name !== undefined) return 'provide exactly one of name or numeric prefix.';
        if (params.prefix !== undefined) return 'numeric prefix was supplied more than once.';
        params.prefix = value;
    }
    return null;
}

function selectNaturalSchematic(tokens, action) {
    const working = tokens.slice();
    if (working[0]?.toLowerCase() === 'schematic') working.shift();
    let pack;
    let name;
    let prefix;
    if (/^#?\d+$/.test(working[0] ?? '') && ['of', 'from'].includes(working[1]?.toLowerCase())) {
        prefix = working[0].replace(/^#/, '');
        pack = working[2];
        working.splice(0, 3);
    } else if (action === 'find' && segment(working[0]) && ['of', 'from'].includes(working[1]?.toLowerCase())) {
        name = working[0];
        pack = working[2];
        working.splice(0, 3);
    } else {
        const selector = working[0];
        const slash = selector?.indexOf('/') ?? -1;
        if (slash < 1 || slash === selector.length - 1 || selector.indexOf('/', slash + 1) !== -1) {
            return { error: 'request requires exactly one pack/name selector or numeric prefix from a pack.' };
        }
        pack = selector.slice(0, slash);
        name = selector.slice(slash + 1);
        working.shift();
    }
    if (!segment(pack) || (name !== undefined && !segment(name)) ||
        (prefix !== undefined && !/^\d+$/.test(prefix))) {
        return { error: 'selector must use a safe pack/name or numeric prefix from a safe pack.' };
    }
    return { selector: { pack, ...(name ? { name } : { prefix }), remaining: working } };
}

function parseBangSelector(tokens) {
    if (tokens.length < 2) return { error: 'bang command requires an exact pack and schematic name or numeric prefix.' };
    const [pack, selected, ...remaining] = tokens;
    if (!segment(pack)) return { error: 'bang selector requires a safe exact pack name.' };
    if (selected.startsWith('prefix=')) {
        const prefix = selected.slice('prefix='.length);
        if (!/^\d+$/.test(prefix)) return { error: 'prefix must contain only decimal digits.' };
        return { selector: { pack, prefix, remaining } };
    }
    if (!segment(selected) || selected.includes('/')) return { error: 'bang selector requires an exact name or numeric prefix.' };
    return { selector: { pack, name: selected, remaining } };
}

function parseIndexedSelection(tokens, bang) {
    if (bang) {
        if (tokens.length !== 1 || !/^option=\d+$/.test(tokens[0])) return refused('indexed build accepts only the single option=N argument.');
        const value = Number(tokens[0].slice('option='.length));
        if (!Number.isSafeInteger(value) || value < 1 || value > 5) return refused('option must be a whole number from 1 to 5.');
        return { kind: 'request', commandName: '!buildSchematic', params: { option: value } };
    }
    if (tokens.length !== 2 || !['option', 'spot'].includes(tokens[0].toLowerCase()) || !/^#?\d+$/.test(tokens[1])) {
        return refused('remembered-site selection accepts only build option N, use spot N, or go with N.');
    }
    const value = Number(tokens[1].replace(/^#/, ''));
    if (!Number.isSafeInteger(value) || value < 1 || value > 5) return refused('option must be a whole number from 1 to 5.');
    return { kind: 'request', commandName: '!buildSchematic', params: { option: value } };
}

function parseContinuation(body, bang) {
    const text = body.trim().toLowerCase();
    const exact = /^(?:continue the last schematic|continue building|resume the build|resume building|finish the schematic|finish schematic|continue|resume|finish)$/;
    if (bang ? text !== '' : !exact.test(text)) return refused('continuation accepts no coordinates, options, or trailing syntax.');
    if (!bang && ['continue', 'resume', 'finish'].includes(text)) {
        return refused('continuation requires a complete phrase such as “continue building”.');
    }
    return { kind: 'request', commandName: '!continueSchematic', params: {} };
}

function consumeLeadingFiller(tokens) {
    const result = tokens.slice();
    for (const phrase of FILLER_PHRASES) {
        if (samePhrase(result, 0, phrase)) {
            result.splice(0, phrase.length);
            return result;
        }
    }
    return result;
}

function parseNaturalAction(body) {
    let tokens = body.trim().split(/\s+/).filter(Boolean);
    if (samePhrase(tokens, 0, ['could', 'you', 'please'])) tokens.splice(0, 3);
    else if (tokens[0]?.toLowerCase() === 'please') tokens.shift();

    const lower = tokens.map((token) => token.toLowerCase());
    let action;
    let finderOptions = {};
    let consumed = 0;
    if (lower[0] === 'find') {
        action = 'find'; consumed = 1;
        if (lower[1] === 'a' && lower[2] === 'flat' && lower[3] === 'spot') {
            consumed = 4; finderOptions.search = true;
        } else if (lower[1] === 'a' && lower[2] === 'spot') consumed = 3;
        else if (/^\d+$/.test(tokens[1] ?? '')) {
            if (!Number.isSafeInteger(Number(tokens[1])) || Number(tokens[1]) < 1 || Number(tokens[1]) > 5) {
                return { error: 'site count must be a whole number from 1 to 5.' };
            }
            finderOptions.options = Number(tokens[1]); consumed = 2;
            if (['spots', 'places'].includes(lower[consumed] ?? '')) consumed++;
        }
    } else if (samePhrase(tokens, 0, ['where', 'can', 'you', 'build'])) {
        action = 'find'; consumed = 4;
    } else if (lower[0] === 'check') {
        action = 'find'; consumed = 1;
    } else if (samePhrase(tokens, 0, ['build', 'option'])) {
        return { indexed: true, tokens: tokens.slice(2) };
    } else if (samePhrase(tokens, 0, ['use', 'spot'])) {
        return { indexed: true, tokens: tokens.slice(2), indexedVerb: 'use' };
    } else if (samePhrase(tokens, 0, ['go', 'with'])) {
        return { indexed: true, tokens: tokens.slice(2), indexedVerb: 'go' };
    } else if (lower[0] === 'build') {
        action = 'build'; consumed = 1;
    }
    if (!action) return null;

    tokens = tokens.slice(consumed);
    if (action === 'find' && tokens[0]?.toLowerCase() === 'for') tokens.shift();
    tokens = consumeLeadingFiller(tokens);
    const selected = selectNaturalSchematic(tokens, action);
    if (selected.error) return { error: selected.error };
    return { action, selector: selected.selector, finderOptions };
}

function applyNaturalModifiers(selector, action, params, seen) {
    const tokens = selector.remaining;
    let requestedSearch = false;
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index];
        const lower = token.toLowerCase();
        const elevationPhrase = readElevationPhrase(tokens, index);
        if (elevationPhrase) {
            if (elevationPhrase.error) return elevationPhrase.error;
            if (params.elevation !== undefined) return 'conflicting elevation phrases or elevation/lift aliases were supplied.';
            const error = setElevation(elevationPhrase.value, params);
            if (error) return error;
            seen.add('elevation');
            index += elevationPhrase.consumed - 1;
            continue;
        }
        if (lower === 'at') {
            const coords = tokens.slice(index + 1, index + 4);
            const axes = ['x', 'y', 'z'];
            const labeled = coords.length === 3 && coords.every((part, offset) => part.startsWith(`${axes[offset]}=`));
            const positional = coords.length === 3 && coords.every((part) => !part.includes('='));
            if (!labeled && !positional) return 'at requires exactly three finite coordinates.';
            for (let offset = 0; offset < 3; offset++) {
                const failure = assign(labeled ? coords[offset] : `${axes[offset]}=${coords[offset]}`, params, seen, action);
                if (failure) return failure;
            }
            index += 3;
            continue;
        }
        const policy = POLICY_PHRASES.find(({ phrase }) => samePhrase(tokens, index, phrase));
        if (policy) {
            const key = action === 'find' ? 'maxTier' : 'mode';
            if (seen.has(key)) {
                return key === 'maxTier' ? 'maximum finder tier was supplied more than once.' : 'preparation policy was supplied more than once.';
            }
            seen.add(key);
            params[key] = policy.value;
            index += policy.phrase.length - 1;
            continue;
        }
        if (samePhrase(tokens, index, ['including', 'demolition'])) {
            if (action !== 'find') return 'including demolition is finder-only and cannot authorize a build.';
            if (seen.has('maxTier')) return 'maximum finder tier was supplied more than once.';
            seen.add('maxTier'); params.maxTier = 'destructive'; index++;
            continue;
        }
        if (['search', 'nearby'].includes(lower)) {
            if (seen.has('search')) return 'search was supplied more than once.';
            seen.add('search'); requestedSearch = true; params.search = true;
            continue;
        }
        if (lower === 'facing' || lower === 'rotated' || lower === 'to' && tokens[index + 1]?.toLowerCase() === 'the') {
            const directionIndex = lower === 'to' ? index + 2 : index + 1;
            const direction = tokens[directionIndex]?.toLowerCase();
            if (!DIRECTIONS.has(direction)) return 'orientation must be north, east, south, or west.';
            if (seen.has('orientation')) return 'orientation was supplied more than once.';
            seen.add('orientation'); params.orientation = direction; index = directionIndex;
            continue;
        }
        if (DIRECTIONS.has(lower)) {
            if (seen.has('orientation')) return 'orientation was supplied more than once.';
            seen.add('orientation'); params.orientation = lower; continue;
        }
        if (token.includes('=')) {
            const failure = assign(token, params, seen, action);
            if (failure) return failure;
            continue;
        }
        const filler = FILLER_PHRASES.find((phrase) => samePhrase(tokens, index, phrase));
        if (filler) { index += filler.length - 1; continue; }
        return `unsupported or trailing syntax '${token}'.`;
    }
    const coordinateCount = ['x', 'y', 'z'].filter((key) => seen.has(key)).length;
    if (coordinateCount !== 0 && coordinateCount !== 3) return 'coordinates x, y, and z must be supplied together.';
    if (requestedSearch && params.search === false) return 'search=false conflicts with a search phrase.';
    if (action === 'build' && params.option !== undefined) return 'indexed option selection cannot be combined with a schematic selector or overrides.';
    if (action === 'build' && ['gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits'].some((key) => seen.has(key)) && params.mode !== 'grading') {
        return 'grading budget assignments require mode=grading or a grading policy phrase.';
    }
    return null;
}

function parseBang(message, match) {
    if (message !== message.trim() || Array.from(message).some((character) => FORBIDDEN_PUNCTUATION.has(character)) || hasControl(message)) {
        return refused('bang requests must be a complete command without leading/trailing chat, controls, or command punctuation.');
    }
    const command = match[1].toLowerCase();
    const body = message.slice(match[0].length).trim();
    if (command === 'continueschematic') return parseContinuation(body, true);
    if (command === 'buildschematic' && /^option=/i.test(body)) return parseIndexedSelection(body.split(/\s+/), true);
    const tokens = body ? body.split(/\s+/) : [];
    const action = command === 'findschematicsite' ? 'find' : 'build';
    const selected = parseBangSelector(tokens);
    if (selected.error) return refused(selected.error);
    const params = { pack: selected.selector.pack, ...(selected.selector.name ? { name: selected.selector.name } : { prefix: selected.selector.prefix }) };
    const seen = new Set();
    const assignments = selected.selector.remaining;
    for (const token of assignments) {
        const lower = token.toLowerCase();
        if (DIRECTIONS.has(lower)) {
            if (seen.has('orientation')) return refused('orientation was supplied more than once.');
            seen.add('orientation'); params.orientation = lower; continue;
        }
        const failure = assign(token, params, seen, action);
        if (failure) return refused(failure);
    }
    if (action === 'build' && seen.has('option')) return refused('indexed option selection accepts only !buildSchematic option=N or addressed build option N.');
    const coordinateCount = ['x', 'y', 'z'].filter((key) => seen.has(key)).length;
    if (coordinateCount !== 0 && coordinateCount !== 3) return refused('coordinates x, y, and z must be supplied together.');
    if (action === 'build' && ['gradingMaxCut', 'gradingMaxFill', 'gradingMaxReads', 'gradingMaxEdits'].some((key) => seen.has(key)) && params.mode !== 'grading') {
        return refused('grading budget assignments require mode=grading.');
    }
    return { kind: 'request', commandName: action === 'find' ? '!findSchematicSite' : '!buildSchematic', params };
}

/** Parse addressed public requests, opt-in direct-chat requests, and full-message bang commands. */
export function parseSchematicRequest(message, { botName = '', knownBotNames = [], direct = false } = {}) {
    if (typeof message !== 'string' || !message.length) return { kind: 'no-match' };
    const bang = /^!(buildSchematic|continueSchematic|findSchematicSite)\b/i.exec(message);
    if (bang) return parseBang(message, bang);

    const address = ADDRESS.exec(message);
    if (!address) return direct ? parseNaturalRequest(message.trim()) : { kind: 'no-match' };
    const addressedName = address[1].trim();
    let body = address[2].trimStart();
    while (body && hasControl(body[0])) body = body.slice(1).trimStart();
    const actionStart = /^(?:(?:could\s+you\s+please|please)\s+)?(?:build|continue|resume|finish|find|check|where\s+can\s+you\s+build|use\s+spot|go\s+with)\b/i.test(body);
    if (!actionStart) return { kind: 'no-match' };
    const knownNames = new Set([botName, ...knownBotNames].filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));
    if (!knownNames.has(addressedName.toLowerCase())) return { kind: 'no-match' };
    if (addressedName.toLowerCase() !== String(botName).toLowerCase()) return { kind: 'other-bot' };
    return parseNaturalRequest(body);
}

/** Parse the restricted natural command grammar for direct chats or addressed public requests. */
function parseNaturalRequest(body) {
    const beginsSchematicIntent = /^(?:(?:could\s+you\s+please|please)\s+)?(?:build|continue|resume|finish|find|check|where\s+can\s+you\s+build|use\s+spot|go\s+with)\b/i.test(body);
    if (!beginsSchematicIntent) return { kind: 'no-match' };
    if (hasControl(body) || Array.from(body).some((character) => FORBIDDEN_PUNCTUATION.has(character))) {
        return refused('control characters, programming punctuation, and command fragments are not supported.');
    }

    let normalizedBody = body;
    if (/^(?:could\s+you\s+please|please)\s+(?:continue|resume|finish)\b/i.test(normalizedBody)) {
        normalizedBody = normalizedBody.replace(/^(?:could\s+you\s+please|please)\s+/i, '');
    }
    if (/^(?:continue|resume|finish)\b/i.test(normalizedBody)) return parseContinuation(normalizedBody, false);
    const natural = parseNaturalAction(normalizedBody);
    if (!natural) return { kind: 'no-match' };
    if (natural.error) return refused(natural.error);
    if (natural.indexed) {
        let indexedTokens = natural.indexedVerb ? natural.tokens : ['option', ...natural.tokens];
        if (natural.indexedVerb === 'use' || natural.indexedVerb === 'go') {
            if (indexedTokens.length !== 1) return refused('remembered-site selection accepts only one positive option number.');
            if (natural.indexedVerb === 'use') indexedTokens = ['spot', ...indexedTokens];
            else indexedTokens = ['option', ...indexedTokens];
        }
        const selected = parseIndexedSelection(indexedTokens, false);
        if (selected.kind === 'error') return selected;
        return selected;
    }
    const action = natural.action;
    const { remaining: _remaining, ...selectedParams } = natural.selector;
    const params = { ...selectedParams, ...natural.finderOptions };
    const seen = new Set(Object.keys(natural.finderOptions));
    const failure = applyNaturalModifiers(natural.selector, action, params, seen);
    if (failure) return refused(failure);
    if (action === 'find') {
        if (params.mode !== undefined) return refused('finder policy phrases set maxTier, not build mode.');
        return { kind: 'request', commandName: '!findSchematicSite', params };
    }
    if (params.maxTier !== undefined || params.options !== undefined || params.minSpacing !== undefined) {
        return refused('finder-only options cannot be combined with a build request.');
    }
    return { kind: 'request', commandName: '!buildSchematic', params };
}
