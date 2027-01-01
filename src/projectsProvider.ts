import * as vscode from 'vscode';
import * as path from 'path';
import { localDay } from './format';
import { SessionIndex, IndexedSession, sessionCost } from './sessionIndex';
import { fmtCost } from './pricing';

type AnyTreeItem = ProjectItem | SessionItem;

export class ProjectsProvider implements vscode.TreeDataProvider<AnyTreeItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<AnyTreeItem | undefined | void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private built = false;

  constructor(private readonly index: SessionIndex, private readonly scan: () => Promise<unknown>) {}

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
        await this.scan();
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
        return new ProjectItem(path.basename(dir), cwd, dir, sessions);
      })
      .sort((a, b) => a.label!.toString().localeCompare(b.label!.toString()));
  }

  private getSessions(projectDir: string): SessionItem[] {
    return this.index.entries()
      .filter(s => s.projectDir === projectDir)
      .sort((a, b) => b.firstTimestamp.localeCompare(a.firstTimestamp))
      .map(s => new SessionItem(s));
  }
}

export class ProjectItem extends vscode.TreeItem {
  constructor(
    public readonly folderName: string,
    public readonly cwd: string,
    public readonly projectDir: string,
    sessions: IndexedSession[],
  ) {
    const displayName = cwd ? path.basename(cwd) : folderName;
    super(displayName, vscode.TreeItemCollapsibleState.Collapsed);
    this.tooltip = cwd || folderName;
    const cost = sessions.reduce((sum, s) => sum + sessionCost(s), 0);
    this.description = `${fmtCost(cost)} · ${sessions.length} session${sessions.length === 1 ? '' : 's'}`;
    this.iconPath = new vscode.ThemeIcon('folder');
    this.id = projectDir;
    this.contextValue = 'project';
  }
}

export class SessionItem extends vscode.TreeItem {
  readonly filepath: string;

  constructor(s: IndexedSession) {
    const date = localDay(s.firstTimestamp);
    super(s.title || date || s.sessionId.slice(0, 8), vscode.TreeItemCollapsibleState.None);
    this.id = s.file;
    this.filepath = s.file;
    this.iconPath = new vscode.ThemeIcon('graph');
    this.contextValue = 'session';

    const cost = fmtCost(sessionCost(s));
    this.description = `${cost} · ${date}`;
    // Titles are free text, so they go in as text rather than Markdown.
    const tip = new vscode.MarkdownString();
    tip.appendText(s.title || s.sessionId);
    tip.appendMarkdown(`\n\nEst. cost: ${cost}\n\nTurns: ${s.turns}` +
      (s.agents.length ? `\n\nSubagents: ${s.agents.length}` : ''));
    if (s.gitBranch && s.gitBranch !== 'HEAD') tip.appendMarkdown('\n\nBranch: ').appendText(s.gitBranch);
    tip.appendMarkdown(`\n\n\`${s.sessionId}\``);
    this.tooltip = tip;

    this.command = {
      command: 'claudeTokens.openSession',
      title: 'Open Session Report',
      arguments: [this],
    };
  }
}
