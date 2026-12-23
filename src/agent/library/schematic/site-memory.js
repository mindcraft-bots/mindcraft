const PUBLIC_RECORD_KEYS = Object.freeze(['pack', 'name', 'release', 'format', 'orientation', 'createdAt', 'worldKey', 'candidates']);
const CANDIDATE_KEYS = Object.freeze(['index', 'origin', 'recommendedMode', 'summary', 'stats']);
const AXES = Object.freeze(['x', 'y', 'z']);
const ORIENTATIONS = new Set(['north', 'east', 'south', 'west']);
const MODES = new Set(['delicate', 'clearing', 'raise', 'grading', 'destructive']);
const IDENTITY_KEYS = Object.freeze(['pack', 'name', 'release', 'format', 'orientation', 'worldKey',
    'sourceIdentity', 'attemptIdentity', 'sessionGeneration']);

function memoryError(code, message) {
    return Object.assign(new Error(message), { code });
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function cloneData(value, seen = new WeakMap()) {
    if (value === null || value === undefined || ['string', 'number', 'boolean'].includes(typeof value)) {
        if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('candidate data must contain finite numbers');
        return value;
    }
    if (typeof value !== 'object' || (!Array.isArray(value) && !isPlainObject(value))) {
        throw new TypeError('candidate data must contain only plain objects, arrays, and primitives');
    }
    if (seen.has(value)) throw new TypeError('candidate data must not contain cycles');
    const copy = Array.isArray(value) ? [] : {};
    seen.set(value, copy);
    if (Array.isArray(value)) {
        for (const item of value) copy.push(cloneData(item, seen));
    } else {
        for (const key of Reflect.ownKeys(value)) {
            if (typeof key !== 'string') throw new TypeError('candidate data cannot contain symbol keys');
            const descriptor = Object.getOwnPropertyDescriptor(value, key);
            if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
                throw new TypeError('candidate data must use enumerable data properties');
            }
            Object.defineProperty(copy, key, { value: cloneData(descriptor.value, seen), enumerable: true });
        }
    }
    seen.delete(value);
    return Object.freeze(copy);
}

function boundedString(value, label, maxLength = 128) {
    if (typeof value !== 'string' || value.length === 0 || value.length > maxLength ||
        [...value].some((character) => character.codePointAt(0) < 32 || character.codePointAt(0) === 127)) {
        throw new TypeError(`${label} must be a non-empty bounded string`);
    }
    return value;
}

function normalizeIdentity(value) {
    if (!isPlainObject(value)) throw new TypeError('candidate identity is required');
    for (const key of IDENTITY_KEYS) {
        if (!Object.hasOwn(value, key) || value[key] === undefined || value[key] === null) {
            throw new TypeError(`candidate ${key} is required`);
        }
    }
    const identity = {
        pack: boundedString(value.pack, 'pack'),
        name: boundedString(value.name, 'name'),
        release: boundedString(value.release, 'release', 32),
        format: boundedString(value.format, 'format', 24),
        orientation: value.orientation,
        worldKey: boundedString(value.worldKey, 'worldKey', 256),
    };
    if (!ORIENTATIONS.has(identity.orientation)) throw new TypeError('candidate orientation is invalid');
    if (!Number.isSafeInteger(value.sessionGeneration) || value.sessionGeneration < 0) {
        throw new TypeError('candidate sessionGeneration must be a non-negative safe integer');
    }
    identity.sourceIdentity = value.sourceIdentity;
    identity.attemptIdentity = value.attemptIdentity;
    identity.sessionGeneration = value.sessionGeneration;
    return Object.freeze(identity);
}

function sameIdentity(expected, actual) {
    if (!expected || !actual || !isPlainObject(actual)) return false;
    for (const key of IDENTITY_KEYS) {
        if (!Object.hasOwn(actual, key) || expected[key] !== actual[key]) return false;
    }
    return true;
}

