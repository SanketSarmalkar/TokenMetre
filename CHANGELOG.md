# Changelog

All notable changes to TokenMetre are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] — 2026-09-07

The headline of this release is that **the cost figures in 0.0.1 were wrong** — on a
real corpus they overstated spend by 2.8×. If you used 0.0.1 to reason about cost,
re-check those numbers.

### Fixed

- **Model rates were stale.** `claude-opus-5` and `claude-opus-4-8` had no entry and
  fell through to a family default of $15/$75; both are $5/$25. Haiku 4.5 was listed
  at $0.80/$4; it is $1/$5. Sonnet 5, Fable 5, and Mythos 5 were missing entirely.
- **Cache writes ignored their TTL.** 5-minute and 1-hour cache writes bill at
  different multipliers (1.25× and 2× of input). Every write was billed at the
  5-minute rate, understating cache-heavy sessions.
- **Fast mode and service tier were ignored.** `usage.speed` and `usage.service_tier`
  both change the rate; fast mode on Opus is double the standard rate.
- **Server-side fallback was mispriced.** `usage.iterations` can show part of a turn
  served by a different model; the whole turn was attributed to `message.model`.
- **Unattributed usage vanished.** Assistant usage whose parent chain never reached a
  human turn was counted in neither the turns list nor the session totals. It is now
  reported as its own row and included in the totals.
- **Day bucketing used UTC**, shifting work into the wrong day outside UTC, and
  attributed an entire session to its first timestamp. Buckets are now local-day and
  per-turn, so a session spanning midnight lands on both days.

### Added

- **Live status bar meter** for the session running in the current window, updated by
  tailing the active log — each refresh reads only newly appended bytes. Hover for a
  breakdown; click to open the full report. Configurable via
  `tokenMetre.statusBar.enabled` and `tokenMetre.statusBar.format`.
- **Claude's replies in the session report.** Each turn now shows the answer behind a
  collapsible toggle with a one-line preview, and the CSV export gains an `Answer`
  column. Reply text is collected before usage deduplication, which is why 0.0.1
  dropped it.
- **Incremental index** over `~/.claude/projects/`, persisted to extension storage and
  keyed by file mtime and byte offset. Unchanged files are skipped; grown files resume
  from their last offset; rewritten or deleted files are handled correctly. On a
  15.5 MB corpus the cold build takes ~190 ms and every rescan after it ~6 ms, reading
  zero bytes. The sessions tree, aggregates tree, and period reports all read the index
  instead of reparsing every file.
- **Thinking tokens** surfaced per turn, per session, and per model.
- **Date-ranged pricing data** in `src/pricing/rates.json`. Historical sessions price at
  the rates that applied when they ran, and unrecognised models are flagged as
  estimated rather than silently guessed. A "pricing as of" stamp appears in reports.
- **Per-session cost** shown inline in the sessions sidebar.
- `TokenMetre: Rebuild Session Index` and `TokenMetre: Open Active Session Report`
  commands.
- A `node:test` suite covering the parser, the index, and the pricing engine.

### Changed

- The index stores token counts and applies cost at read time, so updating rate data
  never requires a reindex.
- Model usage is bucketed by (model, speed, service tier) rather than model alone.
- Extension now activates on startup so the status bar meter is available without
  opening the view.

## [0.0.1] — 2026-05-29

Initial release.

- Sessions sidebar grouped by project
- Per-turn session report with token columns, model chips, and estimated cost
- Hourly and per-model breakdowns
- Daily / monthly / yearly aggregates with per-model expansion
- Period report webview
- CSV export for session and period reports

[2.0.1]: https://github.com/SanketSarmalkar/TokenMetre/releases/tag/v2.0.1
[0.0.1]: https://github.com/SanketSarmalkar/TokenMetre/releases/tag/v0.0.1
