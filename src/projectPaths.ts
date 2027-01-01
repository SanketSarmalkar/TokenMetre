import * as fs from 'fs';
import * as path from 'path';
import { projectsDir } from './sessionIndex';

/** Claude Code encodes a project's cwd by replacing path separators with `-`. */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[/\\]/g, '-');
}

/** First `cwd` recorded in a project directory, used to confirm a match. */
export function readProjectCwd(dir: string): string {
  try {
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl'));
    if (files.length === 0) return '';
    const head = fs.readFileSync(path.join(dir, files[0]), 'utf-8').split('\n').slice(0, 20);
    for (const line of head) {
      try {
        const obj = JSON.parse(line) as { cwd?: string };
        if (obj.cwd) return obj.cwd;
      } catch { /* keep looking */ }
    }
  } catch { /* unreadable */ }
  return '';
}

/** The Claude Code project directory for a workspace folder, if one exists. */
export function findProjectDir(cwd: string, root = projectsDir()): string | undefined {
  const direct = path.join(root, encodeProjectDir(cwd));
  if (fs.existsSync(direct)) return direct;

  // The encoding is lossy for some paths; fall back to matching on recorded cwd.
  try {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, d.name);
      if (readProjectCwd(dir) === cwd) return dir;
    }
  } catch { /* no projects dir */ }
  return undefined;
}

/** Most recently modified session log in a project directory. */
export function newestSessionFile(dir: string): string | undefined {
  try {
    let best: { file: string; mtimeMs: number } | undefined;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      const mtimeMs = fs.statSync(file).mtimeMs;
      if (!best || mtimeMs > best.mtimeMs) best = { file, mtimeMs };
    }
    return best?.file;
  } catch {
    return undefined;
  }
}
