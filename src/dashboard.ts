import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DashboardQuery, PricedCall, buildDashboard, priceCalls, startOfDay } from './analytics';
import { csvEsc, localDay } from './format';
import { pricingAsOf } from './pricing';
import { SessionIndex, projectName } from './sessionIndex';
import { promptTokens } from './usage';

/** Categorical colours the page defines; models past this share one neutral. */
const MODEL_COLORS = 7;
const REFRESH_DEBOUNCE_MS = 1_000;

/** Priced calls for the whole index, recomputed only when the index changes. */
export class PricedIndex implements vscode.Disposable {
  private cached: PricedCall[] | undefined;
  private readonly sub: { dispose(): void };

  constructor(readonly index: SessionIndex) {
    this.sub = index.onDidChange(() => { this.cached = undefined; });
  }

  calls(): PricedCall[] {
    return this.cached ??= priceCalls(this.index.entries());
  }

  dispose(): void { this.sub.dispose(); }
}

export function budgets(): { daily: number; monthly: number } {
  const config = vscode.workspace.getConfiguration('tokenMetre');
  return {
    daily: config.get<number>('budget.daily', 0),
    monthly: config.get<number>('budget.monthly', 0),
  };
}

/**
 * A colour slot per model, fixed across every filter so a colour always means
 * the same model. The biggest spenders get slots, in order of first use.
 */
export function modelColors(calls: PricedCall[]): Record<string, number> {
  const cost = new Map<string, number>();
  for (const p of calls) cost.set(p.call.model, (cost.get(p.call.model) ?? 0) + p.cost);
  const top = new Set(Array.from(cost).sort(([, a], [, b]) => b - a).slice(0, MODEL_COLORS).map(([m]) => m));
  return Object.fromEntries(Array.from(cost.keys()).filter(m => top.has(m)).map((m, i) => [m, i]));
}

/** The message that draws the page. Exported so it can be rendered outside VS Code. */
export function dashboardMessage(
  calls: PricedCall[], query: DashboardQuery, budget: { daily: number; monthly: number },
) {
  const projects = new Map(calls.map(p => [p.session.projectDir, projectName(p.session)]));
  return {
    type: 'data',
    data: buildDashboard(calls, query),
    colors: modelColors(calls),
    projects: Array.from(projects, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    budgets: budget,
    pricingAsOf: pricingAsOf(),
  };
}

export class DashboardPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private query = { days: 30, project: '' };
  private debounce: NodeJS.Timeout | undefined;
  private readonly sub: { dispose(): void };

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly priced: PricedIndex,
    /** Runs a full index refresh, showing progress. */
    private readonly scan: () => Promise<unknown>,
  ) {
    this.sub = priced.index.onDidChange(() => {
      if (!this.panel) return;
      clearTimeout(this.debounce);
      this.debounce = setTimeout(() => this.post(), REFRESH_DEBOUNCE_MS);
    });
  }

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(
      'tokenMetreDashboard', 'TokenMetre', vscode.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true },
    );
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(media, 'icon.png');
    panel.onDidDispose(() => { this.panel = undefined; });
    panel.webview.onDidReceiveMessage(msg => this.onMessage(msg));

    const uri = (name: string) => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    panel.webview.html = dashboardHtml(
      String(uri('dashboard.js')), String(uri('dashboard.css')), panel.webview.cspSource);
  }

  /** Redraw with current settings. */
  post(): void {
    if (!this.panel || !this.priced.index.complete) return;
    void this.panel.webview.postMessage(dashboardMessage(
      this.priced.calls(), { ...this.query, now: Date.now() }, budgets()));
  }

  private async onMessage(msg: { type: string; days?: number; project?: string; file?: string; period?: string }): Promise<void> {
    switch (msg.type) {
      case 'query':
        this.query = { days: Number(msg.days) || 0, project: String(msg.project ?? '') };
        if (!this.priced.index.complete) {
          void this.panel?.webview.postMessage({ type: 'progress', text: 'Reading your Claude Code logs…' });
          await this.scan();
        }
        this.post();
        break;
      case 'openSession':
        // Only files the index already knows: the page never names arbitrary paths.
        if (this.priced.index.entries().some(s => s.file === msg.file)) {
          void vscode.commands.executeCommand('claudeTokens.openSessionFile', msg.file);
        }
        break;
      case 'openPeriod':
        void vscode.commands.executeCommand('claudeTokens.openPeriodKey', msg.period);
        break;
      case 'exportCsv': {
        const uri = await vscode.window.showSaveDialog({
          defaultUri: vscode.Uri.file(path.join(os.homedir(), `tokenmetre-${localDay(Date.now())}.csv`)),
          filters: { 'CSV Files': ['csv'] },
        });
        if (!uri) return;
        await fs.promises.writeFile(uri.fsPath, usageCsv(this.priced.calls(), { ...this.query, now: Date.now() }), 'utf-8');
        void vscode.window.showInformationMessage(`Exported to ${uri.fsPath}`);
      }
    }
  }

  dispose(): void {
    clearTimeout(this.debounce);
    this.sub.dispose();
    this.panel?.dispose();
  }
}

export function dashboardHtml(script: string, style: string, cspSource: string): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource}; script-src 'nonce-${nonce}';">
  <link rel="stylesheet" href="${style}">
  <title>TokenMetre</title>
</head>
<body>
  <main id="root"></main>
  <div id="tip" role="tooltip"></div>
  <script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

/** One row per day, project, branch, agent type and model: ready for a pivot table. */
export function usageCsv(all: PricedCall[], q: DashboardQuery): string {
  const from = q.days ? startOfDay(q.now, q.days - 1) : 0;
  const rows = new Map<string, { head: string[]; n: number[] }>();
  for (const p of all) {
    if (p.call.ts < from || (q.project && p.session.projectDir !== q.project)) continue;
    const c = p.call;
    const head = [p.day, projectName(p.session), c.branch, p.agent?.agentType ?? '', c.model];
    const key = JSON.stringify([...head, p.session.projectDir]);
    let r = rows.get(key);
    if (!r) rows.set(key, r = { head, n: [0, 0, 0, 0, 0, 0, 0] });
    [1, c.input, c.write5m + c.write1h, c.read, c.output, promptTokens(c) + c.output, p.cost]
      .forEach((v, i) => { r!.n[i] += v; });
  }
  return ['Day,Project,Branch,Subagent,Model,Calls,Input,Cache Writes,Cache Reads,Output,Total Tokens,Est. Cost USD',
    ...Array.from(rows.values(), r =>
      [...r.head.map(csvEsc), ...r.n.slice(0, 6), r.n[6].toFixed(6)].join(',')),
  ].join('\n');
}
