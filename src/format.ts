/** Display helpers shared by the trees, the status bar and the reports. */

export function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** "claude-sonnet-4-6" → "sonnet-4-6" */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, '');
}

export function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Quote a CSV field. Text beginning with a formula character is prefixed, since
 * prompts and titles are free text and spreadsheets execute `=…` on open.
 */
export function csvEsc(s: string): string {
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Local calendar day for a timestamp. Slicing the ISO string would bucket by
 * UTC, which shifts work into the wrong day for anyone not on UTC.
 */
export function localDay(ts: string | number): string {
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Local "YYYY-MM-DD HH:MM", or '' when the timestamp is unusable. */
export function localMinute(ts: string | number): string {
  const day = localDay(ts);
  if (!day) return '';
  const d = new Date(ts);
  return `${day} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
