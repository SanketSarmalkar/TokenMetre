import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { attributeAgents } from './analytics';
import { csvEsc, esc, fmtTokens as fmt, localDay, localMinute, shortModel } from './format';
import { calcCost, fmtCost, pricingAsOf } from './pricing';
import { IndexedSession, SessionIndex, bucketsIn, projectName } from './sessionIndex';
import { parseSession, SessionReport, TurnUsage } from './sessionParser';
import { ModelUsage, promptTokens, toBuckets, totalTokens } from './usage';

// --- Panels -----------------------------------------------------------------

interface Page { title: string; html: string; csvName: string; csvDir: string; csv: () => string }

/** Open reports by what they show, so asking again refreshes the tab instead of adding one. */
const openPanels = new Map<string, vscode.WebviewPanel>();

/** Open a report panel, show progress while it builds, and wire up its export. */
async function openReport(
  viewType: string, key: string, title: string, build: (nonce: string) => Promise<Page>,
): Promise<void> {
  openPanels.get(key)?.dispose();
  const panel = vscode.window.createWebviewPanel(
    viewType, title, vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [] }
  );
  openPanels.set(key, panel);
  panel.onDidDispose(() => { if (openPanels.get(key) === panel) openPanels.delete(key); });
  panel.webview.html = '<!DOCTYPE html><html><body style="padding:20px">Reading the log…</body></html>';
  try {
    const page = await build(crypto.randomBytes(16).toString('base64'));
    panel.title = page.title;
    panel.webview.onDidReceiveMessage(async (msg) => {
      if (msg.type !== 'exportCsv') return;
      const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(path.join(page.csvDir, page.csvName)),
        filters: { 'CSV Files': ['csv'] },
      });
      if (!uri) return;
      await fs.promises.writeFile(uri.fsPath, page.csv(), 'utf-8');
      void vscode.window.showInformationMessage(`Exported to ${uri.fsPath}`);
    });
    panel.webview.html = page.html;
  } catch (e) {
    panel.webview.html = errorHtml(e instanceof Error ? e.message : String(e));
  }
}

export function openSessionWebview(file: string, index: SessionIndex): Promise<void> {
  const projectDir = path.dirname(file);
  const sessionId = path.basename(file, '.jsonl');
  return openReport('claudeSessionTokens', file, `Tokens · ${sessionId.slice(0, 8)}`, async nonce => {
    await index.refreshSession(projectDir, sessionId);
    const session = index.session(projectDir, sessionId);
    const detail = await loadSessionDetail(file, session);
    const { report } = detail;
    return {
      title: `Tokens · ${report.title || path.basename(report.projectPath || projectDir)}`,
      html: buildSessionHtml(detail, nonce),
      csvName: `tokens-${sessionId.slice(0, 8)}-${report.date}.csv`,
      csvDir: report.projectPath || os.homedir(),
      csv: () => sessionCsv(detail),
    };
  });
}

export function openPeriodWebview(period: string, index: SessionIndex): Promise<void> {
  return openReport('claudePeriodTokens', period, `Tokens · ${period}`, async nonce => {
    const rows = periodRows(period, index);
    return {
      title: `Tokens · ${period}`,
      html: buildPeriodHtml(rows, period, nonce),
      csvName: `tokens-${period}.csv`,
      csvDir: os.homedir(),
      csv: () => periodCsv(rows),
    };
  });
}

// --- Shared pieces ----------------------------------------------------------

interface ModelRow extends ModelUsage { cost: number }

/**
 * Billing buckets folded for display. Buckets also split by day, geography and
 * prompt length, which change the price but aren't separate rows to a reader.
 */
function modelRows(buckets: ModelUsage[]): ModelRow[] {
  const rows = new Map<string, ModelRow>();
  for (const b of buckets) {
    const key = JSON.stringify([b.model, b.speed, b.serviceTier]);
    const cost = calcCost([b]);
    const r = rows.get(key);
    if (!r) { rows.set(key, { ...b, cost }); continue; }
    r.apiCalls += b.apiCalls;
    r.inputTokens += b.inputTokens;
    r.outputTokens += b.outputTokens;
    r.cacheCreationTokens += b.cacheCreationTokens;
    r.cacheReadTokens += b.cacheReadTokens;
    r.thinkingTokens += b.thinkingTokens;
    r.cost += cost;
  }
  return Array.from(rows.values()).sort((a, b) => b.cost - a.cost);
}

