import * as vscode from 'vscode';
import * as path from 'path';
import { ProjectsProvider, SessionItem } from './projectsProvider';
import { AggregatesProvider, PeriodItem } from './aggregatesProvider';
import { openSessionWebview, openPeriodWebview } from './sessionWebview';
import { SessionIndex } from './sessionIndex';
import { LiveMeter } from './statusBar';

export function activate(context: vscode.ExtensionContext): void {
  const index = new SessionIndex(path.join(context.globalStorageUri.fsPath, 'session-index.json'));
  const sessionsProvider = new ProjectsProvider(index);
  const aggregatesProvider = new AggregatesProvider(index);
  const meter = new LiveMeter();

  const refreshAll = () => {
    sessionsProvider.refresh();
    aggregatesProvider.refresh();
    void meter.start();
  };

  context.subscriptions.push(
    meter,
    vscode.window.registerTreeDataProvider('claudeTokens.sessions', sessionsProvider),
    vscode.window.registerTreeDataProvider('claudeTokens.aggregates', aggregatesProvider),

    vscode.commands.registerCommand('claudeTokens.refresh', refreshAll),

    vscode.commands.registerCommand('claudeTokens.rebuildIndex', async () => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'TokenMetre: rebuilding index…' },
        async () => {
          index.clear();
          const stats = await index.refresh();
          vscode.window.showInformationMessage(
            `TokenMetre indexed ${stats.scanned} session${stats.scanned === 1 ? '' : 's'}.`
          );
        }
      );
      refreshAll();
    }),

    vscode.commands.registerCommand('claudeTokens.openSession', (item: SessionItem) => {
      openSessionWebview(context, item);
    }),

    vscode.commands.registerCommand('claudeTokens.openPeriod', (item: PeriodItem) => {
      openPeriodWebview(context, item.period, item.level, index);
    }),

    vscode.commands.registerCommand('claudeTokens.openActiveSession', () => {
      const file = meter.activeFile();
      if (!file) {
        vscode.window.showInformationMessage('TokenMetre: no active Claude Code session for this window.');
        return;
      }
      const sessionId = path.basename(file, '.jsonl');
      openSessionWebview(context, new SessionItem(sessionId, '', file));
    }),

    // The meter watches one project directory, so it has to re-resolve when the
    // window's folders change.
    vscode.workspace.onDidChangeWorkspaceFolders(() => void meter.start()),

    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('tokenMetre.statusBar')) void meter.start();
    }),
  );

  void meter.start();
}

export function deactivate(): void { /* disposables handle cleanup */ }
