import * as path from 'path';
import { localDay } from './format';
import { readRawLines } from './lineReader';
import { Call, ModelUsage, RawUsage, SYNTHETIC_MODEL, isTaskNotification, toBuckets, toCall } from './usage';

interface ContentItem {
  type: string;
  id?: string;
  name?: string;
  text?: string;
}

interface Entry {
  type?: string;
  subtype?: string;
  uuid?: string;
  parentUuid?: string | null;
  logicalParentUuid?: string | null;
  isMeta?: boolean;
  timestamp?: string;
  cwd?: string;
  gitBranch?: string;
  aiTitle?: string;
  message?: {
    id?: string;
    model?: string;
    content?: string | ContentItem[];
    usage?: RawUsage;
  };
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
  /** `tool_use` ids issued in this turn that launched subagents. */
  agentToolUseIds: string[];
}

export interface SessionReport {
  sessionId: string;
  title: string;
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
  /** Every counted call in log order, for the context-size chart. */
  calls: Call[];
  /** Calls skipped because an earlier session already accounts for them. */
  inheritedCalls: number;
}

export interface ParseOptions {
  /** `message.id`s that belong to another session — see `IndexedSession.inherited`. */
  exclude?: ReadonlySet<string>;
}

const LAUNCHES_AGENT = new Set(['Agent', 'Task']);

function items(entry: Entry): ContentItem[] {
  const content = entry.message?.content;
  return Array.isArray(content) ? content : [];
}

function getText(entry: Entry): string {
  const content = entry.message?.content;
  if (typeof content === 'string') return content.trim();
  return items(entry)
    .filter(c => c.type === 'text' && c.text)
    .map(c => c.text!)
    .join(' ')
    .trim();
}

function getQuestionLabel(entry: Entry): string {
  const text = getText(entry);
  const cmdMatch = text.match(/<command-name>([^<]+)<\/command-name>/);
  if (cmdMatch) {
    const cmd = cmdMatch[1].trim();
    const argsMatch = text.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return argsMatch ? `${cmd} ${argsMatch[1].trim()}` : cmd;
  }
  if (text.includes('This session is being continued')) return '[context continuation]';
  return text.replace(/\n/g, ' ') || '[empty]';
}

interface Turn {
  question: string;
  timestamp: string;
  calls: Call[];
  answerParts: string[];
  agentToolUseIds: string[];
}

const newTurn = (question: string, timestamp: string): Turn =>
  ({ question, timestamp, calls: [], answerParts: [], agentToolUseIds: [] });

function toTurnUsage(t: Turn): TurnUsage {
  const sum = (pick: (c: Call) => number) => t.calls.reduce((s, c) => s + pick(c), 0);
  return {
    question: t.question,
    answer: t.answerParts.join('\n\n').trim(),
    timestamp: t.timestamp,
    apiCalls: t.calls.length,
    inputTokens: sum(c => c.input),
    outputTokens: sum(c => c.output),
    cacheCreationTokens: sum(c => c.write5m + c.write1h),
    cacheCreation5mTokens: sum(c => c.write5m),
    cacheCreation1hTokens: sum(c => c.write1h),
    cacheReadTokens: sum(c => c.read),
    thinkingTokens: sum(c => c.thinking),
    models: toBuckets(t.calls),
    agentToolUseIds: t.agentToolUseIds,
  };
}

/**
 * Read a session log and attribute every API call to the question behind it.
 *
 * The file is streamed and only the parent links are kept for every record;
 * logs run to hundreds of megabytes, mostly tool output this never looks at.
 */
