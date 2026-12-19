import { test } from 'node:test';
import assert from 'node:assert/strict';
import race from '../examples/race.js';
import { playGame, runBatch } from '../src/runner.js';
import { aggregateBatch, checkTargets } from '../src/stats.js';
import { mockClient, mockDecisionsClient } from '../src/llm/mock.js';

test('a seeded game is reproducible', async () => {
  const a = await playGame(race, { seed: 7, config: 'solo', players: { player: 'greedy' } });
  const b = await playGame(race, { seed: 7, config: 'solo', players: { player: 'greedy' } });
  assert.deepEqual(a.log, b.log);
});

test('bots differ in outcome, and targets are judged from the batch', async () => {
  const batch = (player) => ({ name: player, config: 'solo', players: { player }, games: 200 });
  const cautious = aggregateBatch(race, batch('cautious'), await runBatch(race, batch('cautious')));
  const greedy = aggregateBatch(race, batch('greedy'), await runBatch(race, batch('greedy')));
  assert.equal(cautious.metrics.risks.mean, 0);
  assert.ok(greedy.metrics.win.mean > cautious.metrics.win.mean, 'pushing your luck should beat always banking');
  const checks = checkTargets(race, [greedy]);
  assert.equal(checks[0].status, 'high');
});

test('LLM players only pick legal options and record their reasons and agreement with the bot', async () => {
  const result = await playGame(race, { seed: 1, config: 'solo', players: { player: 'llm' }, llm: mockClient() });
  assert.ok(result.decisions.every((d) => ['bank', 'risk'].includes(d.choice) && typeof d.reason === 'string' && typeof d.botAgrees === 'boolean'));
  assert.ok(result.debriefs.player.suggestions);
});

test('with a Decisions API client, LLM players pick legal options and give no debrief', async () => {
  const result = await playGame(race, { seed: 1, config: 'solo', players: { player: 'llm' }, llm: mockDecisionsClient() });
  assert.ok(result.decisions.length > 0);
  assert.ok(result.decisions.every((d) => ['bank', 'risk'].includes(d.choice) && !d.fallback));
  assert.ok(result.decisions.filter((d) => d.options > 1).every((d) => d.reason.startsWith('(Decisions API')));
  assert.deepEqual(result.debriefs, {});
});

test('a Decisions client with a text client still debriefs', async () => {
  const text = mockClient();
  const llm = { ...mockDecisionsClient(), json: (request) => text.json(request) };
  const result = await playGame(race, { seed: 2, config: 'solo', players: { player: 'llm' }, llm });
  assert.ok(result.debriefs.player.suggestions);
});

test('the Monte-Carlo expert beats always banking', async () => {
  const batch = (player) => ({ name: player, config: 'solo', players: { player }, games: 40 });
  const expert = await runBatch(race, batch('mc4'));
  const cautious = await runBatch(race, batch('cautious'));
  const wins = (results) => results.filter((r) => r.outcome === 'win').length;
  assert.ok(wins(expert) > wins(cautious));
});

test('side questions ride along with each Decisions move and become per-turn curves', async () => {
  const { aggregateAnswers } = await import('../src/questions.js');
  const game = { ...race, questions: { moves: [{ type: 'predicate', name: 'push_luck', text: 'Tempted to push your luck?', kinds: ['nope'] }] } };
  const llm = Object.assign(mockDecisionsClient(), { askMoves: true });
  const result = await playGame(game, { seed: 3, config: 'solo', players: { player: 'llm' }, llm });
  const asked = result.decisions.filter((d) => d.answers);
  assert.ok(asked.length > 0);
  for (const d of asked) {
    assert.deepEqual(Object.keys(d.answers).sort(), ['difficulty', 'fun', 'obvious', 'tension', 'winning'], 'a question restricted to another kind is not asked');
    assert.ok(d.answers.fun >= 1 && d.answers.fun <= 5 && d.answers.obvious >= 0 && d.answers.obvious <= 1);
  }
  const agg = aggregateAnswers([result]);
  assert.equal(agg.moves.fun.n, asked.length);
  assert.equal(agg.moves.fun.byTurn.filter(Boolean).reduce((n, e) => n + e.n, 0), asked.length);
});

test('the end-of-game questionnaire is opt-in and needs no text client', async () => {
  const llm = Object.assign(mockDecisionsClient(), { askDebrief: true });
  const result = await playGame(race, { seed: 4, config: 'solo', players: { player: 'llm' }, llm });
  assert.ok(result.debriefs.player.questionnaire.fun >= 1);
  assert.equal(result.debriefs.player.suggestions, undefined);
});

test('Decisions API answers map to plain values', async () => {
  const { toApiQuestion, answerValue } = await import('../src/questions.js');
  assert.deepEqual(toApiQuestion({ type: 'score', name: 'fun', text: 'Fun?', levels: ['low', 'high'] }), { type: 'score', name: 'fun', instructions: 'Fun?', levels: [{ label: 'low' }, { label: 'high' }] });
  assert.equal(answerValue({ type: 'score', score: 0 }), 1, 'scores are 1-based');
  assert.equal(answerValue({ type: 'predicate', probability: 0.3 }), 0.3);
  assert.equal(answerValue({ type: 'refusal' }), null);
});
