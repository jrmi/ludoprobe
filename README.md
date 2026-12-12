# playtester

A game-agnostic playtest bench. You give it a small **rules engine** for your game. It plays many games with scripted bots and a few with **LLM players**, then writes a report: design-target checks, charts, decision statistics, player debriefs and LLM design advice.

- **Bots** give volume: thousands of games in seconds, for balance statistics.
- **LLM players** give judgement: a few games played "like a human" who reads your real rules, with a reason for every move and a debrief at the end (what was boring, confusing, dominant).
- **A Monte-Carlo expert** (`mc`, `mc16`…) gives the skill ceiling: for each option it plays the game to the end several times with the default bots and keeps the best. If the game can reshuffle its hidden information (`resample: true`, see below), the expert cannot peek at the deck.
- **The engine enforces the rules.** Players only ever pick among the legal options it lists. The LLM answers with schema-constrained JSON (`choice` is an enum of option ids), so it cannot make an illegal move.

No dependencies: Node 20+ only.

## Quick start

```bash
node src/cli.js run --game examples/race.js                            # bots only
node src/cli.js run --game examples/race.js --batch solo:player=llm:3 --llm mock --advise   # whole pipeline, no API
```

Open the `report.html` printed at the end (in `playtest-out/<date>/` unless `--out` is given).

### With OpenAI

Put your key in `playtester/.env` (git-ignored):

```
OPENAI_API_KEY=sk-...
```

Then use `--llm openai` (`--model`, default `gpt-5.4-mini`, or `PLAYTESTER_MODEL` in `.env`; `--reasoning low|medium|high` for reasoning models). `--advisor-model` picks a different (stronger) model for the single advice call. Run bots and LLM batches in the same run with `--advise`, so the advisor sees both the volume statistics and the LLM debriefs. It calls the Responses API with Structured Outputs. Responses are cached in `.playtest-cache/` (keyed by the full request), so re-running the same seeds costs nothing. `--no-cache` disables the cache.

## Commands

```
playtester run --game <module> [--batch <spec>]... [--games 200] [--llm openai|mock] [--model ...]
               [--reasoning ...] [--concurrency 4] [--advise] [--option key=value]... [--seed-start 0] [--out dir]
playtester report <run dir>     # rebuild report.html from the saved results
playtester advise <run dir> --llm openai   # add LLM advice to a finished run
```

**Batch spec**: `<config>[:<role>=<player>,...][:<games>][:<name>]`. A player is one of the game's bot names, `random`, `mc` / `mc<rollouts>` (Monte-Carlo expert, 8 rollouts per option by default), or `llm`. Roles left out use the game's `defaultBots`. Without `--batch`, every config runs with the default bots.

```bash
--batch flic-auto:hero=greedy:500
--batch "flic-human:hero=llm,flic=greedy:5:LLM hero with bot cop"
```

`--option key=value` is passed to the game's `play()` (e.g. `--option citySeed=4821` to fix the map).

## The game contract

A game is an ES module whose default export looks like this (see `examples/race.js` for a complete one-page game):

```js
export default {
  id: 'my-game',
  title: 'My game v0.3',
  language: 'French',                       // optional: language for LLM free text

  /** The whole game as a generator. Yield a decision, receive the chosen option id; return the result. */
  *play({ seed, config, ...options }) {
    const choice = yield {
      role: 'hero',                         // who decides
      kind: 'card',                         // decision type (bots dispatch on it, stats group by it)
      turn: 3,
      question: 'Which card do you take?',
      view: 'Text description of what this role sees',   // what the LLM reads
      options: [{ id: 'a12', label: 'Take 💪5 (D) · …', data: { /* facts for bots */ } }],
    };
    // …
    return {
      outcome: 'win' | 'loss', reason: 'ruin',
      metrics: { win: 1, turns: 11, /* any numbers */ },
      series: { energy: [6, 7, 5 /* one value per turn */] },
      log: ['T1 …'],                        // shown in the report and sent to LLM debriefs
    };
  },

  rules(role, options) { return 'Full rules text for this role ("designer" for the advisor), including any rule variant in options'; },
  roleBriefs: { hero: 'You play the hero…' },                    // optional
  configs: { solo: { label: 'Solo', roles: ['hero'] } },          // player setups
  bots: { hero: { greedy: { card: (decision) => 'a12', plan: … } } },  // per role, per decision kind (or one function)
  defaultBots: { hero: 'greedy' },                                 // also the reference for "bot agreement"
  metrics: [{ key: 'win', label: 'Win', kind: 'rate' }, { key: 'turns', label: 'Turns' }],
  series: [{ key: 'energy', label: 'Energy' }],
  targets: [{ config: 'solo', metric: 'win', min: 0.4, max: 0.5, label: 'Win rate ~45%' },
            { metric: 'loss:ruin', min: 0.3, max: 0.5, label: 'Ruin causes ~40% of losses' }],
  interpretations: ['Unclear rules and how the engine settles them'],  // shown to the advisor and in the report
};
```

**Sweeps.** `playtester sweep --variants variants.json` plays the same panel (`--batch` specs, else `game.panel`) on every variant (`{ "name": { ...options passed to play() } }`) and ranks them by distance to the targets (`sweep.md`, `sweep.json`). Targets may name the players they apply to (`players: { hero: 'greedy' }`); a miss counts its gap divided by `tolerance` (default: the band width), times `weight`.

**Budget.** Every OpenAI call is priced (see `src/llm/budget.js`) and appended to `.playtest-spend.jsonl`; calls are refused before `PLAYTESTER_BUDGET_USD` (default 22). With an admin key in `OPENAI_USAGE_KEY` and `PLAYTESTER_BUDGET_SINCE=<date>`, each run first raises the ledger to the real spend from the costs API.

Guidelines for engines:

- **Pure and seeded.** The same seed and the same choices must give the same game: the runner and the LLM cache rely on it.
- **Enumerate whole moves.** An option should be a complete, legal move with its consequences in the label ("Neutralize #3: −2 energy, +5 reputation"). This keeps the LLM from doing rules arithmetic, and keeps options few.
- **Put facts in `data`.** Bots read structured data; LLMs read `view` and the labels.
- **Support `resample` for search players** (optional): with `resample: { after: n, seed }` in play() options, shuffle the information the players cannot know right before decision n (keep what is public), and set `resample: true` on the game definition.
- **Name decision kinds.** The report shows, per kind, how many options there were, how often the choice was forced, and how often non-bot players agreed with the reference bot (very high agreement means the decision is obvious).

## Report

`report.html` is self-contained: design targets with 95% intervals (not judged under 10 games), LLM advice, win rate and loss causes, per-turn averages, metric distributions, a decision table, LLM debriefs and reasoning, and one example log per batch. `results.jsonl` holds every game with its decisions; `summary.json` the aggregates.

## Layout

- `src/runner.js`: drives the generator, asks the players, records the decisions
- `src/players.js`: bot, random and LLM players (prompt, memo between decisions, debrief)
- `src/search.js`: Monte-Carlo expert
- `src/llm/`: OpenAI client (fetch, retries, cache), budget ledger and an offline mock
- `src/stats.js`: aggregation, Wilson intervals, target checks
- `src/advisor.js`: the LLM designer pass
- `src/report.js`: HTML and SVG charts
- `examples/race.js`: a minimal game; `test/`: `npm test`
