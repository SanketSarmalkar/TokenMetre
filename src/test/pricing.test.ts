import { test } from 'node:test';
import * as assert from 'node:assert/strict';

import { costOf, costOfBucket, fmtCost, resolveRate, selectWindow, validateTable } from '../pricing/engine';
import { BillingBucket, RateTable } from '../pricing/types';
import { RATES, calcCost } from '../pricing';

/**
 * Most tests price against this fixture rather than the shipped table, so a
 * legitimate price change doesn't break arithmetic tests. A separate block at
 * the bottom asserts the shipped table's own values.
 */
const TABLE: RateTable = {
  pricingAsOf: '2026-09-07',
  multipliers: { cacheWrite5m: 1.25, cacheWrite1h: 2.0, cacheRead: 0.1 },
  tierMultipliers: { standard: 1.0, batch: 0.5, priority: 1.0 },
  serverTools: { verified: true, webSearchPer1000Requests: 10, webFetchPer1000Requests: 0 },
  models: [
    {
      id: 'test-big',
      aliases: ['test-big-alias'],
      rates: [{ from: '2000-01-01', input: 10, output: 100 }],
      speedRates: { fast: { input: 20, output: 200 } },
    },
    {
      id: 'test-phased',
      rates: [
        { from: '2000-01-01', to: '2026-08-31', input: 2, output: 10 },
        { from: '2026-09-01', input: 3, output: 15 },
      ],
    },
  ],
  families: [{ match: 'opus', input: 5, output: 25 }],
  fallback: { input: 3, output: 15 },
};

function bucket(over: Partial<BillingBucket> = {}): BillingBucket {
  return {
    model: 'test-big',
    date: '2026-09-07',
    inputTokens: 0,
    outputTokens: 0,
    cacheCreation5mTokens: 0,
    cacheCreation1hTokens: 0,
    cacheReadTokens: 0,
    ...over,
  };
}

test('cache rates derive from the model input rate', () => {
  const r = resolveRate(TABLE, 'test-big', { date: '2026-09-07' });
  assert.equal(r.input, 10);
  assert.equal(r.cacheWrite5m, 12.5);
  assert.equal(r.cacheWrite1h, 20);
  assert.equal(r.cacheRead, 1);
  assert.equal(r.estimated, false);
  assert.equal(r.matchedBy, 'model');
});

test('1h cache writes cost more than 5m cache writes', () => {
  const fiveMin = costOfBucket(TABLE, bucket({ cacheCreation5mTokens: 1_000_000 })).total;
  const oneHour = costOfBucket(TABLE, bucket({ cacheCreation1hTokens: 1_000_000 })).total;
  assert.equal(fiveMin, 12.5);
  assert.equal(oneHour, 20);
  // The v1 bug: both TTLs were billed at the 5m rate.
  assert.notEqual(fiveMin, oneHour);
});

test('a bucket with no TTL detail is not silently free', () => {
  const c = costOfBucket(TABLE, bucket({ cacheCreation5mTokens: 500_000, cacheCreation1hTokens: 500_000 }));
  assert.equal(c.cacheWrite5m, 6.25);
  assert.equal(c.cacheWrite1h, 10);
  assert.equal(c.total, 16.25);
});

test('date-ranged rates pick the window covering the usage date', () => {
  assert.equal(resolveRate(TABLE, 'test-phased', { date: '2026-08-31' }).input, 2);
  assert.equal(resolveRate(TABLE, 'test-phased', { date: '2026-09-01' }).input, 3);
  assert.equal(resolveRate(TABLE, 'test-phased', { date: '2026-12-25' }).output, 15);
});

test('a full timestamp is accepted wherever a date is', () => {
  const r = resolveRate(TABLE, 'test-phased', { date: '2026-08-31T23:59:59.000Z' });
  assert.equal(r.input, 2);
});