export async function parseSession(filepath: string, opts: ParseOptions = {}): Promise<SessionReport> {
  const parents = new Map<string, string | null>();
  const turns = new Map<string, Turn>();
  const assistants: Array<{ entry: Entry; text: string }> = [];
  let cwd = '';
  let gitBranch = '';
  let title = '';
  let firstTimestamp = '';

  const consume = (line: Buffer) => {
    if (line.length === 0) return;
    let e: Entry;
    try {
      e = JSON.parse(line.toString('utf-8')) as Entry;
    } catch { return; /* skip malformed lines */ }
    if (!e || typeof e !== 'object') return;

    if (e.type === 'ai-title' && e.aiTitle) title = e.aiTitle;
    if (!cwd && e.cwd) cwd = e.cwd;
    if (!gitBranch && e.gitBranch) gitBranch = e.gitBranch;
    if (!firstTimestamp && e.timestamp) firstTimestamp = e.timestamp;
    // Compaction restarts the chain with a null parent and keeps the real one aside.
    if (e.uuid) parents.set(e.uuid, e.parentUuid ?? e.logicalParentUuid ?? null);

    if (e.type === 'user' && e.uuid && !e.isMeta && !isTaskNotification(e.message?.content) &&
        !items(e).some(c => c.type === 'tool_result')) {
      turns.set(e.uuid, newTurn(getQuestionLabel(e), e.timestamp ?? ''));
    } else if (e.type === 'assistant' && e.message?.usage) {
      // Tool inputs can be whole files; keep only what attribution needs.
      const text = getText(e);
      e.message.content = items(e)
        .filter(c => c.type === 'tool_use')
        .map(c => ({ type: c.type, id: c.id, name: c.name }));
      assistants.push({ entry: e, text });
    }
  };
  await readRawLines(filepath, 0, consume, consume);

  // Walked iteratively: one question can lead to thousands of chained records.
  const ancestors = new Map<string, string | null>();
  const findTurn = (start: string | null | undefined): string | null => {
    const path: string[] = [];
    let at = start ?? null;
    let found: string | null = null;
    while (at) {
      const known = ancestors.get(at);
      if (known !== undefined) { found = known; break; }
      if (turns.has(at)) { found = at; break; }
      ancestors.set(at, null); // also stops a cycle in a damaged log
      path.push(at);
      at = parents.get(at) ?? null;
    }
    for (const p of path) ancestors.set(p, found);
    return found;
  };

  const orphan = newTurn('[unattributed — no originating question]', '');
  const calls: Call[] = [];
  const seen = new Set<string>();
  const skipped = new Set<string>();

  for (const { entry: e, text } of assistants) {
    const msg = e.message!;
    const id = msg.id ?? '';
    const turnId = findTurn(e.parentUuid);
    const turn = turnId ? turns.get(turnId)! : orphan;

    // Claude Code writes one content block per line, with lines of the same
    // response sharing `message.id` and repeating identical usage. Collect the
    // answer text from every line, but count usage only once per message.
    if (text) turn.answerParts.push(text);
    for (const c of items(e)) {
      if (c.id && c.name && LAUNCHES_AGENT.has(c.name)) turn.agentToolUseIds.push(c.id);
    }

    if (msg.model === SYNTHETIC_MODEL) continue;
    if (id && opts.exclude?.has(id)) { skipped.add(id); continue; }
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);

    const call = toCall(msg, msg.usage!, Date.parse(e.timestamp ?? ''), e.gitBranch ?? '');
    turn.calls.push(call);
    calls.push(call);
  }

  const total = toTurnUsage({ ...orphan, calls });

  return {
    sessionId: path.basename(filepath, '.jsonl'),
    title,
    projectPath: cwd,
    gitBranch,
    date: localDay(firstTimestamp),
    turns: Array.from(turns.values()).filter(t => t.calls.length > 0).map(toTurnUsage),
    unattributed: orphan.calls.length ? toTurnUsage(orphan) : null,
    // Totals cover attributed turns *and* unattributed usage; leaving the latter
    // out silently under-reports the session.
    totalApiCalls: total.apiCalls,
    totalInput: total.inputTokens,
    totalOutput: total.outputTokens,
    totalCacheCreation: total.cacheCreationTokens,
    totalCacheCreation5m: total.cacheCreation5mTokens,
    totalCacheCreation1h: total.cacheCreation1hTokens,
    totalCacheRead: total.cacheReadTokens,
    totalThinking: total.thinkingTokens,
    modelSummary: total.models,
    calls,
    inheritedCalls: skipped.size,
  };
}
