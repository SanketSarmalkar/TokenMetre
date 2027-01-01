import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseSession, SessionReport } from '../sessionParser';

let seq = 0;

/** Write entries to a temp .jsonl and parse it, the way the extension would. */
async function parse(entries: unknown[]): Promise<SessionReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenmetre-'));
  const file = path.join(dir, `session-${seq++}.jsonl`);
  fs.writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n'), 'utf-8');
  try {
    return await parseSession(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const TS = '2026-09-07T10:00:00.000Z';

function user(uuid: string, text: string, over: Record<string, unknown> = {}) {
  return {
    type: 'user', uuid, parentUuid: null, timestamp: TS,
    cwd: '/home/dev/proj', gitBranch: 'main',
    message: { content: [{ type: 'text', text }] },
    ...over,
  };
}

function usage(over: Record<string, unknown> = {}) {
  return {
    input_tokens: 10,
    output_tokens: 100,
    cache_read_input_tokens: 1000,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
    output_tokens_details: { thinking_tokens: 40 },
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: 'standard',
    speed: 'standard',
    ...over,
  };
}

function assistant(
  uuid: string, parentUuid: string, msgId: string,
  content: unknown[], over: Record<string, unknown> = {}
) {
  return {
    type: 'assistant', uuid, parentUuid, timestamp: TS,
    message: { id: msgId, model: 'claude-opus-5', content, usage: usage(), ...(over.message as object ?? {}) },
    ...over,
  };
}

// --- Answer capture ---------------------------------------------------------

test('captures Claude reply text for a turn', async () => {
  const r = await parse([
    user('u1', 'what is this'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'It is a parser.' }]),
  ]);
  assert.equal(r.turns.length, 1);
  assert.equal(r.turns[0].question, 'what is this');
  assert.equal(r.turns[0].answer, 'It is a parser.');
});

test('joins reply text split across lines sharing one message.id', async () => {
  // Claude Code writes one content block per line; lines of the same response
  // share message.id and repeat identical usage.
  const r = await parse([
    user('u1', 'explain'),
    assistant('a1', 'u1', 'm1', [{ type: 'thinking', thinking: 'hmm' }]),
    assistant('a2', 'a1', 'm1', [{ type: 'text', text: 'First part.' }]),
    assistant('a3', 'a2', 'm1', [{ type: 'text', text: 'Second part.' }]),
  ]);
  assert.equal(r.turns[0].answer, 'First part.\n\nSecond part.');
});

test('thinking blocks are excluded from the visible answer', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'thinking', thinking: 'internal reasoning' }]),
    assistant('a2', 'a1', 'm1', [{ type: 'text', text: 'visible' }]),
  ]);
  assert.equal(r.turns[0].answer, 'visible');
});

test('a tool-only turn has an empty answer rather than junk', async () => {
  const r = await parse([
    user('u1', 'run it'),
    assistant('a1', 'u1', 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
  ]);
  assert.equal(r.turns[0].answer, '');
});

test('answers accumulate across several replies in one turn', async () => {
  const r = await parse([
    user('u1', 'do a then b'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'Doing a.' }]),
    assistant('a2', 'a1', 'm2', [{ type: 'text', text: 'Doing b.' }]),
  ]);
  assert.equal(r.turns[0].answer, 'Doing a.\n\nDoing b.');
  assert.equal(r.turns[0].apiCalls, 2);
});

test('each turn keeps its own answer', async () => {
  const r = await parse([
    user('u1', 'first'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'reply one' }]),
    user('u2', 'second', { parentUuid: 'a1' }),
    assistant('a2', 'u2', 'm2', [{ type: 'text', text: 'reply two' }]),
  ]);
  assert.equal(r.turns.length, 2);
  assert.equal(r.turns[0].answer, 'reply one');
  assert.equal(r.turns[1].answer, 'reply two');
});

// --- Usage accounting -------------------------------------------------------

test('usage is counted once per message.id despite repeated lines', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'thinking', thinking: 'x' }]),
    assistant('a2', 'a1', 'm1', [{ type: 'text', text: 'y' }]),
  ]);
  assert.equal(r.turns[0].apiCalls, 1);
  assert.equal(r.turns[0].outputTokens, 100);
  assert.equal(r.totalOutput, 100);
});

test('splits cache creation by TTL', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'a' }], {
      message: {
        id: 'm1', model: 'claude-opus-5', content: [{ type: 'text', text: 'a' }],
        usage: usage({ cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 700 } }),
      },
    }),
  ]);
  assert.equal(r.turns[0].cacheCreation5mTokens, 300);
  assert.equal(r.turns[0].cacheCreation1hTokens, 700);
  assert.equal(r.turns[0].cacheCreationTokens, 1000);
  assert.equal(r.totalCacheCreation5m, 300);
  assert.equal(r.totalCacheCreation1h, 700);
});

test('legacy flat cache_creation_input_tokens bills as 5m', async () => {
  const r = await parse([
    user('u1', 'q'),
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: TS,
      message: {
        id: 'm1', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'a' }],
        usage: { input_tokens: 5, output_tokens: 10, cache_creation_input_tokens: 800, cache_read_input_tokens: 0 },
      },
    },
  ]);
  assert.equal(r.turns[0].cacheCreation5mTokens, 800);
  assert.equal(r.turns[0].cacheCreation1hTokens, 0);
});

