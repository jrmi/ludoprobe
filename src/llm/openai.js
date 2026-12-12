/**
 * OpenAI Responses API client returning schema-constrained JSON (Structured Outputs).
 * Only uses fetch: no SDK dependency.
 */
import { cached } from './cache.js';
import { priceFor, costOf } from './budget.js';

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

/**
 * @param {{model: string, apiKey?: string, baseUrl?: string, reasoningEffort?: string, cacheDir?: string, budget?: object}} options
 */
export function openaiClient({ model, apiKey = process.env.OPENAI_API_KEY, baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', reasoningEffort, cacheDir, budget }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (or use --llm mock to try the pipeline without an API)');
  const price = priceFor(model);
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, usd: 0 };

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
    async json({ system, user, schemaName, schema, cacheKey, maxOutputTokens = 2500 }) {
      const body = {
        model,
        max_output_tokens: maxOutputTokens,
        instructions: system,
        // Same key for calls sharing the long system prompt (rules): helps the API reuse its prompt cache.
        ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
        input: user,
        text: { format: { type: 'json_schema', name: schemaName, schema, strict: true } },
        ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      };
      const { value, hit } = await cached(cacheDir, body, async () => {
        // Pessimistic estimate: ~3 characters per token, no prompt cache, all output tokens used.
        const release = budget?.reserve(costOf(price, { inputTokens: (system.length + user.length) / 3, outputTokens: maxOutputTokens }));
        try {
          const response = await post(body);
          const tokens = { inputTokens: response.usage?.input_tokens ?? 0, cachedInputTokens: response.usage?.input_tokens_details?.cached_tokens ?? 0, outputTokens: response.usage?.output_tokens ?? 0 };
          budget?.record({ model, schema: schemaName, ...tokens, usd: costOf(price, tokens) });
          return response;
        } finally {
          release?.();
        }
      });
      usage.calls++;
      if (hit) usage.cachedCalls++;
      else {
        const tokens = { inputTokens: value.usage?.input_tokens ?? 0, cachedInputTokens: value.usage?.input_tokens_details?.cached_tokens ?? 0, outputTokens: value.usage?.output_tokens ?? 0 };
        usage.inputTokens += tokens.inputTokens;
        usage.cachedInputTokens += tokens.cachedInputTokens;
        usage.outputTokens += tokens.outputTokens;
        usage.usd += costOf(price, tokens);
      }
      if (value.status === 'incomplete') throw new Error(`OpenAI: incomplete response (${value.incomplete_details?.reason})`);
      const text = value.output?.flatMap((item) => item.content ?? []).find((part) => part.type === 'output_text')?.text;
      if (!text) throw new Error(`OpenAI: no text output (${JSON.stringify(value).slice(0, 300)})`);
      return JSON.parse(text);
    },
  };
}
