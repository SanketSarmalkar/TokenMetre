import * as vscode from 'vscode';
import * as path from 'path';
import { ProjectsProvider, SessionItem } from './projectsProvider';
import { AggregatesProvider, PeriodItem } from './aggregatesProvider';
import { DashboardPanel, PricedIndex, budgets } from './dashboard';
import { localDay } from './format';
import { fmtCost } from './pricing';
import { openSessionWebview, openPeriodWebview } from './sessionWebview';
import { SessionIndex, projectName, projectsDir, sessionCost } from './sessionIndex';
import { LiveMeter } from './statusBar';

/** How often other windows' and projects' spending is picked up, when it matters. */
const BACKGROUND_SCAN_MS = 5 * 60_000;

export function activate(context: vscode.ExtensionContext): void {
  const index = new SessionIndex(path.join(context.globalStorageUri.fsPath, 'session-index.json'));
  const priced = new PricedIndex(index);
  const meter = new LiveMeter(priced, context.globalState);

  /** Full refresh. Both trees and the dashboard ask at once, so share one run. */
  let scanning: Promise<unknown> | undefined;
  const scan = (): Promise<unknown> => scanning ??= Promise.resolve(vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'TokenMetre' },
    progress => index.refresh(projectsDir(), (read, total) => {
      // Routine refreshes finish before anyone could read a percentage.
      if (total > 50_000_000) progress.report({ message: `reading logs, ${Math.floor(read / total * 100)}%` });
    }),
  )).then(() => meter.checkBudgets()).finally(() => { scanning = undefined; });

  const sessionsProvider = new ProjectsProvider(index, scan);
  const aggregatesProvider = new AggregatesProvider(index, scan);
  const dashboard = new DashboardPanel(context.extensionUri, priced, scan);

  const refreshAll = () => {
    sessionsProvider.refresh();
    aggregatesProvider.refresh();
    void meter.start();
  };

  const hasBudget = () => budgets().daily > 0 || budgets().monthly > 0;
  const background = setInterval(() => {
    if (hasBudget() || index.complete) void scan();
  }, BACKGROUND_SCAN_MS);

  context.subscriptions.push(
    meter, dashboard, priced,
    { dispose: () => clearInterval(background) },
    index.onDidChange(() => void meter.checkBudgets()),
    vscode.window.registerTreeDataProvider('claudeTokens.sessions', sessionsProvider),
    vscode.window.registerTreeDataProvider('claudeTokens.aggregates', aggregatesProvider),

    vscode.commands.registerCommand('claudeTokens.openDashboard', () => dashboard.show()),
    vscode.commands.registerCommand('claudeTokens.refresh', refreshAll),

    vscode.commands.registerCommand('claudeTokens.rebuildIndex', async () => {
      await index.clear();
      await scan();
      const n = index.entries().length;
      void vscode.window.showInformationMessage(`TokenMetre indexed ${n} session${n === 1 ? '' : 's'}.`);
      refreshAll();
    }),

    vscode.commands.registerCommand('claudeTokens.openSession', (item: SessionItem) =>
      openSessionWebview(item.filepath, index)),
    vscode.commands.registerCommand('claudeTokens.openSessionFile', (file: string) =>
      openSessionWebview(file, index)),

    vscode.commands.registerCommand('claudeTokens.openPeriod', (item: PeriodItem) =>
      openPeriodWebview(item.period, index)),
    vscode.commands.registerCommand('claudeTokens.openPeriodKey', (period: string) =>
      openPeriodWebview(period, index)),

    vscode.commands.registerCommand('claudeTokens.openActiveSession', () => {
      const file = meter.activeFile();
      if (!file) {
        void vscode.window.showInformationMessage('TokenMetre: no Claude Code session found for this folder.');
        return;
      }
      return openSessionWebview(file, index);
    }),

    vscode.commands.registerCommand('claudeTokens.findSession', async () => {
      const pick = vscode.window.createQuickPick<vscode.QuickPickItem & { file: string }>();
      pick.placeholder = 'Search by title, project, branch or date';
      pick.matchOnDescription = true;
      pick.matchOnDetail = true;
      pick.busy = true;
      pick.onDidAccept(() => {
        const item = pick.selectedItems[0];
        pick.hide();
        if (item) void openSessionWebview(item.file, index);
      });
      pick.onDidHide(() => pick.dispose());
      pick.show();
      if (!index.complete) await scan();
      pick.items = index.entries()
        .sort((a, b) => b.lastTimestamp.localeCompare(a.lastTimestamp))
        .map(s => ({
          label: s.title || s.sessionId.slice(0, 8),
          description: fmtCost(sessionCost(s)),
          detail: [projectName(s), s.gitBranch !== 'HEAD' ? s.gitBranch : '', localDay(s.lastTimestamp)].filter(Boolean).join(' · '),
          file: s.file,
        }));
      pick.busy = false;
    }),

    // The meter watches one project directory, so it has to re-resolve when the
    // window's folders change.
    vscode.workspace.onDidChangeWorkspaceFolders(() => void meter.start()),

    vscode.workspace.onDidChangeConfiguration(e => {
      if (!e.affectsConfiguration('tokenMetre')) return;
      void meter.start();
      dashboard.post();
      if (e.affectsConfiguration('tokenMetre.budget') && hasBudget()) void scan();
    }),
  );

  // The open session first, so the meter appears before a long first scan.
  void meter.start().then(() => { if (hasBudget()) return scan(); });
}

export function deactivate(): void { /* disposables handle cleanup */ }
