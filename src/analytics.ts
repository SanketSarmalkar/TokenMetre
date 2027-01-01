import { costOfOne, modelRate } from './pricing';
import { localDay } from './format';
import { AgentUsage, IndexedSession, projectName } from './sessionIndex';
import { Call, LONG_PROMPT_TOKENS, promptTokens } from './usage';

/**
 * Everything the dashboard, budgets and status bar derive from the index.
 * Pure functions over priced calls: no VS Code, no filesystem, and `now` is
 * always a parameter.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** One API call with its price and where it came from. */
export interface PricedCall {
  call: Call;
  cost: number;
  day: string;
  session: IndexedSession;
  agent: AgentUsage | undefined;
}

function billing(c: Call, model = c.model) {
  return {
    model, speed: c.speed, serviceTier: c.tier, geo: c.geo,
    longPrompt: promptTokens(c) > LONG_PROMPT_TOKENS, date: localDay(c.ts),
    inputTokens: c.input, outputTokens: c.output,
    cacheCreation5mTokens: c.write5m, cacheCreation1hTokens: c.write1h, cacheReadTokens: c.read,
    webSearchRequests: c.webSearch, webFetchRequests: c.webFetch,
  };
}

/** Every call in every session, priced, oldest first. */
export function priceCalls(sessions: IndexedSession[]): PricedCall[] {
  const out: PricedCall[] = [];
  const add = (session: IndexedSession, calls: Call[], agent?: AgentUsage) => {
    for (const call of calls) {
      out.push({ call, cost: costOfOne(billing(call)).total, day: localDay(call.ts), session, agent });
    }
  };
  for (const s of sessions) {
    add(s, s.calls);
    for (const a of s.agents) add(s, a.calls, a);
  }
  return out.sort((a, b) => a.call.ts - b.call.ts);
}

const sumCost = (calls: PricedCall[]) => calls.reduce((s, p) => s + p.cost, 0);

/** Local midnight `days` before the day containing `now`. */
export function startOfDay(now: number, days = 0): number {
  const d = new Date(now);
  // Calendar arithmetic, not 24h steps: days are 23 or 25 hours long at DST changes.
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - days).getTime();
}

// --- Spend to date ----------------------------------------------------------

export interface Spend {
  today: number;
  week: number;
  month: number;
  /** Month to date plus the last seven full days' average for each day left. */
  monthForecast: number;
}

export function spend(calls: PricedCall[], now: number): Spend {
  const d = new Date(now);
  const today = startOfDay(now);
  const since = (from: number, to = Infinity) =>
    sumCost(calls.filter(p => p.call.ts >= from && p.call.ts < to));

  const month = since(new Date(d.getFullYear(), d.getMonth(), 1).getTime());
  const daysInMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const perDay = since(startOfDay(now, 7), today) / 7;
  return {
    today: since(today),
    week: since(startOfDay(now, 6)),
    month,
    monthForecast: month + perDay * (daysInMonth - d.getDate()),
  };
}

// --- Five-hour windows ------------------------------------------------------

export const WINDOW_MS = 5 * HOUR;

export interface UsageWindow {
  start: number;
  end: number;
  cost: number;
  tokens: number;
  /** Dollars per hour over the last 30 minutes. */
  burnRate: number;
  /** Cost at the end of the window if the burn rate holds. */
  projected: number;
}

/**
 * The rolling five-hour window in progress, or undefined when none is open.
 *
 * Subscription limits run on five-hour windows that open with the first message
 * after the last one closed. The log doesn't record the real boundaries or the
 * limits, so this is a reconstruction and says nothing about quota remaining.
 */
export function currentWindow(calls: PricedCall[], now: number): UsageWindow | undefined {
  let start = -Infinity;
  for (const p of calls) {
    if (p.call.ts > now) break;
    if (p.call.ts >= start + WINDOW_MS) start = p.call.ts;
  }
  const end = start + WINDOW_MS;
  if (now >= end) return undefined;

  const inWindow = calls.filter(p => p.call.ts >= start && p.call.ts <= now);
  const cost = sumCost(inWindow);
  // Early in a window, divide by the time it has actually been open — but never
  // by so little that one call reads as an enormous hourly rate.
  const span = Math.min(30 * MINUTE, Math.max(5 * MINUTE, now - start));
  const burnRate = sumCost(inWindow.filter(p => p.call.ts > now - span)) / (span / HOUR);
  return {
    start, end, cost,
    tokens: inWindow.reduce((s, p) => s + promptTokens(p.call) + p.call.output, 0),
    burnRate,
    projected: cost + burnRate * ((end - now) / HOUR),
  };
}

