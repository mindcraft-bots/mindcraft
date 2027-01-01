import dns from 'node:dns';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { strictFormat } from '../utils/text.js';
import { getKey } from '../utils/keys.js';

// Avoid Node Happy Eyeballs / unreachable IPv6 stalling fetch() requests
dns.setDefaultResultOrder('ipv4first');
net.setDefaultAutoSelectFamily(false);

const MAX_CONCURRENT_EMBEDS = 8;
let activeEmbeds = 0;
const embedQueue = [];

const FALLBACK_CHAT_MODELS = [
    'gemini-3-flash-preview',
    'gemini-3.1-flash-lite-preview',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
];

const EMBED_CACHE_PATH = path.resolve('./bots/.gemini_embed_cache.json');
const modelCooldowns = new Map(); // modelName -> timestamp until retry
let embedExhaustedUntil = 0;
let embedCache = null;
let embedCacheDirty = false;
let embedSaveTimer = null;

function loadEmbedCache() {
    if (embedCache) return embedCache;
    embedCache = {};
    try {
        if (fs.existsSync(EMBED_CACHE_PATH)) {
            embedCache = JSON.parse(fs.readFileSync(EMBED_CACHE_PATH, 'utf8')) || {};
        }
    } catch {
        embedCache = {};
    }
    return embedCache;
}

function scheduleEmbedCacheSave() {
    if (!embedCacheDirty || embedSaveTimer) return;
    embedSaveTimer = setTimeout(() => {
        embedSaveTimer = null;
        if (!embedCacheDirty || !embedCache) return;
        embedCacheDirty = false;
        try {
            fs.mkdirSync(path.dirname(EMBED_CACHE_PATH), { recursive: true });
            fs.writeFileSync(EMBED_CACHE_PATH, JSON.stringify(embedCache));
        } catch {
            // non-fatal cache write error
        }
    }, 500);
    embedSaveTimer.unref?.();
}

function embedCacheKey(model, text) {
    return `${model}:${createHash('sha1').update(String(text)).digest('hex')}`;
}

function runWithEmbedLimit(fn) {
    return new Promise((resolve, reject) => {
        const start = () => {
            activeEmbeds++;
            Promise.resolve()
                .then(fn)
                .then(resolve, reject)
                .finally(() => {
                    activeEmbeds--;
                    const next = embedQueue.shift();
                    if (next) next();
                });
        };
        if (activeEmbeds < MAX_CONCURRENT_EMBEDS) start();
        else embedQueue.push(start);
    });
}

function isQuotaOrUnavailableError(err) {
    const status = err?.status ?? err?.code;
    const msg = String(err?.message ?? err ?? '');
    return status === 429 || status === 404 || status === 503 ||
        /429|RESOURCE_EXHAUSTED|quota|rate limit|not found|UNAVAILABLE/i.test(msg);
}

function adaptParamsForModel(model, params) {
    if (!params) return {};
    const copy = { ...params };
    if (copy.thinkingConfig && !model.startsWith('gemini-3')) {
        // Gemini 2.5 models use thinkingBudget rather than Gemini 3's thinkingLevel.
        const level = String(copy.thinkingConfig.thinkingLevel || '').toUpperCase();
        if (level === 'MINIMAL' || level === 'LOW') {
            copy.thinkingConfig = { thinkingBudget: 0 };
        } else if (level === 'MEDIUM') {
            copy.thinkingConfig = { thinkingBudget: 2048 };
        } else if (level === 'HIGH') {
            copy.thinkingConfig = { thinkingBudget: 4096 };
        } else {
            delete copy.thinkingConfig;
        }
    }
    return copy;
}

export class Gemini {
    static prefix = 'google';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params;
        this.safetySettings = [
            {
                "category": "HARM_CATEGORY_DANGEROUS",
                "threshold": "BLOCK_NONE",
            },
            {
                "category": "HARM_CATEGORY_HARASSMENT",
                "threshold": "BLOCK_NONE",
            },
            {
                "category": "HARM_CATEGORY_HATE_SPEECH",
                "threshold": "BLOCK_NONE",
            },
            {
                "category": "HARM_CATEGORY_SEXUALLY_EXPLICIT",
                "threshold": "BLOCK_NONE",
            },
            {
                "category": "HARM_CATEGORY_DANGEROUS_CONTENT",
                "threshold": "BLOCK_NONE",
            },
        ];

