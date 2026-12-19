#!/usr/bin/env node
/**
 * ludoprobe run    --game <path/to/game.js> [--batch spec]... [options]
 * ludoprobe report <run dir>                     rebuild report.html from saved results
 * ludoprobe advise <run dir> --llm openai        add (or redo) the LLM advice on saved results
 *
 * Batch spec: <config>[:<role>=<player>,...][:<games>][:<name>]
 *   player = a bot name of the game, "random" or "llm". Missing roles use the game's default bots.
 *   e.g. flic-auto:hero=greedy:500   flic-human:hero=llm,flic=llm:5:LLM Flic humain
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBatch } from './runner.js';
import { aggregateBatch, checkTargets, targetScore } from './stats.js';
import { renderReport } from './report.js';
import { advise } from './advisor.js';
import { openaiClient, openaiDecisionsClient } from './llm/openai.js';
import { mockClient, mockDecisionsClient } from './llm/mock.js';
import { createBudget, openaiSpendSince, BudgetExceeded } from './llm/budget.js';

const HELP = `Usage:
  ludoprobe run --game <game module> [--batch <spec>]... [--games 200] [--llm openai-decisions|openai|mock|mock-decisions]
                 [--model gpt-5.4-mini] [--decisions-model gpt-6-luna] [--no-text] [--no-ask] [--questionnaire]
                 [--reasoning low|medium|high] [--concurrency 4] [--advise] [--advisor-model <model>] [--option key=value]... [--out dir]
  ludoprobe sweep --game <game module> --variants <file.json> [--batch <spec>]... [--games 200] [--only a,b] [--show win,turns]
  ludoprobe report <run dir>
  ludoprobe advise <run dir> --llm openai|mock [--model ...]

Batch spec: <config>[:<role>=<player>,...][:<games>][:<name>]   (player: bot name, random or llm)

LLM modes: openai-decisions = OpenAI Decisions API (gpt-6-luna), much cheaper and faster, input tokens only, no reason per move
           (debriefs and advice still use --model through the Responses API; --no-text skips them);
           side questions (fun, difficulty, tension, obvious, winning + the game's own) ride with every move: per-turn curves
           in the report (--no-ask to drop them); --questionnaire adds a closed end-of-game questionnaire;
           openai = Responses API (--model), a written reason and memo for every move, more expensive.`;

function parseArgs(argv) {
  const args = { _: [], batch: [], option: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) args._.push(arg);
    else {
      const key = arg.slice(2);
      const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      if (Array.isArray(args[key])) args[key].push(value);
      else args[key] = value;
    }
  }
  return args;
}

async function loadGame(path) {
  const module = await import(pathToFileURL(resolve(path)).href);
  const game = module.default ?? module;
  for (const field of ['play', 'rules']) if (typeof game[field] !== 'function') throw new Error(`Game module ${path} must export "${field}" (see README)`);
  return game;
}

const BUDGET_FILE = new URL('../.playtest-spend.jsonl', import.meta.url).pathname;
let budget = null;

/**
 * The spending limit (USD) comes from LUDOPROBE_BUDGET_USD (default 22). The ledger lives in
 * ludoprobe/.playtest-spend.jsonl and is shared by every run. When the key can read the
 * organisation costs, the ledger is first raised to the real spend since LUDOPROBE_BUDGET_SINCE.
 */
async function getBudget() {
  if (budget) return budget;
  budget = createBudget({ file: BUDGET_FILE, limitUsd: Number(process.env.LUDOPROBE_BUDGET_USD ?? 22) });
  const since = process.env.LUDOPROBE_BUDGET_SINCE;
  if (since) {
    const real = await openaiSpendSince(new Date(since));
    if (real === null) process.stderr.write('  (the API key cannot read organisation costs: relying on the local ledger)\n');
    else if (real > budget.spent()) {
      budget.record({ note: 'sync with OpenAI costs API', usd: real - budget.spent() });
    }
  }
  process.stderr.write(`  Budget: ${budget.spent().toFixed(2)} $ spent of ${budget.limitUsd} $\n`);
  return budget;
}