// --- Cache behaviour --------------------------------------------------------

export interface CacheStats {
  /** What caching saved against sending every prompt uncached, net of write premiums. */
  saved: number;
  /** Share of prompt tokens served from cache, 0–1. */
  hitRate: number;
  /** Extra paid to rebuild a cache that expired while the session sat idle. */
  idleRebuildCost: number;
  idleRebuilds: number;
  /** Extra paid to rebuild a cache because the model changed mid-session. */
  switchRebuildCost: number;
  switchRebuilds: number;
}

/** Below this, a rewrite is ordinary growth of the conversation, not a rebuild. */
const REBUILD_MIN_TOKENS = 20_000;
const CACHE_TTL_MS = 5 * MINUTE;

export function cacheStats(calls: PricedCall[]): CacheStats {
  const out: CacheStats = {
    saved: 0, hitRate: 0, idleRebuildCost: 0, idleRebuilds: 0, switchRebuildCost: 0, switchRebuilds: 0,
  };
  let read = 0;
  let prompt = 0;
  // Each log is one conversation, and only a conversation shares a cache prefix.
  const previous = new Map<IndexedSession | AgentUsage, Call>();

  for (const { call: c, session, agent } of calls) {
    const rate = modelRate(c.model, {
      date: localDay(c.ts), speed: c.speed, serviceTier: c.tier, geo: c.geo,
      longPrompt: promptTokens(c) > LONG_PROMPT_TOKENS,
    });
    out.saved += (c.read * (rate.input - rate.cacheRead)
      - c.write5m * (rate.cacheWrite5m - rate.input)
      - c.write1h * (rate.cacheWrite1h - rate.input)) / 1e6;
    read += c.read;
    prompt += promptTokens(c);

    const prev = previous.get(agent ?? session);
    previous.set(agent ?? session, c);
    if (!prev) continue;

    // Tokens the previous call had in context that this one had to write again.
    const written = c.write5m + c.write1h;
    const rebuilt = Math.min(written, promptTokens(prev) - c.read);
    if (rebuilt < REBUILD_MIN_TOKENS) continue;
    const writeRate = (c.write5m * rate.cacheWrite5m + c.write1h * rate.cacheWrite1h) / written;
    const extra = rebuilt * (writeRate - rate.cacheRead) / 1e6;
    if (prev.model !== c.model) {
      out.switchRebuildCost += extra;
      out.switchRebuilds++;
    } else if (c.ts - prev.ts > CACHE_TTL_MS) {
      out.idleRebuildCost += extra;
      out.idleRebuilds++;
    }
  }
  out.hitRate = prompt ? read / prompt : 0;
  return out;
}

// --- Budgets ----------------------------------------------------------------

export interface BudgetAlert { period: 'daily' | 'monthly'; key: string; level: 80 | 100; spent: number; budget: number }

/** The highest threshold crossed by each budget that hasn't been announced yet. */
export function budgetAlerts(
  s: Spend,
  budgets: { daily: number; monthly: number },
  now: number,
  announced: Record<string, number>,
): BudgetAlert[] {
  const day = localDay(now);
  const out: BudgetAlert[] = [];
  for (const [period, key, spent, budget] of [
    ['daily', day, s.today, budgets.daily],
    ['monthly', day.slice(0, 7), s.month, budgets.monthly],
  ] as const) {
    if (!(budget > 0)) continue;
    const level = spent >= budget ? 100 : spent >= budget * 0.8 ? 80 : 0;
    if (level && level > (announced[key] ?? 0)) out.push({ period, key, level, spent, budget });
  }
  return out;
}

// --- Dashboard --------------------------------------------------------------

export interface Row { name: string; detail?: string; cost: number; calls: number; tokens: number; id?: string }

export interface Insight { kind: 'cost' | 'info'; title: string; body: string; amount?: number }

export interface Dashboard {
  from: string;
  to: string;
  cost: number;
  tokens: number;
  calls: number;
  sessions: number;
  activeDays: number;
  spend: Spend;
  window: UsageWindow | undefined;
  cache: CacheStats;
  agentCost: number;
  /** Chart columns: one per day, or per month once the range is long. */
  columns: Array<{ key: string; byModel: Record<string, number> }>;
  columnUnit: 'day' | 'month';
  models: Row[];
  /** Cost by [weekday, Monday first][hour]. */
  heatmap: number[][];
  projects: Row[];
  branches: Row[];
  agents: Row[];
  tools: Array<{ name: string; count: number }>;
  topSessions: Row[];
  whatIf: Array<{ model: string; cost: number }>;
  insights: Insight[];
  unpriced: string[];
}

