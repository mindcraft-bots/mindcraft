import settings from '../../settings.js';

const MAX_SEARCH_RADIUS = 16;
const SEARCH_ENABLED_DEFAULT_RADIUS = 12;
export const MAX_SCHEMATIC_ELEVATION = 128;

export const DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS = Object.freeze(Object.defineProperty({
    mode: 'delicate',
    continuationPolicy: 'ask',
    radius: 4,
    threshold: 9,
    strategy: 'stepped',
    step: 2,
    selection: 'first_valid',
    bisectDepth: 2,
    options: 1,
    maxTier: 'grading',
    minSpacing: 6,
    gradingMaxCut: 2,
    gradingMaxFill: 2,
    gradingMaxReads: 16_384,
    gradingMaxEdits: 128,
}, 'elevation', { value: 0, enumerable: false }));

export const SCHEMATIC_PLACEMENT_MODES = Object.freeze([
    'delicate', 'clearing', 'raise', 'grading', 'destructive',
]);

const OPTION_DEFINITIONS = Object.freeze([
    { argument: 'mode', setting: 'schematic_placement_mode', fallback: 'mode' },
    { argument: 'continuationPolicy', setting: 'schematic_continuation_policy', fallback: 'continuationPolicy' },
    { argument: 'elevation', setting: null, fallback: 'elevation' },
    { argument: 'radius', setting: 'schematic_search_radius', fallback: 'radius' },
    { argument: 'threshold', setting: 'schematic_search_threshold', fallback: 'threshold' },
    { argument: 'strategy', setting: 'schematic_search_strategy', fallback: 'strategy' },
    { argument: 'step', setting: 'schematic_search_step', fallback: 'step' },
    { argument: 'selection', setting: 'schematic_search_policy', fallback: 'selection' },
    { argument: 'bisectDepth', setting: 'schematic_search_bisect_depth', fallback: 'bisectDepth' },
    { argument: 'options', setting: 'schematic_search_options', fallback: 'options' },
    { argument: 'maxTier', setting: 'schematic_search_max_tier', fallback: 'maxTier' },
    { argument: 'minSpacing', setting: 'schematic_search_min_spacing', fallback: 'minSpacing' },
    { argument: 'gradingMaxCut', setting: 'schematic_grading_max_cut', fallback: 'gradingMaxCut' },
    { argument: 'gradingMaxFill', setting: 'schematic_grading_max_fill', fallback: 'gradingMaxFill' },
    { argument: 'gradingMaxReads', setting: 'schematic_grading_max_reads', fallback: 'gradingMaxReads' },
    { argument: 'gradingMaxEdits', setting: 'schematic_grading_max_edits', fallback: 'gradingMaxEdits' },
]);

const ALLOWED_ARGUMENTS = new Set(OPTION_DEFINITIONS.map(({ argument }) => argument));
ALLOWED_ARGUMENTS.add('lift');
const ALLOWED_SETTINGS = new Set([
    'schematic_placement_mode',
    ...OPTION_DEFINITIONS.slice(1).map(({ setting }) => setting).filter(Boolean),
]);

export class SchematicPlacementOptionsError extends TypeError {
    constructor(code, field, message) {
        super(message);
        this.name = 'SchematicPlacementOptionsError';
        this.code = code;
        this.field = field;
    }
}

function fail(code, field, message) {
    throw new SchematicPlacementOptionsError(code, field, message);
}

function validateValue(argument, value, source) {
    const definition = OPTION_DEFINITIONS.find(({ argument: key }) => key === argument);
    const label = source === 'settings' ? `setting ${definition.setting}` : `option ${argument}`;
    if (argument === 'mode') {
        if (!SCHEMATIC_PLACEMENT_MODES.includes(value)) {
            fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
                `${label} must be delicate, clearing, raise, grading, or destructive`);
        }
        return;
    }
    if (argument === 'continuationPolicy') {
        if (!['ask', 'allow', 'deny', 'off'].includes(value)) {
            fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
                `${label} must be ask, allow, deny, or off`);
        }
        return;
    }
    if (argument === 'maxTier') {
        if (!SCHEMATIC_PLACEMENT_MODES.includes(value)) {
            fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
                `${label} must be delicate, clearing, raise, grading, or destructive`);
        }
        return;
    }
    if (argument === 'elevation') {
        const valid = Number.isSafeInteger(value) && value >= 0 && value <= MAX_SCHEMATIC_ELEVATION;
        if (!valid) {
            fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
                `${label} must be an integer from 0 to ${MAX_SCHEMATIC_ELEVATION}`);
        }
        return;
    }

    const valid = {
        radius: () => Number.isSafeInteger(value) && value >= 0 && value <= MAX_SEARCH_RADIUS,
        threshold: () => Number.isSafeInteger(value) && value >= 1 && value <= 4097,
        strategy: () => ['all', 'stepped', 'bisect'].includes(value),
        step: () => Number.isSafeInteger(value) && value >= 1 && value <= 16,
        selection: () => ['first_valid', 'exhaustive'].includes(value),
        bisectDepth: () => Number.isSafeInteger(value) && value >= 0 && value <= 3,
        options: () => Number.isSafeInteger(value) && value >= 1 && value <= 5,
        minSpacing: () => Number.isSafeInteger(value) && value >= 2 && value <= 32,
        gradingMaxCut: () => Number.isSafeInteger(value) && value >= 0,
        gradingMaxFill: () => Number.isSafeInteger(value) && value >= 0,
        gradingMaxReads: () => Number.isSafeInteger(value) && value > 0,
        gradingMaxEdits: () => Number.isSafeInteger(value) && value > 0,
    }[argument]();
    if (!valid) {
        const ranges = {
            radius: `an integer from 0 to ${MAX_SEARCH_RADIUS}`,
            threshold: 'an integer from 1 to 4097',
            strategy: 'all, stepped, or bisect',
            step: 'an integer from 1 to 16',
            selection: 'first_valid or exhaustive',
            bisectDepth: 'an integer from 0 to 3',
            options: 'an integer from 1 to 5',
            minSpacing: 'an integer from 2 to 32',
            gradingMaxCut: 'a nonnegative safe integer',
            gradingMaxFill: 'a nonnegative safe integer',
            gradingMaxReads: 'a positive safe integer',
            gradingMaxEdits: 'a positive safe integer',
        };
        fail(source === 'settings' ? 'SCHEMATIC_INVALID_CONFIG' : 'SCHEMATIC_INVALID_OPTION', argument,
            `${label} must be ${ranges[argument]}`);
    }
}

