import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { UsageAccumulator, readLinesFrom } from './sessionIndex';
import { findProjectDir, newestSessionFile } from './projectPaths';
import { calcCost, fmtCost } from './pricing';

/**
 * Live token/cost meter for the session running in this window.
 *
 * Tails the active session log rather than reparsing it: each filesystem event
 * reads only the bytes appended since the last update.
 */

const DEBOUNCE_MS = 400;
/** Backstop in case inotify misses an event (network mounts, editor rewrites). */
const POLL_MS = 15_000;

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export class LiveMeter implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private watcher: fs.FSWatcher | undefined;
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;

  private projectDir: string | undefined;
  private file: string | undefined;
  private acc = new UsageAccumulator();
  private offset = 0;
  private updating = false;
  private pendingUpdate = false;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'TokenMetre';
    this.item.command = 'claudeTokens.openActiveSession';
  }

  /** Resolve the active session and begin watching. Safe to call repeatedly. */
  async start(): Promise<void> {
    this.stopWatching();

    if (!this.enabled()) {
      this.item.hide();
      return;
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    this.projectDir = folder ? findProjectDir(folder.uri.fsPath) : undefined;
    if (!this.projectDir) {
      this.item.hide();
      return;
    }

    await this.rescan();

    try {
      this.watcher = fs.watch(this.projectDir, () => this.scheduleUpdate());
    } catch { /* watching is best-effort; the poll below still covers us */ }
    this.poll = setInterval(() => this.scheduleUpdate(), POLL_MS);
  }

  activeFile(): string | undefined {
    return this.file;
  }

  private enabled(): boolean {
    return vscode.workspace.getConfiguration('tokenMetre').get<boolean>('statusBar.enabled', true);
  }

  private scheduleUpdate(): void {
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.rescan(), DEBOUNCE_MS);
  }

  /**
   * Read whatever has been appended since last time. A new session file, or one
   * that shrank, resets the accumulator and starts over.
   */
  private async rescan(): Promise<void> {
    // Filesystem events can arrive faster than a read completes; coalesce them
    // so two passes never consume from the same offset concurrently.
    if (this.updating) {
      this.pendingUpdate = true;
      return;
    }
    this.updating = true;
    try {
      if (!this.projectDir) return;
      const file = newestSessionFile(this.projectDir);
      if (!file) {
        this.item.hide();
        return;
      }

      let size = 0;
      try {
        size = (await fs.promises.stat(file)).size;
      } catch {
        this.item.hide();
        return;
      }

      if (file !== this.file || size < this.offset) {
        this.file = file;
        this.acc = new UsageAccumulator();
        this.offset = 0;
      }
      if (size > this.offset) {
        this.offset = await readLinesFrom(file, this.offset, line => this.acc.consumeLine(line));
      }
      this.render();
    } catch {
      // A transient read error shouldn't tear down the meter; the next poll retries.
    } finally {
      this.updating = false;
      if (this.pendingUpdate) {
        this.pendingUpdate = false;
        this.scheduleUpdate();
      }
    }
  }

  private render(): void {
    const buckets = this.acc.allBuckets();
    if (buckets.length === 0) {
      this.item.hide();
      return;
    }

    const total = calcCost(buckets);
    const tokens = buckets.reduce(
      (s, b) => s + b.inputTokens + b.cacheCreationTokens + b.cacheReadTokens + b.outputTokens, 0);
    const output = buckets.reduce((s, b) => s + b.outputTokens, 0);
    const thinking = buckets.reduce((s, b) => s + b.thinkingTokens, 0);
    const calls = buckets.reduce((s, b) => s + b.apiCalls, 0);

    const format = vscode.workspace.getConfiguration('tokenMetre')
      .get<string>('statusBar.format', 'both');
    const cost = fmtCost(total);
    const tok = fmtTokens(tokens);
    this.item.text =
      format === 'cost'   ? `$(pulse) ${cost}`
      : format === 'tokens' ? `$(pulse) ${tok}`
      : `$(pulse) ${cost} · ${tok}`;

    const models = Array.from(new Set(buckets.map(b => b.model.replace(/^claude-/, '')))).join(', ');
    const md = new vscode.MarkdownString(
      `**TokenMetre — this session**\n\n` +
      `Est. cost: ${cost}\n\n` +
      `Turns: ${this.acc.turns} · API calls: ${calls}\n\n` +
      `Total tokens: ${tokens.toLocaleString()}\n\n` +
      `Output: ${output.toLocaleString()} (${thinking.toLocaleString()} thinking)\n\n` +
      `Models: ${models}\n\n` +
      `_Click to open the full report._`
    );
    this.item.tooltip = md;
    this.item.show();
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    if (this.poll) clearInterval(this.poll);
    this.poll = undefined;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = undefined;
  }

  dispose(): void {
    this.stopWatching();
    this.item.dispose();
  }
}