function normalizeCandidate(candidate, index) {
    if (!isPlainObject(candidate)) throw new TypeError('each site candidate must be a plain object');
    const candidateKeys = Reflect.ownKeys(candidate);
    if (candidateKeys.some((key) => typeof key !== 'string' ||
        ![...CANDIDATE_KEYS, 'evaluation', 'snapshot', 'warnings', 'requiresDemolitionConfirmation'].includes(key))) {
        throw new TypeError('site candidate contains unsupported fields');
    }
    const actualIndex = candidate.index ?? index;
    if (!Number.isSafeInteger(actualIndex) || actualIndex !== index) {
        throw new TypeError('site candidate indices must be contiguous and one-based');
    }
    if (!isPlainObject(candidate.origin) || Reflect.ownKeys(candidate.origin).length !== AXES.length ||
        AXES.some((axis) => !Number.isSafeInteger(candidate.origin[axis]))) {
        throw new TypeError('site candidate origin must contain integer x, y, and z coordinates');
    }
    if (!MODES.has(candidate.recommendedMode)) throw new TypeError('site candidate mode is invalid');
    const summary = boundedString(candidate.summary, 'candidate summary', 512);
    if (!isPlainObject(candidate.stats)) throw new TypeError('site candidate stats must be a plain object');
    const origin = Object.freeze({ x: candidate.origin.x, y: candidate.origin.y, z: candidate.origin.z });
    const publicCandidate = Object.freeze({ index, origin, recommendedMode: candidate.recommendedMode,
        summary, stats: cloneData(candidate.stats) });
    const evaluation = candidate.evaluation;
    const evaluatedOrigin = candidate.snapshot?.plan?.origin ?? evaluation?.site?.plan?.origin;
    if (evaluatedOrigin && AXES.some((axis) => evaluatedOrigin[axis] !== origin[axis])) {
        throw new TypeError('remembered candidate origin must preserve the evaluated grid minimum');
    }
    const snapshot = candidate.snapshot ?? (evaluation?.site ? {
        ...(evaluation.site.plan !== undefined ? { plan: evaluation.site.plan } : {}),
        ...(evaluation.site.snapshots !== undefined ? { snapshots: evaluation.site.snapshots } : {}),
        ...(evaluation.site.inspection !== undefined ? { inspection: evaluation.site.inspection } : {}),
        ...(evaluation.site.footing !== undefined ? { footing: evaluation.site.footing } : {}),
        ...(evaluation.site.footingPosition !== undefined ? { footingPosition: evaluation.site.footingPosition } : {}),
        ...(evaluation.site.foundation !== undefined ? { foundation: evaluation.site.foundation } : {}),
        ...(evaluation.site.grading !== undefined ? { grading: evaluation.site.grading } : {}),
    } : null);
    // Attempt identities are opaque runtime handles, not snapshot data; they may point at the live world.
    const attemptIdentity = candidate.snapshot?.attemptIdentity ?? evaluation?.site?.attemptIdentity;
    return Object.freeze({ publicCandidate, snapshot: cloneData(snapshot), attemptIdentity });
}

function assertNoConflicts(identity, candidate, overrides) {
    if (overrides === undefined || overrides === null) return;
    if (!isPlainObject(overrides)) throw memoryError('SCHEMATIC_SITE_MEMORY_CONFLICT', 'Selection overrides conflict with the remembered site.');
    const expected = {
        pack: identity.pack,
        name: identity.name,
        release: identity.release,
        format: identity.format,
        orientation: identity.orientation,
        recommendedMode: candidate.recommendedMode,
        origin: candidate.origin,
    };
    for (const key of Object.keys(expected)) {
        if (!Object.hasOwn(overrides, key) || overrides[key] === undefined || overrides[key] === null) continue;
        const value = overrides[key];
        const matches = key === 'origin'
            ? isPlainObject(value) && AXES.every((axis) => value[axis] === expected.origin[axis]) && Reflect.ownKeys(value).length === AXES.length
            : value === expected[key];
        if (!matches) throw memoryError('SCHEMATIC_SITE_MEMORY_CONFLICT', `Selection ${key} conflicts with the remembered site.`);
    }
    if (Object.hasOwn(overrides, 'policy') && overrides.policy !== undefined && overrides.policy !== null &&
        overrides.policy !== candidate.recommendedMode) {
        throw memoryError('SCHEMATIC_SITE_MEMORY_CONFLICT', 'Selection policy conflicts with the remembered site.');
    }
    if (Object.hasOwn(overrides, 'coordinates') && overrides.coordinates !== undefined && overrides.coordinates !== null) {
        const coordinates = overrides.coordinates;
        if (!isPlainObject(coordinates) || AXES.some((axis) => coordinates[axis] !== candidate.origin[axis]) ||
            Reflect.ownKeys(coordinates).length !== AXES.length) {
            throw memoryError('SCHEMATIC_SITE_MEMORY_CONFLICT', 'Selection coordinates conflict with the remembered site.');
        }
    }
    if (Object.hasOwn(overrides, 'selector') && overrides.selector !== undefined && overrides.selector !== null) {
        const selector = overrides.selector;
        const matches = selector === identity.name || selector === `${identity.pack}/${identity.name}` ||
            isPlainObject(selector) && selector.pack === identity.pack && selector.name === identity.name;
        if (!matches) throw memoryError('SCHEMATIC_SITE_MEMORY_CONFLICT', 'Selection selector conflicts with the remembered source.');
    }
}