function modelTableHtml(buckets: ModelUsage[]): string {
  const rows = modelRows(buckets).map(m => `
        <tr>
          <td>${esc(m.model)}${m.speed !== 'standard' ? `<span class="model-flag">${esc(m.speed)}</span>` : ''}${m.serviceTier !== 'standard' ? `<span class="model-flag">${esc(m.serviceTier)}</span>` : ''}</td>
          <td class="col-num">${m.apiCalls}</td>
          <td class="col-num">${fmt(m.inputTokens)}</td>
          <td class="col-num">${fmt(m.cacheCreationTokens)}</td>
          <td class="col-num">${fmt(m.cacheReadTokens)}</td>
          <td class="col-num">${fmt(m.outputTokens)}</td>
          <td class="col-num">${fmt(m.thinkingTokens)}</td>
          <td class="col-num col-cost">${fmtCost(m.cost)}</td>
        </tr>`).join('');
  return `
  <div class="section">
    <h2>Models</h2>
    <table>
      <thead><tr>
        <th>Model</th><th class="col-num">Calls</th><th class="col-num">Input</th><th class="col-num">Cache+</th>
        <th class="col-num">Cache~</th><th class="col-num">Output</th><th class="col-num">Thinking</th><th class="col-num">Cost</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function modelCsv(buckets: ModelUsage[]): string[] {
  return ['\nModel Breakdown\nModel,API Calls,Input,Cache+,Cache~,Output,Thinking,Est. Cost',
    ...modelRows(buckets).map(m => [csvEsc(m.model), m.apiCalls, m.inputTokens, m.cacheCreationTokens,
      m.cacheReadTokens, m.outputTokens, m.thinkingTokens, fmtCost(m.cost)].join(','))];
}

function chipsHtml(buckets: ModelUsage[]): string {
  return modelRows(buckets).map(m =>
    `<span class="model-chip">${esc(shortModel(m.model))}<span class="chip-calls">×${m.apiCalls}</span></span>`
  ).join('');
}

const summaryHtml = (items: Array<[string, string]>) => `
  <div class="summary-bar">${items.map(([label, value]) => `
    <div class="summary-item"><span class="summary-label">${label}</span><span class="summary-value">${value}</span></div>`).join('')}
  </div>`;

function pageHtml(title: string, nonce: string, body: string, script = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
  <title>${esc(title)}</title>
  ${sharedStyles()}
</head>
<body>
${body}
  <div class="note">
    Estimates from API list prices as of ${esc(pricingAsOf())}. Subscriptions aren't billed this way.
    Claude Code doesn't log its background calls, so real usage runs somewhat higher.
  </div>
  <script nonce="${nonce}">
    const vscodeApi = acquireVsCodeApi();
    document.getElementById('exportBtn').addEventListener('click', () => {
      vscodeApi.postMessage({ type: 'exportCsv' });
    });
    ${script}
  </script>
</body>
</html>`;
}

const TOOLBAR = `
  <div class="toolbar">
    <button class="btn-export" id="exportBtn">&#8681; Export CSV</button>
  </div>`;

// --- Period report ----------------------------------------------------------

interface PeriodRow { session: IndexedSession; buckets: ModelUsage[]; calls: number; tokens: number; output: number; cost: number }

/** Each session's usage inside the period only: a session can span several days. */
export function periodRows(period: string, index: SessionIndex): PeriodRow[] {
  return index.sessionsInPeriod(period).map(session => {
    const buckets = bucketsIn(session, period);
    const sum = (pick: (b: ModelUsage) => number) => buckets.reduce((s, b) => s + pick(b), 0);
    return {
      session, buckets, calls: sum(b => b.apiCalls), tokens: sum(totalTokens),
      output: sum(b => b.outputTokens), cost: calcCost(buckets),
    };
  }).sort((a, b) => b.cost - a.cost);
}

