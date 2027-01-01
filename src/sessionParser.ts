import * as fs from 'fs';

interface ContentItem {
  type: string;
  text?: string;
  tool_use_id?: string;
}

interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  /** Splits cache writes by TTL — 5m and 1h are billed at different multipliers. */
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  output_tokens_details?: {
    thinking_tokens?: number;
  };
  server_tool_use?: {
    web_search_requests?: number;
    web_fetch_requests?: number;
  };
  /** `standard` | `batch` | `priority` — changes the rate. */
  service_tier?: string;
  /** `standard` | `fast` — fast mode is priced higher. */
  speed?: string;
}

interface Entry {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  isMeta?: boolean;
  isSidechain?: boolean;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  message?: {
    id?: string;
    model?: string;
    content?: string | ContentItem[];
    usage?: Usage;
  };
}

/**
 * One billable unit of usage. Keyed by (model, speed, serviceTier) because all
 * three change the rate — a single turn can span several buckets.
 */
export interface ModelUsage {
  model: string;
  speed: string;
  serviceTier: string;
  /** ISO date of the first call in this bucket, for date-ranged pricing. */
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

export interface TurnUsage {
  question: string;
  /** Claude's visible reply for this turn — text blocks only, no thinking. */
  answer: string;
  timestamp: string;
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheCreation5mTokens: number;
  cacheCreation1hTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  models: ModelUsage[];
}

export interface SessionReport {
  sessionId: string;
  projectPath: string;
  gitBranch: string;
  date: string;
  turns: TurnUsage[];
  /**
   * Usage whose parent chain never reaches a human turn. Counted in the totals
   * and model summary, but kept out of `turns` so turn counts stay honest.
   */
  unattributed: TurnUsage | null;
  totalApiCalls: number;
  totalInput: number;
  totalOutput: number;
  totalCacheCreation: number;
  totalCacheCreation5m: number;
  totalCacheCreation1h: number;
  totalCacheRead: number;
  totalThinking: number;
  modelSummary: ModelUsage[];
}

const ORPHAN_KEY = '__orphan__';

function isToolResult(entry: Entry): boolean {
  const content = entry.message?.content;
  if (Array.isArray(content)) {
    return content.some(c => c.type === 'tool_result');
  }
  return false;
}

function getText(entry: Entry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter(c => c.type === 'text' && c.text)
      .map(c => c.text!)
      .join(' ')
      .trim();
  }
  return '';
}

function getQuestionLabel(entry: Entry): string {
  const text = getText(entry);
  const cmdMatch = text.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmdMatch) {
    const cmd = cmdMatch[1].trim();
    const argsMatch = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    if (argsMatch) {
      return `${cmd} ${argsMatch[1].trim()}`;
    }
    return cmd;
  }
  if (text.includes('This session is being continued')) {
    return '[context continuation]';
  }
  return text.replace(/\n/g, ' ') || '[empty]';
}

/** Composite bucket key — the three fields that can change the rate. */
function bucketKey(model: string, speed: string, tier: string): string {
  return `${model}\u0000${speed}\u0000${tier}`;
}

function newModelStat(): Omit<ModelUsage, 'model' | 'speed' | 'serviceTier'> {
  return {
    date: '', apiCalls: 0, inputTokens: 0, outputTokens: 0,
    cacheCreationTokens: 0, cacheCreation5mTokens: 0, cacheCreation1hTokens: 0,
    cacheReadTokens: 0, thinkingTokens: 0, webSearchRequests: 0, webFetchRequests: 0,
  };
}

/**
 * Split cache-creation tokens by TTL. Older logs only carry the flat
 * `cache_creation_input_tokens`; those predate the 1h TTL, so they bill at the
 * 5m rate.
 */
function splitCacheCreation(usage: Usage): { fiveMin: number; oneHour: number } {
  const detail = usage.cache_creation;
  if (detail && (detail.ephemeral_5m_input_tokens !== undefined || detail.ephemeral_1h_input_tokens !== undefined)) {
    return {
      fiveMin: detail.ephemeral_5m_input_tokens ?? 0,
      oneHour: detail.ephemeral_1h_input_tokens ?? 0,
    };
  }
  return { fiveMin: usage.cache_creation_input_tokens ?? 0, oneHour: 0 };
}

