/**
 * OpenAI Responses API client returning schema-constrained JSON (Structured Outputs).
 * Only uses fetch: no SDK dependency.
 */
import { cached } from './cache.js';

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

/**
 * @param {{model: string, apiKey?: string, baseUrl?: string, reasoningEffort?: string, cacheDir?: string}} options
 */
export function openaiClient({ model, apiKey = process.env.OPENAI_API_KEY, baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', reasoningEffort, cacheDir }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (or use --llm mock to try the pipeline without an API)');
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };

  async function post(body) {
    for (let attempt = 0; ; attempt++) {
      const response = await fetch(`${baseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
      if (response.ok) return response.json();
      const text = await response.text();
      if (!RETRYABLE.has(response.status) || attempt >= 5) throw new Error(`OpenAI ${response.status}: ${text.slice(0, 500)}`);
      const wait = Number(response.headers.get('retry-after')) * 1000 || 2000 * 2 ** attempt;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  return {
    name: `openai:${model}`,
    usage,
    /** @returns {Promise<object>} the parsed JSON object matching `schema` */
    async json({ system, user, schemaName, schema, cacheKey }) {
      const body = {
        model,
        instructions: system,
        // Same key for calls sharing the long system prompt (rules): helps the API reuse its prompt cache.
        ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
        input: user,
        text: { format: { type: 'json_schema', name: schemaName, schema, strict: true } },
        ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      };
      const { value, hit } = await cached(cacheDir, body, () => post(body));
      usage.calls++;
      if (hit) usage.cachedCalls++;
      else {
        usage.inputTokens += value.usage?.input_tokens ?? 0;
        usage.cachedInputTokens += value.usage?.input_tokens_details?.cached_tokens ?? 0;
        usage.outputTokens += value.usage?.output_tokens ?? 0;
      }
      const text = value.output?.flatMap((item) => item.content ?? []).find((part) => part.type === 'output_text')?.text;
      if (!text) throw new Error(`OpenAI: no text output (${JSON.stringify(value).slice(0, 300)})`);
      return JSON.parse(text);
    },
  };
}