function periodTotals(rows: PeriodRow[]) {
  const sum = (pick: (r: PeriodRow) => number) => rows.reduce((s, r) => s + pick(r), 0);
  return { calls: sum(r => r.calls), tokens: sum(r => r.tokens), output: sum(r => r.output), cost: sum(r => r.cost) };
}

export function periodCsv(rows: PeriodRow[]): string {
  const t = periodTotals(rows);
  return ['#,Started,Session ID,Title,Project,API Calls,Total Tokens,Output Tokens,Est. Cost',
    ...rows.map((r, i) => [i + 1, localDay(r.session.firstTimestamp), csvEsc(r.session.sessionId),
      csvEsc(r.session.title), csvEsc(projectName(r.session)), r.calls, r.tokens, r.output, fmtCost(r.cost)].join(',')),
    ['', '', csvEsc('TOTAL'), '', '', t.calls, t.tokens, t.output, fmtCost(t.cost)].join(','),
    ...modelCsv(rows.flatMap(r => r.buckets)),
  ].join('\n');
}

export function buildPeriodHtml(rows: PeriodRow[], period: string, nonce: string): string {
  const t = periodTotals(rows);
  const body = rows.map((r, i) => `
      <tr>
        <td class="col-num">${i + 1}</td>
        <td class="col-question">
          <div class="question-text">${esc(r.session.title || r.session.sessionId.slice(0, 8))}</div>
          <div class="sub-metric">${esc(projectName(r.session))} · started ${esc(localMinute(r.session.firstTimestamp))}</div>
          <div class="model-chips">${chipsHtml(r.buckets)}</div>
        </td>
        <td class="col-num">${r.calls}</td>
        <td class="col-num">${fmt(r.tokens)}</td>
        <td class="col-num">${fmt(r.output)}</td>
        <td class="col-num col-cost">${fmtCost(r.cost)}</td>
      </tr>`).join('');

  return pageHtml(period, nonce, `
  <div class="header"><h1>${esc(period)}</h1></div>
  ${summaryHtml([
    ['Est. cost', fmtCost(t.cost)], ['Sessions', String(rows.length)], ['API calls', String(t.calls)],
    ['Total tokens', fmt(t.tokens)], ['Output', fmt(t.output)],
  ])}
  ${TOOLBAR}
  <table>
    <thead><tr>
      <th style="width:30px">#</th><th>Session</th><th class="col-num">Calls</th>
      <th class="col-num">Tokens</th><th class="col-num">Output</th><th class="col-num">Cost</th>
    </tr></thead>
    <tbody>${body}</tbody>
    <tfoot><tr>
      <td></td><td>Total</td><td class="col-num">${t.calls}</td>
      <td class="col-num">${fmt(t.tokens)}</td><td class="col-num">${fmt(t.output)}</td>
      <td class="col-num col-cost">${fmtCost(t.cost)}</td>
    </tr></tfoot>
  </table>
  <div class="note">Only usage inside this period is counted, so a session that ran longer shows part of its cost. Subagents are included.</div>
  ${modelTableHtml(rows.flatMap(r => r.buckets))}`);
}

// --- Session report ---------------------------------------------------------

interface AgentRow { type: string; description: string; turn: number; calls: number; tokens: number; cost: number; buckets: ModelUsage[] }

export interface SessionDetail {
  report: SessionReport;
  agents: AgentRow[];
  /** Subagent cost by turn index. */
  agentCostByTurn: number[];
  mainCost: number;
  agentCost: number;
  /** Session and subagents together. */
  buckets: ModelUsage[];
}

