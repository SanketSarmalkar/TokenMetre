/** Rate data shapes — mirrors `rates.json`. */

export interface RateWindow {
  /** Inclusive ISO date (YYYY-MM-DD) this rate takes effect. */
  from: string;
  /** Inclusive ISO date this rate stops applying. Open-ended when absent. */
  to?: string;
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  label?: string;
}

export interface SpeedRate {
  input: number;
  output: number;
}

export interface ModelRates {
  id: string;
  aliases?: string[];
  rates: RateWindow[];
  /** Overrides keyed by `usage.speed`, e.g. `fast` on Opus 5 / 4.8. */
  speedRates?: Record<string, SpeedRate>;
  /** Cache-read multiplier for this model, when it differs from the table's. */
  cacheRead?: number;
  /** Rates for requests whose whole prompt exceeds 100K tokens. */
  longPrompt?: SpeedRate;
}

export interface FamilyRate {
  /** Substring matched against the model id, e.g. `opus`. */
  match: string;
  input: number;
  output: number;
}

export interface RateTable {
  pricingAsOf: string;
  source?: string;
  notes?: string[];
  multipliers: {
    cacheWrite5m: number;
    cacheWrite1h: number;
    cacheRead: number;
  };
  tierMultipliers: Record<string, number>;
  /** Keyed by `usage.inference_geo`; anything unlisted is 1x. */
  geoMultipliers?: Record<string, number>;
  serverTools: {
    verified: boolean;
    webSearchPer1000Requests: number;
    webFetchPer1000Requests: number;
  };
  models: ModelRates[];
  families: FamilyRate[];
  fallback: { input: number; output: number };
}

/**
 * One billable unit of usage. Buckets are keyed by (model, speed, serviceTier)
 * because all three change the rate, so a single model can span several buckets
 * within one turn.
 */
export interface BillingBucket {
  model: string;
  /** `usage.speed` — `standard` or `fast`. */
  speed?: string;
  /** `usage.service_tier` — `standard`, `batch`, or `priority`. */
  serviceTier?: string;
  /** ISO date (or full timestamp) the usage occurred, for date-ranged rates. */
  date?: string;
  /** `usage.inference_geo` — `us` carries a premium over `global`. */
  geo?: string;
  /** Every request in this bucket had a prompt over 100K tokens. */
  longPrompt?: boolean;
  inputTokens: number;
  outputTokens: number;
  /** `usage.cache_creation.ephemeral_5m_input_tokens` — billed at 1.25x input. */
  cacheCreation5mTokens: number;
  /** `usage.cache_creation.ephemeral_1h_input_tokens` — billed at 2x input. */
  cacheCreation1hTokens: number;
  cacheReadTokens: number;
  webSearchRequests?: number;
  webFetchRequests?: number;
}

export interface ResolvedRate {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  /** True when the model id was not listed and a family/default rate was used. */
  estimated: boolean;
  /** Which rule produced this rate, for display and debugging. */
  matchedBy: 'model' | 'alias' | 'family' | 'default';
  window?: RateWindow;
}

export interface CostBreakdown {
  input: number;
  output: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  cacheRead: number;
  serverTools: number;
  total: number;
  /** True when any bucket priced off a family or default rate. */
  estimated: boolean;
  /** Model ids that had no explicit entry, deduplicated. */
  unpricedModels: string[];
}
