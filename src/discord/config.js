import { seedValue } from '../agent/modules/spec.js';
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import process from 'node:process';

const spec = JSON.parse(readFileSync(new URL('../mindcraft/public/settings_spec.json', import.meta.url)));
const { profile, ...fields } = spec;
export const settingsFields = fields;
for (const key of ['model', 'code_model', 'vision_model', 'embedding', 'speak_model', 'cooldown', 'max_tokens',
    'conversing', 'coding', 'saving_memory', 'image_analysis']) {
    const type = ['cooldown', 'max_tokens'].includes(key) ? 'number' :
        key.includes('model') || key === 'embedding' ? 'model' : 'string';
    fields['profile.' + key] = { type, description: type === 'model' ? 'Model name or profile JSON' : 'Profile override' };
}

export function loadConfig() {
    // Keep the file local to this process. Never copy secrets into agent settings.
    let file = {};
    try { file = parseEnv(readFileSync('.env', 'utf8')); }
    catch (err) { if (err.code !== 'ENOENT') throw err; }
    const get = key => (process.env[key] ?? file[key] ?? '').trim();
    return validateConfig({
        token: get('DISCORD_TOKEN'),
        guildId: get('DISCORD_GUILD_ID'),
        userIds: [...new Set(get('DISCORD_USER_IDS').split(',').map(s => s.trim()).filter(Boolean))],
        channelId: get('DISCORD_CHANNEL_ID'),
        logChannelId: get('DISCORD_LOG_CHANNEL_ID'),
        mindserverPort: get('MINDSERVER_PORT') || undefined,
    });
}

export function validateConfig(config) {
    const id = value => typeof value === 'string' && /^\d{17,20}$/.test(value);
    if (!config || typeof config.token !== 'string' || !config.token.trim() ||
        !id(config.guildId) || (config.channelId && !id(config.channelId)) || !Array.isArray(config.userIds) ||
        !config.userIds.length || !config.userIds.every(id) || (config.logChannelId && !id(config.logChannelId)))
        throw new Error('Set DISCORD_TOKEN, DISCORD_GUILD_ID and DISCORD_USER_IDS in .env. Channel IDs are optional.');
    return config;
}

export function authorized(i, config) {
    return !!config.channelId && i.guildId === config.guildId &&
        (i.channelId === config.channelId || (!!config.chatChannelId && i.channelId === config.chatChannelId)) && config.userIds.includes(i.user.id);
}

export function redact(value) {
    return String(value)
        .replace(/\/(?:login|log|l|register|reg|changepassword|password)\s+[^\n]+/gi, '[authentication hidden]')
        .replace(/(?:https?:\/\/)?(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/\S+/gi, '[webhook hidden]')
        .replace(/(?:bearer\s+|sk-|AIza)[\w.-]{12,}/gi, '[key hidden]')
        .replace(/[\w-]{20,}\.[\w-]{5,}\.[\w-]{20,}/g, '[token hidden]')
        .replace(/(["']?[\w-]*(?:api[_-]?key|token|secret|password|authorization)["']?\s*[:=]\s*)[^\n,}]+/gi, '$1[hidden]');
}

export function settingText(settings, key) {
    const value = key.startsWith('profile.') ? settings.profile[key.slice(8)] : settings[key] ?? fields[key].default;
    return value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
}

export function settingPatch(key, raw) {
    if (!Object.hasOwn(fields, key)) throw new Error('Unknown setting.');
    const { type, options } = fields[key];
    const input = raw.trim();
    let value = input;
    if (key === 'world_seed' && input) value = seedValue(input);
    if (type === 'boolean') {
        if (!/^(true|false)$/i.test(input)) throw new Error('Use true or false.');
        value = input.toLowerCase() === 'true';
    }
    if (type === 'number') {
        value = Number(input);
        if (!input || !Number.isSafeInteger(value)) throw new Error('Enter a whole number.');
        if (key === 'port' && value !== -1 && (value < 1 || value > 65535)) throw new Error('Use -1 or a valid port.');
        if (key.startsWith('ai_requests_') && value < 0) throw new Error('AI limits cannot be negative.');
        if (key === 'max_messages' && value < 2) throw new Error('Keep at least two messages.');
    }
    if (type === 'array' || (type === 'model' && input.startsWith('{'))) {
        try { value = JSON.parse(input); } catch { throw new Error('Invalid JSON. Use double quotes.'); }
        if (type === 'array' && (!Array.isArray(value) || value.some(v => typeof v !== 'string')))
            throw new Error('Use an array of names, e.g. ["Steve"].');
        if (type === 'model' && typeof value.model !== 'string') throw new Error('A model name is required.');
    }
    if (options && !options.includes(value)) throw new Error('Choose ' + options.join(' / '));
    if (!input && ['host', 'minecraft_version', 'profile.model', 'language'].includes(key)) throw new Error('Value required.');
    if (key.startsWith('profile.')) return { profile: { [key.slice(8)]: value } };
    return { [key]: value };
}