export async function loadSessionDetail(file: string, session: IndexedSession | undefined): Promise<SessionDetail> {
  const report = await parseSession(file, { exclude: session?.inherited });
  const source = session?.agents ?? [];
  const turnOf = attributeAgents(report.turns, source);
  const agentCostByTurn = report.turns.map(() => 0);
  const agents = source.map((a, i): AgentRow => {
    const buckets = toBuckets(a.calls);
    const cost = calcCost(buckets);
    if (turnOf[i] >= 0) agentCostByTurn[turnOf[i]] += cost;
    return {
      type: a.agentType, description: a.description, turn: turnOf[i], calls: a.calls.length,
      tokens: buckets.reduce((s, b) => s + totalTokens(b), 0), cost, buckets,
    };
  }).filter(a => a.calls > 0).sort((a, b) => b.cost - a.cost);
  return {
    report, agents, agentCostByTurn,
    mainCost: calcCost(report.modelSummary),
    agentCost: agents.reduce((s, a) => s + a.cost, 0),
    buckets: [...report.modelSummary, ...agents.flatMap(a => a.buckets)],
  };
}

interface Hour { hour: string; turns: number; apiCalls: number; input: number; output: number; cost: number }

function hourly(report: SessionReport): Hour[] {
  const hours = new Map<string, Hour>();
  for (const t of report.turns) {
    const minute = localMinute(t.timestamp);
    const hour = minute ? `${minute.slice(0, 13)}:00` : 'Unknown';
    let h = hours.get(hour);
    if (!h) hours.set(hour, h = { hour, turns: 0, apiCalls: 0, input: 0, output: 0, cost: 0 });
    h.turns++;
    h.apiCalls += t.apiCalls;
    h.input += effectiveInput(t);
    h.output += t.outputTokens;
    h.cost += calcCost(t.models);
  }
  return Array.from(hours.values()).sort((a, b) => a.hour.localeCompare(b.hour));
}

const effectiveInput = (t: TurnUsage) => t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens;

export function sessionCsv(d: SessionDetail): string {
  const { report } = d;
  const totalEffective = report.totalInput + report.totalCacheCreation + report.totalCacheRead;
  const row = (t: TurnUsage, label: string, agentCost: number) => {
    const effective = effectiveInput(t);
    return [label, csvEsc(t.timestamp), csvEsc(t.question), csvEsc(t.answer), t.apiCalls, t.inputTokens,
      t.cacheCreationTokens, t.cacheReadTokens, t.outputTokens, t.thinkingTokens, effective,
      `${totalEffective ? (effective / totalEffective * 100).toFixed(1) : 0}%`,
      fmtCost(calcCost(t.models)), fmtCost(agentCost)].join(',');
  };
  return [
    '#,Timestamp,Question,Answer,API Calls,Input,Cache+,Cache~,Output,Thinking,Effective Input,% Effective,Est. Cost,Subagent Cost',
    ...report.turns.map((t, i) => row(t, String(i + 1), d.agentCostByTurn[i])),
    ...(report.unattributed ? [row(report.unattributed, '', 0)] : []),
    ['', '', csvEsc('TOTAL'), '', report.totalApiCalls, report.totalInput, report.totalCacheCreation, report.totalCacheRead,
      report.totalOutput, report.totalThinking, totalEffective, '100%', fmtCost(d.mainCost), fmtCost(d.agentCost)].join(','),
    '\nSubagents\nType,Task,Question #,API Calls,Tokens,Est. Cost',
    ...d.agents.map(a => [csvEsc(a.type), csvEsc(a.description), a.turn >= 0 ? a.turn + 1 : '', a.calls, a.tokens, fmtCost(a.cost)].join(',')),
    '\nHourly Breakdown\nHour,Turns,API Calls,Effective Input,Output,Est. Cost',
    ...hourly(report).map(h => [csvEsc(h.hour), h.turns, h.apiCalls, h.input, h.output, fmtCost(h.cost)].join(',')),
    ...modelCsv(d.buckets),
  ].join('\n');
}

/** Points beyond this are invisible at any real width. */
const MAX_CHART_POINTS = 600;

