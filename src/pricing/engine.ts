import {
  BillingBucket,
  CostBreakdown,
  ModelRates,
  RateTable,
  RateWindow,
  ResolvedRate,
} from './types';

/**
 * Pure pricing engine. Every function takes the rate table explicitly so tests
 * can pin rates instead of tracking whatever `rates.json` currently ships.
 */

const MILLION = 1_000_000;

/** `2026-09-07T10:34:22.000Z` and `2026-09-07` both yield `2026-09-07`. */
function toIsoDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const day = value.slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : undefined;
}

function todayIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * The rate window covering `date`. When several windows match, the one with the
 * latest `from` wins, so a correction can be appended without editing history.
 */
export function selectWindow(windows: RateWindow[], date: string): RateWindow | undefined {
  let best: RateWindow | undefined;
  for (const w of windows) {
    if (w.from > date) continue;
    if (w.to && w.to < date) continue;
    if (!best || w.from > best.from) best = w;
  }
  return best;
}

export interface RateOptions {
  date?: string;
  speed?: string;
  serviceTier?: string;
  geo?: string;
  longPrompt?: boolean;
}

function findModel(table: RateTable, model: string): { entry: ModelRates; via: 'model' | 'alias' } | undefined {
  for (const entry of table.models) {
    if (entry.id === model) return { entry, via: 'model' };
  }
  // `claude-haiku-4-5-20251001` and `claude-opus-4-6[1m]` are the same model as
  // their bare id, not an unknown one.
  const bare = model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
  for (const entry of table.models) {
    if (entry.id === bare) return { entry, via: 'alias' };
  }
  for (const entry of table.models) {
    if (entry.aliases?.includes(model)) return { entry, via: 'alias' };
  }
  return undefined;
}

/**
 * Resolve the per-token rates for one billing bucket.
 *
 * Resolution order: exact model id, alias, family substring, table default.
 * Anything past the first two is flagged `estimated` so the UI can say so
 * rather than presenting a guess as a fact.
 */
export function resolveRate(
  table: RateTable,
  model: string,
  opts: RateOptions = {}
): ResolvedRate {
  const date = toIsoDate(opts.date) ?? todayIso();

  let input: number;
  let output: number;
  let estimated: boolean;
  let matchedBy: ResolvedRate['matchedBy'];
  let window: RateWindow | undefined;

  const found = findModel(table, model);
  if (found) {
    window = selectWindow(found.entry.rates, date);
    // A model listed with no window covering this date still prices better from
    // its nearest entry than from a family guess; fall back to the earliest.
    const effective = window ?? [...found.entry.rates].sort((a, b) => a.from.localeCompare(b.from))[0];
    input = effective.input;
    output = effective.output;
    estimated = !window;
    matchedBy = found.via;

    const speedOverride = opts.speed ? found.entry.speedRates?.[opts.speed] : undefined;
    const override = speedOverride ?? (opts.longPrompt ? found.entry.longPrompt : undefined);
    if (override) {
      input = override.input;
      output = override.output;
    }
  } else {
    const family = table.families.find(f => model.includes(f.match));
    input = family ? family.input : table.fallback.input;
    output = family ? family.output : table.fallback.output;
    estimated = true;
    matchedBy = family ? 'family' : 'default';
  }

  const multiplier =
    (table.tierMultipliers[opts.serviceTier ?? 'standard'] ?? 1) *
    (table.geoMultipliers?.[opts.geo ?? ''] ?? 1);
  input *= multiplier;
  output *= multiplier;

  return {
    input,
    output,
    cacheWrite5m: input * table.multipliers.cacheWrite5m,
    cacheWrite1h: input * table.multipliers.cacheWrite1h,
    cacheRead: input * (found?.entry.cacheRead ?? table.multipliers.cacheRead),
    estimated,
    matchedBy,
    window,
  };
}

function emptyBreakdown(): CostBreakdown {
  return {
    input: 0, output: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0,
    serverTools: 0, total: 0, estimated: false, unpricedModels: [],
  };
}

