import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBudget, BudgetExceeded, costOf } from '../src/llm/budget.js';

test('the budget refuses a call that could cross the limit, counting calls in flight', () => {
  const budget = createBudget({ file: join(mkdtempSync(join(tmpdir(), 'budget-')), 'spend.jsonl'), limitUsd: 1 });
  budget.record({ usd: 0.7 });
  const release = budget.reserve(0.2);
  assert.throws(() => budget.reserve(0.2), BudgetExceeded);
  release();
  budget.reserve(0.2);
  assert.equal(budget.spent(), 0.7);
});

test('cached input tokens are priced at the cached rate', () => {
  assert.equal(costOf([1, 0.1, 10], { inputTokens: 1e6, cachedInputTokens: 5e5, outputTokens: 1e5 }), 0.5 + 0.05 + 1);
});