/** Prompt size per API call: how the conversation grew, and where it was compacted. */
function contextChart(report: SessionReport): { html: string; script: string } {
  const sizes = report.calls.map(promptTokens);
  if (sizes.length < 3) return { html: '', script: '' };
  const step = Math.max(1, Math.ceil(sizes.length / MAX_CHART_POINTS));
  // The last call of each step, never an average, so every point is a real one.
  const points: Array<[call: number, size: number]> = [];
  for (let i = 0; i < sizes.length; i += step) {
    const at = Math.min(i + step, sizes.length) - 1;
    points.push([at + 1, sizes[at]]);
  }
  const peak = Math.max(...points.map(p => p[1]), 1);
  const xy = points.map(([, v], i) => `${(i / (points.length - 1) * 1000).toFixed(1)},${(126 - v / peak * 120).toFixed(1)}`);
  return {
    html: `
  <div class="section context">
    <h2>Context size per call <span id="readout">peak ${fmt(peak)} tokens</span></h2>
    <div class="plot" id="plot">
      <svg viewBox="0 0 1000 130" preserveAspectRatio="none" role="img" aria-label="Prompt tokens per API call, peaking at ${fmt(peak)}">
        <path class="area" d="M0,130L${xy.join('L')}L1000,130Z"/><path class="line" d="M${xy.join('L')}"/>
      </svg>
      <div class="cursor" id="cursor"></div>
    </div>
    <div class="axis"><span>call 1</span><span>call ${sizes.length}</span></div>
  </div>`,
    script: `
    const points = ${JSON.stringify(points)};
    const plot = document.getElementById('plot'), cursor = document.getElementById('cursor'), readout = document.getElementById('readout');
    const resting = readout.textContent;
    plot.addEventListener('pointermove', e => {
      const box = plot.getBoundingClientRect();
      const i = Math.round(Math.min(1, Math.max(0, (e.clientX - box.left) / box.width)) * (points.length - 1));
      cursor.style.display = 'block';
      cursor.style.left = (i / (points.length - 1) * 100) + '%';
      readout.textContent = 'call ' + points[i][0] + ': ' + points[i][1].toLocaleString() + ' tokens';
    });
    plot.addEventListener('pointerleave', () => { cursor.style.display = 'none'; readout.textContent = resting; });`,
  };
}

const ANSWER_PREVIEW_CHARS = 120;

/**
 * Claude's reply for a turn, collapsed by default. A <details> element keeps
 * this working without scripting, which the webview CSP would otherwise gate.
 */
function answerHtml(answer: string): string {
  if (!answer) return '<div class="answer-none">No reply text (tool calls only)</div>';
  const flat = answer.replace(/\s+/g, ' ').trim();
  const preview = flat.length > ANSWER_PREVIEW_CHARS
    ? `${flat.slice(0, ANSWER_PREVIEW_CHARS)}…`
    : flat;
  return `
          <details class="answer">
            <summary><span class="answer-label">Reply</span><span class="answer-preview">${esc(preview)}</span></summary>
            <div class="answer-text">${esc(answer)}</div>
          </details>`;
}

