import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import settings from '../../settings.js';
import {
    DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
    resolveSchematicPlacementOptions,
} from '../../src/agent/library/schematic/placement-options.js';

const SEARCH_SETTING_KEYS = [
    'schematic_search_radius',
    'schematic_search_threshold',
    'schematic_search_strategy',
    'schematic_search_step',
    'schematic_search_policy',
    'schematic_search_bisect_depth',
];

const CORE_SETTING_KEYS = ['schematics_dir', 'schematic_placement_mode', ...SEARCH_SETTING_KEYS];

test('core settings remain inert and the resolver uses the three-policy defaults', () => {
    assert.ok(CORE_SETTING_KEYS.every((key) => !Object.hasOwn(settings, key)));
    assert.deepEqual(resolveSchematicPlacementOptions(), {
        ...DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS,
        modeSource: 'default',
        sources: {
            mode: 'default', radius: 'default', threshold: 'default', strategy: 'default',
            step: 'default', selection: 'default', bisectDepth: 'default',
        },
        allowsReviewedVegetationClearing: false,
    });
});

test('settings.js documents only the core content root, policy, and six search settings', async () => {
    const source = await readFile(new URL('../../settings.js', import.meta.url), 'utf8');
    const options = {
        schematic_placement_mode: 'mode',
        schematic_search_radius: 'radius',
        schematic_search_threshold: 'threshold',
        schematic_search_strategy: 'strategy',
        schematic_search_step: 'step',
        schematic_search_policy: 'selection',
        schematic_search_bisect_depth: 'bisectDepth',
    };
    assert.match(source, /^\s*\/\/ "schematics_dir": "schematics\/packs", \/\//m);
    for (const [setting, option] of Object.entries(options)) {
        const line = source.match(new RegExp(`^\\s*// "${setting}": ([^,]+), //`, 'm'));
        assert.ok(line, `settings.js is missing the inert ${setting} reference`);
        assert.equal(JSON.parse(line[1]), DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS[option]);
    }
    const documentedSchematicKeys = [...source.matchAll(/^\s*\/\/ "(schematic[^"]*)":/gm)]
        .map(([, key]) => key);
    assert.deepEqual(new Set(documentedSchematicKeys), new Set([...Object.keys(options), 'schematics_dir']));
});

test('the six search settings resolve independently and record their source', () => {
    const configured = {
        schematic_placement_mode: 'clearing',
        schematic_search_radius: 6,
        schematic_search_threshold: 21,
        schematic_search_strategy: 'bisect',
        schematic_search_step: 5,
        schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 3,
        schematics_dir: 'schematics/packs',
    };
    const result = resolveSchematicPlacementOptions({}, configured);
    assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map((key) => [key, result[key]])), {
        mode: 'clearing', radius: 6, threshold: 21, strategy: 'bisect',
        step: 5, selection: 'exhaustive', bisectDepth: 3,
    });
    assert.equal(result.modeSource, 'settings');
    assert.ok(Object.values(result.sources).every((source) => source === 'settings'));
    assert.equal(result.allowsReviewedVegetationClearing, true);
});

test('named arguments override settings and defaults without losing zero radius', () => {
    const result = resolveSchematicPlacementOptions({
        mode: 'raise', radius: 0, threshold: 2, strategy: 'all', step: 1,
        selection: 'first_valid', bisectDepth: 0,
    }, {
        schematic_placement_mode: 'clearing', schematic_search_radius: 6,
        schematic_search_threshold: 19, schematic_search_strategy: 'stepped',
        schematic_search_step: 4, schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 1,
    });
    assert.deepEqual(Object.fromEntries(Object.keys(DEFAULT_SCHEMATIC_PLACEMENT_OPTIONS)
        .map((key) => [key, result[key]])), {
        mode: 'raise', radius: 0, threshold: 2, strategy: 'all',
        step: 1, selection: 'first_valid', bisectDepth: 0,
    });
    assert.equal(result.modeSource, 'argument');
    assert.ok(Object.values(result.sources).every((source) => source === 'argument'));
    assert.equal(result.allowsReviewedVegetationClearing, false);
    assert.equal(resolveSchematicPlacementOptions({ radius: null }, { schematic_search_radius: 8 }).radius, 8);
});