/** Cost of a single bucket, itemised by component. */
export function costOfBucket(table: RateTable, bucket: BillingBucket): CostBreakdown {
  const rate = resolveRate(table, bucket.model, {
    date: bucket.date,
    speed: bucket.speed,
    serviceTier: bucket.serviceTier,
    geo: bucket.geo,
    longPrompt: bucket.longPrompt,
  });

  const st = table.serverTools;
  const out = emptyBreakdown();
  out.input        = (bucket.inputTokens            * rate.input)        / MILLION;
  out.output       = (bucket.outputTokens           * rate.output)       / MILLION;
  out.cacheWrite5m = (bucket.cacheCreation5mTokens  * rate.cacheWrite5m) / MILLION;
  out.cacheWrite1h = (bucket.cacheCreation1hTokens  * rate.cacheWrite1h) / MILLION;
  out.cacheRead    = (bucket.cacheReadTokens        * rate.cacheRead)    / MILLION;
  out.serverTools  =
    ((bucket.webSearchRequests ?? 0) * st.webSearchPer1000Requests +
     (bucket.webFetchRequests  ?? 0) * st.webFetchPer1000Requests) / 1000;

  out.total = out.input + out.output + out.cacheWrite5m + out.cacheWrite1h + out.cacheRead + out.serverTools;
  out.estimated = rate.estimated;
  out.unpricedModels = rate.estimated ? [bucket.model] : [];
  return out;
}

/** Cost of many buckets, itemised and summed. */
export function costOf(table: RateTable, buckets: BillingBucket[]): CostBreakdown {
  const total = emptyBreakdown();
  const unpriced = new Set<string>();

  for (const bucket of buckets) {
    const c = costOfBucket(table, bucket);
    total.input        += c.input;
    total.output       += c.output;
    total.cacheWrite5m += c.cacheWrite5m;
    total.cacheWrite1h += c.cacheWrite1h;
    total.cacheRead    += c.cacheRead;
    total.serverTools  += c.serverTools;
    total.total        += c.total;
    if (c.estimated) {
      total.estimated = true;
      for (const m of c.unpricedModels) unpriced.add(m);
    }
  }

  total.unpricedModels = Array.from(unpriced).sort();
  return total;
}

export function fmtCost(c: number): string {
  if (c === 0)   return '$0.00';
  if (c < 0.001) return `$${c.toFixed(5)}`;
  if (c < 0.01)  return `$${c.toFixed(4)}`;
  if (c < 1)     return `$${c.toFixed(3)}`;
  return `$${c.toFixed(2)}`;
}

/**
 * Structural check on a rate table. Returns human-readable problems; an empty
 * array means the table is usable.
 */
export function validateTable(table: RateTable): string[] {
  const problems: string[] = [];
  const isoDate = /^\d{4}-\d{2}-\d{2}$/;

  if (!isoDate.test(table.pricingAsOf)) {
    problems.push(`pricingAsOf "${table.pricingAsOf}" is not a YYYY-MM-DD date`);
  }
  for (const key of ['cacheWrite5m', 'cacheWrite1h', 'cacheRead'] as const) {
    if (!(table.multipliers[key] > 0)) problems.push(`multipliers.${key} must be > 0`);
  }
  if (!(table.tierMultipliers.standard === 1)) {
    problems.push('tierMultipliers.standard must be exactly 1');
  }

  const seen = new Set<string>();
  for (const m of table.models) {
    if (seen.has(m.id)) problems.push(`duplicate model id "${m.id}"`);
    seen.add(m.id);

    if (m.rates.length === 0) {
      problems.push(`model "${m.id}" has no rate windows`);
      continue;
    }
    for (const w of m.rates) {
      if (!isoDate.test(w.from)) problems.push(`model "${m.id}" window from "${w.from}" is not a YYYY-MM-DD date`);
      if (w.to && !isoDate.test(w.to)) problems.push(`model "${m.id}" window to "${w.to}" is not a YYYY-MM-DD date`);
      if (w.to && w.to < w.from) problems.push(`model "${m.id}" window ${w.from}..${w.to} ends before it starts`);
      if (!(w.input > 0) || !(w.output > 0)) problems.push(`model "${m.id}" window ${w.from} has a non-positive rate`);
    }

    // Overlapping windows make pricing order-dependent; the latest `from` would
    // silently win and mask the mistake.
    const sorted = [...m.rates].sort((a, b) => a.from.localeCompare(b.from));
    for (let i = 1; i < sorted.length; i++) {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      if (!prev.to || prev.to >= cur.from) {
        problems.push(`model "${m.id}" has overlapping windows starting ${prev.from} and ${cur.from}`);
      }
    }
  }

  return problems;
}
