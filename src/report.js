import { wilson } from './stats.js';

/**
 * Self-contained HTML report: target checks, advice, charts (inline SVG), metric tables,
 * LLM player reasons and debriefs, and one example game log per batch.
 */

const LIGHT = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
const DARK = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const STATUS = { ok: ['✓', 'on target', 'good'], low: ['▼', 'too low', 'critical'], high: ['▲', 'too high', 'critical'], 'n/a': ['–', 'not enough data', 'muted'] };

const esc = (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const fmt = (x, digits = 2) => (x === null || x === undefined || Number.isNaN(x) ? '–' : Number.isInteger(x) ? String(x) : x.toFixed(digits));
const pct = (x) => (x === null || x === undefined ? '–' : `${Math.round(x * 100)}%`);

export function renderReport({ game, run, aggregates, checks, advice, results }) {
  const metricDef = Object.fromEntries((game.metrics ?? []).map((m) => [m.key, m]));
  const show = (key, value) => (metricDef[key]?.kind === 'rate' || metricDef[key]?.kind === 'ratio' ? pct(value) : fmt(value));
  const batchVars = aggregates.map((_, i) => `--b${i}: ${LIGHT[i % 8]};`).join(' ');
  const batchVarsDark = aggregates.map((_, i) => `--b${i}: ${DARK[i % 8]};`).join(' ');
  const swatch = (i) => `<span class="sw" style="background:var(--b${i})"></span>`;
  const legend = `<div class="legend">${aggregates.map((a, i) => `<span>${swatch(i)}${esc(a.batch.name)}</span>`).join('')}</div>`;

  const sections = [];

  // Batches
  sections.push(`<h2>Batches</h2>
<table><thead><tr><th>Batch</th><th>Configuration</th><th>Players</th><th class="num">Games</th><th class="num">Wins</th></tr></thead><tbody>
${aggregates.map((a, i) => `<tr><td>${swatch(i)}${esc(a.batch.name)}</td><td>${esc(game.configs?.[a.batch.config]?.label ?? a.batch.config)}</td><td>${esc(Object.entries(a.batch.players).map(([r, p]) => `${r}=${p}`).join(', '))}</td><td class="num">${a.games}</td><td class="num">${pct((a.outcomes.win ?? 0) / a.games)}</td></tr>`).join('')}
</tbody></table>
${run.llmUsage ? `<p class="note">LLM: ${esc(run.llmName)} · ${run.llmUsage.calls} calls (${run.llmUsage.cachedCalls} from the local cache) · ${run.llmUsage.inputTokens.toLocaleString('en')} input tokens (${run.llmUsage.cachedInputTokens.toLocaleString('en')} cached by the API) · ${run.llmUsage.outputTokens.toLocaleString('en')} output tokens</p>` : ''}`);

  // Targets
  sections.push(`<h2>Design targets</h2>
<p class="note">Batch mean with its 95% confidence interval. A target only makes sense for players comparable to the intended humans: a scripted bot over- or under-estimates real skill. Targets measured on fewer than 10 games are not judged.</p>
<table><thead><tr><th>Target</th><th>Batch</th><th class="num">Value</th><th class="num">95% CI</th><th class="num">n</th><th>Status</th></tr></thead><tbody>
${checks.map((c) => {
    const [icon, label, cls] = STATUS[c.status];
    const isShare = c.target.metric.startsWith('loss:') || ['rate', 'ratio'].includes(metricDef[c.target.metric]?.kind);
    const f = isShare ? pct : fmt;
    return `<tr><td>${esc(c.target.label)}</td><td>${esc(c.batch)}</td><td class="num">${f(c.value)}</td><td class="num">${c.interval ? `${f(c.interval[0])} – ${f(c.interval[1])}` : '–'}</td><td class="num">${c.n}</td><td><span class="status ${cls}">${icon} ${label}</span></td></tr>`;
  }).join('')}
</tbody></table>`);

  // Advice
  if (advice) {
    sections.push(`<h2>Advice (LLM analysis)</h2>
<p>${esc(advice.summary)}</p>
${advice.findings.map((f) => `<div class="finding"><h3><span class="prio ${esc(f.priority)}">${esc(f.priority)}</span> ${esc(f.title)}</h3><p><b>Evidence:</b> ${esc(f.evidence)}</p><p><b>Recommendation:</b> ${esc(f.recommendation)}</p></div>`).join('')}
${advice.next_experiments?.length ? `<h3>Next experiments</h3><ul>${advice.next_experiments.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}`);
  }
  if (game.interpretations?.length) {
    sections.push(`<details><summary>Rules the engine had to settle (${game.interpretations.length})</summary><ul>${game.interpretations.map((t) => `<li>${esc(t)}</li>`).join('')}</ul></details>`);
  }

  // Outcome charts
  const winTargets = (game.targets ?? []).filter((t) => t.metric === 'win');
  sections.push(`<h2>Outcomes</h2>${legend}<div class="grid2">
<figure><figcaption>Win rate per batch (95% CI, shaded: target)</figcaption>${winChart(aggregates, winTargets)}</figure>
<figure><figcaption>Loss causes (share of losses)</figcaption>${lossChart(aggregates)}</figure></div>`);

  // Series
  if (game.series?.length) {
    sections.push(`<h2>Average per turn</h2>${legend}<p class="note">Mean over the games still running at that turn: late turns only count long games.</p><div class="grid4">
${game.series.map((s) => `<figure><figcaption>${esc(s.label)}</figcaption>${lineChart(aggregates, s.key)}</figure>`).join('')}</div>`);
  }

  // Distributions
  const rangeKeys = (game.metrics ?? []).filter((m) => !m.kind && aggregates.some((a) => a.metrics[m.key]?.n)).map((m) => m.key);
  sections.push(`<h2>Distributions</h2>${legend}<p class="note">Line: 10th to 90th percentile · dot: median · tick: mean · shaded: target.</p><div class="grid3">
${rangeKeys.map((key) => `<figure><figcaption>${esc(metricDef[key].label)}</figcaption>${rangeChart(aggregates, key, (game.targets ?? []).filter((t) => t.metric === key))}</figure>`).join('')}</div>`);

  // Metric table
  const allKeys = (game.metrics ?? []).map((m) => m.key).filter((key) => aggregates.some((a) => a.metrics[key]?.n));
  sections.push(`<h2>All metrics</h2><table><thead><tr><th>Metric</th>${aggregates.map((a, i) => `<th class="num">${swatch(i)}${esc(a.batch.name)}</th>`).join('')}</tr></thead><tbody>
${allKeys.map((key) => `<tr><td>${esc(metricDef[key].label)}</td>${aggregates.map((a) => {
    const m = a.metrics[key];
    return `<td class="num">${m?.n ? `${show(key, m.mean)}${metricDef[key].kind ? '' : ` <span class="dim">(${fmt(m.p10)}–${fmt(m.p90)})</span>`}` : '–'}</td>`;
  }).join('')}</tr>`).join('')}
</tbody></table>`);

  // Decisions
  sections.push(`<h2>Decisions</h2><p class="note">Bot agreement: share of decisions where the player (LLM or random) made the same choice as the reference bot. Very high agreement hints at an obvious decision; low agreement at a questionable bot or a real dilemma.</p>
<table><thead><tr><th>Batch</th><th>Decision</th><th class="num">Per game</th><th class="num">Options (avg)</th><th class="num">Forced</th><th class="num">Bot agreement</th></tr></thead><tbody>
${aggregates.flatMap((a) => Object.entries(a.decisionKinds).map(([kind, d]) => `<tr><td>${esc(a.batch.name)}</td><td>${esc(kind)}</td><td class="num">${fmt(d.count / a.games, 1)}</td><td class="num">${fmt(d.options / d.count, 1)}</td><td class="num">${pct(d.forced / d.count)}</td><td class="num">${d.compared ? pct(d.agree / d.compared) : '–'}</td></tr>`)).join('')}
</tbody></table>`);

  // Answers to the side questions asked through the Decisions API (src/questions.js)
  const withAnswers = aggregates.map((a, i) => [a, i]).filter(([a]) => a.answers);
  if (withAnswers.length) {
    const cell = (e) => (!e || !e.n ? '–' : e.choices ? Object.entries(e.choices).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${esc(k)} ${pct(v / e.n)}`).join(', ') : fmt(e.mean, 2));
    const kinds = [...new Set(withAnswers.flatMap(([a]) => Object.values(a.answers.moves).flatMap((q) => Object.keys(q.byKind))))];
    const maxTurn = Math.max(0, ...withAnswers.flatMap(([a]) => Object.values(a.answers.moves).map((q) => q.byTurn.length)));
    const turns = Array.from({ length: Math.min(maxTurn, 20) }, (_, t) => t);
    sections.push(`<h2>LLM players' answers (Decisions API)</h2>
<p class="note">Questions asked to LLM players alongside each move, in the same request. Yes/no questions: mean probability of "yes" (0–1). Scales: mean level (1 = lowest). Late turns only count long games.</p>
${withAnswers.some(([a]) => Object.keys(a.answers.moves).length) ? `<h3>At each move</h3><table><thead><tr><th>Batch</th><th>Question</th><th class="num">Answers</th><th class="num">Mean</th>${kinds.map((k) => `<th class="num">${esc(k)}</th>`).join('')}</tr></thead><tbody>
${withAnswers.flatMap(([a, i]) => Object.entries(a.answers.moves).map(([name, q]) => `<tr><td>${swatch(i)}${esc(a.batch.name)}</td><td>${esc(name)}</td><td class="num">${q.n}</td><td class="num">${cell(q)}</td>${kinds.map((k) => `<td class="num">${cell(q.byKind[k])}</td>`).join('')}</tr>`)).join('')}
</tbody></table>
<h3>Curves by turn</h3><p class="note">One chart per question; one line per batch. Scales are shown on their own levels, yes/no questions as a probability.</p><div class="grid3">
${[...new Set(withAnswers.flatMap(([a]) => Object.keys(a.answers.moves)))].map((name) => `<figure><figcaption>${esc(name)}</figcaption>${answerChart(withAnswers, name)}</figure>`).join('')}
</div>
<details><summary>Table by turn</summary><table><thead><tr><th>Batch</th><th>Question</th>${turns.map((t) => `<th class="num">T${t + 1}</th>`).join('')}</tr></thead><tbody>
${withAnswers.flatMap(([a, i]) => Object.entries(a.answers.moves).map(([name, q]) => `<tr><td>${swatch(i)}${esc(a.batch.name)}</td><td>${esc(name)}</td>${turns.map((t) => `<td class="num">${cell(q.byTurn[t])}</td>`).join('')}</tr>`)).join('')}
</tbody></table></details>` : ''}
${withAnswers.some(([a]) => Object.keys(a.answers.debrief).length) ? `<h3>End-of-game questionnaire</h3><table><thead><tr><th>Batch</th><th>Question</th><th class="num">Answers</th><th class="num">Mean</th></tr></thead><tbody>
${withAnswers.flatMap(([a, i]) => Object.entries(a.answers.debrief).map(([name, q]) => `<tr><td>${swatch(i)}${esc(a.batch.name)}</td><td>${esc(name)}</td><td class="num">${q.n}</td><td class="num">${cell(q)}</td></tr>`)).join('')}
</tbody></table>` : ''}`);
  }

  // LLM reasons and debriefs
  const llmGames = results.filter((r) => Object.values(r.players).some((p) => p.startsWith('llm')));
  if (llmGames.length) {
    const debriefs = llmGames.flatMap((r) => Object.entries(r.debriefs ?? {}).map(([role, d]) => ({ role, seed: r.seed, outcome: r.outcome, reason: r.reason, ...d }))).filter((d) => d.error || d.suggestions);
    sections.push(`<h2>LLM player debriefs</h2>${debriefs.length ? '' : '<p class="note">No written debrief in this run.</p>'}
${debriefs.map((d) => d.error ? `<p class="note">Game ${esc(d.seed)} (${esc(d.role)}): error ${esc(d.error)}</p>` : `<div class="finding"><h3>${esc(d.role)} · game ${esc(d.seed)} · ${esc(d.outcome)} (${esc(d.reason)}) · fun ${esc(d.fun)}/5</h3>
<p><b>Tension:</b> ${esc(d.tension)}</p><p><b>Interesting decisions:</b> ${esc(d.interesting_decisions)}</p><p><b>Boring or obvious:</b> ${esc(d.boring_or_obvious)}</p><p><b>Dominant strategy:</b> ${esc(d.dominant_strategy)}</p>
${d.confusing_rules?.length ? `<p><b>Confusing rules:</b></p><ul>${d.confusing_rules.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
${d.suggestions?.length ? `<p><b>Suggestions:</b></p><ul>${d.suggestions.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>`).join('')}
<details><summary>LLM player reasoning, decision by decision</summary>
${llmGames.map((r) => `<h3>Game ${esc(r.seed)} — ${esc(r.outcome)} (${esc(r.reason)})</h3><ol class="log">${r.decisions.filter((d) => d.reason).map((d) => `<li><b>T${d.turn} ${esc(d.role)}/${esc(d.kind)}</b>${d.botAgrees === false ? ' <span class="dim">(the bot would have played differently)</span>' : ''} : ${esc(d.label)}<br><i>${esc(d.reason)}</i></li>`).join('')}</ol>`).join('')}
</details>`);
  }

  // Example logs
  sections.push(`<h2>Example games</h2>${aggregates.map((a) => {
    const r = results.find((x) => x.batchName === a.batch.name);
    return r ? `<details><summary>${esc(a.batch.name)} · seed ${esc(r.seed)} · ${esc(r.outcome)} (${esc(r.reason)})</summary><pre>${esc((r.log ?? []).join('\n'))}</pre></details>` : '';
  }).join('')}`);

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ludo Probe · ${esc(game.title ?? game.id)} · ${esc(run.date)}</title>
<style>
:root { color-scheme: light; --surface:#ffffff; --page:#f9f9f9; --ink:#191919; --ink2:#666666; --grid:#e7e7e7; --axis:#c2c2c2; --band:rgba(0,0,0,0.07); --good:#006c10; --critical:#c62f30; ${batchVars} --r0:#257de0; --r1:#f47230; --r2:#00b894; --r3:#f2a600; --r4:#ee7fac; }
@media (prefers-color-scheme: dark) { :root { color-scheme: dark; --surface:#191919; --page:#0b0b0b; --ink:#efefef; --ink2:#9c9c9c; --grid:#303030; --axis:#474747; --band:rgba(255,255,255,0.09); --good:#53c556; --critical:#eb6263; ${batchVarsDark} --r0:#338ced; --r1:#e76624; --r2:#00a888; --r3:#d28e05; --r4:#e24d8b; } }
body { font: 14px/1.5 system-ui, sans-serif; background: var(--page); color: var(--ink); margin: 0; }
main { max-width: 1180px; margin: 0 auto; padding: 24px; }
h1 { margin: 0 0 4px; } h2 { margin-top: 40px; border-bottom: 1px solid var(--grid); padding-bottom: 4px; } h3 { margin: 8px 0; font-size: 15px; }
.note, .dim { color: var(--ink2); } .note { font-size: 13px; }
table { border-collapse: collapse; width: 100%; background: var(--surface); font-size: 13px; }
th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid var(--grid); vertical-align: top; } .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.sw { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 6px; vertical-align: baseline; }
.legend { display: flex; gap: 16px; flex-wrap: wrap; color: var(--ink2); font-size: 13px; margin: 8px 0; }
.status.good { color: var(--good); font-weight: 600; } .status.critical { color: var(--critical); font-weight: 600; } .status.muted { color: var(--ink2); }
figure { margin: 0; background: var(--surface); border-radius: 8px; padding: 12px; } figcaption { font-size: 13px; color: var(--ink2); margin-bottom: 6px; }
.grid2, .grid3, .grid4 { display: grid; gap: 12px; } .grid2 { grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); } .grid3 { grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); } .grid4 { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
svg { display: block; width: 100%; height: auto; overflow: visible; } svg text { fill: var(--ink2); font-size: 11px; } svg .gridline { stroke: var(--grid); } svg .axis { stroke: var(--axis); }
.finding { background: var(--surface); border-radius: 8px; padding: 10px 14px; margin: 10px 0; }
.prio { font-size: 11px; text-transform: uppercase; border: 1px solid var(--axis); border-radius: 4px; padding: 0 5px; margin-right: 6px; color: var(--ink2); } .prio.high { color: var(--critical); border-color: var(--critical); }
pre { background: var(--surface); padding: 12px; overflow: auto; font-size: 12px; max-height: 500px; } details { margin: 10px 0; } summary { cursor: pointer; }
.log li { margin-bottom: 6px; }
</style></head><body><main>
<h1>Ludo Probe · ${esc(game.title ?? game.id)}</h1>
<p class="note">${esc(run.date)} · ${results.length} games · command: <code>${esc(run.command)}</code></p>
${sections.join('\n')}
</main></body></html>`;
}

// ───────────────────────── charts ─────────────────────────

function winChart(aggregates, targets) {
  const w = 460;
  const row = 30;
  const left = 150;
  const h = aggregates.length * row + 30;
  const x = (v) => left + v * (w - left - 50);
  let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Win rate per batch">`;
  for (const t of [0, 0.25, 0.5, 0.75, 1]) svg += `<line class="gridline" x1="${x(t)}" x2="${x(t)}" y1="0" y2="${h - 22}"/><text x="${x(t)}" y="${h - 6}" text-anchor="middle">${t * 100}%</text>`;
  aggregates.forEach((a, i) => {
    const y = i * row + 6;
    const wins = a.outcomes.win ?? 0;
    const rate = wins / a.games;
    const [lo, hi] = wilson(wins, a.games);
    const target = targets.find((t) => t.config === a.batch.config);
    if (target) svg += `<rect x="${x(target.min ?? 0)}" y="${y - 3}" width="${x(target.max ?? 1) - x(target.min ?? 0)}" height="${row - 4}" fill="var(--band)"><title>Target: ${esc(target.label)}</title></rect>`;
    svg += `<text x="${left - 8}" y="${y + 15}" text-anchor="end" style="fill:var(--ink)">${esc(truncate(a.batch.name, 24))}</text>`;
    svg += `<rect x="${left}" y="${y + 4}" width="${Math.max(1, x(rate) - left)}" height="14" rx="3" fill="var(--b${i})"><title>${esc(a.batch.name)} : ${pct(rate)} (${wins}/${a.games}), 95% CI ${pct(lo)}–${pct(hi)}</title></rect>`;
    svg += `<line x1="${x(lo)}" x2="${x(hi)}" y1="${y + 11}" y2="${y + 11}" stroke="var(--ink)" stroke-width="1.5"/>`;
    svg += `<text x="${x(hi) + 6}" y="${y + 15}" style="fill:var(--ink)">${pct(rate)}</text>`;
  });
  return `${svg}</svg>`;
}

function lossChart(aggregates) {
  const reasons = [...new Set(aggregates.flatMap((a) => Object.keys(a.lossReasons)))];
  const w = 460;
  const row = 30;
  const left = 150;
  const h = aggregates.length * row + 34;
  const x = (v) => left + v * (w - left - 20);
  let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="Loss causes">`;
  aggregates.forEach((a, i) => {
    const y = i * row + 6;
    const total = Object.values(a.lossReasons).reduce((s, v) => s + v, 0);
    svg += `<text x="${left - 8}" y="${y + 15}" text-anchor="end" style="fill:var(--ink)">${esc(truncate(a.batch.name, 24))}</text>`;
    if (!total) {
      svg += `<text x="${left}" y="${y + 15}">no loss</text>`;
      return;
    }
    let acc = 0;
    reasons.forEach((reason, r) => {
      const share = (a.lossReasons[reason] ?? 0) / total;
      if (!share) return;
      const x0 = x(acc);
      const width = Math.max(0, x(acc + share) - x0 - 2);
      svg += `<rect x="${x0}" y="${y + 4}" width="${width}" height="14" rx="2" fill="var(--r${r % 5})"><title>${esc(reason)} : ${pct(share)} of losses (${a.lossReasons[reason]})</title></rect>`;
      if (width > 34) svg += `<text x="${x0 + width / 2}" y="${y + 15}" text-anchor="middle" style="fill:#fff">${pct(share)}</text>`;
      acc += share;
    });
  });
  svg += `</svg><div class="legend">${reasons.map((r, i) => `<span><span class="sw" style="background:var(--r${i % 5})"></span>${esc(r)}</span>`).join('')}</div>`;
  return svg;
}

function lineChart(aggregates, key) {
  const w = 300;
  const h = 170;
  const pad = { l: 30, r: 10, t: 8, b: 22 };
  const lines = aggregates.map((a) => (a.series[key] ?? []).map((s) => (s.n ? s.mean : null)));
  const maxTurn = Math.max(1, ...lines.map((l) => l.length));
  const maxY = Math.max(1, ...lines.flat().filter((v) => v !== null));
  const x = (t) => pad.l + (t / Math.max(1, maxTurn - 1)) * (w - pad.l - pad.r);
  const y = (v) => h - pad.b - (v / maxY) * (h - pad.t - pad.b);
  let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(key)} per turn">`;
  for (const v of niceTicks(maxY)) svg += `<line class="gridline" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 4}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  for (let t = 0; t < maxTurn; t += Math.ceil(maxTurn / 8)) svg += `<text x="${x(t)}" y="${h - 6}" text-anchor="middle">T${t + 1}</text>`;
  lines.forEach((line, i) => {
    const points = line.map((v, t) => (v === null ? null : `${x(t)},${y(v)}`)).filter(Boolean);
    svg += `<polyline points="${points.join(' ')}" fill="none" stroke="var(--b${i})" stroke-width="2" stroke-linejoin="round"/>`;
    line.forEach((v, t) => {
      if (v !== null) svg += `<circle cx="${x(t)}" cy="${y(v)}" r="6" fill="transparent"><title>${esc(aggregates[i].batch.name)} · turn ${t + 1}: ${fmt(v)} (n = ${aggregates[i].series[key][t].n})</title></circle>`;
    });
  });
  return `${svg}</svg>`;
}

function rangeChart(aggregates, key, targets) {
  const stats = aggregates.map((a) => a.metrics[key]);
  const all = stats.filter((s) => s?.n);
  const lo = Math.min(0, ...all.map((s) => s.p10), ...targets.map((t) => t.min ?? Infinity).filter(Number.isFinite));
  const hi = Math.max(1, ...all.map((s) => s.p90), ...all.map((s) => s.mean), ...targets.map((t) => t.max ?? -Infinity).filter(Number.isFinite));
  const w = 340;
  const row = 20;
  const left = 10;
  const h = aggregates.length * row + 26;
  const x = (v) => left + ((v - lo) / (hi - lo || 1)) * (w - left - 14);
  let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(key)}">`;
  for (const v of niceTicks(hi, lo)) svg += `<line class="gridline" x1="${x(v)}" x2="${x(v)}" y1="0" y2="${h - 20}"/><text x="${x(v)}" y="${h - 6}" text-anchor="middle">${v}</text>`;
  aggregates.forEach((a, i) => {
    const s = stats[i];
    const y = i * row + 10;
    const target = targets.find((t) => !t.config || t.config === a.batch.config);
    if (target) svg += `<rect x="${x(target.min ?? lo)}" y="${y - 8}" width="${Math.max(2, x(target.max ?? hi) - x(target.min ?? lo))}" height="16" fill="var(--band)"><title>Target: ${esc(target.label)}</title></rect>`;
    if (!s?.n) return;
    svg += `<line x1="${x(s.p10)}" x2="${x(s.p90)}" y1="${y}" y2="${y}" stroke="var(--b${i})" stroke-width="2" stroke-linecap="round"/>`;
    svg += `<line x1="${x(s.mean)}" x2="${x(s.mean)}" y1="${y - 6}" y2="${y + 6}" stroke="var(--ink)" stroke-width="2"/>`;
    svg += `<circle cx="${x(s.median)}" cy="${y}" r="4.5" fill="var(--b${i})" stroke="var(--surface)" stroke-width="2"/>`;
    svg += `<rect x="0" y="${y - 9}" width="${w}" height="18" fill="transparent"><title>${esc(a.batch.name)} · mean ${fmt(s.mean)} · median ${fmt(s.median)} · 10–90%: ${fmt(s.p10)}–${fmt(s.p90)} · n = ${s.n}</title></rect>`;
  });
  return `${svg}</svg>`;
}

/** Per-turn curve of one side question; `withAnswers` = [[aggregate, batch index]]. Turns answered fewer than 3 times are left out. */
function answerChart(withAnswers, name) {
  const w = 300;
  const h = 170;
  const pad = { l: 30, r: 10, t: 8, b: 22 };
  const lines = withAnswers.map(([a]) => (a.answers.moves[name]?.byTurn ?? []).map((e) => (e && e.n >= 3 && e.mean !== null ? e : null)));
  const values = lines.flat().filter(Boolean).map((e) => e.mean);
  if (!values.length) return '<p class="note">no numeric answers</p>';
  const isProbability = values.every((v) => v <= 1);
  const [minY, maxY] = isProbability ? [0, 1] : [1, Math.max(5, Math.ceil(Math.max(...values)))];
  const maxTurn = Math.max(1, ...lines.map((l) => l.length));
  const x = (t) => pad.l + (t / Math.max(1, maxTurn - 1)) * (w - pad.l - pad.r);
  const y = (v) => h - pad.b - ((v - minY) / (maxY - minY)) * (h - pad.t - pad.b);
  let svg = `<svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(name)} per turn">`;
  const ticks = isProbability ? [0, 0.25, 0.5, 0.75, 1] : niceTicks(maxY, minY);
  for (const v of ticks) svg += `<line class="gridline" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 4}" y="${y(v) + 4}" text-anchor="end">${v}</text>`;
  for (let t = 0; t < maxTurn; t += Math.ceil(maxTurn / 8)) svg += `<text x="${x(t)}" y="${h - 6}" text-anchor="middle">T${t + 1}</text>`;
  lines.forEach((line, k) => {
    const i = withAnswers[k][1];
    const points = line.map((e, t) => (e ? `${x(t)},${y(e.mean)}` : null)).filter(Boolean);
    svg += `<polyline points="${points.join(' ')}" fill="none" stroke="var(--b${i})" stroke-width="2" stroke-linejoin="round"/>`;
    line.forEach((e, t) => {
      if (e) svg += `<circle cx="${x(t)}" cy="${y(e.mean)}" r="6" fill="transparent"><title>${esc(withAnswers[k][0].batch.name)} · turn ${t + 1}: ${fmt(e.mean, 2)} (n = ${e.n})</title></circle>`;
    });
  });
  return `${svg}</svg>`;
}

function niceTicks(max, min = 0) {
  const span = max - min || 1;
  const step = [1, 2, 5, 10, 20, 50].find((s) => span / s <= 5) ?? Math.ceil(span / 5);
  const ticks = [];
  for (let v = Math.ceil(min / step) * step; v <= max + 1e-9; v += step) ticks.push(v);
  return ticks;
}

function truncate(text, n) {
  return text.length > n ? `${text.slice(0, n - 1)}…` : text;
}