function sharedStyles(): string {
  return `<style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-foreground);
      background: var(--vscode-editor-background);
      padding: 20px;
    }
    .header { margin-bottom: 20px; }
    .header h1 { font-size: 1.2em; font-weight: 600; color: var(--vscode-foreground); margin-bottom: 4px; }
    .project-path { font-size: 0.85em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); }
    .session-id { font-size: 0.8em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); margin-top: 2px; }
    .summary-bar {
      display: flex; gap: 16px; flex-wrap: wrap; margin-bottom: 20px;
      padding: 12px 14px; background: var(--vscode-editor-inactiveSelectionBackground);
      border-radius: 4px; border-left: 3px solid var(--vscode-focusBorder, #007acc);
    }
    .summary-item { display: flex; flex-direction: column; gap: 2px; }
    .summary-label { font-size: 0.75em; color: var(--vscode-descriptionForeground); text-transform: uppercase; letter-spacing: 0.05em; }
    .summary-value { font-size: 1.1em; font-weight: 600; }
    table { width: 100%; border-collapse: collapse; font-size: 0.92em; }
    thead th {
      text-align: left; padding: 8px 10px; font-size: 0.8em; text-transform: uppercase;
      letter-spacing: 0.05em; color: var(--vscode-descriptionForeground);
      border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3)); white-space: nowrap;
    }
    thead th.col-num { text-align: right; }
    tbody tr:hover { background: var(--vscode-list-hoverBackground); }
    tbody tr + tr { border-top: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.1)); }
    td { padding: 10px 10px; vertical-align: top; }
    .col-num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
    /* max-width:0 lets the one-line reply preview truncate instead of widening the table past the page. */
    .col-question { width: 99%; max-width: 0; overflow-wrap: anywhere; }
    .question-text { word-break: break-word; white-space: pre-wrap; line-height: 1.5; }
    .bar-track { margin-top: 6px; height: 3px; background: var(--vscode-panel-border, rgba(128,128,128,0.2)); border-radius: 2px; overflow: hidden; }
    .bar-fill { height: 100%; background: var(--vscode-focusBorder, #007acc); border-radius: 2px; min-width: 2px; }
    .col-input        { color: var(--vscode-charts-blue,    #4fc3f7); }
    .col-cache-create { color: var(--vscode-charts-orange,  #ffb74d); }
    .col-cache-read   { color: var(--vscode-charts-green,   #81c784); }
    .col-output       { color: var(--vscode-charts-purple,  #ce93d8); }
    .col-pct          { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
    .col-cost         { color: var(--vscode-charts-yellow,  #ffd54f); white-space: nowrap; }
    .turn-ts { font-size: 0.75em; color: var(--vscode-descriptionForeground); font-family: var(--vscode-editor-font-family, monospace); margin-bottom: 3px; }
    tfoot td { padding: 10px 10px; font-weight: 600; border-top: 2px solid var(--vscode-panel-border, rgba(128,128,128,0.4)); white-space: nowrap; }
    tfoot .col-num { text-align: right; }
    .legend { margin-top: 16px; display: flex; gap: 20px; flex-wrap: wrap; font-size: 0.8em; color: var(--vscode-descriptionForeground); }
    .legend-item { display: flex; align-items: center; gap: 5px; }
    .legend-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
    .toolbar { display: flex; justify-content: flex-end; margin: 14px 0 12px; }
    .btn-export {
      display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; font-size: 0.85em;
      font-family: var(--vscode-font-family); color: var(--vscode-button-foreground);
      background: var(--vscode-button-background); border: none; border-radius: 3px; cursor: pointer;
    }
    .btn-export:hover { background: var(--vscode-button-hoverBackground); }
    .model-chips { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
    .model-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; font-size: 0.75em; border-radius: 10px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); white-space: nowrap; }
    .model-chip .chip-calls { opacity: 0.75; }
    .sub-metric { font-size: 0.75em; color: var(--vscode-descriptionForeground); font-weight: normal; margin-top: 2px; }
    .model-flag { margin-left: 6px; padding: 1px 6px; font-size: 0.72em; border-radius: 8px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .row-unattributed { opacity: 0.75; }
    .row-unattributed .question-text { font-style: italic; color: var(--vscode-descriptionForeground); }
    .answer { margin-top: 6px; }
    .answer > summary {
      cursor: pointer; list-style: none; display: flex; gap: 6px; align-items: baseline;
      padding: 3px 0; font-size: 0.85em; color: var(--vscode-descriptionForeground);
    }
    .answer > summary::-webkit-details-marker { display: none; }
    .answer > summary::before { content: '▸'; flex-shrink: 0; opacity: 0.7; }
    .answer[open] > summary::before { content: '▾'; }
    .answer > summary:hover { color: var(--vscode-foreground); }
    .answer-label {
      flex-shrink: 0; padding: 1px 6px; border-radius: 8px; font-size: 0.9em;
      background: var(--vscode-badge-background); color: var(--vscode-badge-foreground);
    }
    .answer-preview { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .answer[open] .answer-preview { display: none; }
    .answer-text {
      margin: 4px 0 2px 14px; padding: 8px 10px; max-height: 320px; overflow-y: auto;
      white-space: pre-wrap; word-break: break-word; line-height: 1.5; font-size: 0.95em;
      background: var(--vscode-textCodeBlock-background, rgba(128,128,128,0.08));
      border-left: 2px solid var(--vscode-panel-border, rgba(128,128,128,0.3)); border-radius: 3px;
    }
    .answer-none { margin-top: 6px; font-size: 0.8em; font-style: italic; color: var(--vscode-descriptionForeground); }
    .pricing-stamp { margin-top: 14px; font-size: 0.78em; color: var(--vscode-descriptionForeground); }
    .model-summary, .hourly-breakdown { margin-top: 24px; }
    .model-summary h2, .hourly-breakdown h2 { font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; color: var(--vscode-descriptionForeground); margin-bottom: 10px; }
    .model-summary table, .hourly-breakdown table { font-size: 0.9em; }
    .section { margin-top: 24px; }
    .section h2 { font-size: 0.95em; font-weight: 600; margin-bottom: 10px; }
    .section table { font-size: 0.9em; }
    .note { margin-top: 14px; font-size: 0.85em; color: var(--vscode-descriptionForeground); max-width: 90ch; }
    .context svg { display: block; width: 100%; height: 130px; }
    .context .area { fill: var(--vscode-charts-blue, #338ced); opacity: 0.12; }
    .context .line { fill: none; stroke: var(--vscode-charts-blue, #338ced); stroke-width: 2; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
    .context .axis { display: flex; justify-content: space-between; font-size: 0.8em; color: var(--vscode-descriptionForeground); margin-top: 4px; }
    .context .plot { position: relative; border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3)); }
    .context .cursor { position: absolute; top: 0; bottom: 0; width: 1px; background: var(--vscode-descriptionForeground); display: none; pointer-events: none; }
    #readout { float: right; font-weight: 400; color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; }
  </style>`;
}

