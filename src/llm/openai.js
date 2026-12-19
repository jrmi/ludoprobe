/**
 * OpenAI clients, fetch only (no SDK dependency):
 * - openaiClient: Responses API, schema-constrained JSON (Structured Outputs) — moves with reasons, debriefs, advice;
 * - openaiDecisionsClient: Decisions API, picks one option and bills input tokens only — cheap moves, no reasons.
 */
import { cached } from './cache.js';
import { priceFor, costOf } from './budget.js';
import { toApiQuestion, answerValue } from '../questions.js';

const RETRYABLE = new Set([408, 409, 429, 500, 502, 503, 504]);

/**
 * @param {{model: string, apiKey?: string, baseUrl?: string, reasoningEffort?: string, cacheDir?: string, budget?: object}} options
 */
export function openaiClient({ model, apiKey = process.env.OPENAI_API_KEY, baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', reasoningEffort, cacheDir, budget }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (or use --llm mock to try the pipeline without an API)');
  const price = priceFor(model);
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, usd: 0 };

  const post = (body) => postJson(`${baseUrl}/responses`, apiKey, body);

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
          const tokens = tokensOf(response);
          budget?.record({ model, schema: schemaName, ...tokens, usd: costOf(price, tokens) });
          return response;
        } finally {
          release?.();
        }
      });
      count(usage, price, value, hit);
      if (value.status === 'incomplete') throw new Error(`OpenAI: incomplete response (${value.incomplete_details?.reason})`);
      const text = value.output?.flatMap((item) => item.content ?? []).find((part) => part.type === 'output_text')?.text;
      if (!text) throw new Error(`OpenAI: no text output (${JSON.stringify(value).slice(0, 300)})`);
      return JSON.parse(text);
    },
  };
}

/**
 * OpenAI Decisions API client (POST /v1/decisions, GA since 2026-10-22, model gpt-6-luna).
 * Picks one option from a list and bills input tokens only: no reasoning text, no memo.
 * `decide()` is used by LLM players for their moves; `json()` (debriefs, advice) is delegated to
 * `textClient`, a Responses API client, when one is given; without it, players give no debrief.
 * @param {{model?: string, apiKey?: string, baseUrl?: string, cacheDir?: string, budget?: object, textClient?: object}} options
 */
export function openaiDecisionsClient({ model = 'gpt-6-luna', apiKey = process.env.OPENAI_API_KEY, baseUrl = process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1', cacheDir, budget, textClient }) {
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set (or use --llm mock-decisions to try the pipeline without an API)');
  const price = priceFor(`decisions:${model}`);
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, usd: 0 };
  return {
    name: `openai-decisions:${model}${textClient ? ` (+ ${textClient.name} for text)` : ''}`,
    usage,
    ...(textClient ? { json: (request) => textClient.json(request) } : {}),
    /**
     * One move, plus optional side questions answered in the same request (see src/questions.js).
     * @param {{system: string, user: string, question: string, options: {id: string, label: string}[], questions?: object[], cacheKey?: string}} request
     * @returns {Promise<{choice: string, confidence: number|null, answers: Record<string, any>}>}
     */
    async decide({ system, user, question, options, questions = [], cacheKey }) {
      if (options.length > 255) throw new Error(`Decisions API: at most 255 choices (got ${options.length})`);
      const move = { type: 'choice', name: 'move', instructions: question, choices: options.map((o) => ({ value: o.id, description: o.label })) };
      const answers = await call({ system, user, cacheKey, questions: [move, ...questions.map(toApiQuestion)], schema: 'decision' });
      const answer = answers[0];
      if (!answer || answer.type !== 'choice') throw new Error(`Decisions API: no choice (${JSON.stringify(answer).slice(0, 300)})`);
      return { choice: String(answer.choice), confidence: answer.confidence ?? null, answers: Object.fromEntries(questions.map((q, i) => [q.name, answerValue(answers[i + 1])])) };
    },
    /**
     * Questions only (end-of-game questionnaire). @returns {Promise<Record<string, any>>} value per question name
     */
    async ask({ system, user, questions, cacheKey }) {
      const answers = await call({ system, user, cacheKey, questions: questions.map(toApiQuestion), schema: 'questionnaire' });
      return Object.fromEntries(questions.map((q, i) => [q.name, answerValue(answers[i])]));
    },
  };

  async function call({ system, user, cacheKey, questions, schema }) {
    if (questions.length > 400) throw new Error(`Decisions API: at most 400 questions per request (got ${questions.length})`);
    const body = {
      model,
      // The rules (developer message) are the stable prefix: an explicit breakpoint caches them (>= 1024 tokens).
      input: [
        { role: 'developer', content: [{ type: 'input_text', text: system, prompt_cache_breakpoint: { mode: 'explicit' } }] },
        { role: 'user', content: user },
      ],
      prompt_cache_options: { mode: 'explicit', ttl: '30m' },
      ...(cacheKey ? { prompt_cache_key: cacheKey.slice(0, 64) } : {}),
      questions,
    };
    const { value, hit } = await cached(cacheDir, body, async () => {
      const release = budget?.reserve(costOf(price, { inputTokens: (system.length + user.length + JSON.stringify(questions).length) / 3, outputTokens: 0 }));
      try {
        const response = await postJson(`${baseUrl}/decisions`, apiKey, body);
        const tokens = tokensOf(response);
        budget?.record({ model: `decisions:${model}`, schema, ...tokens, usd: costOf(price, tokens) });
        return response;
      } finally {
        release?.();
      }
    });
    count(usage, price, value, hit);
    if (!Array.isArray(value.answers)) throw new Error(`Decisions API: no answers (${JSON.stringify(value).slice(0, 300)})`);
    return value.answers;
  }
}

function tokensOf(response) {
  return { inputTokens: response.usage?.input_tokens ?? 0, cachedInputTokens: response.usage?.input_tokens_details?.cached_tokens ?? 0, outputTokens: response.usage?.output_tokens ?? 0 };
}

function count(usage, price, value, hit) {
  usage.calls++;
  if (hit) {
    usage.cachedCalls++;
    return;
  }
  const tokens = tokensOf(value);
  usage.inputTokens += tokens.inputTokens;
  usage.cachedInputTokens += tokens.cachedInputTokens;
  usage.outputTokens += tokens.outputTokens;
  usage.usd += costOf(price, tokens);
}

async function postJson(url, apiKey, body) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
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