/** Current-generation models to reprice a period against. */
export const WHAT_IF_MODELS = ['claude-fable-5-2', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'];

const MAX_DAILY_COLUMNS = 92;

export interface DashboardQuery {
  /** Days to cover, today included; 0 for everything. */
  days: number;
  /** Restrict to one `projectDir`. */
  project?: string;
  now: number;
}

export function buildDashboard(all: PricedCall[], q: DashboardQuery): Dashboard {
  const scoped = q.project ? all.filter(p => p.session.projectDir === q.project) : all;
  const from = q.days ? startOfDay(q.now, q.days - 1) : (scoped[0]?.call.ts ?? q.now);
  const calls = scoped.filter(p => p.call.ts >= from);

  const group = (key: (p: PricedCall) => { id: string; name: string; detail?: string } | undefined): Row[] => {
    const rows = new Map<string, Row>();
    for (const p of calls) {
      const k = key(p);
      if (!k) continue;
      let r = rows.get(k.id);
      if (!r) rows.set(k.id, r = { ...k, cost: 0, calls: 0, tokens: 0 });
      r.cost += p.cost;
      r.calls++;
      r.tokens += promptTokens(p.call) + p.call.output;
    }
    return Array.from(rows.values()).sort((a, b) => b.cost - a.cost);
  };

  const days = dayRange(from, q.now);
  const columnUnit = days.length > MAX_DAILY_COLUMNS ? 'month' : 'day';
  const columnKey = (day: string) => columnUnit === 'month' ? day.slice(0, 7) : day;
  const columns = new Map(days.map(d => [columnKey(d), {} as Record<string, number>]));
  const heatmap = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  const tools = new Map<string, number>();
  const unpriced = new Set<string>();

  for (const p of calls) {
    const col = columns.get(columnKey(p.day));
    if (col) col[p.call.model] = (col[p.call.model] ?? 0) + p.cost;
    const d = new Date(p.call.ts);
    heatmap[(d.getDay() + 6) % 7][d.getHours()] += p.cost;
    for (const t of p.call.tools) tools.set(t, (tools.get(t) ?? 0) + 1);
    if (modelRate(p.call.model).estimated) unpriced.add(p.call.model);
  }

  const cost = sumCost(calls);
  const agentCost = sumCost(calls.filter(p => p.agent));
  const cache = cacheStats(calls);
  const topSessions = group(p => ({
    id: p.session.file,
    name: p.session.title || p.session.sessionId.slice(0, 8),
    detail: projectName(p.session),
  }));

  return {
    from: localDay(from),
    to: localDay(q.now),
    cost,
    tokens: calls.reduce((s, p) => s + promptTokens(p.call) + p.call.output, 0),
    calls: calls.length,
    sessions: topSessions.length,
    activeDays: new Set(calls.map(p => p.day)).size,
    spend: spend(scoped, q.now),
    // Limits are per account, so the window ignores the project filter.
    window: currentWindow(all, q.now),
    cache,
    agentCost,
    columns: Array.from(columns, ([key, byModel]) => ({ key, byModel })),
    columnUnit,
    models: group(p => ({ id: p.call.model, name: p.call.model })),
    heatmap,
    projects: group(p => ({ id: p.session.projectDir, name: projectName(p.session) })),
    // `HEAD` is what the log records outside a repository or when detached.
    branches: group(p => p.call.branch && p.call.branch !== 'HEAD' ? {
      id: JSON.stringify([p.session.projectDir, p.call.branch]),
      name: p.call.branch, detail: projectName(p.session),
    } : undefined).slice(0, 10),
    agents: group(p => p.agent && { id: p.agent.agentType, name: p.agent.agentType }),
    tools: Array.from(tools, ([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 12),
    topSessions: topSessions.slice(0, 10),
    whatIf: WHAT_IF_MODELS.map(model => ({
      model, cost: calls.reduce((s, p) => s + costOfOne(billing(p.call, model)).total, 0),
    })),
    insights: insights(calls, scoped, { cost, agentCost, cache, top: topSessions[0] }, q.now),
    unpriced: Array.from(unpriced).sort(),
  };
}

/** Every local day from `from` to `to`, so quiet days show as gaps, not vanish. */
function dayRange(from: number, to: number): string[] {
  const out: string[] = [];
  const last = localDay(to);
  for (let i = 0, t = startOfDay(from); ; i++) {
    const day = localDay(startOfDay(t, -i));
    if (day > last) return out;
    out.push(day);
  }
}

// --- Insights ---------------------------------------------------------------

/** Prompts this size are where trimming context starts to matter. */
const HEAVY_CONTEXT_TOKENS = 200_000;
/** An insight smaller than this share of the period isn't worth reading. */
const MIN_SHARE = 0.02;

function insights(
  calls: PricedCall[],
  history: PricedCall[],
  t: { cost: number; agentCost: number; cache: CacheStats; top?: Row },
  now: number,
): Insight[] {
  if (!t.cost) return [];
  const out: Insight[] = [];
  const pct = (n: number) => `${Math.round(n / t.cost * 100)}%`;
  const matters = (n: number) => n / t.cost >= MIN_SHARE;

  const today = spend(history, now).today;
  const byDay = new Map<string, number>();
  for (const p of history) byDay.set(p.day, (byDay.get(p.day) ?? 0) + p.cost);
  byDay.delete(localDay(now));
  const past = Array.from(byDay.entries()).sort(([a], [b]) => a.localeCompare(b))
    .slice(-14).map(([, v]) => v).sort((a, b) => a - b);
  const median = past[past.length >> 1];
  if (past.length >= 5 && median > 0 && today > median * 2) {
    out.push({
      kind: 'cost', amount: today - median,
      title: `Today is ${(today / median).toFixed(1)}× a typical day`,
      body: `Compared with the median of your last ${past.length} active days.`,
    });
  }

  if (matters(t.cache.idleRebuildCost)) {
    out.push({
      kind: 'cost', amount: t.cache.idleRebuildCost,
      title: `${t.cache.idleRebuilds} cache rebuild${t.cache.idleRebuilds === 1 ? '' : 's'} after idle time`,
      body: 'The prompt cache expired during a pause, so the whole conversation was written again. ' +
        'Compacting or starting fresh before a long break makes the return cheaper.',
    });
  }
  if (matters(t.cache.switchRebuildCost)) {
    out.push({
      kind: 'cost', amount: t.cache.switchRebuildCost,
      title: `${t.cache.switchRebuilds} cache rebuild${t.cache.switchRebuilds === 1 ? '' : 's'} from switching model`,
      body: 'Caches are per model. Switching at the start of a session avoids paying for the context twice.',
    });
  }

  const heavy = sumCost(calls.filter(p => promptTokens(p.call) > HEAVY_CONTEXT_TOKENS));
  if (heavy / t.cost >= 0.25) {
    out.push({
      kind: 'info', amount: heavy,
      title: `${pct(heavy)} of spend came from prompts over 200K tokens`,
      body: 'Every call resends the conversation. Compacting, or a new session per task, keeps calls small.',
    });
  }
  if (t.agentCost / t.cost >= 0.25) {
    out.push({
      kind: 'info', amount: t.agentCost,
      title: `${pct(t.agentCost)} of spend was subagents`,
      body: 'Open a session report to see which question launched each one.',
    });
  }
  if (t.top && t.top.cost / t.cost >= 0.3) {
    out.push({
      kind: 'info', amount: t.top.cost,
      title: `One session is ${pct(t.top.cost)} of the total`,
      body: `“${t.top.name}” in ${t.top.detail}.`,
    });
  }
  return out;
}

// --- Subagents in a session report -------------------------------------------

/**
 * Which question each subagent was launched from, by following `tool_use` ids.
 * An agent launched by another agent belongs to the question that launched the
 * first one. Returns -1 where the link can't be followed.
 */
export function attributeAgents(turns: Array<{ agentToolUseIds: string[] }>, agents: AgentUsage[]): number[] {
  const turnOf = new Map<string, number>();
  turns.forEach((t, i) => t.agentToolUseIds.forEach(id => turnOf.set(id, i)));
  const result = agents.map(() => -1);
  for (let changed = true; changed;) {
    changed = false;
    agents.forEach((a, i) => {
      const turn = turnOf.get(a.toolUseId);
      if (result[i] !== -1 || turn === undefined) return;
      result[i] = turn;
      a.spawned.forEach(id => turnOf.set(id, turn));
      changed = true;
    });
  }
  return result;
}

