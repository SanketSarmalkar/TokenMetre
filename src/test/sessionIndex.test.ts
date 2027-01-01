import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { SessionIndex, UsageAccumulator, localDay, readLinesFrom } from '../sessionIndex';
import { encodeProjectDir, findProjectDir, newestSessionFile } from '../projectPaths';
import { calcCost } from '../pricing';

const TS = '2026-09-07T10:00:00.000Z';

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tokenmetre-idx-'));
}

function userLine(text = 'q') {
  return JSON.stringify({
    type: 'user', uuid: 'u' + Math.random(), parentUuid: null, timestamp: TS,
    cwd: '/home/dev/proj', gitBranch: 'main',
    message: { content: [{ type: 'text', text }] },
  });
}

function assistantLine(msgId: string, over: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: 'assistant', uuid: 'a' + Math.random(), parentUuid: 'u1', timestamp: TS,
    message: {
      id: msgId, model: 'claude-opus-5', content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 },
        output_tokens_details: { thinking_tokens: 40 },
        service_tier: 'standard', speed: 'standard',
        ...(over.usage as object ?? {}),
      },
      ...(over.message as object ?? {}),
    },
  });
}

/** A small session: 2 questions, 3 responses, one of them split across lines. */
function sessionLines(): string[] {
  return [
    userLine('first'),
    assistantLine('m1'),
    assistantLine('m1'), // same response, second content block — must not double-count
    userLine('second'),
    assistantLine('m2'),
    assistantLine('m3'),
  ];
}

function write(file: string, lines: string[], trailingNewline = true): void {
  fs.writeFileSync(file, lines.join('\n') + (trailingNewline ? '\n' : ''), 'utf-8');
}

function append(file: string, lines: string[]): void {
  fs.appendFileSync(file, lines.join('\n') + '\n', 'utf-8');
}

// --- localDay ---------------------------------------------------------------

test('localDay buckets by local calendar day, not UTC', () => {
  const d = new Date('2026-09-07T22:30:00.000Z');
  const pad = (n: number) => String(n).padStart(2, '0');
  const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  assert.equal(localDay('2026-09-07T22:30:00.000Z'), expected);
});

test('localDay rejects an unparseable timestamp', () => {
  assert.equal(localDay('not a date'), '');
});

// --- readLinesFrom ----------------------------------------------------------

test('readLinesFrom stops at the last complete line', async () => {
  const dir = tmp();
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, 'one\ntwo\npartial-no-newline', 'utf-8');
  const seen: string[] = [];
  const offset = await readLinesFrom(file, 0, l => seen.push(l));
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(offset, 'one\ntwo\n'.length, 'partial line must not be consumed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readLinesFrom resumes from an offset without repeating lines', async () => {
  const dir = tmp();
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, 'one\ntwo\n', 'utf-8');
  const first: string[] = [];
  const offset = await readLinesFrom(file, 0, l => first.push(l));

  fs.appendFileSync(file, 'three\n', 'utf-8');
  const second: string[] = [];
  await readLinesFrom(file, offset, l => second.push(l));

  assert.deepEqual(first, ['one', 'two']);
  assert.deepEqual(second, ['three']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readLinesFrom handles multi-byte characters split across chunks', async () => {
  const dir = tmp();
  const file = path.join(dir, 's.jsonl');
  const line = '—'.repeat(50_000); // 3 bytes each, far larger than one read chunk
  fs.writeFileSync(file, line + '\n', 'utf-8');
  const seen: string[] = [];
  await readLinesFrom(file, 0, l => seen.push(l));
  assert.equal(seen.length, 1);
  assert.equal(seen[0], line);
  fs.rmSync(dir, { recursive: true, force: true });
});

// --- UsageAccumulator -------------------------------------------------------

test('accumulator counts one API call per message.id run', () => {
  const acc = new UsageAccumulator();
  for (const l of sessionLines()) acc.consumeLine(l);
  const buckets = acc.allBuckets();
  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].apiCalls, 3, 'm1 appears on two lines but is one call');
  assert.equal(acc.turns, 2);
});

test('accumulator splits cache creation by TTL', () => {
  const acc = new UsageAccumulator();
  acc.consumeLine(assistantLine('m1', {
    usage: { cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 700 } },
  }));
  const b = acc.allBuckets()[0];
  assert.equal(b.cacheCreation5mTokens, 300);
  assert.equal(b.cacheCreation1hTokens, 700);
  assert.equal(b.cacheCreationTokens, 1000);
});

test('accumulator keeps speed and tier in separate buckets', () => {
  const acc = new UsageAccumulator();
  acc.consumeLine(assistantLine('m1'));
  acc.consumeLine(assistantLine('m2', { usage: { speed: 'fast' } }));
  assert.equal(acc.allBuckets().length, 2);
});

