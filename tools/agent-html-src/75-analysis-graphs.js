/* Token Analysis graphs: every number comes from the engine request
   ledger (ctx.requests) of the open chat. No static or invented data;
   with no ledger rows a designed empty state shows. Cost is the ledger's
   real cost (reported usage x catalog price) summed only over requests
   whose price was known; unknown-price requests are counted apart, never
   treated as free. Saved % is transcript-only. Provider/account/route
   group/algorithm come from the ledger row when present (older rows fall
   back to the model id prefix, labelled as such). */
const AnalysisGraphs = (() => {
  let appRef = null;
  let renderCache = { data: null, key: '', html: '' }; // cached aggregates+HTML per ledger/filter
  const COLORS = ['#4f7cff', '#22a06b', '#e8a13a', '#b06ee8', '#e05252', '#2aa8b5', '#8a94a6', '#d16ba5'];
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => !isFinite(n) ? '—' : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : Math.round(n).toLocaleString('en-US');
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : (r || {}); } catch (e) { return {}; } };
  const dayKey = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  const tok = (r) => (r.inputTokens || 0) + (r.outputTokens || 0);
  const money = (n) => '$' + (Math.abs(n) >= 0.01 || n === 0 ? n.toFixed(2) : n.toFixed(4));
  const providerOf = (m) => { const s = String(m || 'unknown'); return s.includes('/') ? s.split('/')[0] : 'unknown provider'; };

  function sender() {
    try {
      const kit = typeof nativeKit === 'function' ? nativeKit() : null;
      if (kit && kit.agent && typeof kit.agent.subagents === 'function') {
        return async (action) => {
          const key = (appRef && appRef.chat && appRef.chat.mainId) || '';
          const r = await kit.agent.subagents({ action, sessionKey: key });
          return parse(r && (r.resultJson || r.json) || r);
        };
      }
    } catch (e) { /* no engine */ }
    return null;
  }

  function rows(data) {
    const out = [];
    for (const t of (data && data.turns) || []) {
      for (const r of t.list || []) out.push({ ...r, turn: t.turn, prompt: t.prompt || '' });
    }
    return out.sort((a, b) => (a.at || 0) - (b.at || 0));
  }

  function filterRows(rs, opts) {
    const range = (opts && opts.range) || 'all';
    const model = (opts && opts.model) || '';
    const now = Date.now();
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const from = range === 'today' ? startOfToday.getTime() : range === '7d' ? now - 7 * 864e5 : -Infinity;
    return rs.filter((r) => (r.at || 0) >= from && (!model || (r.model || 'unknown') === model));
  }

  function aggregate(rs) {
    const byDay = new Map(), byModel = new Map(), byPolicy = new Map(), byProvider = new Map(), byRoute = new Map(), heat = new Map(), byHour = new Array(24).fill(0);
    let input = 0, output = 0, cacheR = 0, cacheW = 0, saved = 0, full = 0, latency = 0, ok = 0, err = 0;
    let costUsd = 0, costKnown = 0; const costSources = new Set(); let providerFromLedger = false;
    for (const r of rs) {
      const d = new Date(r.at || Date.now());
      const day = dayKey(d), t = tok(r);
      const dd = byDay.get(day) || { day, tokens: 0, input: 0, output: 0, cache: 0, latency: 0, requests: 0 };
      dd.tokens += t; dd.input += r.inputTokens || 0; dd.output += r.outputTokens || 0;
      dd.cache += (r.cacheReadTokens || 0) + (r.cacheWriteTokens || 0);
      dd.latency += r.latencyMs || 0; dd.requests += 1; byDay.set(day, dd);
      heat.set(day + '|' + d.getHours(), (heat.get(day + '|' + d.getHours()) || 0) + t);
      byHour[d.getHours()] += t;
      const m = r.model || 'unknown';
      const mm = byModel.get(m) || { model: m, tokens: 0, requests: 0 };
      mm.tokens += t; mm.requests += 1; byModel.set(m, mm);
      const pv = r.provider || providerOf(m);
      if (r.provider) providerFromLedger = true;
      const pp = byProvider.get(pv) || { provider: pv, tokens: 0, requests: 0, costUsd: 0, costKnown: 0 };
      pp.tokens += t; pp.requests += 1;
      if (typeof r.costUsd === 'number') { pp.costUsd += r.costUsd; pp.costKnown += 1; }
      byProvider.set(pv, pp);
      if (typeof r.costUsd === 'number') {
        costUsd += r.costUsd; costKnown += 1;
        if (r.costSource) costSources.add(r.costSource);
      }
      if (r.routeGroup || r.routeAlgorithm) {
        const key = (r.routeGroup || 'pinned/direct') + ' · ' + (r.routeAlgorithm || 'no algorithm');
        const rr = byRoute.get(key) || { route: key, group: r.routeGroup || null,
          algorithm: r.routeAlgorithm || null, requests: 0, tokens: 0, costUsd: 0, costKnown: 0 };
        rr.requests += 1; rr.tokens += t;
        if (typeof r.costUsd === 'number') { rr.costUsd += r.costUsd; rr.costKnown += 1; }
        byRoute.set(key, rr);
      }
      if (r.policy) {
        const p = byPolicy.get(r.policy) || { policy: r.policy, requests: 0, saved: 0, full: 0 };
        p.requests += 1; p.saved += r.savedTokens || 0; p.full += r.fullTokens || 0; byPolicy.set(r.policy, p);
      }
      input += r.inputTokens || 0; output += r.outputTokens || 0;
      cacheR += r.cacheReadTokens || 0; cacheW += r.cacheWriteTokens || 0;
      saved += r.savedTokens || 0; full += r.fullTokens || 0; latency += r.latencyMs || 0;
      if (r.status === 'error') err += 1; else ok += 1; // overflow retries are not failures
    }
    const byTurn = new Map();
    for (const r of rs) {
      const t = byTurn.get(r.turn) || { turn: r.turn, prompt: r.prompt, tokens: 0 };
      t.tokens += tok(r); byTurn.set(r.turn, t);
    }
    const days = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-90);
    return {
      days, heat, byHour,
      byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens),
      byProvider: [...byProvider.values()].sort((a, b) => b.tokens - a.tokens),
      byRoute: [...byRoute.values()].sort((a, b) => b.requests - a.requests),
      costUsd, costKnown, costUnknown: rs.length - costKnown,
      costSources: [...costSources].sort(), providerFromLedger,
      byPolicy: [...byPolicy.values()].sort((a, b) => a.policy.localeCompare(b.policy)),
      topTasks: [...byTurn.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 5),
      input, output, cacheR, cacheW, saved, full, ok, err,
      avgLatency: rs.length ? latency / rs.length : 0,
      requests: rs.length,
    };
  }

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
  const tip = (label) => ` data-tip="${esc(label)}" title="${esc(label)}"`;
  const bar = (label, value, max, sub, cls) =>
    `<li class="ag-bar"${tip(label + ': ' + fmt(value) + (sub ? ' · ' + sub : ''))}><span class="ag-bar-head"><span class="ag-bar-label">${esc(label)}</span><span class="ag-bar-num">${esc(fmt(value))}${sub ? ' · ' + esc(sub) : ''}</span></span><span class="ag-track"><span class="ag-fill ${cls || ''}" style="width:${max > 0 ? Math.max(2, Math.round(value / max * 100)) : 0}%"></span></span></li>`;
  const section = (title, body) => `<section class="ag-sec"><h3 class="ag-h">${esc(title)}</h3>${body}</section>`;
  const legend = (items) => `<ul class="ag-legend">${items.map((it, i) => `<li><span class="ag-dot" style="background:${it.color || COLORS[i % COLORS.length]}"></span>${esc(it.label)} <b>${esc(it.value)}</b></li>`).join('')}</ul>`;

  function donut(items, centerLabel) {
    const total = items.reduce((s, i) => s + i.value, 0);
    if (!total) return '<p class="ag-note">No data yet.</p>';
    let acc = 0; const R = 42, C = 2 * Math.PI * R;
    const segs = items.filter((i) => i.value > 0).map((it, i) => {
      const frac = it.value / total, dash = frac * C, off = -acc * C; acc += frac;
      const pct = Math.round(frac * 100);
      return `<circle cx="55" cy="55" r="${R}" fill="none" stroke="${it.color || COLORS[i % COLORS.length]}" stroke-width="17" stroke-dasharray="${dash.toFixed(1)} ${(C - dash).toFixed(1)}" stroke-dashoffset="${off.toFixed(1)}" transform="rotate(-90 55 55)"${tip(it.label + ': ' + fmt(it.value) + ' (' + pct + '%)')}><title>${esc(it.label)}: ${esc(fmt(it.value))} (${pct}%)</title></circle>`;
    }).join('');
    return `<div class="ag-donut-wrap"><svg class="ag-donut" viewBox="0 0 110 110" role="img" aria-label="${esc(centerLabel)}">${segs}<text x="55" y="52" text-anchor="middle" class="ag-donut-num">${esc(fmt(total))}</text><text x="55" y="66" text-anchor="middle" class="ag-donut-lab">${esc(centerLabel)}</text></svg>${legend(items.map((it) => ({ ...it, value: fmt(it.value) + ' · ' + Math.round(it.value / total * 100) + '%' })))}</div>`;
  }

  function lineChart(allDays, series) {
    const days = downsample(allDays);
    if (!days.length) return '<p class="ag-note">No data yet.</p>';
    const W = 320, H = 120, P = 8;
    const max = Math.max(1, ...series.flatMap((s) => days.map((d) => d[s.key] || 0)));
    const x = (i) => days.length === 1 ? W / 2 : P + i * (W - 2 * P) / (days.length - 1);
    const y = (v) => H - P - (v / max) * (H - 2 * P);
    const paths = series.map((s) => {
      const pts = days.map((d, i) => x(i).toFixed(1) + ',' + y(d[s.key] || 0).toFixed(1)).join(' ');
      const dots = days.map((d, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(d[s.key] || 0).toFixed(1)}" r="3.2" fill="${s.color}"${tip(s.label + ' ' + d.day + ': ' + fmt(d[s.key] || 0))}><title>${esc(s.label)} ${esc(d.day)}: ${esc(fmt(d[s.key] || 0))}</title></circle>`).join('');
      return `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2.2" stroke-linejoin="round"/>${dots}`;
    }).join('');
    const labels = days.map((d, i) => (i === 0 || i === days.length - 1 || days.length <= 7) ? `<text x="${x(i)}" y="${H + 13}" text-anchor="${i === 0 ? 'start' : i === days.length - 1 ? 'end' : 'middle'}" class="ag-axis">${esc(d.day.slice(5))}</text>` : '').join('');
    return `<div class="ag-zoom"><div class="ag-zoom-btns"><button type="button" data-ag-zoom="out" aria-label="Zoom out">−</button><button type="button" data-ag-zoom="in" aria-label="Zoom in">+</button><button type="button" data-ag-zoom="reset">Reset</button></div><svg class="ag-line" viewBox="0 0 ${W} ${H + 16}" role="img" aria-label="Token trend, drag to pan, pinch or scroll to zoom"><g class="ag-view">${paths}${labels}</g></svg></div>${legend(series.map((s) => ({ label: s.label, color: s.color, value: fmt(allDays.reduce((a, d) => a + (d[s.key] || 0), 0)) })))}`;
  }

  function heatmap(a) {
    if (!a.days.length) return '<p class="ag-note">No data yet.</p>';
    const end = new Date(a.days[a.days.length - 1].day + 'T12:00:00');
    const days = [];
    for (let i = 6; i >= 0; i--) { const d = new Date(end); d.setDate(d.getDate() - i); days.push(dayKey(d)); }
    const max = Math.max(1, ...a.heat.values());
    const head = '<span class="ag-heat-corner"></span>' + Array.from({ length: 24 }, (_, h) => `<span class="ag-heat-h">${h % 6 === 0 ? h : ''}</span>`).join('');
    const body = days.map((day) => `<span class="ag-heat-day">${esc(day.slice(5))}</span>` + Array.from({ length: 24 }, (_, h) => {
      const v = a.heat.get(day + '|' + h) || 0;
      const alpha = v ? (0.18 + 0.82 * v / max).toFixed(2) : 0;
      return `<span class="ag-heat-cell" style="background:rgba(79,124,255,${alpha})"${tip(day + ' ' + String(h).padStart(2, '0') + ':00 — ' + fmt(v) + ' tokens')}></span>`;
    }).join('')).join('');
    return `<div class="ag-heat-scroll"><div class="ag-heat" role="img" aria-label="Activity heatmap, day by hour">${head}${body}</div></div><p class="ag-note">Darker = more tokens that hour. Tap a cell for the exact number.</p>`;
  }

  function render(data, prices, opts) {
    const cacheKey = ((opts && opts.range) || 'all') + '|' + ((opts && opts.model) || '') + '|' + ((prices && prices.input) || 0) + '|' + ((prices && prices.output) || 0);
    const stamp = data && data.turns ? data.turns.length + ':' + (data.turns[0] && data.turns[0].list && data.turns[0].list.length) : '';
    if (renderCache.data === data && renderCache.key === cacheKey + stamp && renderCache.html) return renderCache.html;
    const html = renderFresh(data, prices, opts);
    renderCache = { data, key: cacheKey + stamp, html };
    return html;
  }
  function renderFresh(data, prices, opts) {
    const all = rows(data);
    if (!all.length) {
      return `<div class="ag-root"><p class="ag-empty">No requests recorded in this chat yet.<br><span>Send a message with a tool call and the graphs fill in from the real request ledger.</span></p></div>`;
    }
    const range = (opts && opts.range) || 'all';
    const model = (opts && opts.model) || '';
    const rs = filterRows(all, { range, model });
    const modelsAll = [...new Set(all.map((r) => r.model || 'unknown'))].sort();
    const controls = `<div class="ag-controls" role="group" aria-label="Analysis filters">
      ${[['today', 'Today'], ['7d', '7 days'], ['all', 'All']].map(([v, l]) => `<button type="button" class="ag-chip${range === v ? ' ag-chip-on' : ''}" data-ag-range="${v}">${l}</button>`).join('')}
      <select class="ag-select" data-ag-model aria-label="Filter by model"><option value="">All models</option>${modelsAll.map((m) => `<option value="${esc(m)}"${m === model ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></div>
      <p class="ag-tip" data-ag-tip aria-live="polite">Tap any bar, slice, point or cell to see its exact value.</p>`;
    if (!rs.length) return `<div class="ag-root">${controls}<p class="ag-empty">No requests match this filter.<br><span>Try a wider range or another model.</span></p></div>`;
    const a = aggregate(rs);
    const total = a.input + a.output;
    const savedPct = a.full > 0 ? Math.round(a.saved / a.full * 100) : 0;
    const pIn = prices && prices.input || 0, pOut = prices && prices.output || 0;
    const estCost = (a.input / 1e6) * pIn + (a.output / 1e6) * pOut;
    const ledgerTotal = data && data.total;
    const wholeChat = ledgerTotal && typeof ledgerTotal.costUsd === 'number'
      ? ' Whole chat: ' + money(ledgerTotal.costUsd) + ' known over ' + (ledgerTotal.costKnownRequests || 0)
        + ' of ' + (ledgerTotal.requests || 0) + ' requests (engine ledger total).' : '';
    const busiest = total > 0 ? String(a.byHour.indexOf(Math.max(...a.byHour))).padStart(2, '0') + ':00' : '—';
    const top = a.byModel[0];
    const summary = `<p class="ag-summary">Biggest model: <b>${esc(top ? top.model : '—')}</b> (${top && total ? Math.round(top.tokens / total * 100) : 0}% of tokens). Busiest hour: <b>${busiest}</b>. Policy saved <b>${savedPct}%</b> of transcript tokens. ${a.ok} ok, ${a.err} failed. Known cost <b>${a.costKnown ? money(a.costUsd) : 'unknown'}</b> (${a.costKnown} priced, ${a.costUnknown} price unknown — not counted as free).${esc(wholeChat)}</p>`;
    const tiles = `<dl class="ag-tiles">
      <div><dt>Total tokens</dt><dd>${fmt(total)}</dd><span>${a.requests} requests</span></div>
      <div><dt>Saved by policy</dt><dd>${savedPct}%</dd><span>${fmt(a.saved)} transcript tokens</span></div>
      <div><dt>Avg latency</dt><dd>${a.avgLatency >= 10000 ? (a.avgLatency / 1000).toFixed(1) + ' s' : Math.round(a.avgLatency) + ' ms'}</dd><span>${a.ok} ok · ${a.err} failed</span></div>
      <div><dt>Known cost</dt><dd>${a.costKnown ? money(a.costUsd) : '—'}</dd><span>${a.costKnown} priced · ${a.costUnknown} unknown${a.costSources.length ? ' · price: ' + esc(a.costSources.join('/')) : ''}${pIn || pOut ? ' · est. ' + money(estCost) + ' at your prices' : ''}</span></div></dl>`;
    const barDays = a.days.slice(-14);
    const dayMax = Math.max(...barDays.map((d) => d.tokens), 1);
    const trendBars = `<ul class="ag-bars" aria-label="Tokens per day">${barDays.map((d) => bar(d.day.slice(5), d.tokens, dayMax, d.requests + ' req')).join('')}</ul>`;
    const modelMax = Math.max(...a.byModel.map((m) => m.tokens), 1);
    const models = `<ol class="ag-bars" aria-label="Models by tokens">${a.byModel.map((m, i) => bar('#' + (i + 1) + ' ' + m.model, m.tokens, modelMax, m.requests + ' req')).join('')}</ol>`;
    const provMax = Math.max(...a.byProvider.map((p) => p.tokens), 1);
    const costText = (x) => x.costKnown ? money(x.costUsd) + ' known (' + x.costKnown + '/' + x.requests + ' priced)'
      : 'cost unknown';
    const providers = `<ul class="ag-bars" aria-label="Providers by tokens">${a.byProvider.map((p) => bar(p.provider, p.tokens, provMax, p.requests + ' req · ' + costText(p))).join('')}</ul><p class="ag-note">${a.providerFromLedger ? 'Provider and cost come from the ledger row (usage × catalog price).' : 'Older ledger rows: provider is read from the model id prefix.'} Unknown-price requests are never counted as free.</p>`;
    const routeMax = Math.max(...a.byRoute.map((r) => r.requests), 1);
    const routes = a.byRoute.length ? `<ul class="ag-bars" aria-label="Requests by routing group and algorithm">${a.byRoute.map((r) => bar(r.route, r.requests, routeMax, fmt(r.tokens) + ' tok · ' + costText(r))).join('')}</ul><p class="ag-note">Route group and algorithm are recorded per request by the engine.</p>` : '';
    const polMax = Math.max(...a.byPolicy.map((p) => p.saved), 1);
    const policies = a.byPolicy.length ? `<ul class="ag-bars" aria-label="Saved by policy">${a.byPolicy.map((p) => bar(p.policy, p.saved, polMax, p.requests + ' req · ' + (p.full > 0 ? Math.round(p.saved / p.full * 100) : 0) + '%')).join('')}</ul><p class="ag-note">Saved % is transcript-only, not billed tokens.</p>` : '<p class="ag-note">No policy requests yet.</p>';
    const taskMax = Math.max(...a.topTasks.map((t) => t.tokens), 1);
    const tasks = `<ul class="ag-bars" aria-label="Top tasks">${a.topTasks.map((t) => bar(t.prompt ? t.prompt.slice(0, 42) : 'Turn ' + t.turn, t.tokens, taskMax)).join('')}</ul>`;
    const latencyDays = a.days.map((d) => ({ ...d, avgLatency: d.requests ? Math.round(d.latency / d.requests) : 0 }));
    return `<div class="ag-root">${controls}${summary}${tiles}
      ${section('Activity heatmap (day × hour)', heatmap(a))}
      ${section('Token trend, last 90 days (line)', lineChart(a.days, [
        { key: 'input', label: 'Input', color: COLORS[0] },
        { key: 'output', label: 'Output', color: COLORS[1] },
        { key: 'cache', label: 'Cache', color: COLORS[2] },
      ]))}
      ${section('Share by model (pie)', donut([...a.byModel.slice(0, 7).map((m, i) => ({ label: m.model, value: m.tokens, color: COLORS[i % COLORS.length] })), ...(a.byModel.length > 7 ? [{ label: 'Other (' + (a.byModel.length - 7) + ' models)', value: a.byModel.slice(7).reduce((x, m) => x + m.tokens, 0), color: COLORS[7] }] : [])], 'tokens'))}
      ${section('Input / output / cache (pie)', donut([
        { label: 'Input (excl. cache read)', value: Math.max(0, a.input - a.cacheR), color: COLORS[0] },
        { label: 'Output', value: a.output, color: COLORS[1] },
        { label: 'Cache read', value: a.cacheR, color: COLORS[2] },
        { label: 'Cache write', value: a.cacheW, color: COLORS[3] },
      ], 'tokens'))}
      ${section('Tokens per day, last 14 days (bars)', trendBars)}
      ${section('Models (leaderboard)', models)}
      ${section('Providers (bars)', providers)}
      ${routes ? section('Routing groups & algorithms (bars)', routes) : ''}
      ${section('Saved by policy T1–T7 (bars)', policies)}
      ${section('Success / failure (pie)', donut([
        { label: 'OK', value: a.ok, color: COLORS[1] },
        { label: 'Failed', value: a.err, color: COLORS[4] },
      ], 'requests'))}
      ${section('Avg latency trend (line, ms)', lineChart(latencyDays, [{ key: 'avgLatency', label: 'Avg latency ms', color: COLORS[5] }]))}
      ${section('Top tasks by tokens', tasks)}</div>`;
  }

  async function open() {
    const body = h('div', { class: 'ag-wrap' }, h('p', { class: 'field-hint' }, 'Loading real request ledger…'));
    openDialog({ title: 'Token Analysis', description: 'Real graphs from this chat\u2019s request ledger.', body, size: 'lg', align: 'top' });
    const send = sender();
    let data = null;
    try { if (send) data = await send('ctx.requests'); } catch (e) { data = null; }
    const state = { range: 'all', model: '' };
    const draw = () => { body.innerHTML = render(data, { input: 0, output: 0 }, state); };
    body.addEventListener('click', (e) => {
      const chip = e.target.closest('[data-ag-range]');
      if (chip) { state.range = chip.getAttribute('data-ag-range'); draw(); return; }
      const t = e.target.closest('[data-tip]');
      const out = body.querySelector('[data-ag-tip]');
      if (t && out) out.textContent = t.getAttribute('data-tip');
    });
    const applyZoom = (box, scale, tx, ty) => {
      const z = zoomTransform(scale, tx, ty);
      box.dataset.scale = z.scale; box.dataset.tx = z.tx; box.dataset.ty = z.ty;
      const g = box.querySelector('.ag-view');
      if (g) g.setAttribute('transform', 'translate(' + z.tx + ' ' + z.ty + ') scale(' + z.scale + ')');
    };
    body.addEventListener('click', (e) => {
      const zb = e.target.closest('[data-ag-zoom]');
      if (!zb) return;
      const box = zb.closest('.ag-zoom'); if (!box) return;
      const cur = parseFloat(box.dataset.scale || '1');
      const next = zb.getAttribute('data-ag-zoom') === 'in' ? cur * 1.35 : zb.getAttribute('data-ag-zoom') === 'out' ? cur / 1.35 : 1;
      applyZoom(box, next, parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
    });
    body.addEventListener('wheel', (e) => {
      const box = e.target.closest && e.target.closest('.ag-zoom');
      if (!box || !e.ctrlKey) return; // plain wheel scrolls the dialog; Ctrl+wheel zooms
      e.preventDefault();
      const cur = parseFloat(box.dataset.scale || '1');
      applyZoom(box, cur * (e.deltaY < 0 ? 1.12 : 0.89), parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
    }, { passive: false });
    const pointers = new Map(); let pinchDist = 0;
    body.addEventListener('pointerdown', (e) => {
      const box = e.target.closest && e.target.closest('.ag-zoom');
      if (!box || e.target.closest('[data-ag-zoom]')) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
      if (pointers.size === 2) { const p = [...pointers.values()]; pinchDist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y); }
    });
    body.addEventListener('pointermove', (e) => {
      const prev = pointers.get(e.pointerId); if (!prev) return;
      const box = prev.box;
      if (pointers.size === 2) {
        pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
        const p = [...pointers.values()];
        const dist = Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y);
        if (pinchDist > 0) applyZoom(box, parseFloat(box.dataset.scale || '1') * dist / pinchDist, parseFloat(box.dataset.tx || '0'), parseFloat(box.dataset.ty || '0'));
        pinchDist = dist; return;
      }
      const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, box });
      if (Math.abs(dx) + Math.abs(dy) > 2) applyZoom(box, parseFloat(box.dataset.scale || '1'),
        parseFloat(box.dataset.tx || '0') + dx / 3, parseFloat(box.dataset.ty || '0') + dy / 3);
    });
    const endPointer = (e) => { pointers.delete(e.pointerId); pinchDist = 0; };
    body.addEventListener('pointerup', endPointer);
    body.addEventListener('pointercancel', endPointer);
    body.addEventListener('change', (e) => {
      const sel = e.target.closest('[data-ag-model]');
      if (sel) { state.model = sel.value; draw(); }
    });
    draw();
  }

  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      if (footer.querySelector('.analysis-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm analysis-open', onclick: () => { app.setMobileSidebar && app.setMobileSidebar(false); open(); } }, 'Analysis');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, render, aggregate, rows, filterRows, downsample, zoomTransform };
  if (typeof window !== 'undefined') window.__analysisGraphs = api;
  return api;
})();