async function makeLlm(args, model = args.model) {
  if (!args.llm) return null;
  if (args.llm === 'mock') return mockClient();
  if (args.llm === 'mock-decisions') return withQuestions(mockDecisionsClient(), args);
  if (args.llm === 'openai-decisions') {
    // Moves through the Decisions API; debriefs and advice (free text) through the Responses API unless --no-text.
    const textClient = args['no-text'] ? null : openaiClient({ model: model ?? process.env.LUDOPROBE_MODEL ?? 'gpt-5.4-mini', reasoningEffort: args.reasoning, cacheDir: args['no-cache'] ? null : resolve('.playtest-cache'), budget: await getBudget() });
    return withQuestions(openaiDecisionsClient({ model: args['decisions-model'] ?? process.env.LUDOPROBE_DECISIONS_MODEL ?? 'gpt-6-luna', cacheDir: args['no-cache'] ? null : resolve('.playtest-cache'), budget: await getBudget(), textClient }), args);
  }
  if (args.llm === 'openai') {
    return openaiClient({ model: model ?? process.env.LUDOPROBE_MODEL ?? 'gpt-5.4-mini', reasoningEffort: args.reasoning, cacheDir: args['no-cache'] ? null : resolve('.playtest-cache'), budget: await getBudget() });
  }
  throw new Error(`Unknown --llm ${args.llm} (openai, openai-decisions, mock or mock-decisions)`);
}

/** Decisions mode: side questions with every move (default, --no-ask to drop them), end questionnaire with --questionnaire. */
function withQuestions(client, args) {
  return Object.assign(client, { askMoves: !args['no-ask'], askDebrief: Boolean(args.questionnaire) });
}

function parseBatch(spec, game, defaultGames) {
  const [config, playersPart = '', gamesPart, ...nameParts] = spec.split(':');
  if (game.configs && !game.configs[config]) throw new Error(`Unknown config "${config}" (available: ${Object.keys(game.configs).join(', ')})`);
  const roles = game.configs?.[config]?.roles ?? Object.keys(game.defaultBots ?? {});
  const players = Object.fromEntries(roles.map((role) => [role, game.defaultBots?.[role] ?? 'random']));
  for (const pair of playersPart.split(',').filter(Boolean)) {
    const [role, player] = pair.split('=');
    players[role] = player;
  }
  const games = Number(gamesPart || defaultGames);
  const name = nameParts.join(':') || `${config} · ${roles.map((role) => `${role}=${players[role]}`).join(' ')}`;
  return { name, config, players, games };
}

async function run(args) {
  if (!args.game) throw new Error('--game is required');
  const game = await loadGame(args.game);
  const llm = await makeLlm(args);
  const defaultGames = Number(args.games ?? 200);
  let batches = args.batch.map((spec) => parseBatch(spec, game, defaultGames));
  if (!batches.length) batches = Object.keys(game.configs ?? { default: {} }).map((config) => parseBatch(config, game, defaultGames));
  const options = Object.fromEntries(args.option.map((pair) => pair.split('=')));
  const seedStart = Number(args['seed-start'] ?? 0);
  if (batches.some((b) => Object.values(b.players).includes('llm')) && !llm) throw new Error('A batch uses llm players: add --llm openai (or --llm mock)');

  const date = new Date().toISOString().replace(/\..*/, '').replace('T', ' ');
  const out = resolve(args.out ?? join('playtest-out', date.replace(/[: ]/g, '-')));
  await mkdir(out, { recursive: true });

  const results = [];
  for (const batch of batches) {
    batch.seedStart = seedStart;
    batch.options = options;
    const usesLlm = Object.values(batch.players).includes('llm');
    const started = Date.now();
    process.stderr.write(`▶ ${batch.name} (${batch.games} games)\n`);
    const games = await runBatch(game, batch, {
      llm,
      concurrency: usesLlm ? Number(args.concurrency ?? 4) : 1,
      onGame: (r, i) => usesLlm && process.stderr.write(`  game ${i + 1}/${batch.games}: ${r.outcome} (${r.reason})\n`),
    });
    for (const r of games) r.batchName = batch.name;
    results.push(...games);
    process.stderr.write(`  ${((Date.now() - started) / 1000).toFixed(1)} s\n`);
  }

  const runInfo = { game: resolve(args.game), date, command: `ludoprobe ${process.argv.slice(2).join(' ')}`, batches, llmName: llm?.name, llmUsage: llm?.usage };
  await writeFile(join(out, 'results.jsonl'), results.map((r) => JSON.stringify(r)).join('\n'));
  const advisor = args.advise && (args['advisor-model'] ? await makeLlm(args, args['advisor-model']) : llm);
  await finish({ game, runInfo, results, out, llm: advisor || null });
}

/**
 * Plays the same panel of batches on every rule variant and ranks the variants by distance to the targets.
 * Variants file: JSON object { name: options passed to play() }, e.g. { "base": {}, "hp34": { "variant": { "nemesisHp": 34 } } }.
 * The panel is --batch specs, else the game's `panel`.
 */
