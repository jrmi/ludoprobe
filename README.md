# playtester

A game-agnostic playtest bench. You give it a small **rules engine** for your game. It plays many games with scripted bots and a few with **LLM players**, then writes a report: design-target checks, charts, decision statistics, player debriefs and LLM design advice.

- **Bots** give volume: thousands of games in seconds, for balance statistics.
- **LLM players** give judgement: games played "like a human" who reads your real rules, with a debrief at the end (what was boring, confusing, dominant). Two modes:
  - **`--llm openai-decisions` (recommended for volume): OpenAI Decisions API.** Much cheaper and faster: input tokens only, no output text is generated, so you can afford tens or hundreds of LLM games. No reason per move.
  - **`--llm openai`: Responses API.** A written reason and a memo for every move, at a higher cost and latency. Use it for a few games you want to read move by move.
- **A Monte-Carlo expert** (`mc`, `mc16`…) gives the skill ceiling: for each option it plays the game to the end several times with the default bots and keeps the best. If the game can reshuffle its hidden information (`resample: true`, see below), the expert cannot peek at the deck.
- **The engine enforces the rules.** Players only ever pick among the legal options it lists. The LLM answers with schema-constrained JSON (`choice` is an enum of option ids), so it cannot make an illegal move.

No dependencies: Node 20+ only.

## Quick start

```bash
node src/cli.js run --game examples/race.js                            # bots only
node src/cli.js run --game examples/race.js --batch solo:player=llm:3 --llm mock --advise   # whole pipeline, no API
node src/cli.js run --game examples/race.js --batch solo:player=llm:3 --llm mock-decisions   # same, Decisions mode, no API
```

Open the `report.html` printed at the end (in `playtest-out/<date>/` unless `--out` is given).

### With OpenAI

Put your key in `playtester/.env` (git-ignored):

```
OPENAI_API_KEY=sk-...
```

Then pick one of the two LLM modes:

| | `--llm openai-decisions` (cheaper, faster) | `--llm openai` |
|---|---|---|
| API | [Decisions API](https://developers.openai.com/api/docs/guides/decisions) `POST /v1/decisions` (GA since 2026-10-22) | Responses API with Structured Outputs |
| Model | `gpt-6-luna` (the only one supported; `--decisions-model` or `PLAYTESTER_DECISIONS_MODEL`) | `--model`, default `gpt-5.4-mini` (or `PLAYTESTER_MODEL`) |
| Price per move | input only: 0.10 $ / 1M tokens, 0.01 $ / 1M cached; **no output tokens billed** | input + output tokens (0.75 $ / 4.5 $ per 1M for gpt-5.4-mini), reasoning included |
| Speed | fast: no text generated | slower: a reason and a memo are written for every move |
| Reason per move | none (the report shows the API's confidence) | yes, plus a memo carried to the next decision |
| Debrief and advice | written by the Responses API model (`--model`), one call per player per game; `--no-text` to skip them | same |

**Default to `openai-decisions`** for anything above a handful of games: the moves cost a small fraction of the Responses mode (on a two-player board game, about 25 moves per game cost well under a cent), and only the end-of-game debriefs use a text model. Switch to `--llm openai` when you want to read why each move was made.

### Questions asked with every move (Decisions mode)

The Decisions API answers up to 400 questions per request and bills input tokens only, so the LLM player is asked a few **side questions in the same request as each move**, at almost no extra cost:

| name | type | question |
|---|---|---|
| `fun` | score 1–5 | How much are you enjoying the game at this moment? |
| `difficulty` | score 1–5 | How hard is this decision for you? |
| `tension` | score 1–5 | How tense is the game for you right now? |
| `obvious` | yes/no | Is the best option here obvious, with no real dilemma? |
| `winning` | yes/no | Are you currently winning? |

The report shows them as **curves by turn** (fun, difficulty, tension… as the game unfolds, one line per batch) and as means per decision kind. Yes/no answers are the API's probability of "yes"; scores are the probability-weighted level (1 = lowest).

A game adds its own questions in its module; `kinds` / `roles` restrict a question to some decisions, and `defaults: false` drops the built-in ones:

```js
questions: {
  moves: [
    { type: 'predicate', name: 'threatened', text: 'Is your base in danger of falling soon?' },
    { type: 'score', name: 'risk', text: 'How risky is this move?', levels: ['none', 'low', 'high'], kinds: ['attack'] },
    { type: 'choice', name: 'plan', text: 'Your current plan?', choices: ['expand', 'defend', 'attack'] },
  ],
  debrief: [/* same format, for the end-of-game questionnaire */],
},
```

`--no-ask` turns the side questions off. `--questionnaire` adds a closed **end-of-game questionnaire** (fun, tension, dominant strategy, interesting decisions, confusing rules, too long, decided early, replay + the game's `debrief` questions), also through the Decisions API, aggregated over the batch in the report. Both feed the advisor (`--advise`).

In Decisions mode, the rules and role brief are sent as a developer message with an explicit prompt-cache breakpoint (cached when they reach 1,024 tokens); each option becomes a `choice` whose value is the option id and whose description is its label (at most 255 options per decision).

`--reasoning low|medium|high` applies to Responses models. `--advisor-model` picks a different (stronger) model for the single advice call. Run bots and LLM batches in the same run with `--advise`, so the advisor sees both the volume statistics and the LLM debriefs. Responses are cached in `.playtest-cache/` (keyed by the full request), so re-running the same seeds costs nothing. `--no-cache` disables the cache.

## Commands

```
playtester run --game <module> [--batch <spec>]... [--games 200] [--llm openai-decisions|openai|mock|mock-decisions] [--model ...] [--no-text]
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
- `src/llm/`: OpenAI clients (Decisions API and Responses API; fetch, retries, cache), budget ledger and offline mocks
- `src/stats.js`: aggregation, Wilson intervals, target checks
- `src/advisor.js`: the LLM designer pass
- `src/report.js`: HTML and SVG charts
- `examples/race.js`: a minimal game; `test/`: `npm test`
