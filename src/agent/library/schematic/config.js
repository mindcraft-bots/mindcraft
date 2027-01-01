import path from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import settings from '../../settings.js';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
export const RUNTIME_ROOT = path.resolve(moduleDirectory, '../../../..');
export const DEFAULT_SCHEMATICS_DIR = path.join(RUNTIME_ROOT, 'schematics', 'packs');

function configuredDirectory(value, source) {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') throw new TypeError(`${source} must be a path string`);
    return value.trim() ? value : undefined;
}

/** Resolve the local compiled-content directory; relative overrides are rooted at the runtime repository. */
export function resolveSchematicsDirectory({ env = process.env, config = settings, projectRoot = RUNTIME_ROOT } = {}) {
    if (!env || typeof env !== 'object') throw new TypeError('environment object required');
    if (!config || typeof config !== 'object') throw new TypeError('schematics configuration object required');
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) {
        throw new TypeError('absolute runtime project root required');
    }

    const selected = configuredDirectory(env.SCHEMATICS_DIR, 'SCHEMATICS_DIR')
        ?? configuredDirectory(config.schematics_dir, 'schematics_dir')
        ?? path.join('schematics', 'packs');
    return path.resolve(projectRoot, selected);
}
