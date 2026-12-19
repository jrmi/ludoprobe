/**
 * Questions asked to LLM players through the Decisions API, besides their moves:
 * - move questions: asked in the same request as each move (tension, obvious choice…), nearly free;
 * - debrief questions: a closed questionnaire at the end of the game (fun, dominant strategy…).
 *
 * A question is `{ type, name, text, levels?, choices?, kinds?, roles? }`:
 * - type 'predicate' → probability of "yes" (0..1);
 * - type 'score' with `levels` (2–10 labels, lowest first) → 1..levels.length (probability-weighted);
 * - type 'choice' with `choices` (strings or {value, description}) → the chosen value;
 * - `kinds` / `roles` restrict a move question to some decision kinds / roles.
 * A game adds its own with `questions: { moves: [...], debrief: [...] }`; `defaults: false` drops the built-in ones.
 */

export const DEFAULT_MOVE_QUESTIONS = [
  { type: 'score', name: 'fun', text: 'How much are you enjoying the game at this moment?', levels: ['bored', 'meh', 'fine', 'enjoying it', 'loving it'] },
  { type: 'score', name: 'difficulty', text: 'How hard is this decision for you?', levels: ['trivial', 'easy', 'some thought', 'hard', 'agonising'] },
  { type: 'score', name: 'tension', text: 'How tense is the game for you right now?', levels: ['calm', 'slight pressure', 'tense', 'very tense', 'desperate'] },
  { type: 'predicate', name: 'obvious', text: 'Looking at the legal options listed for the current decision: is one of them clearly better than all the others?' },
  { type: 'predicate', name: 'winning', text: 'Are you currently winning this game?' },
];

export const DEFAULT_DEBRIEF_QUESTIONS = [
  { type: 'score', name: 'fun', text: 'How much did you enjoy this game?', levels: ['1 not at all', '2', '3', '4', '5 a lot'] },
  { type: 'score', name: 'tension', text: 'How tense was the game overall?', levels: ['1 flat', '2', '3', '4', '5 nail-biting'] },
  { type: 'predicate', name: 'dominant_strategy', text: 'Did one strategy clearly dominate, making most decisions automatic?' },
  { type: 'predicate', name: 'interesting_decisions', text: 'Did you face several genuinely interesting decisions?' },
  { type: 'predicate', name: 'confusing_rules', text: 'Were some rules confusing or ambiguous?' },
  { type: 'predicate', name: 'too_long', text: 'Did the game drag on too long?' },
  { type: 'predicate', name: 'decided_early', text: 'Was the winner clear long before the end?' },
  { type: 'predicate', name: 'replay', text: 'Would you want to play again?' },
];

/** The move questions that apply to this decision. */
export function moveQuestionsFor(game, decision) {
  const own = game.questions?.moves ?? [];
  const all = [...(game.questions?.defaults === false ? [] : DEFAULT_MOVE_QUESTIONS), ...own];
  return all.filter((q) => (!q.kinds || q.kinds.includes(decision.kind)) && (!q.roles || q.roles.includes(decision.role)));
}

export function debriefQuestions(game) {
  return [...(game.questions?.defaults === false ? [] : DEFAULT_DEBRIEF_QUESTIONS), ...(game.questions?.debrief ?? [])];
}

/** Our question → Decisions API question. */
export function toApiQuestion(q) {
  const base = { type: q.type, name: q.name, instructions: q.text };
  if (q.type === 'score') return { ...base, levels: q.levels.map((l) => (typeof l === 'string' ? { label: l } : l)) };
  if (q.type === 'choice') return { ...base, choices: q.choices.map((c) => (typeof c === 'string' ? { value: c } : c)) };
  return base;
}

/** Decisions API answer → plain value (probability, 1-based score, or chosen value). */
export function answerValue(answer) {
  if (!answer || answer.type === 'refusal') return null;
  if (answer.type === 'predicate') return answer.probability;
  if (answer.type === 'score') return answer.score + 1;
  if (answer.type === 'choice') return answer.choice;
  return null;
}

/**
 * Aggregates answers over a batch: per move question, the mean overall, per decision kind and per turn;
 * per debrief question, the mean (or the share of each choice).
 */
export function aggregateAnswers(results) {
  const moves = {};
  const debrief = {};
  const add = (entry, value) => {
    if (typeof value === 'number') {
      entry.sum += value;
      entry.n++;
    } else if (value !== null && value !== undefined) {
      entry.choices[value] = (entry.choices[value] ?? 0) + 1;
      entry.n++;
    }
  };
  const blank = () => ({ sum: 0, n: 0, choices: {} });
  for (const r of results) {
    for (const d of r.decisions ?? []) {
      for (const [name, value] of Object.entries(d.answers ?? {})) {
        const q = (moves[name] ??= { ...blank(), byKind: {}, byTurn: [] });
        add(q, value);
        add((q.byKind[d.kind] ??= blank()), value);
        if (Number.isInteger(d.turn)) add((q.byTurn[d.turn - 1] ??= blank()), value);
      }
    }
    for (const d of Object.values(r.debriefs ?? {})) {
      for (const [name, value] of Object.entries(d?.questionnaire ?? {})) add((debrief[name] ??= blank()), value);
    }
  }
  const finish = (e) => (e ? { n: e.n, mean: e.n && !Object.keys(e.choices).length ? e.sum / e.n : null, choices: Object.keys(e.choices).length ? e.choices : undefined } : null);
  return {
    moves: Object.fromEntries(Object.entries(moves).map(([name, q]) => [name, { ...finish(q), byKind: Object.fromEntries(Object.entries(q.byKind).map(([k, e]) => [k, finish(e)])), byTurn: Array.from(q.byTurn, finish) }])),
    debrief: Object.fromEntries(Object.entries(debrief).map(([name, e]) => [name, finish(e)])),
  };
}
