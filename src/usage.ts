import { localDay } from './format';

/** `usage` as Claude Code writes it on every assistant line. */
export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Splits cache writes by TTL — 5m and 1h are billed at different multipliers. */
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
  output_tokens_details?: { thinking_tokens?: number };
  server_tool_use?: { web_search_requests?: number; web_fetch_requests?: number };
  /** `standard` | `batch` | `priority` — changes the rate. */
  service_tier?: string;
  /** `standard` | `fast` — fast mode is priced higher. */
  speed?: string;
  inference_geo?: string | null;
}

/**
 * One API response — the smallest billable unit, and the one thing worth
 * storing. Days, hours, branches, windows and dollars all derive from it.
 */
export interface Call {
  /** `message.id`; empty when the log has none, which disables deduplication. */
  id: string;
  /** Epoch milliseconds. */
  ts: number;
  model: string;
  speed: string;
  tier: string;
  geo: string;
  branch: string;
  input: number;
  output: number;
  write5m: number;
  write1h: number;
  read: number;
  thinking: number;
  webSearch: number;
  webFetch: number;
  /** Names of the tools this response called, one entry per call. */
  tools: string[];
}

/**
 * A billing bucket: calls that share everything that can change the rate —
 * model, speed, service tier, geography, prompt-length tier and day.
 */
export interface ModelUsage {
  model: string;
  speed: string;
  serviceTier: string;
  geo: string;
  longPrompt: boolean;
  /** Local ISO date, for date-ranged pricing. */
  date: string;
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  /** 5m + 1h combined, for display. */
  cacheCreationTokens: number;
  cacheCreation5mTokens: number;
  cacheCreation1hTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  webSearchRequests: number;
  webFetchRequests: number;
}

/**
 * Prompts above this are billed at a higher rate on models that have one. It is
 * a property of a single request, so it can't be recovered after aggregation.
 */
export const LONG_PROMPT_TOKENS = 100_000;

/** Placeholder model on messages Claude Code writes itself; never billed. */
export const SYNTHETIC_MODEL = '<synthetic>';

/**
 * Claude Code reports a finished background task as a user message. Nobody typed
 * it, so the work it triggers belongs to the question that started the task.
 */
export function isTaskNotification(content: unknown): boolean {
  const text = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined)?.text : content;
  return typeof text === 'string' && text.trimStart().startsWith('<task-notification>');
}

/** Everything sent to the model for one call: fresh, cache-written and cache-read. */
export function promptTokens(c: Call): number {
  return c.input + c.write5m + c.write1h + c.read;
}

export function toCall(
  msg: { id?: string; model?: string },
  usage: RawUsage,
  ts: number,
  branch: string,
): Call {
  // Logs from before the 1h TTL only carry the flat count, which bills as 5m.
  const detail = usage.cache_creation;
  const split = detail !== undefined && detail !== null &&
    (detail.ephemeral_5m_input_tokens !== undefined || detail.ephemeral_1h_input_tokens !== undefined);
  return {
    id: msg.id ?? '',
    ts,
    model: msg.model ?? 'unknown',
    speed: usage.speed ?? 'standard',
    tier: usage.service_tier ?? 'standard',
    geo: usage.inference_geo ?? '',
    branch,
    input: usage.input_tokens ?? 0,
    output: usage.output_tokens ?? 0,
    write5m: split ? (detail.ephemeral_5m_input_tokens ?? 0) : (usage.cache_creation_input_tokens ?? 0),
    write1h: split ? (detail.ephemeral_1h_input_tokens ?? 0) : 0,
    read: usage.cache_read_input_tokens ?? 0,
    thinking: usage.output_tokens_details?.thinking_tokens ?? 0,
    webSearch: usage.server_tool_use?.web_search_requests ?? 0,
    webFetch: usage.server_tool_use?.web_fetch_requests ?? 0,
    tools: [],
  };
}

export function emptyBucket(c: Call, date: string): ModelUsage {
  return {
    model: c.model, speed: c.speed, serviceTier: c.tier, geo: c.geo,
    longPrompt: promptTokens(c) > LONG_PROMPT_TOKENS, date,
    apiCalls: 0, inputTokens: 0, outputTokens: 0,
    cacheCreationTokens: 0, cacheCreation5mTokens: 0, cacheCreation1hTokens: 0,
    cacheReadTokens: 0, thinkingTokens: 0, webSearchRequests: 0, webFetchRequests: 0,
  };
}

/** Fold calls into billing buckets, busiest first. */
export function toBuckets(calls: Iterable<Call>): ModelUsage[] {
  const map = new Map<string, ModelUsage>();
  for (const c of calls) {
    const date = localDay(c.ts);
    const long = promptTokens(c) > LONG_PROMPT_TOKENS;
    const key = JSON.stringify([c.model, c.speed, c.tier, c.geo, long, date]);
    let b = map.get(key);
    if (!b) map.set(key, b = emptyBucket(c, date));
    b.apiCalls              += 1;
    b.inputTokens           += c.input;
    b.outputTokens          += c.output;
    b.cacheCreation5mTokens += c.write5m;
    b.cacheCreation1hTokens += c.write1h;
    b.cacheCreationTokens   += c.write5m + c.write1h;
    b.cacheReadTokens       += c.read;
    b.thinkingTokens        += c.thinking;
    b.webSearchRequests     += c.webSearch;
    b.webFetchRequests      += c.webFetch;
  }
  return Array.from(map.values()).sort((a, b) => b.apiCalls - a.apiCalls);
}

/** Every token in a bucket, for headline counts. */
export function totalTokens(b: ModelUsage): number {
  return b.inputTokens + b.cacheCreationTokens + b.cacheReadTokens + b.outputTokens;
}
