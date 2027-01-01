import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  PricedCall, attributeAgents, budgetAlerts, buildDashboard, cacheStats, currentWindow, priceCalls, spend, startOfDay,
} from '../analytics';
import { csvEsc } from '../format';
import { RATES, calcCost } from '../pricing';
import { resolveRate } from '../pricing/engine';
import { AgentUsage, IndexedSession, SessionIndex, sessionCost } from '../sessionIndex';
import { parseSession } from '../sessionParser';
import { Call, toBuckets } from '../usage';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = new Date(2026, 8, 16, 15, 0).getTime(); // a Wednesday, mid-month
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≈ ${b}`);

function call(ts: number, over: Partial<Call> = {}): Call {
  return {
    id: `m${Math.random()}`, ts, model: 'claude-opus-5-6', speed: 'standard', tier: 'standard', geo: 'global',
    branch: 'main', input: 0, output: 0, write5m: 0, write1h: 0, read: 0, thinking: 0, webSearch: 0, webFetch: 0,
    tools: [], ...over,
  };
}

function session(calls: Call[], over: Partial<IndexedSession> = {}): IndexedSession {
  return {
    file: '/p/s.jsonl', sessionId: 's', projectDir: '/p', projectPath: '/home/dev/proj', gitBranch: 'main',
    title: 'A session', firstTimestamp: '', lastTimestamp: '', turns: 1, calls, agents: [], days: {},
    inherited: new Set(), ...over,
  };
}

function agent(calls: Call[], over: Partial<AgentUsage> = {}): AgentUsage {
  return { agentType: 'Explore', description: 'look', toolUseId: '', file: '/a', spawned: [], calls, ...over };
}

/** Output tokens costing exactly `dollars` on Opus 5.6 ($20 per million). */
const costing = (ts: number, dollars: number, over: Partial<Call> = {}) => call(ts, { output: dollars * 50_000, ...over });
const priced = (...calls: Call[]): PricedCall[] => priceCalls([session(calls)]);

// --- rates ------------------------------------------------------------------

test('cache reads use the multiplier of the model, not one for all', () => {
  const read = (m: string) => resolveRate(RATES, m).cacheRead;
  near(read('claude-opus-5'), 0.5);
  near(read('claude-opus-5-6'), 0.2);
  near(read('claude-fable-5-2'), 0.2);
  near(read('claude-fable-5-1'), 0.25);
});

test('pricing reproduces a total Claude Code recorded itself', () => {
  // Token counts and cost copied from a `cost-state` record.
  near(calcCost([{
    model: 'claude-opus-5-6', inputTokens: 4946, outputTokens: 61908,
    cacheReadTokens: 5056701, cacheCreation5mTokens: 0, cacheCreation1hTokens: 165027,
  }]), 3.5895002);
});

test('dated and bracketed ids are the listed model, not an estimate', () => {
  for (const id of ['claude-haiku-4-5-20251001', 'claude-opus-4-6[1m]']) {
    assert.equal(resolveRate(RATES, id).estimated, false, id);
  }
});

test('long prompts cost more on Haiku 5.5 and nothing extra on Opus', () => {
  const at = (m: string, longPrompt: boolean) => resolveRate(RATES, m, { longPrompt }).input;
  assert.equal(at('claude-haiku-5-5', false), 0.1);
  assert.equal(at('claude-haiku-5-5', true), 0.5);
  assert.equal(at('claude-opus-5-6', true), 4);
});

test('the long-prompt tier is decided per request, not on a total', () => {
  const buckets = toBuckets([1, 2, 3].map(i => call(NOW + i, { read: 60_000 })));
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].cacheReadTokens, 180_000);
  assert.equal(buckets[0].longPrompt, false);
});

test('US-only inference carries its premium', () => {
  near(resolveRate(RATES, 'claude-opus-5-6', { geo: 'us' }).input, 4.4);
});

// --- spend, windows, budgets --------------------------------------------------

test('spend separates today, the last week and the month', () => {
  const s = spend(priced(
    costing(new Date(2026, 7, 31, 12).getTime(), 100), // last month
    costing(new Date(2026, 8, 2, 12).getTime(), 10),
    costing(new Date(2026, 8, 14, 12).getTime(), 7),
    costing(NOW - HOUR, 1),
  ), NOW);
  near(s.today, 1);
  near(s.week, 8);
  near(s.month, 18);
  near(s.monthForecast, 18 + 7 / 7 * 14); // 14 days left in September
});

test('a five-hour window opens with the first call after the last one closed', () => {
  const w = currentWindow(priced(
    costing(NOW - 7 * HOUR, 5), costing(NOW - 3 * HOUR, 5), // 7h ago opens; 3h ago is inside it
    costing(NOW - 1 * HOUR, 2), costing(NOW - 10 * MIN, 1),
  ), NOW)!;
  // The first window ran from -7h to -2h, so the current one starts at -1h.
  assert.equal(w.start, NOW - HOUR);
  near(w.cost, 3);
  near(w.burnRate, 2);
  near(w.projected, 3 + 2 * 4);
});

test('no window is open after five idle hours', () => {
  assert.equal(currentWindow(priced(costing(NOW - 6 * HOUR, 5)), NOW), undefined);
  assert.equal(currentWindow([], NOW), undefined);
});

test('each budget threshold is announced once', () => {
  const s = { today: 8.5, week: 0, month: 120, monthForecast: 0 };
  const budget = { daily: 10, monthly: 100 };
  assert.deepEqual(budgetAlerts(s, budget, NOW, {}).map(a => [a.key, a.level]), [['2026-09-16', 80], ['2026-09', 100]]);
  assert.deepEqual(budgetAlerts(s, budget, NOW, { '2026-09-16': 80, '2026-09': 100 }), []);
  assert.equal(budgetAlerts({ ...s, today: 11 }, budget, NOW, { '2026-09-16': 80, '2026-09': 100 })[0].level, 100);
  assert.deepEqual(budgetAlerts(s, { daily: 0, monthly: 0 }, NOW, {}), []);
});

// --- cache --------------------------------------------------------------------

test('rebuilding an expired cache is priced at the write premium over a read', () => {
  const c = cacheStats(priced(
    call(NOW, { write5m: 100_000 }),
    call(NOW + MIN, { read: 100_000, write5m: 30_000 }), // ordinary growth
    call(NOW + 30 * MIN, { write5m: 135_000 }),          // expired: 130K written again
  ));
  assert.equal(c.idleRebuilds, 1);
  near(c.idleRebuildCost, 130_000 * (5 - 0.2) / 1e6);
  assert.equal(c.switchRebuilds, 0);
});

test('a rebuild after a model switch is not blamed on idle time', () => {
  const c = cacheStats(priced(
    call(NOW, { write5m: 100_000 }), call(NOW + MIN, { model: 'claude-fable-5-2', write5m: 100_000 })));
  assert.equal(c.switchRebuilds, 1);
  assert.equal(c.idleRebuilds, 0);
});

test('a subagent starting cold is a new conversation, not a rebuild', () => {
  const s = session([call(NOW, { write5m: 100_000 })], { agents: [agent([call(NOW + HOUR, { write5m: 100_000 })])] });
  const c = cacheStats(priceCalls([s]));
  assert.equal(c.idleRebuilds + c.switchRebuilds, 0);
});

// --- dashboard ----------------------------------------------------------------

test('every breakdown adds up to the headline', () => {
  const s = session([costing(NOW - HOUR, 3, { tools: ['Bash', 'Bash'] }), costing(NOW - 26 * HOUR, 2, { model: 'claude-fable-5-2' })],
    { agents: [agent([costing(NOW - HOUR, 4)])] });
  const d = buildDashboard(priceCalls([s]), { days: 7, now: NOW });
  const sum = (rows: Array<{ cost: number }>) => rows.reduce((t, r) => t + r.cost, 0);
  near(sum(d.models), d.cost);
  near(sum(d.projects), d.cost);
  near(sum(d.branches), d.cost);
  near(d.heatmap.flat().reduce((a, b) => a + b, 0), d.cost);
  near(d.columns.flatMap(c => Object.values(c.byModel)).reduce((a, b) => a + b, 0), d.cost);
  near(d.agentCost, 4);
  assert.equal(d.columns.length, 7, 'quiet days keep their column');
  assert.deepEqual(d.tools, [{ name: 'Bash', count: 2 }]);
});

test('long ranges group by month', () => {
  const d = buildDashboard(priced(costing(new Date(2026, 1, 3).getTime(), 1), costing(NOW, 1)), { days: 0, now: NOW });
  assert.equal(d.columnUnit, 'month');
  assert.deepEqual(d.columns.map(c => c.key), ['2026-02', '2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09']);
});

test('an empty index still builds a dashboard', () => {
  const d = buildDashboard([], { days: 0, now: NOW });
  assert.equal(d.cost, 0);
  assert.deepEqual(d.insights, []);
});

test('startOfDay steps by calendar day', () => {
  assert.equal(new Date(startOfDay(NOW, 30)).getHours(), 0);
});

test('CSV text cannot become a spreadsheet formula', () => {
  assert.equal(csvEsc('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvEsc('plain, text'), '"plain, text"');
});

// --- subagents ------------------------------------------------------------------

test('a nested subagent belongs to the question that started the chain', () => {
  const turns = [{ agentToolUseIds: [] }, { agentToolUseIds: ['t1'] }];
  const agents = [
    agent([], { toolUseId: 't2' }),                    // launched by the next one
    agent([], { toolUseId: 't1', spawned: ['t2'] }),
    agent([], { toolUseId: 'gone' }),
  ];
  assert.deepEqual(attributeAgents(turns, agents), [1, 1, -1]);
});

const TS = '2026-09-07T10:00:00.000Z';
const user = (uuid: string) => ({ type: 'user', uuid, parentUuid: null, timestamp: TS, cwd: '/home/dev/proj', message: { content: 'hi' } });
const reply = (id: string, parentUuid: string, content: unknown[] = [], ts = TS) => ({
  type: 'assistant', uuid: `a-${id}`, parentUuid, timestamp: ts,
  message: { id, model: 'claude-opus-5-6', content, usage: { input_tokens: 0, output_tokens: 50_000 } }, // $1
});

async function withProject(fn: (dir: string, write: (rel: string, entries: unknown[]) => string, index: SessionIndex) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenmetre-an-'));
  const dir = path.join(root, 'projects', '-home-dev-proj');
  const write = (rel: string, entries: unknown[]) => {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    return file;
  };
  try {
    await fn(dir, write, new SessionIndex(path.join(root, 'index.json')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('regression: subagent logs count towards their session', () => withProject(async (dir, write, index) => {
  write('s1.jsonl', [user('u1'), reply('m1', 'u1', [{ type: 'tool_use', id: 't1', name: 'Agent', input: {} }])]);
  const log = write('s1/subagents/agent-x.jsonl', [user('x1'), reply('m2', 'x1')]);
  fs.writeFileSync(log.replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'look', toolUseId: 't1' }));

  await index.refresh(path.dirname(dir));
  const [s, ...rest] = index.entries();
  assert.equal(rest.length, 0, 'a subagent is not a session of its own');
  near(sessionCost(s), 2);
  assert.equal(s.turns, 1, 'its prompt is not one of your questions');
  assert.equal(s.agents[0].agentType, 'Explore');
  const report = await parseSession(s.file);
  assert.deepEqual(attributeAgents(report.turns, s.agents), [0]);
}));

test('regression: history copied into a resumed session is billed once', () => withProject(async (dir, write, index) => {
  const later = '2026-09-08T10:00:00.000Z';
  write('old.jsonl', [user('u1'), reply('m1', 'u1')]);
  const resumed = write('new.jsonl', [user('u1'), reply('m1', 'u1'), reply('m2', 'u1', [], later)]);

  await index.refresh(path.dirname(dir));
  near(index.entries().reduce((t, s) => t + sessionCost(s), 0), 2);
  const s = index.session(dir, 'new')!;
  near(sessionCost(s), 1);
  const report = await parseSession(resumed, { exclude: s.inherited });
  near(calcCost(report.modelSummary), 1);
  assert.equal(report.inheritedCalls, 1);
}));

test('deleting the original hands its usage to the copy', () => withProject(async (dir, write, index) => {
  const old = write('old.jsonl', [user('u1'), reply('m1', 'u1')]);
  write('new.jsonl', [user('u1'), reply('m1', 'u1'), reply('m2', 'u1', [], '2026-09-08T10:00:00.000Z')]);
  await index.refresh(path.dirname(dir));
  fs.rmSync(old);
  await index.refresh(path.dirname(dir));
  near(sessionCost(index.entries()[0]), 2);
}));

test('refreshing one session leaves the others indexed', () => withProject(async (dir, write, index) => {
  write('a.jsonl', [user('u1'), reply('m1', 'u1')]);
  write('b.jsonl', [user('u2'), reply('m2', 'u2')]);
  await index.refresh(path.dirname(dir));
  await index.refreshSession(dir, 'a');
  assert.equal(index.entries().length, 2);
}));

test('overlapping refreshes do not count anything twice', () => withProject(async (dir, write, index) => {
  write('a.jsonl', [user('u1'), reply('m1', 'u1')]);
  await Promise.all([index.refresh(path.dirname(dir)), index.refreshSession(dir, 'a'), index.refresh(path.dirname(dir))]);
  near(sessionCost(index.entries()[0]), 1);
}));

test('the stored index reads back identically', () => withProject(async (dir, write, index) => {
  write('a.jsonl', [user('u1'), reply('m1', 'u1', [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }])]);
  await index.refresh(path.dirname(dir));
  const again = new SessionIndex(path.join(path.dirname(path.dirname(dir)), 'index.json'));
  await again.load();
  assert.deepEqual(again.entries(), index.entries());
}));

test('regression: a long tool chain still reaches its question', () => withProject(async (_dir, write) => {
  const chain = Array.from({ length: 5_000 }, (_, i) => reply(`m${i}`, i ? `a-m${i - 1}` : 'u1'));
  const report = await parseSession(write('long.jsonl', [user('u1'), ...chain]));
  assert.equal(report.unattributed, null);
  assert.equal(report.turns[0].apiCalls, 5_000);
}));

test('messages Claude Code writes itself are not billed or listed as a model', () => withProject(async (dir, write, index) => {
  const fake = reply('m9', 'u1');
  fake.message.model = '<synthetic>';
  const report = await parseSession(write('a.jsonl', [user('u1'), reply('m1', 'u1'), fake]));
  assert.deepEqual(report.modelSummary.map(m => m.model), ['claude-opus-5-6']);
  await index.refresh(path.dirname(dir));
  assert.equal(index.entries()[0].calls.length, 1);
}));

test('a finished background task is not a question you asked', () => withProject(async (dir, write, index) => {
  const note = { ...user('n1'), parentUuid: 'a-m1', message: { content: '<task-notification> <status>completed</status>' } };
  const report = await parseSession(write('a.jsonl', [user('u1'), reply('m1', 'u1'), note, reply('m2', 'n1')]));
  assert.equal(report.turns.length, 1);
  assert.equal(report.turns[0].apiCalls, 2, 'the work it triggers stays with the original question');
  await index.refresh(path.dirname(dir));
  assert.equal(index.entries()[0].turns, 1);
}));
