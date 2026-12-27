import Anthropic from '@anthropic-ai/sdk';
import { strictFormat } from '../utils/text.js';
import { normalizeUsage } from '../utils/usage.js';
import { getKey } from '../utils/keys.js';

export class Claude {
    static prefix = 'anthropic';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.params = params || {};

        let config = {};
        if (url)
            config.baseURL = url;
        
        config.apiKey = getKey('ANTHROPIC_API_KEY');

        this.anthropic = new Anthropic(config);
    }

    async sendRequest(turns, systemMessage) {
        const messages = strictFormat(turns);
        let res = null;
        try {
            console.log(`Awaiting anthropic response from ${this.model_name}...`)
            if (!this.params.max_tokens) {
                if (this.params.thinking?.budget_tokens) {
                    this.params.max_tokens = this.params.thinking.budget_tokens + 1000;
                    // max_tokens must be greater than thinking.budget_tokens
                } else {
                    // newer models think by default and thinking counts toward max_tokens, so leave room for it
                    this.params.max_tokens = 16000;
                }
            }
            const request = () => this.anthropic.messages.create({
                model: this.model_name || "claude-sonnet-4-6",
                system: systemMessage,
                messages: messages,
                ...(this.params || {})
            });
            let resp;
            try {
                resp = await request();
            } catch (err) {
                // older models allow fewer output tokens, the error says how many
                const model_max = err.message?.match(/max_tokens: \d+ > (\d+)/)?.[1];
                if (!model_max) throw err;
                this.params.max_tokens = parseInt(model_max);
                resp = await request();
            }

            this.usage = normalizeUsage(resp.usage);
            console.log('Received.')
            if (resp.stop_reason === 'max_tokens') {
                console.warn(`Response was cut off at max_tokens (${this.params.max_tokens}). Raise it with params.max_tokens in the profile.`);
            }
            // get first content of type text
            const textContent = resp.content.find(content => content.type === 'text');
            if (textContent) {
                res = textContent.text;
            } else {
                // an empty response is treated as having nothing to say
                console.warn('No text content found in the response.');
                res = '';
            }
        }
        catch (err) {
            if (err.message.includes("does not support image input")) {
                res = "Vision is only supported by certain models.";
            } else {
                res = "My brain disconnected, try again.";
            }
            console.log(err);
        }
        return res;
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        const imageMessages = [...turns];
        imageMessages.push({
            role: "user",
            content: [
                {
                    type: "text",
                    text: systemMessage
                },
                {
                    type: "image",
                    source: {
                        type: "base64",
                        media_type: "image/jpeg",
                        data: imageBuffer.toString('base64')
                    }
                }
            ]
        });

        return this.sendRequest(imageMessages, systemMessage);
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by Claude.');
    }
}
