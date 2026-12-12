/**
 * Monte-Carlo search player ("mc", or "mc16" for 16 rollouts per option): a strong, game-agnostic player that
 * estimates the skill ceiling of a game.
 *
 * At each decision it tries every option: it replays the game up to this decision, takes the option,
 * then plays to the end with the game's default bots, `rollouts` times, and keeps the option that
 * wins most often (reputation-like score as a tie-break when the game reports `metrics.score`).
 *
 * Fair play: rollouts must not know hidden information (e.g. the deck order). If the game supports it
 * (`game.resample: true`), each rollout passes `resample: { after: n, seed }` to play(), and the game
 * reshuffles what the player cannot see right before decision n. Without it the search is
 * omniscient and gives an upper bound only.
 */
import { seededRandom } from './players.js';

/**
 * @param {{game: object, seed: string|number, config: string, options: object, rollouts?: number}} params
 */
export function searchPlayer({ game, seed, config, options = {}, rollouts = 8 }) {
  const random = seededRandom(`${seed}-mc`);
  const bots = Object.fromEntries(Object.entries(game.defaultBots ?? {}).map(([role, name]) => [role, game.bots[role][name]]));

  /** Plays a whole game from `prefix` choices, then `choice`, then bots. Returns its value for the searcher. */
  function rollout(prefix, choice, resampleSeed) {
    const generator = game.play({ seed, config, ...options, ...(game.resample ? { resample: { after: prefix.length, seed: resampleSeed } } : {}) });
    let step = generator.next();
    for (const past of prefix) step = generator.next(past);
    step = generator.next(choice);
    while (!step.done) {
      const decision = step.value;
      const bot = bots[decision.role];
      const handler = bot && (typeof bot === 'function' ? bot : bot[decision.kind]);
      step = generator.next(handler ? handler(decision) : decision.options[Math.floor(random() * decision.options.length)].id);
    }
    const result = step.value;
    return (result.outcome === 'win' ? 1 : 0) + 0.001 * (result.metrics?.reputation ?? result.metrics?.score ?? 0);
  }

  return {
    kind: `mc${rollouts}${game.resample ? '' : ' (omniscient)'}`,
    async choose(decision, { history }) {
      const ids = decision.options.map((option) => option.id);
      if (ids.length === 1) return { choice: ids[0] };
      let best = null;
      for (const id of ids) {
        let total = 0;
        // The same resample seeds for every option (common random numbers): options are compared on the same futures.
        for (let r = 0; r < rollouts; r++) total += rollout(history, id, `${seed}-${history.length}-${r}`);
        const value = total / rollouts;
        if (!best || value > best.value) best = { id, value };
      }
      return { choice: best.id, reason: `estimated value ${best.value.toFixed(2)}` };
    },
  };
}
