import * as fs from 'fs';

const CHUNK_BYTES = 1 << 20;

/**
 * Stream complete lines from `start`, returning the offset just past the last
 * complete line. A trailing partial line (a log being written right now) is left
 * unconsumed so the next pass sees it whole.
 *
 * Lines arrive as Buffers because logs reach hundreds of megabytes with single
 * lines over 10 MB: most of those are irrelevant, and can be rejected without
 * ever being decoded.
 */
export async function readRawLines(
  file: string,
  start: number,
  onLine: (line: Buffer) => void,
  onPartial?: (rest: Buffer) => void
): Promise<number> {
  let consumed = start;
  // Pieces of a line still waiting for its newline. Joined once, at the end, so
  // a long line costs one copy rather than one per chunk.
  let parts: Buffer[] = [];
  let partial = 0;

  const stream = fs.createReadStream(file, { start, highWaterMark: CHUNK_BYTES });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    let nl: number;
    while ((nl = chunk.indexOf(0x0a, from)) !== -1) {
      const tail = chunk.subarray(from, nl);
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      consumed += partial + tail.length + 1;
      parts = [];
      partial = 0;
      from = nl + 1;
      onLine(line);
    }
    if (from < chunk.length) {
      parts.push(chunk.subarray(from));
      partial += chunk.length - from;
    }
  }
  if (partial && onPartial) onPartial(Buffer.concat(parts));
  return consumed;
}

/** `readRawLines`, decoded. */
export function readLinesFrom(
  file: string,
  start: number,
  onLine: (line: string) => void
): Promise<number> {
  return readRawLines(file, start, b => onLine(b.toString('utf-8')));
}
