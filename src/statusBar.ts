import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { budgetAlerts, currentWindow, spend } from './analytics';
import { PricedIndex, budgets } from './dashboard';
import { fmtTokens, shortModel } from './format';
import { calcCost, fmtCost } from './pricing';
import { findProjectDir, newestSessionFile } from './projectPaths';
import { IndexedSession, sessionCalls } from './sessionIndex';
import { promptTokens, toBuckets, totalTokens } from './usage';

/**
 * Live token/cost meter for the session running in this window, and the place
 * budget warnings come from. Each filesystem event reads only the bytes appended
 * to the session's logs, its subagents' included.
 */

const DEBOUNCE_MS = 400;
/**
 * Backstop for missed events, and how subagent activity is noticed: their logs
 * sit in a subdirectory the watcher doesn't cover.
 */
const POLL_MS = 15_000;
const ANNOUNCED_KEY = 'budgetAlerts';

export class LiveMeter implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private watcher: fs.FSWatcher | undefined;
  private poll: NodeJS.Timeout | undefined;
  private debounce: NodeJS.Timeout | undefined;

  private projectDir: string | undefined;
  private file: string | undefined;
  private updating = false;
  private pendingUpdate = false;

  constructor(
    private readonly priced: PricedIndex,
    private readonly state: vscode.Memento,
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.item.name = 'TokenMetre';
    this.item.command = 'claudeTokens.openActiveSession';
  }

  /** Resolve the active session and begin watching. Safe to call repeatedly. */
  async start(): Promise<void> {
    this.stopWatching();
    const config = vscode.workspace.getConfiguration('tokenMetre');
    if (!config.get<boolean>('statusBar.enabled', true)) {
      this.item.hide();
      return;
    }

    const folder = vscode.workspace.workspaceFolders?.[0];
    this.projectDir = folder ? findProjectDir(folder.uri.fsPath) : undefined;
    if (!this.projectDir) {
      this.item.hide();
      return;
    }

    // Watch before the first read, which can take a while on a large session.
    try {
      this.watcher = fs.watch(this.projectDir, () => this.scheduleUpdate());
      this.watcher.on('error', () => { /* directory removed; the poll covers us */ });
    } catch { /* watching is best-effort; the poll below still covers us */ }
    this.poll = setInterval(() => this.scheduleUpdate(), POLL_MS);
    await this.update();
  }

  activeFile(): string | undefined {
    return this.file;
  }

  private scheduleUpdate(): void {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.update(), DEBOUNCE_MS);
  }

  private async update(): Promise<void> {
    // Filesystem events can arrive faster than a read completes; coalesce them.
    if (this.updating) {
      this.pendingUpdate = true;
      return;
    }
    this.updating = true;
    try {
      const dir = this.projectDir;
      const file = dir && newestSessionFile(dir);
      this.file = file;
      if (!dir || !file) {
        this.item.hide();
        return;
      }
      const sessionId = path.basename(file, '.jsonl');
      await this.priced.index.refreshSession(dir, sessionId);
      const session = this.priced.index.session(dir, sessionId);
      if (session) this.render(session);
      else this.item.hide();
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

  private render(session: IndexedSession): void {
    const buckets = toBuckets(sessionCalls(session));
    if (buckets.length === 0) {
      this.item.hide();
      return;
    }

    const cost = fmtCost(calcCost(buckets));
    const tokens = buckets.reduce((s, b) => s + totalTokens(b), 0);
    const format = vscode.workspace.getConfiguration('tokenMetre').get<string>('statusBar.format', 'both');
    this.item.text =
      format === 'cost'   ? `$(pulse) ${cost}`
      : format === 'tokens' ? `$(pulse) ${fmtTokens(tokens)}`
      : `$(pulse) ${cost} · ${fmtTokens(tokens)}`;

    const output = buckets.reduce((s, b) => s + b.outputTokens, 0);
    const calls = buckets.reduce((s, b) => s + b.apiCalls, 0);
    const models = Array.from(new Set(buckets.map(b => shortModel(b.model)))).join(', ');
    const lastCall = session.calls[session.calls.length - 1];
    const lines = [
      '**TokenMetre: this session**',
      `${cost} · ${session.turns} turn${session.turns === 1 ? '' : 's'} · ${calls} API calls`,
      `${tokens.toLocaleString()} tokens, ${output.toLocaleString()} of them output`,
    ];
    if (lastCall) lines.push(`Context now: ${fmtTokens(promptTokens(lastCall))} tokens`);
    if (session.agents.length) {
      lines.push(`Subagents: ${session.agents.length}, ` +
        fmtCost(calcCost(toBuckets(session.agents.flatMap(a => a.calls)))));
    }
    lines.push(`Models: ${models}`);

    // Totals across projects mean nothing until every project has been read.
    this.item.backgroundColor = undefined;
    if (this.priced.index.complete) {
      const now = Date.now();
      const all = this.priced.calls();
      const s = spend(all, now);
      const budget = budgets();
      const of = (limit: number) => limit > 0 ? ` of ${fmtCost(limit)}` : '';
      lines.push('---', `Today: ${fmtCost(s.today)}${of(budget.daily)} · This month: ${fmtCost(s.month)}${of(budget.monthly)}`);
      const w = currentWindow(all, now);
      if (w) lines.push(`5-hour window: ${fmtCost(w.cost)}, now ${fmtCost(w.burnRate)}/hour`);

      const level = Math.max(
        budget.daily > 0 ? s.today / budget.daily : 0,
        budget.monthly > 0 ? s.month / budget.monthly : 0);
      if (level >= 0.8) {
        this.item.backgroundColor = new vscode.ThemeColor(
          level >= 1 ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
      }
    }
    lines.push('_Click for the full report._');
    this.item.tooltip = new vscode.MarkdownString(lines.join('\n\n'));
    this.item.show();
  }

  /** Announce each budget threshold once per day or month. */
  async checkBudgets(): Promise<void> {
    if (!this.priced.index.complete) return;
    const now = Date.now();
    const announced = this.state.get<Record<string, number>>(ANNOUNCED_KEY, {});
    const alerts = budgetAlerts(spend(this.priced.calls(), now), budgets(), now, announced);
    if (alerts.length === 0) return;

    const next = Object.fromEntries(Object.entries(announced).slice(-10));
    for (const a of alerts) next[a.key] = a.level;
    await this.state.update(ANNOUNCED_KEY, next);

    for (const a of alerts) {
      const text = a.level === 100
        ? `TokenMetre: you've passed your ${a.period} budget. ${fmtCost(a.spent)} spent of ${fmtCost(a.budget)}.`
        : `TokenMetre: ${Math.floor(a.spent / a.budget * 100)}% of your ${a.period} budget used. ${fmtCost(a.spent)} of ${fmtCost(a.budget)}.`;
      void vscode.window.showWarningMessage(text, 'Open Dashboard').then(pick => {
        if (pick) void vscode.commands.executeCommand('claudeTokens.openDashboard');
      });
    }
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    clearInterval(this.poll);
    clearTimeout(this.debounce);
  }

  dispose(): void {
    this.stopWatching();
    this.item.dispose();
  }
}