/**
 * Create strictly in-process, session-scoped finder memory. Identity and evaluated snapshots stay
 * in this closure; there is deliberately no filesystem, journal, or serialization interface.
 */
export function createSchematicSiteMemory({ now = Date.now } = {}) {
    if (typeof now !== 'function') throw new TypeError('site-memory clock must be a function');
    let generation = 0;
    let pending = null;
    let current = null;
    let activeSelection = null;

    const clear = (reason = 'invalidated') => {
        generation++;
        pending = null;
        current = null;
        activeSelection = null;
        return reason;
    };

    function selectionState(index, identity, { overrides, validateSnapshot } = {}, requireValidation = false) {
        if (!current) throw memoryError('SCHEMATIC_SITE_MEMORY_MISSING', 'No remembered site options are available; find sites again.');
        if (!sameIdentity(current.identity, identity)) {
            clear('identity-changed');
            throw memoryError('SCHEMATIC_SITE_MEMORY_STALE', 'Remembered site options are stale; find sites again.');
        }
        if (!Number.isSafeInteger(index) || index < 1 || index > current.candidates.length) {
            throw memoryError('SCHEMATIC_SITE_MEMORY_OUT_OF_RANGE', 'That site option is unavailable; choose an option from the current list.');
        }
        const selected = current.candidates[index - 1];
        assertNoConflicts(current.identity, selected.publicCandidate, overrides);
        if (requireValidation || validateSnapshot !== undefined) {
            if (typeof validateSnapshot !== 'function') throw new TypeError('snapshot validator must be a function');
            const validatedRecord = current;
            let fresh = false;
            try { fresh = validateSnapshot(selected.publicCandidate, selected.snapshot, validatedRecord.identity) === true; }
            catch { fresh = false; }
            if (!fresh || current !== validatedRecord) {
                if (current === validatedRecord) clear('snapshot-stale');
                throw memoryError('SCHEMATIC_SITE_MEMORY_STALE', 'The remembered site changed; find sites again.');
            }
        }
        return selected;
    }

    return Object.freeze({
        /** Start a replacement scan and immediately make any previous options unusable. */
        beginDiscovery(identityValue) {
            const identity = normalizeIdentity(identityValue);
            clear('replacement-discovery');
            const attempt = Object.freeze({ generation: ++generation });
            pending = Object.freeze({ attempt, identity });
            return attempt;
        },

        /** Publish a validated list atomically after every candidate passes validation. */
        publishDiscovery(attempt, result, { createdAt = now() } = {}) {
            if (!pending || attempt !== pending.attempt) return false;
            if (!isPlainObject(result) || !Array.isArray(result.candidates) || result.candidates.length > 5 ||
                result.cancelled === true || result.invalidated === true) {
                pending = null;
                return false;
            }
            if (typeof createdAt !== 'string' && !(typeof createdAt === 'number' && Number.isFinite(createdAt))) {
                throw new TypeError('createdAt must be an informative string or finite timestamp');
            }
            // Completed candidates from budget-truncated scans may publish; cancelled scans may not.
            const candidates = result.candidates.map((candidate, index) => normalizeCandidate(candidate, index + 1));
            if (!pending || attempt !== pending.attempt) return false;
            const identity = pending.identity;
            const publicRecord = Object.freeze({ pack: identity.pack, name: identity.name, release: identity.release,
                format: identity.format, orientation: identity.orientation, createdAt, worldKey: identity.worldKey,
                candidates: Object.freeze(candidates.map(({ publicCandidate }) => publicCandidate)) });
            current = Object.freeze({ identity, candidates: Object.freeze(candidates), publicRecord,
                generation: pending.attempt.generation });
            pending = null;
            return publicRecord;
        },

        /** Return only detached public data; identity mismatch invalidates the remembered list. */
        getRecord(identity) {
            if (!current) return null;
            if (!sameIdentity(current.identity, identity)) {
                clear('identity-changed');
                return null;
            }
            return current.publicRecord;
        },

        /** Resolve a one-based option without consuming it. */
        lookupOption(index, identity, options) {
            return selectionState(index, identity, options).publicCandidate;
        },

        /** Reserve a validated option without consuming it while asynchronous preparation runs. */
        selectOption(index, identity, options = {}) {
            const selected = selectionState(index, identity, options, true);
            const record = current;
            const guard = Object.freeze({
                sourceIdentity: record.identity.sourceIdentity,
                attemptIdentity: record.identity.attemptIdentity ?? selected.attemptIdentity,
                sessionGeneration: record.identity.sessionGeneration,
                worldKey: record.identity.worldKey,
                snapshots: selected.snapshot,
            });
            const token = Object.freeze({});
            activeSelection = { token, generation, record, index, identity, options, selected, guard, consumed: false };
            return Object.freeze({ candidate: selected.publicCandidate, guard, token });
        },

        /** Consume only the exact still-current reservation after preparation completes. */
        consumeSelection(selection) {
            const active = activeSelection;
            if (!active || selection?.token !== active.token || active.generation !== generation ||
                active.consumed || current !== active.record) {
                throw memoryError('SCHEMATIC_SITE_MEMORY_STALE', 'Remembered site selection was cancelled or replaced; find sites again.');
            }
            const selected = selectionState(active.index, active.identity, active.options, true);
            if (selected !== active.selected) {
                clear('selection-replaced');
                throw memoryError('SCHEMATIC_SITE_MEMORY_STALE', 'Remembered site selection was replaced; find sites again.');
            }
            active.consumed = true;
            current = null;
            return Object.freeze({ candidate: selected.publicCandidate, guard: active.guard });
        },

        /** Keep the consumed selection's private cancellation token live through execution. */
        isSelectionCurrent(selection) {
            const active = activeSelection;
            return Boolean(active && selection?.token === active.token && active.generation === generation &&
                (active.consumed || current === active.record));
        },

        /** Validate and consume an option, returning its private revalidation guard once. */
        consumeOption(index, identity, options) {
            const selection = this.selectOption(index, identity, options);
            const consumed = this.consumeSelection(selection);
            activeSelection = null;
            return consumed;
        },

        /** Invalidate on explicit stop, cancellation, replacement build, source/world changes, or session loss. */
        invalidate(reason) { clear(reason); },
        invalidateForBuild() { clear('build-started'); },
        invalidateForStop() { clear('explicit-stop'); },
        invalidateForCancellation() { clear('cancelled'); },
        invalidateForSourceReload() { clear('source-reloaded'); },
        invalidateForWorldChange() { clear('world-changed'); },
        invalidateForOrientationChange() { clear('orientation-changed'); },
        invalidateForSessionLoss() { clear('session-lost'); },

        /** Invalidate an active list or scan when any bound identity component changes. */
        invalidateIfIdentityChanged(identity) {
            const active = current ?? pending ?? activeSelection?.record;
            if (!active || sameIdentity(active.identity, identity)) return false;
            clear('identity-changed');
            return true;
        },

        /** Expose only presence; private guards are never serialized or enumerated. */
        hasRecord() { return current !== null; },
    });
}