        this.genAI = new GoogleGenAI({apiKey: getKey('GEMINI_API_KEY')});
    }

    _modelCandidates() {
        const primary = this.model_name || 'gemini-3-flash-preview';
        if (this.singleAttempt) return [primary];
        const list = [primary, ...FALLBACK_CHAT_MODELS.filter(m => m !== primary)];
        const now = Date.now();
        const ready = list.filter(m => (modelCooldowns.get(m) ?? 0) <= now);
        return ready.length > 0 ? ready : list;
    }

    _markModelCooldown(model, err) {
        const msg = String(err?.message ?? '');
        const status = err?.status;
        const isHard = status === 404 || /PerDay|limit:\s*0|not found/i.test(msg);
        modelCooldowns.set(model, Date.now() + (isHard ? 10 * 60 * 1000 : 60 * 1000));
    }

    async _generateWithFallback(contents, systemMessage, extraConfig = {}) {
        const candidates = this._modelCandidates();
        let lastErr = null;
        for (const model of candidates) {
            try {
                const adapted = adaptParamsForModel(model, this.params);
                const result = await this.genAI.models.generateContent({
                    model,
                    contents,
                    safetySettings: this.safetySettings,
                    config: {
                        systemInstruction: systemMessage,
                        ...adapted,
                        ...extraConfig,
                    }
                });
                return result.text;
            } catch (err) {
                lastErr = err;
                if (!isQuotaOrUnavailableError(err)) throw err;
                this._markModelCooldown(model, err);
                console.warn(`Gemini model "${model}" unavailable (${err?.status ?? err?.message?.slice?.(0, 80)}), trying fallback...`);
            }
        }
        throw lastErr;
    }

    async sendRequest(turns, systemMessage) {
        console.log('Awaiting Google API response...');

        turns = strictFormat(turns);
        const contents = [];
        for (const turn of turns) {
            contents.push({
                role: turn.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: turn.content }]
            });
        }

        const response = await this._generateWithFallback(contents, systemMessage);
        console.log('Received.');
        return response;
    }

    async sendJsonRequest(turns, systemMessage, responseJsonSchema = null) {
        console.log('Awaiting Google API JSON reasoning response...');
        const contents = [];
        for (const turn of turns) {
            contents.push({
                role: turn.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: turn.content }]
            });
        }

        const extraConfig = { responseMimeType: 'application/json' };
        if (responseJsonSchema) extraConfig.responseJsonSchema = responseJsonSchema;

        const raw = await this._generateWithFallback(contents, systemMessage, extraConfig);
        console.log('Received.');
        return raw;
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        const imagePart = {
            inlineData: {
                data: imageBuffer.toString('base64'),
                mimeType: 'image/jpeg'
            }
        };
       
        turns = strictFormat(turns);
        let contents = [];
        for (let turn of turns) {
            contents.push({
                role: turn.role === 'assistant' ? 'model' : 'user',
                parts: [{ text: turn.content }]
            });
        }
        contents.push({
            role: 'user',
            parts: [{ text: 'SYSTEM: Vision response' }, imagePart]
        })

        let res = null;
        try {
            console.log('Awaiting Google API vision response...');
            const result = await this.genAI.models.generateContent({
                model: this.model_name || 'gemini-3-flash-preview',
                contents: contents,
                safetySettings: this.safetySettings,
                config: {
                    systemInstruction: systemMessage,
                    ...adaptParamsForModel(this.model_name || 'gemini-3-flash-preview', this.params),
                }
            });
            res = await result.text;
            console.log('Received.');
        } catch (err) {
            console.log(err);
            if (err.message.includes("Image input modality is not enabled for models/")) {
                res = "Vision is only supported by certain models.";
            } else {
                res = "An unexpected error occurred, please try again.";
            }
        }
        return res;
    }

    async embed(text) {
        const model = this.model_name || "gemini-embedding-001";
        const cache = loadEmbedCache();
        const key = embedCacheKey(model, text);
        if (Array.isArray(cache[key])) {
            return cache[key];
        }
        if (Date.now() < embedExhaustedUntil) {
            throw new Error('Gemini embedding quota cooldown active.');
        }

        return runWithEmbedLimit(async () => {
            if (Array.isArray(cache[key])) return cache[key];
            if (Date.now() < embedExhaustedUntil) {
                throw new Error('Gemini embedding quota cooldown active.');
            }
            try {
                const result = await this.genAI.models.embedContent({
                    model,
                    contents: text,
                });
                const values = result.embeddings?.[0]?.values;
                if (Array.isArray(values) && values.length > 0) {
                    cache[key] = values;
                    embedCacheDirty = true;
                    scheduleEmbedCacheSave();
                }
                return values;
            } catch (err) {
                if (isQuotaOrUnavailableError(err)) {
                    embedExhaustedUntil = Date.now() + 10 * 60 * 1000;
                }
                throw err;
            }
        });
    }
}

const sendAudioRequest = async (text, model, voice, url) => {
    const ai = new GoogleGenAI({apiKey: getKey('GEMINI_API_KEY')});

    const response = await ai.models.generateContent({
        model: model,
        contents: [{ parts: [{text: text}] }],
        config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
                voiceConfig: {
                    prebuiltVoiceConfig: { voiceName: voice },
                },
            },
        },
    })

    const pcmBase64 = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
    if (!pcmBase64) {
        console.warn('Gemini TTS: no audio data returned');
        return null;
    }

    // Wrap PCM in a minimal WAV container so ffplay can decode it.
    const pcmBuffer = Buffer.from(pcmBase64, 'base64');
    const wavHeader = createWavHeader(pcmBuffer.length, 24000, 1, 16);
    const wavBuffer = Buffer.concat([wavHeader, pcmBuffer]);

    const wavBase64 = wavBuffer.toString('base64');
    return wavBase64;
}

// helper: create PCM WAV header
function createWavHeader(dataLength, sampleRate, channels, bitsPerSample) {
    const header = Buffer.alloc(44);
    const byteRate = sampleRate * channels * bitsPerSample / 8;
    const blockAlign = channels * bitsPerSample / 8;

    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataLength, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16); // PCM
    header.writeUInt16LE(1, 20); // Audio format = PCM
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(sampleRate, 24);
    header.writeUInt32LE(byteRate, 28);
    header.writeUInt16LE(blockAlign, 32);
    header.writeUInt16LE(bitsPerSample, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataLength, 40);
    return header;
}

export const TTSConfig = {
    sendAudioRequest: sendAudioRequest,
}