test('accumulator hydrates from a stored entry without losing counts', () => {
  const acc = new UsageAccumulator();
  for (const l of sessionLines()) acc.consumeLine(l);

  const restored = UsageAccumulator.hydrate({
    file: 'x', sessionId: 'x', projectDir: 'x', projectPath: acc.projectPath, gitBranch: acc.gitBranch,
    firstTimestamp: acc.firstTimestamp, lastTimestamp: acc.lastTimestamp, turns: acc.turns,
    days: acc.toDays(), offset: 0, mtimeMs: 0, lastMsgId: acc.lastMsgId,
  });

  assert.equal(restored.turns, acc.turns);
  assert.equal(restored.lastMsgId, acc.lastMsgId);
  assert.deepEqual(restored.toDays(), acc.toDays());
});

test('hydrated accumulator does not recount a response split across the resume boundary', () => {
  // Resume lands mid-response: the same message.id appears on both sides.
  const first = new UsageAccumulator();
  first.consumeLine(assistantLine('m1'));

  const resumed = UsageAccumulator.hydrate({
    file: 'x', sessionId: 'x', projectDir: 'x', projectPath: '', gitBranch: '',
    firstTimestamp: first.firstTimestamp, lastTimestamp: first.lastTimestamp, turns: first.turns,
    days: first.toDays(), offset: 0, mtimeMs: 0, lastMsgId: first.lastMsgId,
  });
  resumed.consumeLine(assistantLine('m1'));

  assert.equal(resumed.allBuckets()[0].apiCalls, 1);
});

// --- SessionIndex -----------------------------------------------------------