export function buildSessionHtml(d: SessionDetail, nonce: string): string {
  const { report } = d;
  const totalEffective = report.totalInput + report.totalCacheCreation + report.totalCacheRead;
  const chart = contextChart(report);

  const turnRow = (t: TurnUsage, label: string, agentCost: number, extraClass = '') => {
    const pct = totalEffective > 0 ? effectiveInput(t) / totalEffective * 100 : 0;
    return `
      <tr class="${extraClass}">
        <td class="col-num">${label}</td>
        <td class="col-question">
          ${t.timestamp ? `<div class="turn-ts">${esc(localMinute(t.timestamp))}</div>` : ''}
          <div class="question-text">${esc(t.question)}</div>
          ${answerHtml(t.answer)}
          <div class="bar-track"><div class="bar-fill" style="width:${Math.max(1, Math.round(pct))}%"></div></div>
          <div class="model-chips">${chipsHtml(t.models)}</div>
        </td>
        <td class="col-num">${t.apiCalls}</td>
        <td class="col-num">${fmt(t.inputTokens)}</td>
        <td class="col-num">${fmt(t.cacheCreationTokens)}</td>
        <td class="col-num">${fmt(t.cacheReadTokens)}</td>
        <td class="col-num">${fmt(t.outputTokens)}${t.thinkingTokens > 0 ? `<div class="sub-metric">${fmt(t.thinkingTokens)} thinking</div>` : ''}</td>
        <td class="col-num col-pct">${pct.toFixed(1)}%</td>
        <td class="col-num col-cost">${fmtCost(calcCost(t.models))}${agentCost > 0 ? `<div class="sub-metric">+ ${fmtCost(agentCost)} agents</div>` : ''}</td>
      </tr>`;
  };
  const rows = report.turns.map((t, i) => turnRow(t, String(i + 1), d.agentCostByTurn[i])).join('')
    + (report.unattributed ? turnRow(report.unattributed, '—', 0, 'row-unattributed') : '');

  const agentsHtml = d.agents.length === 0 ? '' : `
  <div class="section">
    <h2>Subagents</h2>
    <table>
      <thead><tr>
        <th>Task</th><th class="col-num">Question</th><th class="col-num">Calls</th>
        <th class="col-num">Tokens</th><th class="col-num">Cost</th>
      </tr></thead>
      <tbody>${d.agents.map(a => `
        <tr>
          <td class="col-question">${esc(a.description || 'Untitled task')}<div class="sub-metric">${esc(a.type)}</div></td>
          <td class="col-num">${a.turn >= 0 ? `#${a.turn + 1}` : '—'}</td>
          <td class="col-num">${a.calls}</td>
          <td class="col-num">${fmt(a.tokens)}</td>
          <td class="col-num col-cost">${fmtCost(a.cost)}</td>
        </tr>`).join('')}
      </tbody>
    </table>
  </div>`;

  const hourRows = hourly(report).map(h => `
        <tr>
          <td>${esc(h.hour)}</td>
          <td class="col-num">${h.turns}</td>
          <td class="col-num">${h.apiCalls}</td>
          <td class="col-num">${fmt(h.input)}</td>
          <td class="col-num">${fmt(h.output)}</td>
          <td class="col-num col-cost">${fmtCost(h.cost)}</td>
        </tr>`).join('');

  return pageHtml('Session report', nonce, `
  <div class="header">
    <h1>${esc(report.title || (report.date ? `${report.date} session` : 'Session report'))}</h1>
    <div class="project-path">${esc([report.projectPath, report.gitBranch !== 'HEAD' ? report.gitBranch : ''].filter(Boolean).join(' · '))}</div>
    <div class="session-id">${esc([report.date, report.sessionId].filter(Boolean).join(' · '))}</div>
  </div>
  ${summaryHtml([
    ['Est. cost', fmtCost(d.mainCost + d.agentCost)],
    ...(d.agentCost > 0 ? [['Subagents', fmtCost(d.agentCost)] as [string, string]] : []),
    ['Questions', String(report.turns.length)], ['API calls', String(report.totalApiCalls)],
    ['Effective input', fmt(totalEffective)], ['Output', fmt(report.totalOutput)],
    ['Thinking', fmt(report.totalThinking)], ['Cache reads', fmt(report.totalCacheRead)],
  ])}
  ${report.inheritedCalls ? `<div class="note" style="margin:0 0 14px">This session continues an earlier one. ${report.inheritedCalls} copied API call${report.inheritedCalls === 1 ? ' is' : 's are'} counted there, not here.</div>` : ''}
  ${chart.html}
  ${TOOLBAR}
  <table>
    <thead><tr>
      <th style="width:30px">#</th><th>Question</th><th class="col-num">Calls</th><th class="col-num">Input</th>
      <th class="col-num">Cache+</th><th class="col-num">Cache~</th><th class="col-num">Output</th>
      <th class="col-num">% Eff</th><th class="col-num">Cost</th>
    </tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr>
      <td></td><td>Total</td>
      <td class="col-num">${report.totalApiCalls}</td>
      <td class="col-num">${fmt(report.totalInput)}</td>
      <td class="col-num">${fmt(report.totalCacheCreation)}</td>
      <td class="col-num">${fmt(report.totalCacheRead)}</td>
      <td class="col-num">${fmt(report.totalOutput)}</td>
      <td class="col-num">100%</td>
      <td class="col-num col-cost">${fmtCost(d.mainCost)}${d.agentCost > 0 ? `<div class="sub-metric">+ ${fmtCost(d.agentCost)} agents</div>` : ''}</td>
    </tr></tfoot>
  </table>
  <div class="note">Input is fresh, uncached tokens. Cache+ is written to the prompt cache and Cache~ is read from it. % Eff is the share of all input.</div>
  ${agentsHtml}
  <div class="section">
    <h2>By hour</h2>
    <table>
      <thead><tr>
        <th>Hour</th><th class="col-num">Turns</th><th class="col-num">API calls</th>
        <th class="col-num">Eff. input</th><th class="col-num">Output</th><th class="col-num">Cost</th>
      </tr></thead>
      <tbody>${hourRows}</tbody>
    </table>
  </div>
  ${modelTableHtml(d.buckets)}`, chart.script);
}

function errorHtml(message: string): string {
  return `<!DOCTYPE html><html><body style="padding:20px;font-family:sans-serif">
    <h3 style="color:red">Error parsing session</h3>
    <pre>${esc(message)}</pre>
  </body></html>`;
}
