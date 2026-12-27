/* Analysis / Usage: Settings tab + sidebar shortcut, one home.
   Every number comes from the engine's analysis.query aggregation over the
   real request ledger (ctx_request_log) — all chats or this chat. No static
   or invented data: an empty ledger shows a designed empty state, a failed
   query shows an error with retry, and bounded parts (request list, latency
   sample, day series, facet lists) are labelled where they are cut.
   Cost is summed only over requests whose price was known (server,
   labelled list price, free $0, or included-in-plan subscription /
   web-cookie / local); truly unknown-price requests are counted apart,
   never treated as free. Saved % is transcript-only. Account/group/
   sub-agent names are write-time snapshots; older rows without them
   read as "(none recorded)", and old sub-agent rows whose chat cannot
   be derived keep an unknown chat. Drilldown: chat -> session ->
   sub-agent -> request log. */
const AnalysisGraphs = (() => {
  let appRef = null;
  const COLORS = ['#4f7cff', '#22a06b', '#e8a13a', '#b06ee8', '#e05252', '#2aa8b5', '#8a94a6', '#d16ba5', '#7a9e43'];
  const RANGES = [['today', 'Today'], ['7d', '7 days'], ['30d', '30 days'], ['90d', '90 days'], ['all', 'All']];
  const DIMENSIONS = [
    ['chat', 'Chat'], ['session', 'Session'], ['subagent', 'Sub-agent'],
    ['provider', 'Provider'], ['account', 'Account'], ['model', 'Model'],
    ['group', 'Group'], ['algorithm', 'Algorithm'], ['policy', 'Policy'],
  ];
  const FILTERS = [
    ['chatId', 'Chat', 'chat'], ['sessionId', 'Session', 'session'],
    ['subagentId', 'Sub-agent', 'subagent'],
    ['provider', 'Provider', 'provider'], ['accountId', 'Account', 'account'],
    ['model', 'Model', 'model'], ['group', 'Group', 'group'],
    ['algorithm', 'Algorithm', 'algorithm'], ['status', 'Status', 'status'],
    ['kind', 'Kind', 'kind'], ['policy', 'Policy', 'policy'],
  ];
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => !isFinite(n) ? '—' : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : Math.round(n).toLocaleString('en-US');
  const money = (n) => '$' + (Math.abs(n) >= 0.01 || n === 0 ? Number(n).toFixed(2) : Number(n).toFixed(4));
  const costLabel = (r) => r.costUsd == null ? 'cost unknown'
    : (r.costSource === 'subscription' || r.costSource === 'web_cookie')
      ? 'included in plan · no per-token price'
      : r.costSource === 'local' ? 'local · no per-token price'
      : money(r.costUsd) + (r.costSource ? ' (' + r.costSource + ')' : '');
  const ms = (n) => n == null || !isFinite(n) ? '—' : n >= 1000 ? (n / 1000).toFixed(1) + ' s' : Math.round(n) + ' ms';
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : (r || {}); } catch (e) { return {}; } };
  const tokensOf = (r) => (r.inputTokens || 0) + (r.outputTokens || 0);
  const dayLabel = (dayIdx) => {
    const d = new Date(dayIdx * 864e5);
    return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  };
  const tip = (label) => ` data-tip="${esc(label)}" title="${esc(label)}"`;

  const defaultState = () => ({
    range: '30d', scope: 'all', dimension: 'provider',
    chatId: '', sessionId: '', subagentId: '',
    provider: '', accountId: '', model: '', group: '', algorithm: '', status: '', kind: '', policy: '',
  });
  const shortId = (v) => {
    const s = String(v == null ? '' : v);
    return s.length > 22 ? s.slice(0, 10) + '…' + s.slice(-6) : s;
  };
  const costBreakdown = (t) => {
    const bits = [];
    if (t.costServer) bits.push(t.costServer + ' server-priced');
    if (t.costList) bits.push(t.costList + ' list-priced');
    if (t.costFree) bits.push(t.costFree + ' free');
    if (t.costIncluded) bits.push(t.costIncluded + ' included in plan');
    if (t.costUnknown) bits.push(t.costUnknown + ' price unknown');
    return bits.join(' · ') || 'no priced requests';
  };
  const rowCost = (r) => {
    if (r.costIncluded && !r.costServer && !r.costList && !r.costFree && !r.costUnknown)
      return 'included in plan';
    if (r.costKnown) return money(r.costUsd) + ' known'
      + (r.costIncluded ? ' · ' + r.costIncluded + ' included' : '')
      + (r.costUnknown ? ' · ' + r.costUnknown + ' unknown' : '');
    return 'cost unknown';
  };
  // Filters survive closing Settings, so the sidebar shortcut lands back on
  // the same view the user left.
  let state = defaultState();
  let facetLabels = {}; // filter key -> value -> display label, from last query

  function queryParams(st, now) {
    const t = now || Date.now();
    const start = new Date(t); start.setHours(0, 0, 0, 0);
    const days = { today: 0, '7d': 6, '30d': 29, '90d': 89 }[st.range];
    const params = {
      scope: st.scope, toMs: t, nowMs: t,
      tzOffsetMinutes: -new Date(t).getTimezoneOffset(),
      limit: 100, top: 8,
    };
    if (days != null) params.fromMs = start.getTime() - days * 864e5;
    for (const [key] of FILTERS) if (st[key]) params[key] = st[key];
    return params;
  }

  function sender() {
    try {
      const kit = typeof nativeKit === 'function' ? nativeKit() : null;
      if (kit && kit.agent && typeof kit.agent.subagents === 'function') {
        return async (params) => {
          const key = (appRef && appRef.chat && appRef.chat.mainId) || '';
          const r = await kit.agent.subagents({ action: 'analysis.query', sessionKey: key, ...params });
          const out = parse(r && (r.resultJson || r.json) || r);
          if (out && out.error) throw new Error(out.error);
          return out;
        };
      }
    } catch (e) { /* no engine */ }
    return null;
  }

  /* ---------- charts (lightweight SVG, tap for exact values) ---------- */
  const MAX_POINTS = 60;
  function downsample(arr, max) {
    const m = max || MAX_POINTS;
    if (arr.length <= m) return arr;
    const step = arr.length / m, out = [];
    for (let i = 0; i < m; i++) out.push(arr[Math.floor(i * step)]);
    if (out[out.length - 1] !== arr[arr.length - 1]) out.push(arr[arr.length - 1]);
    return out;
  }
  function zoomTransform(scale, tx, ty) {
    const k = Math.min(6, Math.max(1, scale || 1));
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v || 0));
    const cx = k === 1 ? 0 : clamp(tx, -320 * (k - 1), 0);
    const cy = k === 1 ? 0 : clamp(ty, -136 * (k - 1), 0);
    return { scale: k, tx: cx, ty: cy, css: 'translate(' + cx + 'px,' + cy + 'px) scale(' + k + ')' };
  }
  const section = (title, body, note) =>
    `<section class="ag-sec"><h3 class="ag-h">${esc(title)}</h3>${body}${note ? `<p class="ag-note">${esc(note)}</p>` : ''}</section>`;
  const legend = (items) => `<ul class="ag-legend">${items.map((it, i) =>
    `<li${it.drill ? ` data-ag-drill="${esc(it.drill)}" role="button" tabindex="0"` : ''}${tip(it.tip || it.label)}><span class="ag-dot" style="background:${it.color || COLORS[i % COLORS.length]}"></span><span class="ag-legend-label">${esc(it.label)}</span> <b>${esc(it.value)}</b></li>`).join('')}</ul>`;

  function donut(items, centerLabel) {
    const total = items.reduce((s, i) => s + i.value, 0);
    if (!total) return '<p class="ag-note">No tokens in this view yet.</p>';
    let acc = 0; const R = 42, C = 2 * Math.PI * R;
    const segs = items.filter((i) => i.value > 0).map((it, i) => {
      const frac = it.value / total, dash = frac * C, off = -acc * C; acc += frac;
      const pct = Math.round(frac * 100);
      return `<circle cx="55" cy="55" r="${R}" fill="none" stroke="${it.color || COLORS[i % COLORS.length]}" stroke-width="17" stroke-dasharray="${dash.toFixed(1)} ${(C - dash).toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 55 55)"${it.drill ? ` data-ag-drill="${esc(it.drill)}"` : ''}${tip(it.label + ': ' + fmt(it.value) + ' tokens (' + pct + '%)')}><title>${esc(it.label)}: ${esc(fmt(it.value))} (${pct}%)</title></circle>`;
    }).join('');
    return `<div class="ag-donut-wrap"><svg class="ag-donut" viewBox="0 0 110 110" role="img" aria-label="${esc(centerLabel)}">${segs}<text x="55" y="52" text-anchor="middle" class="ag-donut-num">${esc(fmt(total))}</text><text x="55" y="66" text-anchor="middle" class="ag-donut-lab">${esc(centerLabel)}</text></svg>${legend(items.map((it) => ({ ...it, value: fmt(it.value) + ' · ' + Math.round(it.value / total * 100) + '%' })))}</div>`;
  }

  function zoomWrap(svg, label) {
    return `<div class="ag-zoom"><div class="ag-zoom-btns"><button type="button" data-ag-zoom="out" aria-label="Zoom out">−</button><button type="button" data-ag-zoom="in" aria-label="Zoom in">+</button><button type="button" data-ag-zoom="reset">Reset</button></div>${svg}</div><p class="ag-note">${esc(label)}</p>`;
  }

  // Stacked input/output/cache bars per day.
  function stackedBars(series) {
    const days = series.slice(-60);
    if (!days.length) return '<p class="ag-note">No days in this view yet.</p>';
    const W = 320, H = 124, P = 4, base = H - 16;
    const max = Math.max(1, ...days.map((d) => tokensOf(d)));
    const bw = (W - 2 * P) / days.length;
    const rects = days.map((d, i) => {
      const x = P + i * bw;
      // Cache is not stacked: providers report it inside input tokens,
      // so stacking would double-count. It stays in the tooltip/legend.
      const parts = [
        ['Input', d.inputTokens || 0, COLORS[0]],
        ['Output', d.outputTokens || 0, COLORS[1]],
      ];
      let y = base;
      const label = dayLabel(d.day) + ': ' + fmt(tokensOf(d)) + ' tokens · ' + d.requests + ' requests'
        + ' · cache ' + fmt((d.cacheReadTokens || 0) + (d.cacheWriteTokens || 0))
        + (d.errors ? ' · ' + d.errors + ' failed' : '');
      const segs = parts.filter(([, v]) => v > 0).map(([name, v, color]) => {
        const hgt = Math.max(1, (v / max) * (base - 6));
        y -= hgt;
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(1, bw - 1).toFixed(1)}" height="${hgt.toFixed(1)}" fill="${color}"${tip(label + ' · ' + name + ' ' + fmt(v))}><title>${esc(label)}</title></rect>`;
      }).join('');
      return segs || `<rect x="${x.toFixed(1)}" y="${base - 1}" width="${Math.max(1, bw - 1).toFixed(1)}" height="1" fill="${COLORS[6]}"${tip(label)}></rect>`;
    }).join('');
    const labels = days.map((d, i) => (i === 0 || i === days.length - 1)
      ? `<text x="${P + i * bw + bw / 2}" y="${H - 3}" text-anchor="${i === 0 ? 'start' : 'end'}" class="ag-axis">${esc(dayLabel(d.day).slice(5))}</text>` : '').join('');
    const svg = `<svg class="ag-line" viewBox="0 0 ${W} ${H}" role="img" aria-label="Tokens per day, stacked input and output"><g class="ag-view">${rects}${labels}</g></svg>`;
    return zoomWrap(svg, (series.length > days.length ? 'Newest ' + days.length + ' of ' + series.length + ' days. ' : '')
      + 'Drag to pan, pinch or Ctrl+scroll to zoom, tap a bar for exact numbers.')
      + legend([
        { label: 'Input', color: COLORS[0], value: fmt(days.reduce((a, d) => a + (d.inputTokens || 0), 0)) },
        { label: 'Output', color: COLORS[1], value: fmt(days.reduce((a, d) => a + (d.outputTokens || 0), 0)) },
        { label: 'Cache read+write (inside input, not stacked)', color: COLORS[2], value: fmt(days.reduce((a, d) => a + (d.cacheReadTokens || 0) + (d.cacheWriteTokens || 0), 0)) },
      ]);
  }

  // Avg latency line with failed-request bars behind it (own scale, labelled).
  function latencyTrend(series) {
    const days = downsample(series);
    if (!days.length) return '<p class="ag-note">No days in this view yet.</p>';
    const W = 320, H = 124, P = 8, base = H - 16;
    const maxLat = Math.max(1, ...days.map((d) => d.avgLatencyMs || 0));
    const maxErr = Math.max(1, ...days.map((d) => d.errors || 0));
    const x = (i) => days.length === 1 ? W / 2 : P + i * (W - 2 * P) / (days.length - 1);
    const y = (v) => base - (v / maxLat) * (base - 8);
    const bw = Math.max(2, (W - 2 * P) / days.length - 1);
    const errBars = days.map((d, i) => (d.errors || 0) > 0
      ? `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${(base - (d.errors / maxErr) * (base - 8)).toFixed(1)}" width="${bw.toFixed(1)}" height="${((d.errors / maxErr) * (base - 8)).toFixed(1)}" fill="${COLORS[4]}" opacity="0.35"${tip(dayLabel(d.day) + ': ' + d.errors + ' failed of ' + d.requests + ' requests')}><title>${esc(dayLabel(d.day))}: ${d.errors} failed</title></rect>` : '').join('');
    const pts = days.map((d, i) => x(i).toFixed(1) + ',' + y(d.avgLatencyMs || 0).toFixed(1)).join(' ');
    const dots = days.map((d, i) =>
      `<circle cx="${x(i).toFixed(1)}" cy="${y(d.avgLatencyMs || 0).toFixed(1)}" r="3.2" fill="${COLORS[5]}"${tip(dayLabel(d.day) + ': avg latency ' + ms(d.avgLatencyMs) + ' · ' + d.errors + ' failed · ' + d.requests + ' requests')}><title>${esc(dayLabel(d.day))}: ${esc(ms(d.avgLatencyMs))}</title></circle>`).join('');
    const labels = days.map((d, i) => (i === 0 || i === days.length - 1)
      ? `<text x="${x(i)}" y="${H - 3}" text-anchor="${i === 0 ? 'start' : 'end'}" class="ag-axis">${esc(dayLabel(d.day).slice(5))}</text>` : '').join('');
    const svg = `<svg class="ag-line" viewBox="0 0 ${W} ${H}" role="img" aria-label="Average latency and failed requests per day"><g class="ag-view">${errBars}<polyline points="${pts}" fill="none" stroke="${COLORS[5]}" stroke-width="2.2" stroke-linejoin="round"/>${dots}${labels}</g></svg>`;
    return zoomWrap(svg, 'Line: average latency per day. Red bars: failed requests (own scale). Tap a point for exact numbers.');
  }

  // One-metric daily line (cost / error rate), tap for exact values.
  function trendLine(series, pick, fmtValue, label, color) {
    const days = downsample(series || []);
    if (!days.length) return '<p class="ag-note">No days in this view yet.</p>';
    const W = 320, H = 110, P = 8, base = H - 16;
    const max = Math.max(0.000001, ...days.map((d) => pick(d) || 0));
    const x = (i) => days.length === 1 ? W / 2 : P + i * (W - 2 * P) / (days.length - 1);
    const y = (v) => base - ((v || 0) / max) * (base - 10);
    const pts = days.map((d, i) => x(i).toFixed(1) + ',' + y(pick(d)).toFixed(1)).join(' ');
    const dots = days.map((d, i) =>
      `<circle cx="${x(i).toFixed(1)}" cy="${y(pick(d)).toFixed(1)}" r="3.2" fill="${color}"${tip(dayLabel(d.day) + ': ' + label + ' ' + fmtValue(pick(d)) + ' · ' + d.requests + ' requests · ' + (d.errors || 0) + ' failed')}><title>${esc(dayLabel(d.day))}: ${esc(fmtValue(pick(d)))}</title></circle>`).join('');
    const labels = days.map((d, i) => (i === 0 || i === days.length - 1)
      ? `<text x="${x(i)}" y="${H - 3}" text-anchor="${i === 0 ? 'start' : 'end'}" class="ag-axis">${esc(dayLabel(d.day).slice(5))}</text>` : '').join('');
    const svg = `<svg class="ag-line" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} per day"><g class="ag-view"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round"/>${dots}${labels}</g></svg>`;
    return zoomWrap(svg, label + ' per day. Tap a point for exact numbers.');
  }

  function compareSection(data, st) {
    const prev = data.previous;
    if (!prev) return '<p class="ag-note">Pick Today / 7 / 30 / 90 days to compare with the previous equal period.</p>';
    const t = data.totals;
    const delta = (cur, old, fmtValue) => {
      if (!old) return fmtValue(cur) + ' (was 0)';
      const pct = Math.round((cur - old) / Math.abs(old) * 100);
      return fmtValue(cur) + ' (' + (pct > 0 ? '+' : '') + pct + '% vs ' + fmtValue(old) + ')';
    };
    const cell = (label, value) => `<div class="ag-compare-cell"><span>${esc(label)}</span><b>${esc(value)}</b></div>`;
    return `<div class="ag-compare">
      ${cell('Requests', delta(t.requests, prev.requests, fmt))}
      ${cell('Tokens', delta(tokensOf(t), tokensOf(prev), fmt))}
      ${cell('Known cost', delta(t.costUsd || 0, prev.costUsd || 0, money))}
      ${cell('Errors', delta(t.errors || 0, prev.errors || 0, fmt))}
      ${cell('Avg latency', delta(Math.round(t.avgLatencyMs || 0), Math.round(prev.avgLatencyMs || 0), (v) => ms(v)))}
      ${cell('Cache hit', (t.cacheHitPct || 0) + '% (was ' + (prev.cacheHitPct || 0) + '%)')}
    </div><p class="ag-note">Previous equal period, same scope and filters. Cost compares known cost only (${esc(costBreakdown(t))}).</p>`;
  }

  function cacheSavedSection(t) {
    const billed = t.billedTokens != null ? t.billedTokens : tokensOf(t);
    const row = (label, value, sub) =>
      `<div class="ag-kv"><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(sub)}</small></div>`;
    return `<div class="ag-kv-list">
      ${row('Cache hit', (t.cacheHitPct || 0) + '%', fmt(t.cacheReadTokens) + ' cache-read of ' + fmt(t.inputTokens) + ' input tokens')}
      ${row('Cache write', fmt(t.cacheWriteTokens), 'provider-reported prompt-cache writes')}
      ${row('Full transcript', fmt(t.fullTokens), 'what requests would have carried with everything in')}
      ${row('Sent after policy', fmt(t.sentTokens), fmt(t.savedTokens) + ' saved · ' + (t.savedPct || 0) + '% (transcript-only)')}
      ${row('Billed / reported', fmt(billed), fmt(t.inputTokens) + ' in + ' + fmt(t.outputTokens) + ' out, provider-reported')}
      ${row('Cost basis', money(t.costUsd || 0), costBreakdown(t))}
    </div>`;
  }

  // Calendar heatmap from the day series (last ~12 weeks present in view).
  function dailyHeatmap(series) {
    const days = (series || []).slice(-84);
    if (!days.length) return '<p class="ag-note">No days in this view yet.</p>';
    const max = Math.max(1, ...days.map(tokensOf));
    const cells = days.map((d) => {
      const v = tokensOf(d);
      const alpha = v ? (0.18 + 0.82 * v / max).toFixed(2) : 0;
      const label = dayLabel(d.day) + ': ' + fmt(v) + ' tokens · ' + d.requests
        + ' requests · ' + money(d.costUsd || 0) + ' known cost'
        + (d.errors ? ' · ' + d.errors + ' failed' : '');
      return `<span class="ag-day-cell" style="background:rgba(79,124,255,${alpha})"${tip(label)}></span>`;
    }).join('');
    return `<div class="ag-day-heat" role="img" aria-label="Daily activity heatmap">${cells}</div>`
      + '<p class="ag-note">One cell per day in this view (newest last). Darker = more tokens. Tap a cell for exact numbers.</p>';
  }

  function topSection(data) {
    const chats = ((data.dimensions && data.dimensions.chat) || {}).rows || [];
    const tasks = data.topTasks || [];
    const chatRows = chats.slice(0, 5).map((r, i) => {
      const label = r.key == null ? '(unknown chat — old sub-agent rows)' : shortId(r.label || r.key);
      const drill = r.key === '__other__' ? '' : 'chatId=' + (r.key == null ? '__none__' : r.key);
      return `<li><button type="button" class="ag-bar" ${drill ? `data-ag-drill="${esc(drill)}"` : 'disabled'}${tip((r.key || 'unknown chat') + ': ' + fmt(tokensOf(r)) + ' tokens · ' + r.requests + ' req · ' + rowCost(r))}>
        <span class="ag-bar-head"><span class="ag-bar-label">#${i + 1} ${esc(label)}</span>
        <span class="ag-bar-num">${esc(fmt(tokensOf(r)))} tok · ${esc(r.requests)} req · ${esc(rowCost(r))}</span></span></button></li>`;
    }).join('');
    const taskRows = tasks.slice(0, 5).map((r, i) => {
      const label = r.label || ('Turn ' + r.turn);
      const drill = r.chatId ? 'chatId=' + r.chatId : '';
      return `<li><button type="button" class="ag-bar" ${drill ? `data-ag-drill="${esc(drill)}"` : 'disabled'}${tip(label + ': ' + fmt(tokensOf(r)) + ' tokens · ' + r.requests + ' req · ' + rowCost(r) + ' · avg ' + ms(r.avgLatencyMs))}>
        <span class="ag-bar-head"><span class="ag-bar-label">#${i + 1} ${esc(label)}</span>
        <span class="ag-bar-num">${esc(fmt(tokensOf(r)))} tok · ${esc(r.requests)} req · ${esc(rowCost(r))}</span></span></button></li>`;
    }).join('');
    return `<h4 class="ag-subh">Top chats</h4>`
      + (chatRows ? `<ol class="ag-bars">${chatRows}</ol>` : '<p class="ag-note">No chats yet.</p>')
      + `<h4 class="ag-subh">Top tasks (chat turns)</h4>`
      + (taskRows ? `<ol class="ag-bars">${taskRows}</ol>` : '<p class="ag-note">No tasks yet.</p>')
      + '<p class="ag-note">Tap a chat to drill into its sessions, then sub-agents, then the request log.</p>';
  }

  const EXPORT_COLS = ['seq', 'at', 'chatId', 'sessionId', 'subagentId', 'subagentLabel',
    'turn', 'step', 'kind', 'status', 'provider', 'accountId', 'accountLabel', 'model',
    'routeGroup', 'groupName', 'routeAlgorithm', 'policy', 'inputTokens', 'outputTokens',
    'cacheReadTokens', 'cacheWriteTokens', 'fullTokens', 'sentTokens', 'savedTokens',
    'latencyMs', 'costUsd', 'costSource', 'prompt'];
  function rowsToCsv(rows) {
    const cell = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return [EXPORT_COLS.join(',')]
      .concat((rows || []).map((r) => EXPORT_COLS.map((c) => cell(r[c])).join(',')))
      .join('\n') + '\n';
  }
  function exportJson(data) {
    return JSON.stringify({
      exportedFrom: 'real request ledger (analysis.query)',
      scope: data.scope, fromMs: data.fromMs, toMs: data.toMs,
      totals: data.totals, previous: data.previous || null,
      rowsTotal: data.rowsTotal, rowsTruncated: !!data.rowsTruncated,
      rows: data.rows || [],
    }, null, 2);
  }

  function heatmap(data) {
    const heat = (data && data.heatmap) || { today: 0, cells: [] };
    const byKey = new Map((heat.cells || []).map((c) => [c.day + '|' + c.hour, c]));
    const max = Math.max(1, ...(heat.cells || []).map((c) => c.tokens || 0));
    const head = '<span class="ag-heat-corner"></span>' + Array.from({ length: 24 }, (_, hr) =>
      `<span class="ag-heat-h">${hr % 6 === 0 ? hr : ''}</span>`).join('');
    const body = Array.from({ length: 7 }, (_, i) => {
      const day = heat.today - 6 + i;
      return `<span class="ag-heat-day">${esc(dayLabel(day).slice(5))}</span>` + Array.from({ length: 24 }, (_, hr) => {
        const c = byKey.get(day + '|' + hr);
        const v = c ? c.tokens || 0 : 0;
        const alpha = v ? (0.18 + 0.82 * v / max).toFixed(2) : 0;
        const label = dayLabel(day) + ' ' + String(hr).padStart(2, '0') + ':00 — '
          + (c ? fmt(v) + ' tokens · ' + c.requests + ' requests' + (c.errors ? ' · ' + c.errors + ' failed' : '') : 'no requests');
        return `<span class="ag-heat-cell" style="background:rgba(79,124,255,${alpha})"${tip(label)}></span>`;
      }).join('');
    }).join('');
    return `<div class="ag-heat-scroll"><div class="ag-heat" role="img" aria-label="Activity heatmap, last 7 days by hour">${head}${body}</div></div>`
      + '<p class="ag-note">Darker = more tokens that hour. Tap a cell for the exact number.</p>';
  }

  /* ---------- render ---------- */
  function filterLabel(st, key, facetKey) {
    const value = st[key];
    if (!value) return 'All';
    if (value === '__none__') return '(none recorded)';
    return shortId((facetLabels[facetKey] && facetLabels[facetKey][value]) || value);
  }

  function controls(st) {
    const anyFilter = FILTERS.some(([key]) => st[key]);
    return `<div class="ag-sticky">
      <div class="ag-controls" role="group" aria-label="Time range">
        ${RANGES.map(([v, l]) => `<button type="button" class="ag-chip${st.range === v ? ' ag-chip-on' : ''}" data-ag-range="${v}" aria-pressed="${st.range === v}">${l}</button>`).join('')}
        <span class="ag-controls-sep" aria-hidden="true"></span>
        <button type="button" class="ag-chip${st.scope === 'all' ? ' ag-chip-on' : ''}" data-ag-scope="all" aria-pressed="${st.scope === 'all'}">All chats</button>
        <button type="button" class="ag-chip${st.scope === 'chat' ? ' ag-chip-on' : ''}" data-ag-scope="chat" aria-pressed="${st.scope === 'chat'}">This chat</button>
      </div>
      <div class="ag-controls ag-filter-row" role="group" aria-label="Filters">
        ${FILTERS.map(([key, label, facetKey]) => {
          const value = filterLabel(st, key, facetKey);
          return `<button type="button" class="ag-chip ag-filter-chip${st[key] ? ' ag-chip-on' : ''}" data-ag-filter="${key}" aria-haspopup="listbox" aria-expanded="false">${esc(label)}: <b>${esc(value)}</b><span aria-hidden="true">▾</span></button>`;
        }).join('')}
        ${anyFilter ? '<button type="button" class="ag-chip ag-clear" data-ag-clear>Clear filters</button>' : ''}
      </div>
      <div class="ag-controls ag-export-row" role="group" aria-label="Export">
        <button type="button" class="ag-chip" data-ag-export="csv">Export CSV</button>
        <button type="button" class="ag-chip" data-ag-export="json">Export JSON</button>
        <span class="ag-export-note">Filtered ledger, up to 5,000 newest rows</span>
      </div>
      <p class="ag-tip" data-ag-tip aria-live="polite">Tap any bar, slice, point or cell for its exact value. Tap a ranked row to filter by it. Chat → session → sub-agent → request log.</p>
    </div>`;
  }

  function kpiTiles(t) {
    const success = t.requests ? Math.round((t.ok || 0) / t.requests * 100) : 0;
    const tile = (label, value, sub) =>
      `<div class="ag-tile"><dt>${esc(label)}</dt><dd>${esc(value)}</dd><span>${esc(sub)}</span></div>`;
    return `<dl class="ag-tiles">
      ${tile('Requests', fmt(t.requests), (t.ok || 0) + ' ok · ' + (t.errors || 0) + ' failed'
        + (t.overflows ? ' · ' + t.overflows + ' overflow retries' : '')
        + ' · ' + success + '% success · ' + (t.errorRatePct || 0) + '% errors')}
      ${tile('Chats / sessions / sub-agents',
        fmt(t.chats || 0) + ' / ' + fmt(t.sessions || 0) + ' / ' + fmt(t.subagents || 0),
        'distinct in this view; old sub-agent rows may have unknown chat')}
      ${tile('Tokens in / out', fmt(t.inputTokens) + ' / ' + fmt(t.outputTokens), fmt(tokensOf(t)) + ' total reported')}
      ${tile('Cache read / write', fmt(t.cacheReadTokens) + ' / ' + fmt(t.cacheWriteTokens),
        (t.cacheHitPct || 0) + '% cache hit of input tokens')}
      ${tile('Known cost', t.costKnown ? money(t.costUsd) : '—', costBreakdown(t))}
      ${tile('Latency p50 / p95', ms(t.latencyP50Ms) + ' / ' + ms(t.latencyP95Ms),
        'avg ' + ms(t.avgLatencyMs) + (t.latencySampleTruncated
          ? ' · percentiles over newest ' + fmt(t.latencySample) + ' timed requests' : ''))}
      ${tile('Saved by policy', (t.savedPct || 0) + '%',
        fmt(t.savedTokens) + ' transcript tokens saved (transcript-only, not billed tokens)')}
    </dl>`;
  }

  function dimensionSection(data, st) {
    const dim = (data.dimensions && data.dimensions[st.dimension]) || { rows: [], other: null };
    const rows = [...(dim.rows || []), ...(dim.other ? [dim.other] : [])];
    const switcher = `<div class="ag-controls" role="group" aria-label="Break down by">
      ${DIMENSIONS.map(([v, l]) => `<button type="button" class="ag-chip${st.dimension === v ? ' ag-chip-on' : ''}" data-ag-dimension="${v}" aria-pressed="${st.dimension === v}">${l}</button>`).join('')}
    </div>`;
    if (!rows.length) return switcher + '<p class="ag-note">Nothing recorded for this breakdown yet.</p>';
    const filterKey = { chat: 'chatId', session: 'sessionId', subagent: 'subagentId',
      provider: 'provider', account: 'accountId', model: 'model', group: 'group',
      algorithm: 'algorithm', policy: 'policy' }[st.dimension];
    const max = Math.max(1, ...rows.map(tokensOf));
    const bars = `<ol class="ag-bars" aria-label="Ranked by tokens">${rows.map((r, i) => {
      const rawLabel = r.label || r.key || '(none recorded)';
      const label = (st.dimension === 'chat' || st.dimension === 'session')
        ? shortId(rawLabel) : rawLabel;
      const drill = r.key === '__other__' ? '' : filterKey + '=' + (r.key == null ? '__none__' : r.key);
      const sub = r.requests + ' req · ' + rowCost(r)
        + ' · avg ' + ms(r.avgLatencyMs)
        + (r.errors ? ' · ' + r.errors + ' failed ('
          + (r.errorRatePct != null && r.errorRatePct !== 0 ? r.errorRatePct
            : Math.round(r.errors / Math.max(1, r.requests) * 1000) / 10) + '%)' : '');
      return `<li><button type="button" class="ag-bar" ${drill ? `data-ag-drill="${esc(drill)}"` : 'disabled'}${tip(rawLabel + ': ' + fmt(tokensOf(r)) + ' tokens · ' + sub + (drill ? ' — tap to drill down' : ''))}>
        <span class="ag-bar-head"><span class="ag-bar-label"><span class="ag-dot" style="background:${COLORS[i % COLORS.length]}"></span>#${i + 1} ${esc(label)}</span>
        <span class="ag-bar-num">${esc(fmt(tokensOf(r)))} · ${esc(sub)}</span></span>
        <span class="ag-track"><span class="ag-fill" style="width:${Math.max(2, Math.round(tokensOf(r) / max * 100))}%;background:${COLORS[i % COLORS.length]}"></span></span>
      </button></li>`;
    }).join('')}</ol>`;
    const share = donut(rows.map((r, i) => ({
      label: shortId(r.label || r.key || '(none recorded)'),
      value: tokensOf(r),
      color: COLORS[i % COLORS.length],
      drill: r.key === '__other__' ? '' : filterKey + '=' + (r.key == null ? '__none__' : r.key),
    })), 'tokens');
    return switcher + bars
      + `<h4 class="ag-subh">Share of tokens</h4>` + share
      + '<p class="ag-note">Drilldown: tap a chat, then a session, then a sub-agent to reach its request log. Names are snapshots recorded with each request; older rows without them group under “(none recorded)”.</p>';
  }

  function requestLog(data) {
    const rows = data.rows || [];
    if (!rows.length) return '<p class="ag-note">No requests match.</p>';
    const when = (at) => {
      const d = new Date(at);
      return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' '
        + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    };
    const list = `<ul class="ag-log">${rows.map((r) => {
      const who = [r.provider || '(no provider)', r.accountLabel || r.accountId].filter(Boolean).join(' · ');
      const route = [r.groupName || r.routeGroup, r.routeAlgorithm, r.policy].filter(Boolean).join(' · ');
      const agent = r.subagentId
        ? 'sub-agent ' + (r.subagentLabel || r.subagentId) : 'main agent';
      const detail = when(r.at) + ' — ' + (r.model || '(no model)') + ' via ' + who
        + (route ? ' · ' + route : '') + ' · ' + r.kind + '/' + r.status
        + ' · in ' + fmt(r.inputTokens) + ' out ' + fmt(r.outputTokens)
        + ' cache ' + fmt((r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0))
        + ' · ' + ms(r.latencyMs)
        + ' · ' + costLabel(r)
        + (r.prompt ? ' · “' + r.prompt + '”' : '');
      const kv = (k, v) => `<div class="ag-detail-row"><span>${esc(k)}</span><b>${esc(v == null || v === '' ? '—' : v)}</b></div>`;
      const detailHtml = `<div class="ag-log-detail" hidden>
        ${kv('Chat', r.chatId || '(unknown — old sub-agent row)')}
        ${kv('Session', r.sessionId || r.sessionKey)}
        ${kv('Agent', agent + (r.subagentId ? ' (' + r.subagentId + ')' : ''))}
        ${kv('Turn / step', r.turn + ' / ' + r.step + ' · ' + r.kind + ' · ' + r.status)}
        ${kv('Provider / account', who)}
        ${kv('Route', route || 'plain provider choice')}
        ${kv('Tokens', fmt(r.inputTokens) + ' in → ' + fmt(r.outputTokens) + ' out · cache '
          + fmt(r.cacheReadTokens) + ' read / ' + fmt(r.cacheWriteTokens) + ' write')}
        ${kv('Full / sent / saved', fmt(r.fullTokens) + ' / ' + fmt(r.sentTokens) + ' / ' + fmt(r.savedTokens))}
        ${kv('Latency', ms(r.latencyMs))}
        ${kv('Cost', costLabel(r))}
        ${r.prompt ? kv('Prompt', r.prompt) : ''}
      </div>`;
      return `<li><button type="button" class="ag-log-row" data-ag-row="${esc(r.seq == null ? '' : r.seq)}" aria-expanded="false"${tip(detail)}>
        <span class="ag-log-main"><span class="ag-log-model">${esc(r.model || '(no model)')}</span>
        <span class="ag-log-sub">${esc(when(r.at))} · ${esc(who)} · ${esc(agent)}${route ? ' · ' + esc(route) : ''}</span></span>
        <span class="ag-log-nums"><span class="ag-status ag-status-${esc(r.status)}">${esc(r.status)}</span>
        <span>${esc(fmt(r.inputTokens))}→${esc(fmt(r.outputTokens))}</span>
        <span>${esc(r.costUsd == null ? 'cost ?'
          : (r.costSource === 'subscription' || r.costSource === 'web_cookie' || r.costSource === 'local')
            ? 'included' : money(r.costUsd))}</span>
        <span>${esc(ms(r.latencyMs))}</span></span>
      </button>${detailHtml}</li>`;
    }).join('')}</ul>`;
    const note = data.rowsTruncated
      ? 'Showing the newest ' + rows.length + ' of ' + fmt(data.rowsTotal) + ' matching requests. Narrow the filters to see older ones.'
      : 'All ' + fmt(data.rowsTotal) + ' matching requests, newest first.';
    return list + `<p class="ag-note">${esc(note)} Tap a row to expand its full detail (chat, session, sub-agent, route, tokens, cost basis).</p>`;
  }

  function render(data, st) {
    st = st || state;
    if (!data || !data.totals) {
      return `<div class="ag-root">${controls(st)}<p class="ag-empty ag-empty-error">Analysis could not read the request ledger.<br><span>Try again in a moment.</span></p></div>`;
    }
    const t = data.totals;
    if (!t.requests) {
      const anyFilter = FILTERS.some(([key]) => st[key]);
      const facetEmpty = !data.facets || Object.values(data.facets).every((f) => !(f.rows || []).length);
      const msg = facetEmpty && !anyFilter
        ? `<p class="ag-empty">No requests recorded ${st.scope === 'chat' ? 'in this chat' : 'yet'}.<br><span>Send a message and this fills in from the real request ledger — every provider, account, model and group you use.</span></p>`
        : `<p class="ag-empty">No requests match this view.<br><span>Try a wider range${anyFilter ? ', or clear the filters' : ''}.</span></p>`
          + (anyFilter ? '<p class="ag-empty-actions"><button type="button" class="ag-chip" data-ag-clear>Clear filters</button></p>' : '');
      return `<div class="ag-root">${controls(st)}${msg}</div>`;
    }
    return `<div class="ag-root">${controls(st)}
      ${kpiTiles(t)}
      ${section('Compare with previous period', compareSection(data, st))}
      ${section('Breakdown', dimensionSection(data, st))}
      ${section('Top chats & tasks', topSection(data))}
      ${section('Tokens per day', stackedBars(data.series || []),
        data.seriesTruncated ? 'Day series is cut to the newest 400 days; totals above still cover the whole view.' : '')}
      ${section('Cost per day', trendLine(data.series || [], (d) => d.costUsd || 0, money, 'Known cost', COLORS[2]))}
      ${section('Latency & failures', latencyTrend(data.series || []))}
      ${section('Error rate per day', trendLine(data.series || [], (d) => d.errorRatePct || 0, (v) => v + '%', 'Error rate', COLORS[4]))}
      ${section('Cache efficiency & saved vs billed', cacheSavedSection(t))}
      ${section('Daily heatmap', dailyHeatmap(data.series || []))}
      ${section('Activity heatmap (last 7 days × hour)', heatmap(data))}
      ${section('Request log', requestLog(data))}
      <p class="ag-note">Real ledger only: every number is a recorded request. Cost basis: ${esc(costBreakdown(t))}. Unknown-price requests are never counted as free, included-in-plan is not a free API model, and saved % is transcript-only.</p>
    </div>`;
  }

  /* ---------- settings section / dialog ---------- */
  function rememberFacetLabels(data) {
    facetLabels = {};
    for (const [key, , facetKey] of FILTERS) {
      facetLabels[facetKey] = {};
      const facet = data && data.facets && data.facets[facetKey];
      for (const row of (facet && facet.rows) || []) {
        if (row.key != null) facetLabels[facetKey][row.key] = row.label || row.key;
      }
      void key;
    }
  }

  function choiceSheet(trigger, title, options, onPick) {
    if (typeof openPopover !== 'function' || typeof menuItem !== 'function') return;
    openPopover(trigger, (el, close) => {
      el.classList.add('choice-sheet');
      const list = h('div', { class: 'model-popover-list scroll-thin choice-sheet-list', role: 'listbox', 'aria-label': title });
      const search = h('input', { type: 'search', class: 'input', placeholder: 'Search ' + title.toLowerCase(),
        'aria-label': 'Search ' + title, autocomplete: 'off', spellcheck: false });
      const paint = () => {
        const q = search.value.trim().toLowerCase();
        const shown = options.filter((o) => !q || (o.label + ' ' + (o.sub || '')).toLowerCase().includes(q));
        const kids = shown.slice(0, 120).map((o) => menuItem({
          label: o.label, sub: o.sub, checked: !!o.checked, role: 'option',
          attrs: { 'data-value': o.value }, onSelect: () => onPick(o.value),
        }, close));
        if (!kids.length) kids.push(h('div', { class: 'menu-label choice-sheet-empty' }, 'Nothing matches.'));
        list.replaceChildren(...kids);
      };
      search.addEventListener('input', paint);
      paint();
      el.append(h('div', { class: 'choice-sheet-head' }, title),
        h('div', { class: 'model-popover-search' }, icon('search'), search), list);
      const coarse = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
      requestAnimationFrame(() => ((coarse ? null : search)
        || list.querySelector('.menu-item[aria-selected="true"]') || list.querySelector('.menu-item'))
        ?.focus({ preventScroll: true }));
    }, { class: 'model-popover choice-sheet-pop', side: 'bottom', align: 'start', label: title });
  }

  function settingsSection() {
    const wrap = h('div', { class: 'settings-section ag-wrap' });
    let data = null;
    let alive = true;
    const paintLoading = () => {
      wrap.innerHTML = `<div class="ag-root">${controls(state)}
        <div class="ag-loading" role="status" aria-label="Loading analysis">
          <div class="ag-skel ag-skel-tiles"></div><div class="ag-skel"></div><div class="ag-skel ag-skel-short"></div>
          <p class="ag-note">Reading the real request ledger…</p></div></div>`;
    };
    const paintError = (message) => {
      wrap.innerHTML = `<div class="ag-root">${controls(state)}
        <div class="ag-empty ag-empty-error" role="alert">
          <p>Analysis could not load.</p><span>${esc(message)}</span>
          <p class="ag-empty-actions"><button type="button" class="ag-chip ag-chip-on" data-ag-retry>Try again</button></p>
        </div></div>`;
    };
    let loadSeq = 0;
    const load = async () => {
      const seq = ++loadSeq;
      paintLoading();
      const send = sender();
      if (!send) { paintError('The app engine is not ready yet. Open Analysis again in a moment.'); return; }
      try {
        const out = await send(queryParams(state));
        // A newer tap (range/scope/filter) wins; a stale answer never
        // overwrites it, and a closed Settings paints nothing.
        if (!alive || seq !== loadSeq || !wrap.isConnected) return;
        data = out;
        rememberFacetLabels(data);
        wrap.innerHTML = render(data, state);
      } catch (e) {
        if (alive && seq === loadSeq && wrap.isConnected)
          paintError((e && e.message) || String(e));
      }
    };
    const applyZoom = (box, scale, tx, ty) => {
      const z = zoomTransform(scale, tx, ty);
      box.dataset.scale = z.scale; box.dataset.tx = z.tx; box.dataset.ty = z.ty;
      const g = box.querySelector('.ag-view');
      if (g) g.setAttribute('transform', 'translate(' + z.tx + ' ' + z.ty + ') scale(' + z.scale + ')');
    };
    wrap.addEventListener('click', (e) => {
      const range = e.target.closest('[data-ag-range]');
      if (range) { state.range = range.getAttribute('data-ag-range'); load(); return; }
      const scope = e.target.closest('[data-ag-scope]');
      if (scope) { state.scope = scope.getAttribute('data-ag-scope'); load(); return; }
      if (e.target.closest('[data-ag-clear]')) {
        for (const [key] of FILTERS) state[key] = '';
        load(); return;
      }
      if (e.target.closest('[data-ag-retry]')) { load(); return; }
      const dim = e.target.closest('[data-ag-dimension]');
      if (dim) {
        state.dimension = dim.getAttribute('data-ag-dimension');
        if (data) wrap.innerHTML = render(data, state);
        return;
      }
      const filterBtn = e.target.closest('[data-ag-filter]');
      if (filterBtn) {
        const key = filterBtn.getAttribute('data-ag-filter');
        const [, label, facetKey] = FILTERS.find(([k]) => k === key);
        const facet = (data && data.facets && data.facets[facetKey]) || { rows: [] };
        const options = [
          { value: '', label: 'All ' + ({ Chat: 'chats', Session: 'sessions', 'Sub-agent': 'sub-agents', Provider: 'providers', Account: 'accounts', Model: 'models', Group: 'groups', Algorithm: 'algorithms', Status: 'statuses', Kind: 'kinds', Policy: 'policies' }[label] || label.toLowerCase() + 's'), checked: !state[key] },
          ...(facet.rows || []).map((row) => ({
            value: row.key == null ? '__none__' : row.key,
            label: shortId(row.label || row.key || '(none recorded)'),
            sub: row.requests + ' requests in this range',
            checked: state[key] === (row.key == null ? '__none__' : row.key),
          })),
        ];
        if (facet.truncated) options.push({ value: '__truncated__', label: 'More values exist — narrow the range to see them', sub: 'List cut at 50 by request count' });
        choiceSheet(filterBtn, label, options, (value) => {
          if (value === '__truncated__') return;
          state[key] = value;
          load();
        });
        return;
      }
      const exportBtn = e.target.closest('[data-ag-export]');
      if (exportBtn) {
        const kind = exportBtn.getAttribute('data-ag-export');
        const tipOut = wrap.querySelector('[data-ag-tip]');
        (async () => {
          try {
            const send = sender();
            if (!send) throw new Error('The app engine is not ready yet.');
            const out = await send({ ...queryParams(state), limit: 5000 });
            const body = kind === 'csv' ? rowsToCsv(out.rows || []) : exportJson(out);
            const blob = new Blob([body], { type: kind === 'csv' ? 'text/csv' : 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = doc.createElement('a');
            a.href = url;
            a.download = 'analysis-ledger.' + kind;
            doc.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            if (tipOut) tipOut.textContent = 'Exported ' + (out.rows || []).length
              + ' of ' + fmt(out.rowsTotal) + ' matching requests'
              + (out.rowsTruncated ? ' (newest 5,000; narrow filters for older rows).' : '.');
          } catch (err) {
            if (tipOut) tipOut.textContent = 'Export failed: ' + ((err && err.message) || err);
          }
        })();
        return;
      }
      const logRow = e.target.closest('[data-ag-row]');
      if (logRow) {
        const detail = logRow.parentElement
          && logRow.parentElement.querySelector('.ag-log-detail');
        if (detail) {
          detail.hidden = !detail.hidden;
          logRow.setAttribute('aria-expanded', String(!detail.hidden));
        }
      }
      const drill = e.target.closest('[data-ag-drill]');
      if (drill) {
        const raw = drill.getAttribute('data-ag-drill');
        const eq = raw.indexOf('=');
        if (eq > 0) {
          const key = raw.slice(0, eq);
          state[key] = raw.slice(eq + 1);
          // Hierarchy: chat -> session -> sub-agent -> request log.
          if (key === 'chatId') { state.sessionId = ''; state.subagentId = ''; state.dimension = 'session'; }
          if (key === 'sessionId') { state.subagentId = ''; state.dimension = 'subagent'; }
          load();
          return;
        }
      }
      const zb = e.target.closest('[data-ag-zoom]');
      if (zb) {
        const box = zb.closest('.ag-zoom');
        if (box) {
          const cur = parseFloat(box.dataset.scale || '1');
          const next = zb.getAttribute('data-ag-zoom') === 'in' ? cur * 1.35
            : zb.getAttribute('data-ag-zoom') === 'out' ? cur / 1.35 : 1;
          applyZoom(box, next, parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
        }
        return;
      }
      const t = e.target.closest('[data-tip]');
      const out = wrap.querySelector('[data-ag-tip]');
      if (t && out) out.textContent = t.getAttribute('data-tip');
    });
    wrap.addEventListener('keydown', (e) => {
      const drill = e.target.closest && e.target.closest('[data-ag-drill][role="button"]');
      if (drill && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); drill.click(); }
    });
    wrap.addEventListener('wheel', (e) => {
      const box = e.target.closest && e.target.closest('.ag-zoom');
      if (!box || !e.ctrlKey) return;
      e.preventDefault();
      applyZoom(box, parseFloat(box.dataset.scale || '1') * (e.deltaY < 0 ? 1.12 : 0.89),
        parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
    }, { passive: false });
    const pointers = new Map(); let pinchDist = 0;
    wrap.addEventListener('pointerdown', (e) => {
      const box = e.target.closest && e.target.closest('.ag-zoom');
      if (!box || e.target.closest('[data-ag-zoom]')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
      if (pointers.size === 2) { const p = [...pointers.values()]; pinchDist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); }
    });
    wrap.addEventListener('pointermove', (e) => {
      const prev = pointers.get(e.pointerId); if (!prev) return;
      const box = prev.box;
      if (pointers.size === 2) {
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
        const p = [...pointers.values()];
        const dist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        if (pinchDist > 0) applyZoom(box, parseFloat(box.dataset.scale || '1') * dist / pinchDist,
          parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
        pinchDist = dist; return;
      }
      const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
      if (Math.abs(dx) + Math.abs(dy) > 2) applyZoom(box, parseFloat(box.dataset.scale || '1'),
        parseFloat(box.dataset.tx || '0') + dx / 3, parseFloat(box.dataset.ty || '0') + dy / 3);
    });
    const endPointer = (e) => { pointers.delete(e.pointerId); pinchDist = 0; };
    wrap.addEventListener('pointerup', endPointer);
    wrap.addEventListener('pointercancel', endPointer);
    load();
    wrap.__agDestroy = () => { alive = false; };
    return wrap;
  }

  function open() {
    // One home: the sidebar shortcut lands in Settings > Analysis.
    if (appRef && appRef.openSettings) { appRef.openSettings('analysis'); return; }
    openDialog({ title: 'Analysis', description: 'Real usage from the request ledger.',
      body: settingsSection(), size: 'lg', align: 'top' });
  }

  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      if (footer.querySelector('.analysis-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm analysis-open',
        onclick: () => { app.setMobileSidebar && app.setMobileSidebar(false); open(); } },
        typeof icon === 'function' ? icon('chart-column') : null, 'Analysis');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, settingsSection, render, queryParams, defaultState, downsample, zoomTransform,
    rowsToCsv, exportJson, costBreakdown, shortId,
    get state() { return state; }, set state(next) { state = { ...defaultState(), ...next }; } };
  if (typeof window !== 'undefined') window.__analysisGraphs = api;
  return api;
})();