test('selectWindow prefers the latest applicable window', () => {
  const windows = [
    { from: '2000-01-01', input: 1, output: 1 },
    { from: '2026-01-01', input: 2, output: 2 },
  ];
  assert.equal(selectWindow(windows, '2025-12-31')?.input, 1);
  assert.equal(selectWindow(windows, '2026-06-01')?.input, 2);
  assert.equal(selectWindow(windows, '1999-01-01'), undefined);
});

test('speed=fast uses the premium rate', () => {
  const standard = costOfBucket(TABLE, bucket({ outputTokens: 1_000_000, speed: 'standard' })).total;
  const fast = costOfBucket(TABLE, bucket({ outputTokens: 1_000_000, speed: 'fast' })).total;
  assert.equal(standard, 100);
  assert.equal(fast, 200);
});

test('fast-mode cache rates derive from the fast input rate', () => {
  const r = resolveRate(TABLE, 'test-big', { speed: 'fast' });
  assert.equal(r.cacheRead, 2);
});

test('an unknown speed falls back to the base rate', () => {
  assert.equal(resolveRate(TABLE, 'test-big', { speed: 'turbo' }).input, 10);
});

test('batch tier halves the rate', () => {
  const c = costOfBucket(TABLE, bucket({ outputTokens: 1_000_000, serviceTier: 'batch' }));
  assert.equal(c.total, 50);
});

test('an unknown service tier does not zero the cost', () => {
  const c = costOfBucket(TABLE, bucket({ outputTokens: 1_000_000, serviceTier: 'mystery' }));
  assert.equal(c.total, 100);
});

test('aliases resolve to the canonical model', () => {
  const r = resolveRate(TABLE, 'test-big-alias');
  assert.equal(r.input, 10);
  assert.equal(r.matchedBy, 'alias');
  assert.equal(r.estimated, false);
});

test('an unlisted model falls back to its family and is flagged estimated', () => {
  const r = resolveRate(TABLE, 'claude-opus-99');
  assert.equal(r.input, 5);
  assert.equal(r.output, 25);
  assert.equal(r.matchedBy, 'family');
  assert.equal(r.estimated, true);
});

test('a model matching nothing falls back to the default and is flagged', () => {
  const r = resolveRate(TABLE, 'some-other-vendor-model');
  assert.equal(r.input, 3);
  assert.equal(r.matchedBy, 'default');
  assert.equal(r.estimated, true);
});

test('costOf itemises and sums every component', () => {
  const c = costOf(TABLE, [bucket({
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheCreation5mTokens: 1_000_000,
    cacheCreation1hTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    webSearchRequests: 100,
  })]);
  assert.equal(c.input, 10);
  assert.equal(c.output, 100);
  assert.equal(c.cacheWrite5m, 12.5);
  assert.equal(c.cacheWrite1h, 20);
  assert.equal(c.cacheRead, 1);
  assert.equal(c.serverTools, 1);
  assert.equal(c.total, 144.5);
});

test('costOf reports every unpriced model exactly once', () => {
  const c = costOf(TABLE, [
    bucket({ model: 'mystery-a', outputTokens: 1 }),
    bucket({ model: 'mystery-a', outputTokens: 1 }),
    bucket({ model: 'mystery-b', outputTokens: 1 }),
    bucket({ model: 'test-big', outputTokens: 1 }),
  ]);
  assert.equal(c.estimated, true);
  assert.deepEqual(c.unpricedModels, ['mystery-a', 'mystery-b']);
});

test('an all-known bucket set is not flagged estimated', () => {
  const c = costOf(TABLE, [bucket({ outputTokens: 1 })]);
  assert.equal(c.estimated, false);
  assert.deepEqual(c.unpricedModels, []);
});

test('costOf of nothing is zero, not NaN', () => {
  const c = costOf(TABLE, []);
  assert.equal(c.total, 0);
  assert.equal(c.estimated, false);
});

test('validateTable accepts the fixture table', () => {
  assert.deepEqual(validateTable(TABLE), []);
});

