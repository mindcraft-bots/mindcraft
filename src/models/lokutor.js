import OpenAIApi from 'openai';
import { getKey } from '../utils/keys.js';

// Lokutor serves OpenAI's /v1/audio/speech with its own voice models, so the
// OpenAI client works with Lokutor's base URL and its own key. Speech only.
const sendAudioRequest = async (text, model, voice, url) => {
    const openai = new OpenAIApi({
        apiKey: getKey('LOKUTOR_API_KEY'),
        baseURL: url || TTSConfig.baseUrl,
    });

    const mp3 = await openai.audio.speech.create({
        model: model,
        voice: voice,
        input: text
    });
    const buffer = Buffer.from(await mp3.arrayBuffer());
    return buffer.toString('base64');
}

export const TTSConfig = {
    sendAudioRequest: sendAudioRequest,
    baseUrl: 'https://api.lokutor.com/v1',
}
