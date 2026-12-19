import { aggregateAnswers } from './questions.js';
/**
 * Aggregates game results into per-batch statistics and checks the game's design targets.
 */

export function summarize(values) {
  const xs = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!xs.length) return { n: 0 };
  const mean = xs.reduce((s, v) => s + v, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, xs.length - 1));
  const q = (p) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))];
  return { n: xs.length, mean, sd, min: xs[0], p10: q(0.1), median: q(0.5), p90: q(0.9), max: xs[xs.length - 1], ci: 1.96 * sd / Math.sqrt(xs.length) };
}

/** Wilson 95% interval for a proportion. */
export function wilson(successes, n) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = successes / n;
  const centre = (p + z * z / (2 * n)) / (1 + z * z / n);
  const half = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

export function aggregateBatch(game, batch, results) {
  const metrics = {};
  const keys = new Set([...(game.metrics ?? []).map((m) => m.key), ...results.flatMap((r) => Object.keys(r.metrics ?? {}))]);
  for (const key of keys) metrics[key] = { ...summarize(results.map((r) => r.metrics?.[key])), values: results.map((r) => r.metrics?.[key] ?? null) };

  const outcomes = count(results.map((r) => r.outcome));
  const losses = results.filter((r) => r.outcome !== 'win');
  const lossReasons = count(losses.map((r) => r.reason));

  const series = {};
  for (const { key } of game.series ?? []) {
    const length = Math.max(0, ...results.map((r) => r.series?.[key]?.length ?? 0));
    series[key] = Array.from({ length }, (_, turn) => summarize(results.map((r) => r.series?.[key]?.[turn])));
  }

  const decisionKinds = {};
  for (const r of results) {
    for (const d of r.decisions) {
      const k = `${d.role}/${d.kind}`;
      const entry = (decisionKinds[k] ??= { count: 0, options: 0, forced: 0, agree: 0, compared: 0, firstOption: 0 });
      entry.count++;
      entry.options += d.options;
      if (d.options === 1) entry.forced++;
      if (d.index === 0) entry.firstOption++;
      if (d.botAgrees !== undefined) {
        entry.compared++;
        if (d.botAgrees) entry.agree++;
      }
    }
  }

  const answers = aggregateAnswers(results);
  return { batch, games: results.length, outcomes, lossReasons, metrics, series, decisionKinds, ...(Object.keys(answers.moves).length || Object.keys(answers.debrief).length ? { answers } : {}) };
}

function count(items) {
  const out = {};
  for (const item of items) out[item] = (out[item] ?? 0) + 1;
  return out;
}

/** Below this many games (or losses, for loss shares) a target is not judged. */
const MIN_SAMPLE = 10;

/** Evaluates each target on each batch it applies to. Metric `loss:<reason>` is the share of losses with that reason. */
export function checkTargets(game, aggregates) {
  const checks = [];
  for (const target of game.targets ?? []) {
    for (const agg of aggregates) {
      if (target.config && target.config !== agg.batch.config) continue;
      if (target.players && Object.entries(target.players).some(([role, player]) => agg.batch.players[role] !== player)) continue;
      let value;
      let n;
      let interval = null;
      if (target.metric.startsWith('loss:')) {
        const reason = target.metric.slice(5);
        n = Object.values(agg.lossReasons).reduce((s, v) => s + v, 0);
        value = n ? (agg.lossReasons[reason] ?? 0) / n : null;
        interval = n ? wilson(agg.lossReasons[reason] ?? 0, n) : null;
      } else {
        const m = agg.metrics[target.metric];
        n = m?.n ?? 0;
        value = n ? m.mean : null;
        const def = game.metrics?.find((x) => x.key === target.metric);
        if (n && def?.kind === 'rate') interval = wilson(Math.round(m.mean * n), n);
        else if (n) interval = [m.mean - m.ci, m.mean + m.ci];
      }
      let status = 'n/a';
      if (value !== null && n >= MIN_SAMPLE) {
        if (target.min !== undefined && value < target.min) status = 'low';
        else if (target.max !== undefined && value > target.max) status = 'high';
        else status = 'ok';
      }
      checks.push({ target, batch: agg.batch.name, value, n, interval, status });
    }
  }
  return checks;
}

/**
 * Distance of a set of checks to the design targets: 0 when every judged target is met.
 * Each miss counts its gap divided by the target's tolerance (default: the band width, at least 0.1),
 * times its weight. Unjudged targets (too few games) are ignored.
 */
export function targetScore(checks) {
  let score = 0;
  for (const c of checks) {
    if (c.status === 'ok' || c.status === 'n/a') continue;
    const { min, max, weight = 1 } = c.target;
    const tolerance = c.target.tolerance ?? Math.max(min !== undefined && max !== undefined ? max - min : 0, 0.1);
    const gap = c.status === 'low' ? min - c.value : c.value - max;
    score += weight * (gap / tolerance);
  }
  return score;
}
