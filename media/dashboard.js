// Dashboard page. Receives a computed model from the extension and draws it.
// Names come from logs (titles, branches), so every string goes in as text.
(function () {
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('root');
  const tip = document.getElementById('tip');
  const query = Object.assign({ days: 30, project: '' }, vscode.getState());
  const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [0, 'All time']];
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  // --- helpers ---------------------------------------------------------------

  function el(tag, props, ...kids) {
    const node = tag === 'svg' || SVG.has(tag)
      ? document.createElementNS('http://www.w3.org/2000/svg', tag)
      : document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined) continue;
      if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else if (k === 'style') node.style.cssText = v; // CSSOM: allowed where style attributes are not
      else node.setAttribute(k, v);
    }
    node.append(...kids.flat(Infinity).filter(k => k !== undefined && k !== null && k !== false));
    return node;
  }
  const SVG = new Set(['g', 'rect', 'path', 'line', 'text']);

  const usd = n => {
    if (!n) return '$0.00';
    if (n < 0) return '-' + usd(-n);
    if (n < 0.01) return '<$0.01';
    return '$' + n.toLocaleString('en-US', n >= 1000
      ? { maximumFractionDigits: 0 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const tok = n => n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M'
    : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : String(n);
  const pct = (n, of) => of ? Math.round(n / of * 100) + '%' : '0%';
  const short = m => m.replace(/^claude-/, '');
  const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;
  const clock = ms => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  function dayLabel(key) {
    const [y, m, d] = key.split('-').map(Number);
    return d
      ? new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
  }

  function hover(node, content) {
    const show = (x, y) => {
      tip.replaceChildren(...content());
      tip.style.display = 'block';
      const box = tip.getBoundingClientRect();
      tip.style.left = Math.max(4, Math.min(x + 14, innerWidth - box.width - 8)) + 'px';
      tip.style.top = Math.max(4, Math.min(y + 14, innerHeight - box.height - 8)) + 'px';
    };
    const hide = () => { tip.style.display = 'none'; };
    node.addEventListener('pointermove', e => show(e.clientX, e.clientY));
    node.addEventListener('pointerleave', hide);
    node.addEventListener('focus', () => { const b = node.getBoundingClientRect(); show(b.right, b.top); });
    node.addEventListener('blur', hide);
    return node;
  }

  function ask(change) {
    Object.assign(query, change);
    vscode.setState(query);
    vscode.postMessage({ type: 'query', ...query });
  }

  // --- pieces ----------------------------------------------------------------

  function meter(spent, budget) {
    const level = spent >= budget ? 'over' : spent >= budget * 0.8 ? 'warn' : '';
    const word = level === 'over' ? '⚠ over budget' : level === 'warn' ? '⚠ near budget' : 'of budget';
    return [
      el('div', { class: 'meter ' + level }, el('i', { style: `width:${Math.min(100, spent / budget * 100)}%` })),
      el('div', { class: 'note' }, `${pct(spent, budget)} of ${usd(budget)}${level ? ' · ' + word : ''}`),
    ];
  }

  const tile = (label, value, ...notes) => el('div', { class: 'tile' },
    el('div', { class: 'label' }, label), el('div', { class: 'value' }, value),
    notes.map(n => typeof n === 'string' ? el('div', { class: 'note' }, n) : n));

  function tiles(d, budgets) {
    const w = d.window;
    return el('div', { class: 'tiles' },
      tile(query.days ? `Last ${query.days} days` : 'All time', usd(d.cost),
        `${plural(d.sessions, 'session')} · ${plural(d.calls, 'call')} · ${tok(d.tokens)} tokens`),
      tile('Today', usd(d.spend.today),
        ...(budgets.daily ? meter(d.spend.today, budgets.daily) : [`${usd(d.spend.week)} in 7 days`])),
      tile('This month', usd(d.spend.month),
        ...(budgets.monthly ? meter(d.spend.month, budgets.monthly) : []),
        `on pace for ${usd(d.spend.monthForecast)}`),
      tile('5-hour window', w ? usd(w.cost) : '—',
        ...(w ? [`${usd(w.burnRate)}/hour now`, `${usd(w.projected)} by ${clock(w.end)} at this rate`] : ['none open'])),
      tile('Saved by caching', usd(d.cache.saved), `${pct(d.cache.hitRate, 1)} of prompt tokens read from cache`));
  }

  /** Round an axis maximum up to a clean 1/2/2.5/5 step. */
  function axis(max) {
    const raw = max / 4;
    const mag = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].find(s => s * mag >= raw) * mag;
    const ticks = [];
    for (let v = 0; v < max + step; v += step) ticks.push(v);
    return ticks;
  }

  function spendChart(d, colors) {
    const seriesOf = m => m in colors ? m : 'Other';
    const columns = d.columns.map(c => {
      const parts = {};
      for (const [m, v] of Object.entries(c.byModel)) parts[seriesOf(m)] = (parts[seriesOf(m)] || 0) + v;
      return { key: c.key, parts, total: Object.values(parts).reduce((a, b) => a + b, 0) };
    });
    const present = [...Object.keys(colors), 'Other'].filter(m => columns.some(c => c.parts[m]));
    const color = m => `var(--${m in colors ? 's' + colors[m] : 'other'})`;

    const W = Math.max(320, Math.min(1192, document.body.clientWidth - 48)), H = 230, L = 46, B = 22;
    const ticks = axis(Math.max(...columns.map(c => c.total), 0.01));
    const top = ticks[ticks.length - 1];
    const y = v => (H - B) - v / top * (H - B - 8);
    const band = (W - L) / columns.length;
    const bar = Math.min(24, Math.max(2, band * 0.72));
    const every = Math.ceil(columns.length / Math.floor((W - L) / 64));
    const peak = columns.reduce((a, c) => c.total > a.total ? c : a, columns[0]);

    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, height: H, role: 'group', 'aria-label': 'Estimated cost over time by model' },
      ticks.map(t => el('g', {}, el('line', { class: 'grid', x1: L, x2: W, y1: y(t), y2: y(t) }),
        el('text', { x: L - 8, y: y(t) + 4, 'text-anchor': 'end' }, '$' + (t >= 10 || t === 0 || t % 1 === 0 ? t.toLocaleString('en-US') : t.toFixed(2))))));

    columns.forEach((c, i) => {
      const cx = L + band * (i + 0.5);
      const drawn = present.filter(m => c.parts[m]);
      let at = 0;
      const marks = drawn.map((m, j) => {
        const y0 = y(at), y1 = y(at += c.parts[m]);
        const last = j === drawn.length - 1;
        const h = Math.max(y0 - y1 - (last ? 0 : 2), 0.5);
        const r = last ? Math.min(4, h, bar / 2) : 0;
        const x = cx - bar / 2, t = y0 - h;
        return el('path', { fill: color(m), d: `M${x},${y0}V${t + r}Q${x},${t} ${x + r},${t}H${x + bar - r}Q${x + bar},${t} ${x + bar},${t + r}V${y0}Z` });
      });
      const open = () => vscode.postMessage({ type: 'openPeriod', period: c.key });
      svg.append(hover(el('g', {
        class: 'col', tabindex: 0, role: 'button', 'aria-label': `${dayLabel(c.key)}: ${usd(c.total)}`,
        onclick: open, onkeydown: e => { if (e.key === 'Enter') open(); },
      },
        el('rect', { class: 'hit', x: cx - band / 2, y: 0, width: band, height: H - B }), marks,
        c === peak && c.total > 0 && el('text', { x: Math.min(Math.max(cx, L + 22), W - 22), y: y(c.total) - 6, 'text-anchor': 'middle' }, usd(c.total)),
        i % every === 0 && el('text', { x: cx, y: H - 5, 'text-anchor': 'middle' }, dayLabel(c.key)),
      ), () => [
        el('div', { class: 'muted' }, dayLabel(c.key)), el('div', {}, el('strong', {}, usd(c.total)), 'total'),
        ...drawn.slice().reverse().map(m => el('div', {}, el('i', { class: 'key', style: `margin:0;height:3px;align-self:center;background:${color(m)}` }),
          el('strong', {}, usd(c.parts[m])), short(m))),
      ]));
    });

    return el('section', {},
      el('h2', {}, d.columnUnit === 'month' ? 'Spend by month' : 'Spend by day', el('small', {}, 'select a column for its report')),
      present.length > 1 && el('div', { class: 'legend' }, present.map(m => el('span', {}, el('i', { class: 'key', style: `background:${color(m)}` }), short(m)))),
      svg);
  }

  function insights(d) {
    if (!d.insights.length) return null;
    return el('section', {}, el('h2', {}, 'What stands out'),
      el('div', { class: 'insights' }, d.insights.map(i => el('div', { class: 'insight' },
        el('div', { class: 'amount num' }, i.amount === undefined ? '' : usd(i.amount)),
        el('div', {}, el('b', {}, i.title), el('div', { class: 'muted' }, i.body))))));
  }

  function table(title, note, rows, opts) {
    opts = opts || {};
    const total = opts.total || rows.reduce((s, r) => s + r.cost, 0);
    const max = Math.max(...rows.map(r => r.cost), 0.0001);
    return el('section', {}, el('h2', {}, title, note && el('small', {}, note)),
      rows.length === 0 ? el('div', { class: 'muted' }, opts.empty || 'Nothing in this range.') :
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', {}, opts.head || 'Name'), el('th', { class: 'r' }, 'Calls'), el('th', { class: 'r' }, 'Share'), el('th', { class: 'r' }, 'Cost'))),
        el('tbody', {}, rows.map(r => el('tr', {},
          el('td', { class: 'name' },
            el('div', { class: 'clip', title: r.name },
              opts.color && el('i', { class: 'key', style: `background:${opts.color(r)}` }),
              opts.open ? el('a', { href: '#', onclick: e => { e.preventDefault(); opts.open(r); } }, r.name) : (opts.label ? opts.label(r) : r.name),
              r.detail && el('span', { class: 'muted' }, '  ' + r.detail)),
            el('div', { class: 'bar', style: `width:${r.cost / max * 100}%${opts.color ? ';background:' + opts.color(r) : ''}` })),
          el('td', { class: 'r muted' }, r.calls.toLocaleString('en-US')),
          el('td', { class: 'r muted' }, pct(r.cost, total)),
          el('td', { class: 'r' }, usd(r.cost)))))));
  }

  function heatmap(d) {
    const max = Math.max(...d.heatmap.flat());
    // Square-root steps: spend is heavily skewed, and linear ones leave one dark cell.
    const step = v => v <= 0 ? 'var(--track)' : `var(--h${Math.min(4, Math.floor(Math.sqrt(v / max) * 5))})`;
    return el('section', {}, el('h2', {}, 'When you spend', el('small', {}, 'cost by weekday and hour, local time')),
      el('div', { class: 'heat' }, el('span', {}), Array.from({ length: 24 }, (_, h) => el('span', {}, h % 6 === 0 ? String(h).padStart(2, '0') : '')),
        d.heatmap.map((row, i) => [el('span', {}, DAYS[i]), row.map((v, h) => hover(
          el('div', { class: 'cell', style: `background:${step(v)}`, role: 'img', 'aria-label': `${DAYS[i]} ${h}:00, ${usd(v)}` }),
          () => [el('div', { class: 'muted' }, `${DAYS[i]} ${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59`), el('div', {}, el('strong', {}, usd(v)))]))])),
      el('div', { class: 'scale' }, 'less', [0, 1, 2, 3, 4].map(i => el('i', { style: `background:var(--h${i})` })), 'more'));
  }

  function whatIf(d) {
    return el('section', {}, el('h2', {}, 'Same tokens, one model', el('small', {}, `against ${usd(d.cost)} actual`)),
      el('table', {}, el('tbody', {}, d.whatIf.map(w => el('tr', {},
        el('td', { class: 'name' }, short(w.model)),
        el('td', { class: 'r muted' }, d.cost ? (w.cost >= d.cost ? '+' : '−') + Math.abs(Math.round((w.cost / d.cost - 1) * 100)) + '%' : ''),
        el('td', { class: 'r' }, usd(w.cost)))))),
      el('div', { class: 'muted', style: 'margin-top:8px' }, 'A price comparison only: another model would use a different number of tokens and turns.'));
  }

  function tools(d) {
    const max = Math.max(...d.tools.map(t => t.count), 1);
    return el('section', {}, el('h2', {}, 'Tool calls', el('small', {}, 'most used')),
      d.tools.length === 0 ? el('div', { class: 'muted' }, 'Nothing in this range.') :
      el('table', {}, el('tbody', {}, d.tools.map(t => el('tr', {},
        el('td', { class: 'name' }, el('div', { class: 'clip', title: t.name }, t.name), el('div', { class: 'bar', style: `width:${t.count / max * 100}%` })),
        el('td', { class: 'r' }, t.count.toLocaleString('en-US')))))));
  }

  // --- page ------------------------------------------------------------------

  let last;
  function render(msg) {
    last = msg;
    const d = msg.data, colors = msg.colors;
    const scroll = document.documentElement.scrollTop;
    const color = r => `var(--${r.name in colors ? 's' + colors[r.name] : 'other'})`;
    const select = el('select', { 'aria-label': 'Project', onchange: e => ask({ project: e.target.value }) },
      el('option', { value: '' }, 'All projects'), msg.projects.map(p => el('option', { value: p.id }, p.name)));
    select.value = query.project;

    root.replaceChildren(
      el('header', {}, el('h1', {}, 'TokenMetre'), select,
        el('div', { class: 'seg', role: 'group', 'aria-label': 'Date range' }, RANGES.map(([days, label]) =>
          el('button', { 'aria-pressed': String(query.days === days), onclick: () => ask({ days }) }, label))),
        el('button', { class: 'plain', onclick: () => vscode.postMessage({ type: 'exportCsv', ...query }) }, 'Export CSV')),
      // Budgets cover every project, so one project's spend isn't a share of them.
      tiles(d, query.project ? { daily: 0, monthly: 0 } : msg.budgets),
      ...(d.calls === 0 ? [el('div', { class: 'empty' }, 'No Claude Code usage in this range. Try a longer one.')] : [
        spendChart(d, colors),
        insights(d),
        el('div', { class: 'pair' },
          table('Models', '', d.models, { head: 'Model', color, label: r => short(r.name) }), whatIf(d)),
        el('div', { class: 'pair' },
          table('Projects', '', d.projects.slice(0, 10), { head: 'Project', total: d.cost }),
          table('Branches', '', d.branches, { head: 'Branch', total: d.cost, empty: 'No git branches recorded in this range.' })),
        table('Most expensive sessions', 'subagents included', d.topSessions, { head: 'Session', total: d.cost, open: r => vscode.postMessage({ type: 'openSession', file: r.id }) }),
        el('div', { class: 'pair' },
          table('Subagents', `${pct(d.agentCost, d.cost)} of spend`, d.agents, { head: 'Type', total: d.cost, empty: 'No subagents in this range.' }), tools(d)),
        heatmap(d),
      ].filter(Boolean)),
      el('footer', {},
        `Estimates from API list prices as of ${msg.pricingAsOf}; subscriptions aren’t billed this way. `,
        'Claude Code doesn’t log its background calls, such as titles and safety checks, so real usage runs somewhat higher. ',
        'The 5-hour window is reconstructed from your activity and doesn’t show plan limits.',
        d.unpriced.length ? ` No listed price for ${d.unpriced.join(', ')}; a similar model’s rate was used.` : ''));
    document.documentElement.scrollTop = scroll;
  }

  window.addEventListener('message', e => {
    if (e.data.type === 'data') render(e.data);
    else if (e.data.type === 'progress') root.replaceChildren(el('div', { class: 'empty' }, e.data.text));
  });
  window.addEventListener('scroll', () => { tip.style.display = 'none'; }, { passive: true });
  let resize;
  window.addEventListener('resize', () => { clearTimeout(resize); resize = setTimeout(() => last && render(last), 150); });
  ask({});
})();