test('every policy is distinct and only clearing enables reviewed vegetation clearing', () => {
    for (const mode of ['delicate', 'raise', 'clearing']) {
        const result = resolveSchematicPlacementOptions({ mode }, {});
        assert.equal(result.mode, mode);
        assert.equal(result.allowsReviewedVegetationClearing, mode === 'clearing');
    }
    for (const mode of ['unknown', 'balanced', 'grading', 'destructive']) {
        assert.throws(() => resolveSchematicPlacementOptions({ mode }, {}),
            { code: 'SCHEMATIC_INVALID_OPTION', field: 'mode' });
        assert.throws(() => resolveSchematicPlacementOptions({}, { schematic_placement_mode: mode }),
            { code: 'SCHEMATIC_INVALID_CONFIG', field: 'mode' });
    }
});

test('all search bounds and enum values are validated for settings and arguments', () => {
    const accepted = resolveSchematicPlacementOptions({}, {
        schematic_search_radius: 16,
        schematic_search_threshold: 4097,
        schematic_search_strategy: 'bisect',
        schematic_search_step: 16,
        schematic_search_policy: 'exhaustive',
        schematic_search_bisect_depth: 3,
    });
    assert.deepEqual([accepted.radius, accepted.threshold, accepted.strategy, accepted.step,
        accepted.selection, accepted.bisectDepth], [16, 4097, 'bisect', 16, 'exhaustive', 3]);

    for (const [key, value] of [
        ['radius', -1], ['radius', 17], ['threshold', 0], ['threshold', 4098],
        ['strategy', 'random'], ['step', 0], ['step', 17], ['selection', 'best'],
        ['bisectDepth', -1], ['bisectDepth', 4], ['radius', 1.5],
    ]) assert.throws(() => resolveSchematicPlacementOptions({ [key]: value }, {}));

    for (const [setting, value] of [
        ['schematic_search_radius', -1], ['schematic_search_threshold', 4098],
        ['schematic_search_strategy', 'random'], ['schematic_search_step', 1.5],
        ['schematic_search_policy', 'best'], ['schematic_search_bisect_depth', 4],
    ]) assert.throws(() => resolveSchematicPlacementOptions({}, { [setting]: value }),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG');
});

test('excluded and unknown command parameters are rejected rather than ignored', () => {
    for (const key of [
        'options', 'maxTier', 'minSpacing', 'gradingMaxCut', 'gradingMaxFill',
        'gradingMaxReads', 'gradingMaxEdits', 'continuationPolicy', 'siteFinder',
    ]) assert.throws(() => resolveSchematicPlacementOptions({ [key]: 1 }, {}),
        (error) => error.code === 'SCHEMATIC_INVALID_OPTION' && error.field === key);
});

test('excluded and unknown schematic settings are rejected rather than ignored', () => {
    for (const key of [
        'schematic_search_options', 'schematic_search_max_tier', 'schematic_search_min_spacing',
        'schematic_grading_max_cut', 'schematic_grading_max_fill', 'schematic_grading_max_reads',
        'schematic_grading_max_edits', 'schematic_continuation_policy', 'schematic_balanced_radius',
    ]) assert.throws(() => resolveSchematicPlacementOptions({}, { [key]: 1 }),
        (error) => error.code === 'SCHEMATIC_INVALID_CONFIG' && error.field === key);
});

test('the content root is accepted only through the core directory setting', () => {
    assert.equal(resolveSchematicPlacementOptions({}, { schematics_dir: 'custom/packs' }).mode, 'delicate');
    assert.throws(() => resolveSchematicPlacementOptions({}, { schematics_dir: 4 }),
        { code: 'SCHEMATIC_INVALID_CONFIG', field: 'schematics_dir' });
    assert.throws(() => resolveSchematicPlacementOptions({}, { schematic_content_root: 'custom/packs' }),
        { code: 'SCHEMATIC_INVALID_CONFIG', field: 'schematic_content_root' });
});