export function parseSession(filepath: string): SessionReport {
  const lines = fs.readFileSync(filepath, 'utf-8').split('\n');
  const entries: Entry[] = [];
  let cwd = '';
  let gitBranch = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as Entry;
      entries.push(entry);
      if (!cwd && entry.cwd) cwd = entry.cwd;
      if (!gitBranch && entry.gitBranch) gitBranch = entry.gitBranch;
    } catch { /* skip malformed lines */ }
  }

  const byUuid = new Map<string, Entry>();
  for (const e of entries) {
    if (e.uuid) byUuid.set(e.uuid, e);
  }

  const humanTurns = new Map<string, string>();
  const humanTimestamps = new Map<string, string>();
  const turnOrder: string[] = [];

  for (const e of entries) {
    if (e.type !== 'user' || e.isMeta || isToolResult(e) || !e.uuid) continue;
    humanTurns.set(e.uuid, getQuestionLabel(e));
    if (e.timestamp) humanTimestamps.set(e.uuid, e.timestamp);
    turnOrder.push(e.uuid);
  }

  const ancestorCache = new Map<string, string | null>();

  function findHumanAncestor(uuid: string | null | undefined, depth = 0): string | null {
    if (!uuid || depth > 60) return null;
    const cached = ancestorCache.get(uuid);
    if (cached !== undefined) return cached;
    if (humanTurns.has(uuid)) {
      ancestorCache.set(uuid, uuid);
      return uuid;
    }
    const entry = byUuid.get(uuid);
    if (!entry) {
      ancestorCache.set(uuid, null);
      return null;
    }
    const result = findHumanAncestor(entry.parentUuid, depth + 1);
    ancestorCache.set(uuid, result);
    return result;
  }

  interface Bucket {
    inputTokens: number; outputTokens: number;
    cacheCreation5mTokens: number; cacheCreation1hTokens: number;
    cacheReadTokens: number; thinkingTokens: number;
    apiCalls: number; seenMsgIds: Set<string>;
    answerParts: string[];
    modelMap: Map<string, Omit<ModelUsage, 'model' | 'speed' | 'serviceTier'>>;
  }

  const turnUsage = new Map<string, Bucket>();

  function getBucket(key: string): Bucket {
    if (!turnUsage.has(key)) {
      turnUsage.set(key, {
        inputTokens: 0, outputTokens: 0,
        cacheCreation5mTokens: 0, cacheCreation1hTokens: 0,
        cacheReadTokens: 0, thinkingTokens: 0,
        apiCalls: 0, seenMsgIds: new Set(), answerParts: [],
        modelMap: new Map(),
      });
    }
    return turnUsage.get(key)!;
  }

  for (const e of entries) {
    if (e.type !== 'assistant') continue;
    const usage = e.message?.usage;
    if (!usage) continue;
    const msgId = e.message?.id;
    const model = e.message?.model ?? 'unknown';
    const ancestor = findHumanAncestor(e.parentUuid);
    const key = ancestor ?? ORPHAN_KEY;
    const bucket = getBucket(key);

    // Claude Code writes one content block per line, with lines of the same
    // response sharing `message.id` and repeating identical usage. Collect the
    // answer text from every line, but count usage only once per message.
    const text = getText(e);
    if (text) bucket.answerParts.push(text);

    if (msgId && bucket.seenMsgIds.has(msgId)) continue;
    if (msgId) bucket.seenMsgIds.add(msgId);

    const input    = usage.input_tokens ?? 0;
    const output   = usage.output_tokens ?? 0;
    const cRead    = usage.cache_read_input_tokens ?? 0;
    const thinking = usage.output_tokens_details?.thinking_tokens ?? 0;
    const { fiveMin, oneHour } = splitCacheCreation(usage);
    const webSearch = usage.server_tool_use?.web_search_requests ?? 0;
    const webFetch  = usage.server_tool_use?.web_fetch_requests ?? 0;
    const speed = usage.speed ?? 'standard';
    const tier  = usage.service_tier ?? 'standard';

    bucket.inputTokens            += input;
    bucket.outputTokens           += output;
    bucket.cacheCreation5mTokens  += fiveMin;
    bucket.cacheCreation1hTokens  += oneHour;
    bucket.cacheReadTokens        += cRead;
    bucket.thinkingTokens         += thinking;
    bucket.apiCalls               += 1;

    const mKey = bucketKey(model, speed, tier);
    if (!bucket.modelMap.has(mKey)) bucket.modelMap.set(mKey, newModelStat());
    const mb = bucket.modelMap.get(mKey)!;
    if (!mb.date && e.timestamp) mb.date = e.timestamp.slice(0, 10);
    mb.apiCalls              += 1;
    mb.inputTokens           += input;
    mb.outputTokens          += output;
    mb.cacheCreationTokens   += fiveMin + oneHour;
    mb.cacheCreation5mTokens += fiveMin;
    mb.cacheCreation1hTokens += oneHour;
    mb.cacheReadTokens       += cRead;
    mb.thinkingTokens        += thinking;
    mb.webSearchRequests     += webSearch;
    mb.webFetchRequests      += webFetch;
  }

  function toModels(bucket: Bucket): ModelUsage[] {
    return Array.from(bucket.modelMap.entries())
      .map(([key, mu]) => {
        const [model, speed, serviceTier] = key.split('\u0000');
        return { model, speed, serviceTier, ...mu };
      })
      .sort((a, b) => b.apiCalls - a.apiCalls);
  }

  function toTurn(uid: string, bucket: Bucket, question: string, timestamp: string): TurnUsage {
    return {
      question,
      answer: bucket.answerParts.join('\n\n').trim(),
      timestamp,
      apiCalls: bucket.apiCalls,
      inputTokens: bucket.inputTokens,
      outputTokens: bucket.outputTokens,
      cacheCreationTokens: bucket.cacheCreation5mTokens + bucket.cacheCreation1hTokens,
      cacheCreation5mTokens: bucket.cacheCreation5mTokens,
      cacheCreation1hTokens: bucket.cacheCreation1hTokens,
      cacheReadTokens: bucket.cacheReadTokens,
      thinkingTokens: bucket.thinkingTokens,
      models: toModels(bucket),
    };
  }

  const turns: TurnUsage[] = turnOrder
    .filter(uid => turnUsage.has(uid))
    .map(uid => toTurn(uid, turnUsage.get(uid)!, humanTurns.get(uid)!, humanTimestamps.get(uid) ?? ''));

  const orphanBucket = turnUsage.get(ORPHAN_KEY);
  const unattributed = orphanBucket
    ? toTurn(ORPHAN_KEY, orphanBucket, '[unattributed — no originating question]', '')
    : null;

  // Totals cover attributed turns *and* unattributed usage; leaving the latter
  // out silently under-reports the session.
  const counted = unattributed ? [...turns, unattributed] : turns;
  const totals = counted.reduce(
    (acc, t) => ({
      totalApiCalls: acc.totalApiCalls + t.apiCalls,
      totalInput: acc.totalInput + t.inputTokens,
      totalOutput: acc.totalOutput + t.outputTokens,
      totalCacheCreation: acc.totalCacheCreation + t.cacheCreationTokens,
      totalCacheCreation5m: acc.totalCacheCreation5m + t.cacheCreation5mTokens,
      totalCacheCreation1h: acc.totalCacheCreation1h + t.cacheCreation1hTokens,
      totalCacheRead: acc.totalCacheRead + t.cacheReadTokens,
      totalThinking: acc.totalThinking + t.thinkingTokens,
    }),
    {
      totalApiCalls: 0, totalInput: 0, totalOutput: 0, totalCacheCreation: 0,
      totalCacheCreation5m: 0, totalCacheCreation1h: 0, totalCacheRead: 0, totalThinking: 0,
    }
  );

  // Aggregate model summary across all counted usage
  const globalModelMap = new Map<string, Omit<ModelUsage, 'model' | 'speed' | 'serviceTier'>>();
  for (const t of counted) {
    for (const mu of t.models) {
      const key = bucketKey(mu.model, mu.speed, mu.serviceTier);
      if (!globalModelMap.has(key)) globalModelMap.set(key, newModelStat());
      const g = globalModelMap.get(key)!;
      if (!g.date) g.date = mu.date;
      g.apiCalls              += mu.apiCalls;
      g.inputTokens           += mu.inputTokens;
      g.outputTokens          += mu.outputTokens;
      g.cacheCreationTokens   += mu.cacheCreationTokens;
      g.cacheCreation5mTokens += mu.cacheCreation5mTokens;
      g.cacheCreation1hTokens += mu.cacheCreation1hTokens;
      g.cacheReadTokens       += mu.cacheReadTokens;
      g.thinkingTokens        += mu.thinkingTokens;
      g.webSearchRequests     += mu.webSearchRequests;
      g.webFetchRequests      += mu.webFetchRequests;
    }
  }
  const modelSummary: ModelUsage[] = Array.from(globalModelMap.entries())
    .map(([key, mu]) => {
      const [model, speed, serviceTier] = key.split('\u0000');
      return { model, speed, serviceTier, ...mu };
    })
    .sort((a, b) => b.apiCalls - a.apiCalls);

  const sessionId = filepath.split('/').pop()!.replace('.jsonl', '');
  const date = entries.find(e => e.timestamp)?.timestamp?.slice(0, 10) ?? '';

  return { sessionId, projectPath: cwd, gitBranch, date, turns, unattributed, ...totals, modelSummary };
}
