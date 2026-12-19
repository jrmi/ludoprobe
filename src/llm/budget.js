/**
 * Spending guard. Every API call is priced from the token counts the API returns and appended
 * to a ledger file shared by all runs. A call is refused when the ledger total plus a pessimistic
 * estimate of the call would exceed the budget.
 *
 * The OpenAI usage/costs endpoints need an admin scope that project keys usually lack,
 * so the ledger is the source of truth: compare it with the billing page from time to time.
 */
import { readFileSync, appendFileSync, existsSync } from 'node:fs';

/** USD per 1M tokens: [input, cached input, output]. Override with PLAYTESTER_PRICE="in,cached,out". */
export const PRICES = {
  'gpt-5.4-mini': [0.75, 0.075, 4.5],
  'gpt-5.4-nano': [0.2, 0.02, 1.25],
  'gpt-5.4': [2.5, 0.25, 15],
  // Decisions API (POST /v1/decisions): input only, no output-token charge.
  // Cache writes are billed at the "standard prompt caching rates" (not published in the guide): counted here as uncached input.
  'decisions:gpt-6-luna': [0.1, 0.01, 0],
};

export class BudgetExceeded extends Error {}

export function priceFor(model) {
  if (process.env.PLAYTESTER_PRICE) return process.env.PLAYTESTER_PRICE.split(',').map(Number);
  const price = PRICES[model];
  if (!price) throw new Error(`No price known for model "${model}": set PLAYTESTER_PRICE="input,cached,output" (USD per 1M tokens)`);
  return price;
}

export function costOf(price, { inputTokens, cachedInputTokens = 0, outputTokens }) {
  return ((inputTokens - cachedInputTokens) * price[0] + cachedInputTokens * price[1] + outputTokens * price[2]) / 1e6;
}

/**
 * @param {{file: string, limitUsd: number}} options
 */
export function createBudget({ file, limitUsd }) {
  let reserved = 0;
  const spent = () => {
    if (!existsSync(file)) return 0;
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).reduce((sum, line) => sum + JSON.parse(line).usd, 0);
  };
  return {
    limitUsd,
    spent,
    /** Reserves a pessimistic estimate before a call; throws if the budget would be exceeded. */
    reserve(estimateUsd) {
      if (spent() + reserved + estimateUsd > limitUsd) {
        throw new BudgetExceeded(`Budget reached: ${spent().toFixed(2)} $ spent + ${reserved.toFixed(2)} $ in flight, limit ${limitUsd} $`);
      }
      reserved += estimateUsd;
      return () => (reserved -= estimateUsd);
    },
    record(entry) {
      appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
    },
  };
}

/**
 * Real organisation spend (USD) since `since` (Date), from the OpenAI costs API.
 * Needs a key with the api.usage.read scope: OPENAI_USAGE_KEY, else OPENAI_API_KEY.
 * Returns null when the key lacks the scope. Costs are aggregated per day and lag behind.
 */
export async function openaiSpendSince(since) {
  const key = process.env.OPENAI_USAGE_KEY ?? process.env.OPENAI_API_KEY;
  if (!key) return null;
  let total = 0;
  let page = null;
  for (let i = 0; i < 20; i++) {
    const url = new URL('https://api.openai.com/v1/organization/costs');
    url.searchParams.set('start_time', String(Math.floor(since.getTime() / 1000)));
    url.searchParams.set('limit', '180');
    if (page) url.searchParams.set('page', page);
    const response = await fetch(url, { headers: { authorization: `Bearer ${key}` } });
    if (response.status === 401 || response.status === 403) return null;
    if (!response.ok) throw new Error(`OpenAI costs ${response.status}: ${(await response.text()).slice(0, 200)}`);
    const body = await response.json();
    for (const bucket of body.data ?? []) for (const result of bucket.results ?? []) total += Number(result.amount?.value ?? 0);
    if (!body.has_more) break;
    page = body.next_page;
  }
  return total;
}
