import * as vscode from 'vscode';
import { ModelUsage } from './sessionParser';
import { SessionIndex } from './sessionIndex';
import { calcCost, fmtCost } from './pricing';

interface ModelAggStat {
  apiCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  cost: number;
}

interface AggStat {
  sessionIds: Set<string>;
  apiCalls: number;
  totalTokens: number;
  cost: number;
  modelMap: Map<string, ModelAggStat>;
}

export type GroupLevel = 'daily' | 'monthly' | 'yearly';

function fmtTok(t: number): string {
  if (t >= 1_000_000) return `${(t / 1_000_000).toFixed(2)}M`;
  if (t >= 1_000)     return `${(t / 1_000).toFixed(1)}K`;
  return String(t);
}

export class GroupItem extends vscode.TreeItem {
  constructor(public readonly level: GroupLevel, label: string, count: number) {
    super(`${label}  (${count})`, vscode.TreeItemCollapsibleState.Collapsed);
    this.contextValue = 'aggregateGroup';
  }
}

export class PeriodItem extends vscode.TreeItem {
  constructor(
    public readonly period: string,
    public readonly level: GroupLevel,
    stat: AggStat,
  ) {
    super(period, vscode.TreeItemCollapsibleState.Collapsed);
    const sessions = stat.sessionIds.size;
    this.description = `${sessions} sess · ${fmtTok(stat.totalTokens)} tok · ${fmtCost(stat.cost)}`;
    this.tooltip = new vscode.MarkdownString(
      `**${period}**\n\nSessions: ${sessions}\nAPI calls: ${stat.apiCalls}\n` +
      `Tokens: ${stat.totalTokens.toLocaleString()}\nEst. cost: ${fmtCost(stat.cost)}`
    );
    this.command = {
      command: 'claudeTokens.openPeriod',
      title: 'Open Period Report',
      arguments: [this],
    };
    this.contextValue = 'aggregatePeriod';
  }
}

export class ModelAggItem extends vscode.TreeItem {
  constructor(model: string, stat: ModelAggStat) {
    super(model.replace(/^claude-/, ''), vscode.TreeItemCollapsibleState.None);
    const t = stat.inputTokens + stat.cacheCreationTokens + stat.cacheReadTokens + stat.outputTokens;
    this.description = `×${stat.apiCalls} · ${fmtTok(t)} tok · ${fmtCost(stat.cost)}`;
    this.tooltip = new vscode.MarkdownString(
      `**${model}**\n\nAPI calls: ${stat.apiCalls}\n` +
      `Input: ${stat.inputTokens.toLocaleString()}\nCache+: ${stat.cacheCreationTokens.toLocaleString()}\n` +
      `Cache~: ${stat.cacheReadTokens.toLocaleString()}\nOutput: ${stat.outputTokens.toLocaleString()}\n` +
      `Thinking: ${stat.thinkingTokens.toLocaleString()}\nEst. cost: ${fmtCost(stat.cost)}`
    );
    this.contextValue = 'aggregateModel';
  }
}

type AnyItem = GroupItem | PeriodItem | ModelAggItem;

export class AggregatesProvider implements vscode.TreeDataProvider<AnyItem> {
  private _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private daily   = new Map<string, AggStat>();
  private monthly = new Map<string, AggStat>();
  private yearly  = new Map<string, AggStat>();
  private built   = false;

  constructor(private readonly index: SessionIndex) {}

  refresh(): void {
    this.built = false;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: AnyItem): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: AnyItem): Promise<AnyItem[]> {
    if (!element) {
      if (!this.built) await this.build();
      return [
        new GroupItem('daily',   'Daily',   this.daily.size),
        new GroupItem('monthly', 'Monthly', this.monthly.size),
        new GroupItem('yearly',  'Yearly',  this.yearly.size),
      ];
    }

    if (element instanceof GroupItem) {
      const map = this.mapFor(element.level);
      return Array.from(map.entries())
        .sort(([a], [b]) => b.localeCompare(a))
        .map(([period, stat]) => new PeriodItem(period, element.level, stat));
    }

    if (element instanceof PeriodItem) {
      const stat = this.mapFor(element.level).get(element.period);
      if (!stat) return [];
      return Array.from(stat.modelMap.entries())
        .sort(([, a], [, b]) => b.cost - a.cost)
        .map(([model, ms]) => new ModelAggItem(model, ms));
    }

    return [];
  }

  private mapFor(level: GroupLevel): Map<string, AggStat> {
    return level === 'daily' ? this.daily : level === 'monthly' ? this.monthly : this.yearly;
  }

  /**
   * Roll the index up into day/month/year buckets. This walks stored token
   * counts only — no session file is reopened, and cost is applied here so a
   * pricing change takes effect without reindexing.
   */
  private async build(): Promise<void> {
    this.daily.clear();
    this.monthly.clear();
    this.yearly.clear();

    await this.index.refresh();

    for (const session of this.index.entries()) {
      for (const [day, buckets] of Object.entries(session.days)) {
        if (!day) continue;
        for (const period of [
          [this.daily,   day] as const,
          [this.monthly, day.slice(0, 7)] as const,
          [this.yearly,  day.slice(0, 4)] as const,
        ]) {
          const [map, key] = period;
          if (!map.has(key)) {
            map.set(key, { sessionIds: new Set(), apiCalls: 0, totalTokens: 0, cost: 0, modelMap: new Map() });
          }
          this.addBuckets(map.get(key)!, session.sessionId, buckets);
        }
      }
    }

    this.built = true;
  }

  private addBuckets(stat: AggStat, sessionId: string, buckets: ModelUsage[]): void {
    stat.sessionIds.add(sessionId);
    for (const b of buckets) {
      const cost = calcCost([b]);
      stat.apiCalls += b.apiCalls;
      stat.totalTokens += b.inputTokens + b.cacheCreationTokens + b.cacheReadTokens + b.outputTokens;
      stat.cost += cost;

      if (!stat.modelMap.has(b.model)) {
        stat.modelMap.set(b.model, {
          apiCalls: 0, inputTokens: 0, outputTokens: 0,
          cacheCreationTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, cost: 0,
        });
      }
      const ms = stat.modelMap.get(b.model)!;
      ms.apiCalls            += b.apiCalls;
      ms.inputTokens         += b.inputTokens;
      ms.outputTokens        += b.outputTokens;
      ms.cacheCreationTokens += b.cacheCreationTokens;
      ms.cacheReadTokens     += b.cacheReadTokens;
      ms.thinkingTokens      += b.thinkingTokens;
      ms.cost                += cost;
    }
  }
}
