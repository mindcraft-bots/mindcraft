// A scripted stand-in for a language model, for tests and offline debugging. It needs no API key.
// Use it in a profile with rules that say what to answer:
//
//   "model": { "api": "mock", "params": { "rules": [
//       { "match": "say hi", "respond": "Hello!" },
//       { "tag": "[test:build]", "match": "Code generation started", "respond": ["```oops(```", "```log(bot, 'ok');```"] }
//   ] } }
//
// A rule applies when its match, a regular expression, is found in the latest message. If it has a tag,
// the tag must also appear somewhere in the conversation, which keeps scripts for different tests apart.
// A respond list is worked through one call at a time and its last entry repeats. With no matching rule
// the model says nothing.

export class Mock {
    static prefix = 'mock';
    constructor(model_name, url, params) {
        this.model_name = model_name;
        this.rules = (params?.rules || []).map(rule => ({ ...rule, calls: 0 }));
    }

    async sendRequest(turns, systemMessage) {
        const text = (content) => typeof content === 'string' ? content : JSON.stringify(content);
        if (turns.length === 0) {
            // these prompts put everything in the system message
            if (systemMessage.includes("'respond' or 'ignore'")) return 'respond';
            return 'Mock memory.';
        }
        const conversation = turns.map(turn => text(turn.content)).join('\n');
        const latest = text(turns[turns.length - 1].content);
        for (const rule of this.rules) {
            if (rule.tag && !conversation.includes(rule.tag)) continue;
            if (!new RegExp(rule.match).test(latest)) continue;
            const responses = Array.isArray(rule.respond) ? rule.respond : [rule.respond];
            const response = responses[Math.min(rule.calls, responses.length - 1)];
            rule.calls++;
            console.log(`Mock model matched /${rule.match}/ and responds: ${response}`);
            return response;
        }
        console.log('Mock model has no rule for:', latest.substring(0, 200));
        return '';
    }

    async sendVisionRequest(turns, systemMessage, imageBuffer) {
        return 'Mock image analysis.';
    }

    async embed(text) {
        throw new Error('Embeddings are not supported by the mock model.');
    }
}
