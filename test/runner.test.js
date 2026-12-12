import { test } from 'node:test';
import assert from 'node:assert/strict';
import race from '../examples/race.js';
import { playGame, runBatch } from '../src/runner.js';
import { aggregateBatch, checkTargets } from '../src/stats.js';
import { mockClient } from '../src/llm/mock.js';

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

test('the Monte-Carlo expert beats always banking', async () => {
  const batch = (player) => ({ name: player, config: 'solo', players: { player }, games: 40 });
  const expert = await runBatch(race, batch('mc4'));
  const cautious = await runBatch(race, batch('cautious'));
  const wins = (results) => results.filter((r) => r.outcome === 'win').length;
  assert.ok(wins(expert) > wins(cautious));
});
