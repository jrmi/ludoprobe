/**
 * Smallest possible game for the playtester: a dice race to 30.
 * Each turn the player rolls a die, then chooses to bank the roll or risk a reroll (a 1 loses the turn).
 * The game is lost if it takes more than 8 turns. It shows the whole contract in one page.
 */
function createRng(seed) {
  let state = [...String(seed)].reduce((h, c) => Math.imul(h ^ c.codePointAt(0), 16777619), 2166136261);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function* play({ seed, goal = 30 }) {
  const random = createRng(seed);
  const die = () => 1 + Math.floor(random() * 6);
  let score = 0;
  let turn = 0;
  let risks = 0;
  const log = [];
  const scores = [];
  while (score < Number(goal) && turn < 8) {
    turn++;
    let roll = die();
    let pending = roll;
    while (true) {
      const choice = yield {
        role: 'player',
        kind: 'bankOrRisk',
        turn,
        question: `You rolled ${roll}: bank ${pending} points, or roll again (a 1 loses everything this turn)?`,
        view: `Turn ${turn}/8 · score ${score}/${goal} · pending ${pending}`,
        options: [
          { id: 'bank', label: `Bank ${pending}`, data: { pending } },
          { id: 'risk', label: 'Roll again', data: { pending } },
        ],
      };
      if (choice === 'bank') break;
      risks++;
      roll = die();
      if (roll === 1) {
        pending = 0;
        break;
      }
      pending += roll;
    }
    score += pending;
    scores.push(score);
    log.push(`T${turn} +${pending} → ${score}`);
  }
  const win = score >= Number(goal);
  return { outcome: win ? 'win' : 'loss', reason: win ? 'goal' : 'too slow', metrics: { win: win ? 1 : 0, turns: turn, risks }, series: { score: scores }, log };
}

export default {
  id: 'race',
  title: 'Dice race (example)',
  play,
  rules: () => 'Reach 30 points in at most 8 turns. Each turn, roll a die and either bank the pending points or roll again; rolling a 1 loses the pending points.',
  configs: { solo: { label: 'Solo', roles: ['player'] } },
  bots: { player: { cautious: () => 'bank', greedy: (decision) => (decision.options[0].data.pending >= 8 ? 'bank' : 'risk') } },
  defaultBots: { player: 'greedy' },
  metrics: [
    { key: 'win', label: 'Win', kind: 'rate' },
    { key: 'turns', label: 'Turns' },
    { key: 'risks', label: 'Rerolls' },
  ],
  series: [{ key: 'score', label: 'Score' }],
  targets: [{ metric: 'win', min: 0.4, max: 0.6, label: 'Win rate 40–60%' }],
};