async function sweep(args) {
  if (!args.game || !args.variants) throw new Error('sweep needs --game and --variants <file.json>');
  const game = await loadGame(args.game);
  const variants = JSON.parse(await readFile(resolve(args.variants), 'utf8'));
  const llm = await makeLlm(args);
  const specs = args.batch.length ? args.batch : game.panel ?? Object.keys(game.configs ?? {});
  const defaultGames = Number(args.games ?? 200);
  const panel = specs.map((spec) => parseBatch(spec, game, defaultGames));
  const only = args.only ? new Set(String(args.only).split(',')) : null;
  const date = new Date().toISOString().replace(/\..*/, '').replace('T', ' ');
  const out = resolve(args.out ?? join('playtest-out', `sweep-${date.replace(/[: ]/g, '-')}`));
  await mkdir(out, { recursive: true });

  const rows = [];
  for (const [name, variantOptions] of Object.entries(variants)) {
    if (only && !only.has(name)) continue;
    const aggregates = [];
    for (const batch of panel) {
      const run = { ...batch, seedStart: Number(args['seed-start'] ?? 0), options: variantOptions };
      const usesLlm = Object.values(batch.players).includes('llm');
      const results = await runBatch(game, run, { llm, concurrency: usesLlm ? Number(args.concurrency ?? 4) : 1 });
      aggregates.push(aggregateBatch(game, run, results));
      if (usesLlm) {
        for (const r of results) r.batchName = batch.name;
        await writeFile(join(out, `${name}.llm.jsonl`), results.map((r) => JSON.stringify(r)).join('\n'), { flag: 'a' });
      }
    }
    const checks = checkTargets(game, aggregates);
    const score = targetScore(checks);
    rows.push({ name, options: variantOptions, score, aggregates, checks });
    process.stderr.write(`▶ ${name}: score ${score.toFixed(2)} · ${aggregates.map((a) => `${a.batch.name} ${Math.round(((a.outcomes.win ?? 0) / a.games) * 100)}%`).join(' · ')}\n`);
  }
  rows.sort((a, b) => a.score - b.score);

  const metricKeys = String(args.show ?? 'win,turns').split(',');
  const pct = (x) => `${Math.round(x * 100)}%`;
  const cell = (agg, key) => {
    const m = agg.metrics[key];
    if (!m?.n) return '–';
    const def = game.metrics?.find((x) => x.key === key);
    return def?.kind === 'rate' || def?.kind === 'ratio' ? pct(m.mean) : m.mean.toFixed(1);
  };
  const lines = [`# Sweep · ${game.title ?? game.id} · ${date}`, '', `Panel: ${panel.map((b) => `${b.name} (${b.games})`).join(', ')}`, '', 'Score = summed distance to the design targets (0 = all met; lower is better).', ''];
  lines.push(`| Variant | Score | ${panel.map((b) => metricKeys.map((k) => `${b.name} ${k}`).join(' | ')).join(' | ')} | Losses (first batch) |`);
  lines.push(`|---|---:|${panel.map(() => metricKeys.map(() => '---:').join('|')).join('|')}|---|`);
  for (const row of rows) {
    const losses = Object.entries(row.aggregates[0].lossReasons).map(([r, n]) => `${r} ${n}`).join(', ');
    lines.push(`| ${row.name} | ${row.score.toFixed(2)} | ${row.aggregates.map((a) => metricKeys.map((k) => cell(a, k)).join(' | ')).join(' | ')} | ${losses} |`);
  }
  lines.push('', '## Missed targets per variant', '');
  for (const row of rows) {
    const missed = row.checks.filter((c) => c.status === 'low' || c.status === 'high');
    lines.push(`- **${row.name}** \`${JSON.stringify(row.options)}\`: ${missed.length ? missed.map((c) => `${c.target.label} [${c.batch}] = ${typeof c.value === 'number' ? Math.round(c.value * 100) / 100 : c.value} (${c.status})`).join('; ') : 'none'}`);
  }
  await writeFile(join(out, 'sweep.md'), lines.join('\n'));
  await writeFile(join(out, 'sweep.json'), JSON.stringify(rows.map(({ aggregates, ...row }) => ({ ...row, batches: aggregates.map((a) => ({ name: a.batch.name, games: a.games, outcomes: a.outcomes, lossReasons: a.lossReasons, metrics: Object.fromEntries(Object.entries(a.metrics).map(([k, { values, ...m }]) => [k, m])) })) })), null, 1));
  process.stdout.write(`${lines.join('\n')}\n`);
  if (llm?.usage) process.stderr.write(`LLM: ${llm.usage.calls} calls, ${llm.usage.usd?.toFixed(2) ?? '?'} $\n`);
  process.stderr.write(`\nSweep: ${join(out, 'sweep.md')}\n`);
}