test('captures thinking tokens', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'a' }]),
  ]);
  assert.equal(r.turns[0].thinkingTokens, 40);
  assert.equal(r.totalThinking, 40);
});

test('buckets split by speed and service tier', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'a' }]),
    {
      type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: TS,
      message: {
        id: 'm2', model: 'claude-opus-5', content: [{ type: 'text', text: 'b' }],
        usage: usage({ speed: 'fast' }),
      },
    },
  ]);
  const buckets = r.turns[0].models;
  assert.equal(buckets.length, 2, 'same model at two speeds must not merge');
  assert.deepEqual(buckets.map(b => b.speed).sort(), ['fast', 'standard']);
  assert.ok(buckets.every(b => b.model === 'claude-opus-5'));
});

test('same model, same speed and tier stays one bucket', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'a' }]),
    assistant('a2', 'a1', 'm2', [{ type: 'text', text: 'b' }]),
  ]);
  assert.equal(r.turns[0].models.length, 1);
  assert.equal(r.turns[0].models[0].apiCalls, 2);
});

test('bucket carries the date of its first call for date-ranged pricing', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'a' }]),
  ]);
  assert.equal(r.turns[0].models[0].date, '2026-09-07');
});

test('counts server tool requests', async () => {
  const r = await parse([
    user('u1', 'q'),
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: TS,
      message: {
        id: 'm1', model: 'claude-opus-5', content: [{ type: 'text', text: 'a' }],
        usage: usage({ server_tool_use: { web_search_requests: 3, web_fetch_requests: 2 } }),
      },
    },
  ]);
  assert.equal(r.turns[0].models[0].webSearchRequests, 3);
  assert.equal(r.turns[0].models[0].webFetchRequests, 2);
});

// --- Attribution ------------------------------------------------------------

test('usage with no reachable question is reported, not dropped', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'attributed' }]),
    assistant('a2', 'missing-parent', 'm2', [{ type: 'text', text: 'orphan' }]),
  ]);
  assert.equal(r.turns.length, 1, 'orphan usage must not inflate the turn count');
  assert.ok(r.unattributed, 'orphan usage must be exposed');
  assert.equal(r.unattributed!.outputTokens, 100);
  // v1 dropped orphan tokens from the totals entirely.
  assert.equal(r.totalOutput, 200);
  assert.equal(r.totalApiCalls, 2);
});

test('unattributed usage appears in the model summary', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }]),
    assistant('a2', 'missing-parent', 'm2', [{ type: 'text', text: 'orphan' }]),
  ]);
  const total = r.modelSummary.reduce((s, m) => s + m.apiCalls, 0);
  assert.equal(total, 2);
});

test('unattributed is null when everything is attributed', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }]),
  ]);
  assert.equal(r.unattributed, null);
});

test('usage is attributed through a chain of tool calls', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }]),
    { type: 'user', uuid: 'tr1', parentUuid: 'a1', timestamp: TS, message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
    assistant('a2', 'tr1', 'm2', [{ type: 'text', text: 'done' }]),
  ]);
  assert.equal(r.turns.length, 1, 'tool_result is not a new question');
  assert.equal(r.turns[0].apiCalls, 2);
  assert.equal(r.turns[0].answer, 'done');
});

test('meta entries are not treated as questions', async () => {
  const r = await parse([
    { type: 'user', uuid: 'meta1', parentUuid: null, isMeta: true, timestamp: TS, message: { content: [{ type: 'text', text: 'system note' }] } },
    user('u1', 'real question', { parentUuid: 'meta1' }),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }]),
  ]);
  assert.equal(r.turns.length, 1);
  assert.equal(r.turns[0].question, 'real question');
});

// --- Robustness -------------------------------------------------------------

test('malformed lines are skipped without losing the rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenmetre-'));
  const file = path.join(dir, 'broken.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify(user('u1', 'q')),
    '{ this is not json',
    '',
    JSON.stringify(assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }])),
  ].join('\n'), 'utf-8');
  try {
    const r = await parseSession(file);
    assert.equal(r.turns.length, 1);
    assert.equal(r.turns[0].answer, 'ok');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a session with no assistant entries yields no turns', async () => {
  const r = await parse([user('u1', 'unanswered')]);
  assert.equal(r.turns.length, 0);
  assert.equal(r.totalApiCalls, 0);
  assert.equal(r.unattributed, null);
});

test('project path and git branch are picked up', async () => {
  const r = await parse([
    user('u1', 'q'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }]),
  ]);
  assert.equal(r.projectPath, '/home/dev/proj');
  assert.equal(r.gitBranch, 'main');
  assert.equal(r.date, '2026-09-07');
});

test('slash commands render as the command label', async () => {
  const r = await parse([
    user('u1', '<command-name>/review</command-name><command-args>src/</command-args>'),
    assistant('a1', 'u1', 'm1', [{ type: 'text', text: 'ok' }]),
  ]);
  assert.equal(r.turns[0].question, '/review src/');
});
