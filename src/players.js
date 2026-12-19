import { searchPlayer } from './search.js';
import { BudgetExceeded } from './llm/budget.js';
import { moveQuestionsFor, debriefQuestions } from './questions.js';

/**
 * Players: anything with `choose(decision) → {choice, reason?}`. A new player is built for every game.
 *
 * - bot:<name>  a scripted player provided by the game (`game.bots[role][name]`)
 * - random      uniform among legal options
 * - llm         asks the LLM client, constrained to the legal option ids
 * - mc, mc<n>  Monte-Carlo search with n rollouts per option (see search.js)
 */

/** Small seeded generator so random players are reproducible. */
export function seededRandom(seed) {
  let state = 2166136261;
  for (const char of String(seed)) state = Math.imul(state ^ char.codePointAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomPlayer(seed) {
  const random = seededRandom(seed);
  return {
    kind: 'random',
    async choose(decision) {
      return { choice: decision.options[Math.floor(random() * decision.options.length)].id };
    },
  };
}

export function botPlayer(game, role, name, seed) {
  const bot = game.bots?.[role]?.[name];
  if (!bot) throw new Error(`Unknown bot "${name}" for role "${role}" (available: ${Object.keys(game.bots?.[role] ?? {}).join(', ') || 'none'})`);
  const fallback = randomPlayer(seed);
  return {
    kind: `bot:${name}`,
    async choose(decision) {
      const handler = typeof bot === 'function' ? bot : bot[decision.kind];
      if (!handler) return fallback.choose(decision);
      return { choice: handler(decision) };
    },
  };
}

const PREAMBLE = `You are an experienced playtester trying out a board game prototype.
Play to win, seriously, like an attentive human player who knows the rules below.
At each decision the engine gives you the game state and the list of legal moves: pick the id of one of them.
The engine enforces the rules: trust the costs and effects stated in the options.
"reason": one or two sentences about your reasoning. "memo": a short note to yourself (plan, threats to watch), shown again at your next decision.
If a rule seems unclear or an option inconsistent, say so in "reason": it is valuable to the designer.`;

/** For the Decisions API, which returns a choice and no text. */
const PREAMBLE_DECISIONS = `You are an experienced playtester trying out a board game prototype.
Play to win, seriously, like an attentive human player who knows the rules below.
At each decision the engine gives you the game state and the list of legal moves: pick one of them.
The engine enforces the rules: trust the costs and effects stated in the options.`;

const languageLine = (game) => (game.language ? `Write every free-text field in ${game.language}.` : '');

/**
 * @param {{game: object, role: string, llm: object, config: string, options?: object}} params `options` are the play() options (rule variant), passed to game.rules
 */
export function llmPlayer({ game, role, llm, config, options = {} }) {
  const context = [game.roleBriefs?.[role] ?? `You play the role "${role}".`, `Configuration: ${game.configs?.[config]?.label ?? config}`, '# Rules', game.rules(role, options)];
  const system = [PREAMBLE, languageLine(game), ...context].filter(Boolean).join('\n\n');
  const decisionSystem = [PREAMBLE_DECISIONS, ...context].filter(Boolean).join('\n\n');
  let memo = '';
  const history = [];
  return {
    kind: `llm:${llm.name}`,
    async choose(decision) {
      const ids = decision.options.map((option) => option.id);
      if (ids.length === 1) return { choice: ids[0], reason: '(only option)' };
      if (llm.decide) return decideMove(decision, ids);
      const user = [
        '## Game state',
        decision.view,
        memo && `## Your previous note\n${memo}`,
        `## Decision (${decision.kind})`,
        decision.question,
        '## Options',
        ...decision.options.map((option) => `- ${option.id} : ${option.label}`),
      ].filter(Boolean).join('\n');
      const request = (maxOutputTokens) => llm.json({
        system,
        user,
        schemaName: 'decision',
        cacheKey: `${game.id}:${role}`,
        maxOutputTokens,
        schema: {
          type: 'object',
          additionalProperties: false,
          required: ['reason', 'memo', 'choice'],
          properties: { reason: { type: 'string' }, memo: { type: 'string' }, choice: { type: 'string', enum: ids } },
        },
      });
      let answer;
      try {
        answer = await request(2500);
      } catch (error) {
        if (error instanceof BudgetExceeded) throw error;
        try {
          answer = await request(6000);
        } catch (retryError) {
          if (retryError instanceof BudgetExceeded) throw retryError;
          // One bad answer must not end the batch: play the reference bot's move and say so.
          const bot = game.defaultBots?.[role] && game.bots?.[role]?.[game.defaultBots[role]];
          const handler = bot && (typeof bot === 'function' ? bot : bot[decision.kind]);
          return { choice: handler ? handler(decision) : ids[0], reason: `(LLM error, bot move played: ${String(retryError.message).slice(0, 120)})`, fallback: true };
        }
      }
      memo = answer.memo;
      history.push(`T${decision.turn ?? '?'} ${decision.kind}: ${decision.options.find((o) => o.id === answer.choice)?.label} — ${answer.reason}`);
      return { choice: answer.choice, reason: answer.reason };
    },
    /** End-of-game feedback: in the player's own words (text client) and/or as a closed questionnaire (Decisions API). */
    ...(llm.json || (llm.askDebrief && llm.ask) ? { debrief: fullDebrief } : {}),
  };

  async function fullDebrief(result) {
    const out = llm.json ? await debrief(result) : {};
    if (llm.askDebrief && llm.ask) {
      const user = [`The game is over: ${result.outcome} (${result.reason}).`, '## Game log', (result.log ?? []).slice(-250).join('\n'), '## Your decisions', history.slice(-60).join('\n')].join('\n\n');
      out.questionnaire = await llm.ask({ system: decisionSystem, user, questions: debriefQuestions(game), cacheKey: `${game.id}:${role}` });
    }
    return out;
  }

  /** Decisions API: one choice question, no reason and no memo (the API returns no text). */
  async function decideMove(decision, ids) {
    // Side questions (tension, obvious choice…) ride along in the same request: see src/questions.js.
    const questions = llm.askMoves ? moveQuestionsFor(game, decision) : [];
    const user = [
      '## Game state',
      decision.view,
      `## Decision (${decision.kind})`,
      // Side questions do not see the move's choices: list them in the shared input.
      ...(questions.length ? [decision.question, '## Legal options', ...decision.options.map((o) => `- ${o.id} : ${o.label}`)] : []),
    ].filter(Boolean).join('\n');
    try {
      const answer = await llm.decide({ system: decisionSystem, user, question: decision.question, options: decision.options.map((o) => ({ id: o.id, label: o.label })), questions, cacheKey: `${game.id}:${role}` });
      if (!ids.includes(answer.choice)) throw new Error(`illegal choice ${answer.choice}`);
      history.push(`T${decision.turn ?? '?'} ${decision.kind}: ${decision.options.find((o) => o.id === answer.choice)?.label}`);
      return { choice: answer.choice, reason: `(Decisions API${answer.confidence == null ? '' : `, confidence ${answer.confidence.toFixed(2)}`})`, ...(questions.length ? { answers: answer.answers } : {}) };
    } catch (error) {
      if (error instanceof BudgetExceeded) throw error;
      const bot = game.defaultBots?.[role] && game.bots?.[role]?.[game.defaultBots[role]];
      const handler = bot && (typeof bot === 'function' ? bot : bot[decision.kind]);
      return { choice: handler ? handler(decision) : ids[0], reason: `(LLM error, bot move played: ${String(error.message).slice(0, 120)})`, fallback: true };
    }
  }

  async function debrief(result) {
    const user = [
      `The game is over: ${result.outcome} (${result.reason}).`,
      '## Game log',
      (result.log ?? []).slice(-250).join('\n'),
      '## Your decisions',
      history.slice(-60).join('\n'),
      'Give your playtester feedback on this game, honest and concrete. Quote specific moments.',
    ].join('\n\n');
    return llm.json({
      system,
      user,
      schemaName: 'debrief',
      cacheKey: `${game.id}:${role}`,
      maxOutputTokens: 5000,
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['fun', 'tension', 'interesting_decisions', 'boring_or_obvious', 'confusing_rules', 'dominant_strategy', 'suggestions'],
        properties: {
          fun: { type: 'integer', description: 'Enjoyment from 1 to 5' },
          tension: { type: 'string' },
          interesting_decisions: { type: 'string' },
          boring_or_obvious: { type: 'string' },
          confusing_rules: { type: 'array', items: { type: 'string' } },
          dominant_strategy: { type: 'string' },
          suggestions: { type: 'array', items: { type: 'string' } },
        },
      },
    });
  }
}

/** Builds the player for one role from a spec: 'random', 'llm', 'mc' / 'mc<rollouts>' or a bot name. */
export function makePlayer(spec, { game, role, seed, llm, config, options }) {
  if (spec === 'random') return randomPlayer(`${seed}-${role}`);
  const mc = /^mc(\d+)?$/.exec(spec);
  if (mc) return searchPlayer({ game, seed, config, options, rollouts: Number(mc[1] ?? 8) });
  if (spec === 'llm') {
    if (!llm) throw new Error('An LLM player needs --llm');
    return llmPlayer({ game, role, llm, config, options });
  }
  return botPlayer(game, role, spec, `${seed}-${role}`);
}
