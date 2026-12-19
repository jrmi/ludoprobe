/**
 * Plays games: drives the game generator, asks players, records decisions.
 */
import { makePlayer } from './players.js';

/**
 * @param {object} game the game definition (see README)
 * @param {{seed: string|number, config: string, players: Record<string,string>, llm?: object, options?: object, compareBot?: string}} params
 */
export async function playGame(game, { seed, config, players: specs, llm, options = {}, debrief = true }) {
  const roles = game.configs?.[config]?.roles ?? Object.keys(specs);
  const players = {};
  for (const role of roles) players[role] = makePlayer(specs[role] ?? game.defaultBots?.[role] ?? 'random', { game, role, seed, llm, config, options });
  const reference = Object.fromEntries(roles.map((role) => [role, game.defaultBots?.[role] && game.bots?.[role]?.[game.defaultBots[role]]]));

  const generator = game.play({ seed, config, ...options });
  const decisions = [];
  const history = [];
  let step = generator.next();
  while (!step.done) {
    const decision = step.value;
    const player = players[decision.role];
    if (!player) throw new Error(`No player for role "${decision.role}"`);
    const ids = decision.options.map((option) => option.id);
    const { choice, reason, fallback, answers } = await player.choose(decision, { history: [...history] });
    if (!ids.includes(choice)) throw new Error(`Illegal choice "${choice}" for ${decision.role}/${decision.kind}`);
    const record = { turn: decision.turn, role: decision.role, kind: decision.kind, options: ids.length, choice, index: ids.indexOf(choice), label: decision.options[ids.indexOf(choice)].label };
    if (reason) record.reason = reason;
    if (answers) record.answers = answers;
    if (fallback) record.fallback = true;
    // For non-bot players, note what the reference bot would have played.
    const bot = reference[decision.role];
    const handler = bot && (typeof bot === 'function' ? bot : bot[decision.kind]);
    if (handler && !player.kind.startsWith('bot:') && ids.length > 1) record.botAgrees = handler(decision) === choice;
    decisions.push(record);
    history.push(choice);
    step = generator.next(choice);
  }
  const result = step.value;
  const debriefs = {};
  if (debrief) {
    for (const [role, player] of Object.entries(players)) {
      if (player.debrief) {
        try {
          debriefs[role] = await player.debrief(result);
        } catch (error) {
          debriefs[role] = { error: String(error.message ?? error) };
        }
      }
    }
  }
  return { seed, config, players: Object.fromEntries(Object.entries(players).map(([role, p]) => [role, p.kind])), ...result, decisions, debriefs };
}

/** Runs `count` games with at most `concurrency` in flight. */
export async function runBatch(game, batch, { llm, concurrency = 1, onGame } = {}) {
  const results = new Array(batch.games);
  let next = 0;
  const worker = async () => {
    while (next < batch.games) {
      const i = next++;
      const seed = `${batch.seedPrefix ?? ''}${(batch.seedStart ?? 0) + i}`;
      results[i] = await playGame(game, { seed, config: batch.config, players: batch.players, llm, options: batch.options });
      onGame?.(results[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, batch.games)) }, worker));
  return results;
}