function requireObject(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError(`${label} must be an object`);
    }
}

function rejectUnsupportedParameters(namedArgs, config) {
    for (const key of Object.keys(namedArgs)) {
        if (!ALLOWED_ARGUMENTS.has(key)) {
            fail('SCHEMATIC_INVALID_OPTION', key, `Unsupported schematic option: ${key}`);
        }
    }
    for (const key of Object.keys(config)) {
        if (key.startsWith('schematic_') && !ALLOWED_SETTINGS.has(key)) {
            fail('SCHEMATIC_INVALID_CONFIG', key, `Unsupported schematic setting: ${key}`);
        }
    }
    if (config.schematics_dir !== undefined && config.schematics_dir !== null
        && typeof config.schematics_dir !== 'string') {
        fail('SCHEMATIC_INVALID_CONFIG', 'schematics_dir', 'setting schematics_dir must be a path string');
    }
}

/** Resolve command options over local settings over built-ins, validating every configured value first. */
export function resolveSchematicPlacementOptions(namedArgs = {}, config = settings, { search = false } = {}) {
    requireObject(namedArgs, 'named schematic options');
    requireObject(config, 'schematic settings');
    rejectUnsupportedParameters(namedArgs, config);

    // A bad local value is a configuration error even when a command supplies an override.
    for (const { argument, setting } of OPTION_DEFINITIONS) {
        if (!setting) continue;
        const configuredValue = config[setting];
        if (configuredValue !== undefined && configuredValue !== null) {
            validateValue(argument, configuredValue, 'settings');
        }
    }

    const resolved = {};
    const sources = {};
    for (const { argument, setting, fallback } of OPTION_DEFINITIONS) {
        const hasElevation = namedArgs.elevation !== undefined && namedArgs.elevation !== null;
        const hasLift = namedArgs.lift !== undefined && namedArgs.lift !== null;
        let explicitValue = argument === 'elevation'
            ? (hasElevation ? normalizeElevation(namedArgs.elevation, 'elevation')
                : hasLift ? normalizeElevation(namedArgs.lift, 'lift') : undefined)
            : namedArgs[argument];
        const configuredValue = setting ? config[setting] : undefined;
        if (argument === 'elevation' && hasElevation && hasLift) {
            const liftValue = normalizeElevation(namedArgs.lift, 'lift');
            if (explicitValue !== liftValue) {
                fail('SCHEMATIC_CONFLICTING_OPTION', 'elevation', 'options elevation and lift must have the same value');
            }
        }
        if (explicitValue !== undefined && explicitValue !== null) {
            if (argument !== 'elevation') validateValue(argument, explicitValue, 'argument');
            resolved[argument] = explicitValue;
            sources[argument] = 'argument';
        } else if (configuredValue !== undefined && configuredValue !== null) {
            resolved[argument] = configuredValue;
            sources[argument] = 'settings';
        } else {
            resolved[argument] = argument === 'radius' && search === true
                ? Math.min(SEARCH_ENABLED_DEFAULT_RADIUS, MAX_SEARCH_RADIUS)
                : DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[fallback];
            sources[argument] = 'default';
        }
    }

    const hasExplicitElevation = sources.elevation === 'argument';
    if (!hasExplicitElevation) {
        delete resolved.elevation;
        delete sources.elevation;
    }
    const result = {
        ...resolved,
        modeSource: sources.mode,
        sources: Object.freeze(sources),
        allowsReviewedVegetationClearing: resolved.mode === 'clearing',
    };
    if (!hasExplicitElevation) Object.defineProperty(result, 'elevation', { value: 0, enumerable: false });
    return Object.freeze(result);
}

function normalizeElevation(value, alias) {
    const normalized = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (!Number.isSafeInteger(normalized) || normalized < 0 || normalized > MAX_SCHEMATIC_ELEVATION) {
        fail('SCHEMATIC_INVALID_OPTION', alias,
            `option ${alias} must be an integer from 0 to ${MAX_SCHEMATIC_ELEVATION}`);
    }
    return normalized;
}
