import { writeFileSync, readFileSync, mkdirSync, existsSync } from 'fs';
import settings from './settings.js';


export class History {
    constructor(agent) {
        this.agent = agent;
        this.name = agent.name;
        this.memory_fp = `./bots/${this.name}/memory.json`;
        this.full_history_fp = undefined;

        mkdirSync(`./bots/${this.name}/histories`, { recursive: true });

        this.turns = [];

        // Natural language memory as a summary of recent messages + previous memory
        this.memory = '';

        // Maximum number of messages to keep in context before saving chunk to memory
        this.max_messages = settings.max_messages;

        // Length the model is asked to keep its memory summary under
        this.max_memory_chars = settings.max_memory_chars ?? 4000;

        // Number of messages to remove from current history and save into memory
        const percent_to_compact = 0.75;
        this.summary_chunk_size = Math.floor(this.max_messages * percent_to_compact); 
        // chunking reduces expensive calls to promptMemSaving and appendFullHistory
        // and improves the quality of the memory summary
    }

    // a turn is kept with the time it was added, for the records. The model gets its role and content only
    getHistory() { // expects an Examples object
        return this.turns.map(({ role, content }) => JSON.parse(JSON.stringify({ role, content })));
    }

    async summarizeMemories(turns) {
        if (this.agent.taskPolicy) {
            const recent = turns.map(t => t.role + ': ' + t.content).join('\n');
            this.memory = this.max_memory_chars > 0
                ? [this.memory, recent].filter(Boolean).join('\n').slice(-this.max_memory_chars) : '';
            return;
        }
        console.log("Storing memories...");
        const new_memory = await this.agent.prompter.promptMemSaving(turns);
        if (!new_memory || new_memory.trim().length === 0) {
            console.warn('Memory summary came back empty, keeping the old memory.');
            return;
        }
        this.memory = new_memory;

        // the model is asked for max_memory_chars. models tend to overshoot a little, and cutting right at the
        // limit they were given would lose the end of nearly every summary, which is the newest information
        const cutoff = Math.round(this.max_memory_chars * 1.5);
        if (this.memory.length > cutoff) {
            this.memory = this.memory.slice(0, cutoff);
            this.memory += `...(Memory truncated to ${cutoff} chars. Compress it more next time)`;
        }

        console.log("Memory updated to: ", this.memory);
    }

    async appendFullHistory(to_store) {
        if (this.full_history_fp === undefined) {
            const string_timestamp = new Date().toLocaleString().replace(/[/:]/g, '-').replace(/ /g, '').replace(/,/g, '_');
            this.full_history_fp = `./bots/${this.name}/histories/${string_timestamp}.json`;
            writeFileSync(this.full_history_fp, '[]', 'utf8');
        }
        try {
            const data = readFileSync(this.full_history_fp, 'utf8');
            let full_history = JSON.parse(data);
            full_history.push(...to_store);
            writeFileSync(this.full_history_fp, JSON.stringify(full_history, null, 4), 'utf8');
        } catch (err) {
            console.error(`Error reading ${this.name}'s full history file: ${err.message}`);
        }
    }

    async add(name, content) {
        let role = 'assistant';
        if (name === 'system') {
            role = 'system';
        }
        else if (name !== this.name) {
            role = 'user';
            content = `${name}: ${content}`;
        }
        this.turns.push({role, content, time: Date.now()});

        // one compaction at a time: not every caller waits for add, and two at once summarized from the same old
        // memory, so the later one to finish threw the other's away
        this.compacting = (this.compacting ?? Promise.resolve()).then(() => this.compact()).catch(err => console.error('Error compacting history:', err));
        await this.compacting;
    }

    async compact() {
        if (this.turns.length < this.max_messages) return;
        let chunk = this.turns.splice(0, this.summary_chunk_size);
        while (this.turns.length > 0 && this.turns[0].role === 'assistant')
            chunk.push(this.turns.shift()); // remove until turns starts with system/user message

        await this.summarizeMemories(chunk.map(({ role, content }) => ({ role, content })));
        await this.appendFullHistory(chunk);
    }

    async save() {
        try {
            const data = {
                memory: this.memory,
                turns: this.turns,
                self_prompting_state: this.agent.self_prompter.state,
                self_prompt: this.agent.self_prompter.isStopped() ? null : this.agent.self_prompter.prompt,
                // the timers that are running, with the time each was set at, so that a restart can start them again
                timers: (this.agent.timers ?? []).map(({ seconds, message, at }) => ({ seconds, message, at }))
            };
            writeFileSync(this.memory_fp, JSON.stringify(data, null, 2));
            console.log('Saved memory to:', this.memory_fp);
        } catch (error) {
            console.error('Failed to save history:', error);
            throw error;
        }
    }

    load() {
        try {
            if (!existsSync(this.memory_fp)) {
                console.log('No memory file found.');
                return null;
            }
            const data = JSON.parse(readFileSync(this.memory_fp, 'utf8'));
            this.memory = data.memory || '';
            this.turns = data.turns || [];
            console.log('Loaded memory:', this.memory);
            return data;
        } catch (error) {
            console.error('Failed to load history:', error);
            throw error;
        }
    }

    clear() {
        this.turns = [];
        this.memory = '';
    }
}
