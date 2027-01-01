import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { SessionIndex, IndexedSession } from './sessionIndex';
import { calcCost, fmtCost } from './pricing';

type AnyTreeItem = ProjectItem | SessionItem;

export class ProjectsProvider implements vscode.TreeDataProvider<AnyTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<AnyTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private built = false;

  constructor(private readonly index: SessionIndex) {}

  refresh(): void {
    this.built = false;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: AnyTreeItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: AnyTreeItem): Promise<AnyTreeItem[]> {
    if (!element) {
      if (!this.built) {
        await this.index.refresh();
        this.built = true;
      }
      return this.getProjects();
    }
    if (element instanceof ProjectItem) return this.getSessions(element.projectDir);
    return [];
  }

  private getProjects(): ProjectItem[] {
    const byDir = new Map<string, IndexedSession[]>();
    for (const s of this.index.entries()) {
      if (!byDir.has(s.projectDir)) byDir.set(s.projectDir, []);
      byDir.get(s.projectDir)!.push(s);
    }

    return Array.from(byDir.entries())
      .map(([dir, sessions]) => {
        const cwd = sessions.find(s => s.projectPath)?.projectPath ?? '';
        return new ProjectItem(path.basename(dir), cwd, dir, sessions.length);
      })
      .sort((a, b) => a.label!.toString().localeCompare(b.label!.toString()));
  }

  private getSessions(projectDir: string): SessionItem[] {
    return this.index.entries()
      .filter(s => s.projectDir === projectDir)
      .map(s => new SessionItem(s.sessionId, s.firstTimestamp.slice(0, 10), s.file, s))
      .sort((a, b) => b.date.localeCompare(a.date));
  }
}

export class ProjectItem extends vscode.TreeItem {
  constructor(
    public readonly folderName: string,
    public readonly cwd: string,
    public readonly projectDir: string,
    sessionCount: number,
  ) {
    const displayName = cwd ? path.basename(cwd) : folderName;
    super(displayName, vscode.TreeItemCollapsibleState.Collapsed);
    this.tooltip = cwd || folderName;
    this.description = cwd ? path.dirname(cwd).replace(os.homedir(), '~') : `${sessionCount} sessions`;
    this.iconPath = new vscode.ThemeIcon('folder');
    this.contextValue = 'project';
  }
}

export class SessionItem extends vscode.TreeItem {
  constructor(
    public readonly sessionId: string,
    public readonly date: string,
    public readonly filepath: string,
    indexed?: IndexedSession,
  ) {
    super(date || sessionId.slice(0, 8), vscode.TreeItemCollapsibleState.None);
    this.tooltip = sessionId;
    this.iconPath = new vscode.ThemeIcon('graph');
    this.contextValue = 'session';

    if (indexed) {
      // The index already holds this session's token counts, so the cost shown
      // here costs nothing extra to compute.
      const buckets = Object.values(indexed.days).flat();
      this.description = `${sessionId.slice(0, 8)} · ${fmtCost(calcCost(buckets))}`;
      this.tooltip = new vscode.MarkdownString(
        `**${sessionId}**\n\nTurns: ${indexed.turns}\n\nEst. cost: ${fmtCost(calcCost(buckets))}` +
        (indexed.gitBranch ? `\n\nBranch: ${indexed.gitBranch}` : '')
      );
    } else {
      this.description = sessionId.slice(0, 8);
    }

    this.command = {
      command: 'claudeTokens.openSession',
      title: 'Open Session Report',
      arguments: [this],
    };
  }
}
