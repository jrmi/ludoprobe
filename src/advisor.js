/**
 * Asks the LLM, as a game designer, to read the statistics, target checks and player debriefs
 * and to give prioritised tuning advice. Its output goes into the report.
 */

const SYSTEM = `You are an experienced board game designer analysing the results of an automated playtest bench.
Games were played by scripted bots (many games, mechanical players) and sometimes by LLM players (few games, closer to a human, with their comments).
Mind the limits: a greedy bot is not a human, a handful of LLM games is not a statistic, and the engine had to settle some unclear rules (list provided).
Back every finding with precise numbers from the summary. Propose concrete, quantified changes, preferring the tuning levers listed by the designer.`;

export async function advise({ llm, game, aggregates, checks, debriefs }) {
  const compact = aggregates.map((agg) => ({
    batch: agg.batch.name,
    config: agg.batch.config,
    players: agg.batch.players,
    games: agg.games,
    outcomes: agg.outcomes,
    lossReasons: agg.lossReasons,
    metrics: Object.fromEntries(Object.entries(agg.metrics).filter(([, m]) => m.n).map(([key, m]) => [key, { mean: round(m.mean), p10: m.p10, median: m.median, p90: m.p90 }])),
    ...(agg.answers ? { llmAnswers: agg.answers } : {}),
    decisions: Object.fromEntries(Object.entries(agg.decisionKinds).map(([key, d]) => [key, { perGame: round(d.count / agg.games), avgOptions: round(d.options / d.count), forced: d.forced, botAgreement: d.compared ? round(d.agree / d.compared) : undefined }])),
  }));
  const user = [
    '# Design documents',
    game.rules('designer'),
    game.interpretations?.length && `# Rules settled by the engine\n${game.interpretations.map((t) => `- ${t}`).join('\n')}`,
    '# Results per batch',
    JSON.stringify(compact, null, 1),
    '# Design targets',
    JSON.stringify(checks.map((c) => ({ target: c.target.label, batch: c.batch, value: c.value === null ? null : round(c.value), status: c.status, n: c.n }))),
    debriefs.length && `# LLM player debriefs\n${JSON.stringify(debriefs.slice(0, 20))}`,
  ].filter(Boolean).join('\n\n');
  return llm.json({
    system: [SYSTEM, game.language && `Write every free-text field in ${game.language}.`].filter(Boolean).join('\n'),
    user,
    schemaName: 'advice',
    maxOutputTokens: 8000,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'findings', 'next_experiments'],
      properties: {
        summary: { type: 'string' },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['priority', 'title', 'evidence', 'recommendation'],
            properties: {
              priority: { type: 'string', enum: ['high', 'medium', 'low'] },
              title: { type: 'string' },
              evidence: { type: 'string' },
              recommendation: { type: 'string' },
            },
          },
        },
        next_experiments: { type: 'array', items: { type: 'string' } },
      },
    },
  });
}

const round = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x);