function makeTree(): { root: string; projDir: string; file: string; store: string } {
  const root = tmp();
  const projDir = path.join(root, 'projects', '-home-dev-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const file = path.join(projDir, 'sess-a.jsonl');
  write(file, sessionLines());
  return { root, projDir, file, store: path.join(root, 'store', 'index.json') };
}

test('first refresh indexes every session', async () => {
  const { root, store } = makeTree();
  const idx = new SessionIndex(store);
  const stats = await idx.refresh(path.join(root, 'projects'));
  assert.equal(stats.scanned, 1);
  assert.equal(stats.added, 1);
  assert.equal(idx.entries().length, 1);
  assert.equal(idx.entries()[0].turns, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an unchanged file is skipped without reading a byte', async () => {
  const { root, store } = makeTree();
  const idx = new SessionIndex(store);
  await idx.refresh(path.join(root, 'projects'));
  const second = await idx.refresh(path.join(root, 'projects'));
  assert.equal(second.reused, 1);
  assert.equal(second.bytesRead, 0, 'unchanged files must not be re-read');
  fs.rmSync(root, { recursive: true, force: true });
});

test('an appended file reads only the new bytes', async () => {
  const { root, file, store } = makeTree();
  const projects = path.join(root, 'projects');
  const idx = new SessionIndex(store);
  await idx.refresh(projects);

  const added = [userLine('third'), assistantLine('m4')];
  append(file, added);
  const stats = await idx.refresh(projects);

  const addedBytes = added.join('\n').length + 1;
  assert.equal(stats.bytesRead, addedBytes, 'must not re-read the existing prefix');
  assert.equal(idx.entries()[0].turns, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

test('incremental indexing matches a from-scratch index exactly', async () => {
  const { root, file, store } = makeTree();
  const projects = path.join(root, 'projects');

  const incremental = new SessionIndex(store);
  await incremental.refresh(projects);
  append(file, [userLine('third'), assistantLine('m4')]);
  await incremental.refresh(projects);
  append(file, [assistantLine('m5', { usage: { speed: 'fast' } })]);
  await incremental.refresh(projects);

  const scratch = new SessionIndex(path.join(root, 'store', 'scratch.json'));
  await scratch.refresh(projects);

  assert.deepEqual(incremental.entries()[0].days, scratch.entries()[0].days);
  assert.equal(incremental.entries()[0].turns, scratch.entries()[0].turns);
  assert.equal(
    calcCost(Object.values(incremental.entries()[0].days).flat()),
    calcCost(Object.values(scratch.entries()[0].days).flat()),
  );
  fs.rmSync(root, { recursive: true, force: true });
});

test('a rewritten (shorter) file is reparsed rather than resumed', async () => {
  const { root, file, store } = makeTree();
  const projects = path.join(root, 'projects');
  const idx = new SessionIndex(store);
  await idx.refresh(projects);
  assert.equal(idx.entries()[0].turns, 2);

  write(file, [userLine('only one')]);
  await idx.refresh(projects);
  assert.equal(idx.entries()[0].turns, 1, 'stale counts must not survive a rewrite');
  assert.equal(idx.entries()[0].days['2026-09-07']?.length ?? 0, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a deleted session drops out of the index', async () => {
  const { root, file, store } = makeTree();
  const projects = path.join(root, 'projects');
  const idx = new SessionIndex(store);
  await idx.refresh(projects);

  fs.rmSync(file);
  const stats = await idx.refresh(projects);
  assert.equal(stats.removed, 1);
  assert.equal(idx.entries().length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the index survives a restart via its storage file', async () => {
  const { root, store } = makeTree();
  const projects = path.join(root, 'projects');
  await new SessionIndex(store).refresh(projects);

  const reopened = new SessionIndex(store);
  await reopened.load();
  assert.equal(reopened.entries().length, 1);

  const stats = await reopened.refresh(projects);
  assert.equal(stats.reused, 1, 'a persisted index must not re-read on restart');
  fs.rmSync(root, { recursive: true, force: true });
});

test('an index written by an older version is discarded', async () => {
  const { root, store } = makeTree();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, JSON.stringify({ version: 0, sessions: [{ file: 'ghost' }] }), 'utf-8');

  const idx = new SessionIndex(store);
  await idx.load();
  assert.equal(idx.entries().length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a corrupt index file does not break startup', async () => {
  const { root, store } = makeTree();
  fs.mkdirSync(path.dirname(store), { recursive: true });
  fs.writeFileSync(store, '{ not json', 'utf-8');

  const idx = new SessionIndex(store);
  const stats = await idx.refresh(path.join(root, 'projects'));
  assert.equal(stats.added, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a missing projects directory yields an empty index', async () => {
  const root = tmp();
  const idx = new SessionIndex(path.join(root, 'index.json'));
  const stats = await idx.refresh(path.join(root, 'does-not-exist'));
  assert.equal(stats.scanned, 0);
  assert.deepEqual(idx.entries(), []);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a session being written right now indexes its complete lines only', async () => {
  const { root, file, store } = makeTree();
  const projects = path.join(root, 'projects');
  fs.appendFileSync(file, '{"type":"assistant","messa', 'utf-8'); // half-written line
  const idx = new SessionIndex(store);
  await idx.refresh(projects);
  assert.equal(Object.values(idx.entries()[0].days).flat()[0].apiCalls, 3);

  // Completing the line makes it count on the next pass.
  fs.appendFileSync(file, 'ge":{}}\n' , 'utf-8');
  await idx.refresh(projects);
  assert.equal(Object.values(idx.entries()[0].days).flat()[0].apiCalls, 3);
  fs.rmSync(root, { recursive: true, force: true });
});

test('period queries select by local day', async () => {
  const { root, store } = makeTree();
  const idx = new SessionIndex(store);
  await idx.refresh(path.join(root, 'projects'));
  const day = Object.keys(idx.entries()[0].days)[0];

  assert.equal(idx.sessionsInPeriod(day).length, 1);
  assert.equal(idx.sessionsInPeriod(day.slice(0, 7)).length, 1);
  assert.equal(idx.sessionsInPeriod(day.slice(0, 4)).length, 1);
  assert.equal(idx.sessionsInPeriod('1999').length, 0);
  assert.equal(idx.bucketsInPeriod(day).length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

// --- project path helpers ---------------------------------------------------

test('encodeProjectDir mirrors the Claude Code directory naming', () => {
  assert.equal(encodeProjectDir('/home/dev/proj'), '-home-dev-proj');
});

test('findProjectDir resolves via the encoded name', () => {
  const { root, projDir } = makeTree();
  assert.equal(findProjectDir('/home/dev/proj', path.join(root, 'projects')), projDir);
  fs.rmSync(root, { recursive: true, force: true });
});

test('findProjectDir falls back to the recorded cwd when the name does not encode', () => {
  const root = tmp();
  const projects = path.join(root, 'projects');
  const odd = path.join(projects, 'some-other-name');
  fs.mkdirSync(odd, { recursive: true });
  write(path.join(odd, 's.jsonl'), sessionLines());

  assert.equal(findProjectDir('/home/dev/proj', projects), odd);
  assert.equal(findProjectDir('/nowhere', projects), undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

test('newestSessionFile picks the most recently touched log', () => {
  const { root, projDir } = makeTree();
  const older = path.join(projDir, 'sess-a.jsonl');
  const newer = path.join(projDir, 'sess-b.jsonl');
  write(newer, sessionLines());
  fs.utimesSync(older, new Date(1e9), new Date(1e9));

  assert.equal(newestSessionFile(projDir), newer);
  assert.equal(newestSessionFile(path.join(root, 'nope')), undefined);
  fs.rmSync(root, { recursive: true, force: true });
});
