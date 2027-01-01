# TokenMetre

> See what Claude Code costs you: live in the status bar, and by day, project, branch, model, question and subagent.

Claude Code logs every session under `~/.claude/projects/`. TokenMetre reads those logs and prices them. Everything stays on your machine: it makes no network requests.

![TokenMetre dashboard: spend by day stacked by model, budgets, the 5-hour window and a model breakdown](docs/images/dashboard.png)

<sub>Screenshots use sample data.</sub>

---

## Dashboard

Run **TokenMetre: Open Dashboard**, or use the dashboard icon in the TokenMetre sidebar.

- **Headline figures**: the selected range, today, this month with a month-end forecast, the current 5-hour window with its burn rate, and what prompt caching saved you
- **Spend by day**, stacked by model. Select a day for its full report
- **What stands out**: the patterns costing you most, in dollars, such as caches rebuilt after idle time, prompts over 200K tokens, or a day well above your usual
- **Same tokens, one model**: what the period would have cost on each current model
- **Breakdowns** by project, git branch, session, subagent type and tool
- **When you spend**: cost by weekday and hour

Filter by 7, 30 or 90 days or all time, and by project. Export gives one CSV row per day, project, branch, subagent type and model.

## Budgets

Set `tokenMetre.budget.daily` or `tokenMetre.budget.monthly` in dollars. You get one warning at 80% and one at 100%, and the status bar changes colour.

## Status bar

<img src="docs/images/status-bar.png" width="340" alt="Status bar meter with its hover: session cost, context size, subagents, budgets and burn rate">

The session in this window, subagents included, updated as it runs. Hover for context size, subagent cost, today's spend and the 5-hour window. Click for the full report.

## Session report

![Session report: cost summary, context size per call, and one row per question](docs/images/session-report.png)

One row per question, with Claude's reply, the models used, every token count and the cost. It also shows:

- **Subagents**, each linked to the question that launched it, so a question's real cost is visible
- **Context size per call**, with compactions showing as drops
- Breakdowns by hour and by model

| Column | Meaning |
|---|---|
| `Input` | Fresh, uncached tokens |
| `Cache+` | Written to the prompt cache |
| `Cache~` | Read from the prompt cache |
| `Output` | Generated tokens, thinking included |
| `% Eff` | This question's share of all input |

Usage that can't be traced to a question appears as an `[unattributed]` row rather than being dropped.

## Sidebar

**Sessions** lists every session by project, with its title and cost. **Token Usage** rolls everything up by day, month and year in your local time. **TokenMetre: Find Session** searches by title, project, branch or date.

---

## How accurate is it?

Costs are estimates from Anthropic's published API prices. **On a Pro or Max plan you aren't billed this way**; read the figure as what the usage would have cost on the API.

Prices are per model and account for cache lifetime, each model's own cache-read rate, fast mode, batch, US-only inference and long-prompt rates. Models without a listed price use a similar model's rate, and the dashboard says so.

Two limits to know about:

- **Background calls aren't logged.** Claude Code doesn't write its title generation and safety checks to the session log, so totals usually run somewhat below the cost it reports itself.
- **The 5-hour window is a reconstruction.** Logs don't record plan limits or exact window boundaries, so it shows your pace, not how much quota is left.

---

## Settings

| Setting | Default | Description |
|---|---|---|
| `tokenMetre.budget.daily` | `0` | Dollars per day across all projects; `0` is off |
| `tokenMetre.budget.monthly` | `0` | Dollars per calendar month; `0` is off |
| `tokenMetre.statusBar.enabled` | `true` | Show the live meter |
| `tokenMetre.statusBar.format` | `both` | `cost`, `tokens`, or `both` |

## Commands

| Command | Description |
|---|---|
| `TokenMetre: Open Dashboard` | The full picture |
| `TokenMetre: Find Session` | Search every session |
| `TokenMetre: Open Active Session Report` | This window's session |
| `TokenMetre: Refresh` | Look for new usage |
| `TokenMetre: Rebuild Session Index` | Start the index again from scratch |

## Installation

Install **TokenMetre** from the VS Code Marketplace, or:

```bash
code --install-extension vidyudanulaboratories.token-metre
```

Needs VS Code 1.85 or later, and Claude Code used at least once.

---

## How it works

1. An **incremental index** keeps one compact record per API call. Each refresh reads only bytes added since the last, so after the first build it takes milliseconds.
2. Each response counts **once**. Logs repeat usage on every line of a response, and resumed sessions copy earlier history; both are matched by `message.id`.
3. Calls are traced back through their parents to your question, and subagents through the tool call that launched them.
4. The index stores **tokens, not dollars**. Cost is applied when read, so a price update never needs a reindex.

## Development

```bash
npm install
npm run watch
npm test
```

Press `F5` for an Extension Development Host. Prices live in `src/pricing/rates.json`. To build a `.vsix`, run `npx @vscode/vsce package`.

## License

MIT. See [LICENSE](./LICENSE).