async function finish({ game, runInfo, results, out, llm, advice = null }) {
  const aggregates = runInfo.batches.map((batch) => aggregateBatch(game, batch, results.filter((r) => r.batchName === batch.name)));
  const checks = checkTargets(game, aggregates);
  if (llm) {
    process.stderr.write('▶ Analysis and advice (LLM)\n');
    const debriefs = results.flatMap((r) => Object.entries(r.debriefs ?? {}).map(([role, d]) => ({ batch: r.batchName, role, outcome: r.outcome, reason: r.reason, ...d })));
    advice = await advise({ llm, game, aggregates, checks, debriefs });
    runInfo.advisorName = llm.name;
    runInfo.advisorUsage = llm.usage;
  }
  if (advice) await writeFile(join(out, 'advice.json'), JSON.stringify(advice, null, 2));
  await writeFile(join(out, 'run.json'), JSON.stringify(runInfo, null, 2));
  await writeFile(join(out, 'summary.json'), JSON.stringify({ aggregates: aggregates.map(({ metrics, ...rest }) => ({ ...rest, metrics: Object.fromEntries(Object.entries(metrics).map(([k, { values, ...m }]) => [k, m])) })), checks }, null, 2));
  await writeFile(join(out, 'report.html'), renderReport({ game, run: runInfo, aggregates, checks, advice, results }));
  printSummary(game, aggregates, checks);
  process.stderr.write(`\nReport: ${join(out, 'report.html')}\n`);
}

async function loadRun(dir) {
  const runInfo = JSON.parse(await readFile(join(dir, 'run.json'), 'utf8'));
  const results = (await readFile(join(dir, 'results.jsonl'), 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  let advice = null;
  try {
    advice = JSON.parse(await readFile(join(dir, 'advice.json'), 'utf8'));
  } catch {}
  return { runInfo, results, advice, game: await loadGame(runInfo.game) };
}

function printSummary(game, aggregates, checks) {
  for (const agg of aggregates) {
    const win = (agg.outcomes.win ?? 0) / agg.games;
    const losses = Object.entries(agg.lossReasons).map(([r, n]) => `${r} ${n}`).join(', ') || 'none';
    process.stdout.write(`\n${agg.batch.name} — ${agg.games} games · wins ${Math.round(win * 100)}% · losses: ${losses}\n`);
    for (const c of checks.filter((x) => x.batch === agg.batch.name)) {
      const mark = { ok: '✓', low: '▼', high: '▲', 'n/a': '–' }[c.status];
      process.stdout.write(`  ${mark} ${c.target.label}: ${c.value === null ? '–' : Math.round(c.value * 100) / 100}${c.status === 'n/a' && c.value !== null ? ' (too few games to judge)' : ''}\n`);
    }
  }
}

// API keys live in ludoprobe/.env (git-ignored), e.g. OPENAI_API_KEY=sk-...
for (const file of [new URL('../.env', import.meta.url), resolve('.env')]) {
  try {
    process.loadEnvFile(file instanceof URL ? file.pathname : file);
  } catch {}
}

// Keep existing budget limits and model settings during the rename.
for (const key of ["BUDGET_USD", "BUDGET_SINCE", "MODEL", "DECISIONS_MODEL", "PRICE"]) {
  const legacy = process.env[`PLAYTESTER_${key}`];
  if (legacy !== undefined) process.env[`LUDOPROBE_${key}`] ??= legacy;
}

const args = parseArgs(process.argv.slice(2));
const [command, dir] = args._;
try {
  if (command === 'run') await run(args);
  else if (command === 'sweep') await sweep(args);
  else if (command === 'report') {
    const loaded = await loadRun(resolve(dir));
    await finish({ ...loaded, out: resolve(dir) });
  } else if (command === 'advise') {
    const loaded = await loadRun(resolve(dir));
    await finish({ ...loaded, advice: null, out: resolve(dir), llm: (await makeLlm(args, args['advisor-model'] ?? args.model)) ?? (() => { throw new Error('--llm is required'); })() });
  } else process.stdout.write(`${HELP}\n`);
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = 1;
}
