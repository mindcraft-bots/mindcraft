// Token usage, from the different providers' shapes into one:
//   {prompt_tokens, completion_tokens, total_tokens}
// and back out as a line for the logs and the page.

/** The first finite value among the candidates, or null. */
function pick(...vals) {
    for (const v of vals) if (Number.isFinite(v)) return v;
    return null;
}

/**
 * Normalizes a provider's usage object into the common shape. Returns null when there is nothing usable.
 * Handles OpenAI chat.completions / Mistral ({prompt_tokens, completion_tokens, total_tokens}), OpenAI
 * responses and Anthropic ({input_tokens, output_tokens[, total_tokens]}) and Gemini
 * ({promptTokenCount, candidatesTokenCount, totalTokenCount}).
 */
export function normalizeUsage(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const prompt = pick(usage.prompt_tokens, usage.input_tokens, usage.promptTokenCount);
    const completion = pick(usage.completion_tokens, usage.output_tokens, usage.candidatesTokenCount);
    const total = pick(usage.total_tokens, usage.totalTokenCount);
    if (prompt == null && completion == null && total == null) return null;
    return {
        prompt_tokens: prompt ?? (total != null && completion != null ? total - completion : null),
        completion_tokens: completion ?? (total != null && prompt != null ? total - prompt : null),
        total_tokens: total ?? (prompt != null && completion != null ? prompt + completion : null),
    };
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

/** Formats a token count with a unit suffix: 4547 -> "4.5K", 1234567 -> "1.2M". */
export function formatCount(n) {
    if (!Number.isFinite(n)) return String(n);
    return compact.format(n);
}

/** A short human-readable summary of the usage, for the log and the history page. */
export function formatUsage(usage) {
    const u = normalizeUsage(usage);
    if (!u) return '';
    const parts = [];
    if (u.prompt_tokens != null) parts.push(`in ${formatCount(u.prompt_tokens)}`);
    if (u.completion_tokens != null) parts.push(`out ${formatCount(u.completion_tokens)}`);
    if (u.total_tokens != null) parts.push(`${formatCount(u.total_tokens)} total`);
    return parts.join(', ');
}