test('validateTable rejects overlapping windows', () => {
  const bad: RateTable = {
    ...TABLE,
    models: [{
      id: 'overlap',
      rates: [
        { from: '2026-01-01', to: '2026-12-31', input: 1, output: 1 },
        { from: '2026-06-01', input: 2, output: 2 },
      ],
    }],
  };
  const problems = validateTable(bad);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /overlapping windows/);
});

test('validateTable rejects malformed dates and duplicate ids', () => {
  const bad: RateTable = {
    ...TABLE,
    models: [
      { id: 'dup', rates: [{ from: '01-01-2026', input: 1, output: 1 }] },
      { id: 'dup', rates: [{ from: '2026-01-01', input: 1, output: 1 }] },
    ],
  };
  const problems = validateTable(bad);
  assert.ok(problems.some(p => /not a YYYY-MM-DD date/.test(p)));
  assert.ok(problems.some(p => /duplicate model id/.test(p)));
});

test('fmtCost scales precision to magnitude', () => {
  assert.equal(fmtCost(0), '$0.00');
  assert.equal(fmtCost(0.000004), '$0.00000');
  assert.equal(fmtCost(0.0042), '$0.0042');
  assert.equal(fmtCost(0.42), '$0.420');
  assert.equal(fmtCost(42.5), '$42.50');
});

// --- The shipped rate table -------------------------------------------------

test('shipped rates.json is structurally valid', () => {
  assert.deepEqual(validateTable(RATES), []);
});

test('shipped table prices current models correctly', () => {
  const cases: Array<[string, number, number]> = [
    ['claude-opus-5', 5, 25],
    ['claude-opus-4-8', 5, 25],
    ['claude-opus-4-7', 5, 25],
    ['claude-sonnet-4-6', 3, 15],
    ['claude-haiku-4-5', 1, 5],
    ['claude-fable-5', 10, 50],
  ];
  for (const [model, input, output] of cases) {
    const r = resolveRate(RATES, model, { date: '2026-09-07' });
    assert.equal(r.input, input, `${model} input`);
    assert.equal(r.output, output, `${model} output`);
    assert.equal(r.estimated, false, `${model} should be explicitly priced`);
  }
});

test('shipped table applies the Sonnet 5 introductory window', () => {
  assert.equal(resolveRate(RATES, 'claude-sonnet-5', { date: '2026-08-15' }).input, 2);
  assert.equal(resolveRate(RATES, 'claude-sonnet-5', { date: '2026-09-01' }).input, 3);
});

test('shipped table prices Opus fast mode above standard', () => {
  const std = resolveRate(RATES, 'claude-opus-5', { speed: 'standard' });
  const fast = resolveRate(RATES, 'claude-opus-5', { speed: 'fast' });
  assert.equal(std.output, 25);
  assert.equal(fast.output, 50);
});

test('regression: Opus 5 is not priced at the retired $15/$75 rate', () => {
  const r = resolveRate(RATES, 'claude-opus-5');
  assert.notEqual(r.input, 15);
  assert.notEqual(r.output, 75);
});

test('regression: a 1h-cache-heavy session is not under-billed', () => {
  // Shape taken from a real session: cache writes dominate, and all of them
  // carry the 1h TTL. Billing them at the 5m rate under-reports by 37.5%.
  const b: BillingBucket = {
    model: 'claude-opus-5',
    date: '2026-09-07',
    inputTokens: 0,
    outputTokens: 0,
    cacheCreation5mTokens: 0,
    cacheCreation1hTokens: 1_000_000,
    cacheReadTokens: 0,
  };
  assert.equal(calcCost([b]), 10);
  assert.equal(calcCost([{ ...b, cacheCreation1hTokens: 0, cacheCreation5mTokens: 1_000_000 }]), 6.25);
});

test('calcCost binds the shipped table', () => {
  const total = calcCost([{
    model: 'claude-opus-5',
    date: '2026-09-07',
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheCreation5mTokens: 0,
    cacheCreation1hTokens: 0,
    cacheReadTokens: 0,
  }]);
  assert.equal(total, 30);
});
