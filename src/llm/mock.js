/**
 * Offline stand-in for an LLM: returns schema-valid JSON with random choices.
 * Lets you run the whole pipeline (players, debriefs, advice, report) without an API key.
 */
import { createHash } from 'node:crypto';

export function mockClient() {
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  return {
    name: 'mock',
    usage,
    async json({ user, schema }) {
      usage.calls++;
      let n = parseInt(createHash('sha1').update(user).digest('hex').slice(0, 8), 16);
      const random = () => ((n = (n * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
      return fill(schema, random);
    },
  };
}

/** Offline stand-in for the Decisions API: random legal choice, no text (players then give no debrief). */
export function mockDecisionsClient() {
  const usage = { calls: 0, cachedCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  return {
    name: 'mock-decisions',
    usage,
    async decide({ user, options, questions = [] }) {
      usage.calls++;
      const n = parseInt(createHash('sha1').update(user).digest('hex').slice(0, 8), 16);
      return { choice: options[n % options.length].id, confidence: 0.5, answers: mockAnswers(questions, n) };
    },
    async ask({ user, questions }) {
      usage.calls++;
      return mockAnswers(questions, parseInt(createHash('sha1').update(user).digest('hex').slice(0, 8), 16));
    },
  };
}

function mockAnswers(questions, n) {
  return Object.fromEntries(questions.map((q, i) => {
    const r = ((n >>> (i % 24)) % 1000) / 1000;
    if (q.type === 'predicate') return [q.name, r];
    if (q.type === 'score') return [q.name, 1 + r * (q.levels.length - 1)];
    const c = q.choices[Math.floor(r * q.choices.length)];
    return [q.name, typeof c === 'string' ? c : c.value];
  }));
}

function fill(schema, random) {
  if (schema.enum) return schema.enum[Math.floor(random() * schema.enum.length)];
  switch (schema.type) {
    case 'object':
      return Object.fromEntries(Object.entries(schema.properties).map(([key, sub]) => [key, fill(sub, random)]));
    case 'array':
      return [fill(schema.items, random)];
    case 'integer':
    case 'number':
      return Math.round((schema.minimum ?? 1) + random() * ((schema.maximum ?? 5) - (schema.minimum ?? 1)));
    case 'boolean':
      return random() < 0.5;
    default:
      return '(mock answer)';
  }
}
