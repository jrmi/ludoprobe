#!/usr/bin/env node
/**
 * playtester run    --game <path/to/game.js> [--batch spec]... [options]
 * playtester report <run dir>                     rebuild report.html from saved results
 * playtester advise <run dir> --llm openai        add (or redo) the LLM advice on saved results
 *
 * Batch spec: <config>[:<role>=<player>,...][:<games>][:<name>]
 *   player = a bot name of the game, "random" or "llm". Missing roles use the game's default bots.
 *   e.g. flic-auto:hero=greedy:500   flic-human:hero=llm,flic=llm:5:LLM Flic humain
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBatch } from './runner.js';
import { aggregateBatch, checkTargets } from './stats.js';
import { renderReport } from './report.js';
import { advise } from './advisor.js';
import { openaiClient } from './llm/openai.js';
import { mockClient } from './llm/mock.js';

const HELP = `Usage:
  playtester run --game <game module> [--batch <spec>]... [--games 200] [--llm openai|mock] [--model gpt-5.4-mini]
                 [--reasoning low|medium|high] [--concurrency 4] [--advise] [--advisor-model <model>] [--option key=value]... [--out dir]
  playtester report <run dir>
  playtester advise <run dir> --llm openai|mock [--model ...]

Batch spec: <config>[:<role>=<player>,...][:<games>][:<name>]   (player: bot name, random or llm)`;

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

function makeLlm(args, model = args.model) {
  if (!args.llm) return null;
  if (args.llm === 'mock') return mockClient();
  if (args.llm === 'openai') {
    return openaiClient({ model: model ?? process.env.PLAYTESTER_MODEL ?? 'gpt-5.4-mini', reasoningEffort: args.reasoning, cacheDir: args['no-cache'] ? null : resolve('.playtest-cache') });
  }
  throw new Error(`Unknown --llm ${args.llm} (openai or mock)`);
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
  const llm = makeLlm(args);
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

  const runInfo = { game: resolve(args.game), date, command: `playtester ${process.argv.slice(2).join(' ')}`, batches, llmName: llm?.name, llmUsage: llm?.usage };
  await writeFile(join(out, 'results.jsonl'), results.map((r) => JSON.stringify(r)).join('\n'));
  const advisor = args.advise && (args['advisor-model'] ? makeLlm(args, args['advisor-model']) : llm);
  await finish({ game, runInfo, results, out, llm: advisor || null });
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

// API keys live in playtester/.env (git-ignored), e.g. OPENAI_API_KEY=sk-...
for (const file of [new URL('../.env', import.meta.url), resolve('.env')]) {
  try {
    process.loadEnvFile(file instanceof URL ? file.pathname : file);
  } catch {}
}

const args = parseArgs(process.argv.slice(2));
const [command, dir] = args._;
try {
  if (command === 'run') await run(args);
  else if (command === 'report') {
    const loaded = await loadRun(resolve(dir));
    await finish({ ...loaded, out: resolve(dir) });
  } else if (command === 'advise') {
    const loaded = await loadRun(resolve(dir));
    await finish({ ...loaded, advice: null, out: resolve(dir), llm: makeLlm(args, args['advisor-model'] ?? args.model) ?? (() => { throw new Error('--llm is required'); })() });
  } else process.stdout.write(`${HELP}\n`);
} catch (error) {
  process.stderr.write(`Error: ${error.message}\n`);
  process.exitCode = 1;
}
