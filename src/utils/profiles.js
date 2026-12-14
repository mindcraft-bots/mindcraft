import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const defaults_dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../profiles/defaults');
const BASE_PROFILES = ['survival', 'assistant', 'creative', 'god_mode'];

/**
 * What a profile gets for every key it does not set itself: the base profile named in settings.base_profile,
 * with _default.json filling in what the base profile leaves out.
 * @param {string} base_profile - the base_profile setting: survival, assistant, creative or god_mode.
 * @returns {Object} the defaults, a fresh object each call.
 */
export function profileDefaults(base_profile) {
    const defaults = JSON.parse(readFileSync(path.join(defaults_dir, '_default.json'), 'utf8'));
    const base_name = BASE_PROFILES.find(name => String(base_profile ?? '').includes(name));
    if (!base_name) throw new Error(`Unknown base profile "${base_profile}". Expected one of: ${BASE_PROFILES.join(', ')}.`);
    const base = JSON.parse(readFileSync(path.join(defaults_dir, `${base_name}.json`), 'utf8'));
    return { ...defaults, ...base };
}
