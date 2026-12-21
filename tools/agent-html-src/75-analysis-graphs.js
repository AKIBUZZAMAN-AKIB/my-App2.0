/* Token Analysis graphs (Tokscale-style): every number comes from the
   engine request ledger (ctx.requests) of the open chat. No static or
   invented data; with no ledger rows a designed empty state shows.
   Cost is an estimate from user-entered prices, labelled as such. */
const AnalysisGraphs = (() => {
  let appRef = null;
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n) => !isFinite(n) ? '—' : Math.abs(n) >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : Math.abs(n) >= 1e4 ? (n / 1e3).toFixed(1) + 'k' : Math.round(n).toLocaleString('en-US');
  const parse = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : (r || {}); } catch (e) { return {}; } };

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

  /** Flatten ledger turns into request rows. */
  function rows(data) {
    const out = [];
    for (const t of (data && data.turns) || []) {
      for (const r of t.list || []) out.push({ ...r, turn: t.turn, prompt: t.prompt || '' });
    }
    return out.sort((a, b) => (a.at || 0) - (b.at || 0));
  }

  function aggregate(rs) {
    const byDay = new Map(), byModel = new Map(), byPolicy = new Map();
    let input = 0, output = 0, cacheR = 0, cacheW = 0, saved = 0, full = 0, latency = 0, ok = 0, err = 0;
    for (const r of rs) {
      const d = new Date(r.at || Date.now());
      const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      const tok = (r.inputTokens || 0) + (r.outputTokens || 0);
      byDay.set(day, (byDay.get(day) || 0) + tok);
      const m = r.model || 'unknown';
      const mm = byModel.get(m) || { model: m, tokens: 0, requests: 0 };
      mm.tokens += tok; mm.requests += 1; byModel.set(m, mm);
      if (r.policy) {
        const p = byPolicy.get(r.policy) || { policy: r.policy, requests: 0, saved: 0, full: 0 };
        p.requests += 1; p.saved += r.savedTokens || 0; p.full += r.fullTokens || 0; byPolicy.set(r.policy, p);
      }
      input += r.inputTokens || 0; output += r.outputTokens || 0;
      cacheR += r.cacheReadTokens || 0; cacheW += r.cacheWriteTokens || 0;
      saved += r.savedTokens || 0; full += r.fullTokens || 0; latency += r.latencyMs || 0;
      if (r.status === 'ok' || !r.status) ok += 1; else err += 1;
    }
    const byTurn = new Map();
    for (const r of rs) {
      const t = byTurn.get(r.turn) || { turn: r.turn, prompt: r.prompt, tokens: 0 };
      t.tokens += (r.inputTokens || 0) + (r.outputTokens || 0); byTurn.set(r.turn, t);
    }
    return {
      byDay: [...byDay.entries()].sort().slice(-14),
      byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens),
      byPolicy: [...byPolicy.values()].sort((a, b) => a.policy.localeCompare(b.policy)),
      topTasks: [...byTurn.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 5),
      input, output, cacheR, cacheW, saved, full, ok, err,
      avgLatency: rs.length ? latency / rs.length : 0,
      requests: rs.length,
    };
  }

  const bar = (label, value, max, sub, cls) =>
    `<li class="ag-bar"><span class="ag-bar-head"><span class="ag-bar-label">${esc(label)}</span><span class="ag-bar-num">${esc(fmt(value))}${sub ? ' · ' + esc(sub) : ''}</span></span><span class="ag-track"><span class="ag-fill ${cls || ''}" style="width:${max > 0 ? Math.max(2, Math.round(value / max * 100)) : 0}%"></span></span></li>`;
  const section = (title, body) => `<section class="ag-sec"><h3 class="ag-h">${esc(title)}</h3>${body}</section>`;

  function render(data, prices) {
    const rs = rows(data);
    if (!rs.length) {
      return `<div class="ag-root"><p class="ag-empty">No requests recorded in this chat yet.<br><span>Send a message with a tool call and the graphs fill in from the real request ledger.</span></p></div>`;
    }
    const a = aggregate(rs);
    const total = a.input + a.output;
    const savedPct = a.full > 0 ? Math.round(a.saved / a.full * 100) : 0;
    const pIn = prices && prices.input || 0, pOut = prices && prices.output || 0;
    const cost = (a.input / 1e6) * pIn + (a.output / 1e6) * pOut;
    const tiles = `<dl class="ag-tiles">
      <div><dt>Total tokens</dt><dd>${fmt(total)}</dd><span>${a.requests} requests</span></div>
      <div><dt>Saved by policy</dt><dd>${savedPct}%</dd><span>${fmt(a.saved)} transcript tokens</span></div>
      <div><dt>Avg latency</dt><dd>${a.avgLatency >= 10000 ? (a.avgLatency / 1000).toFixed(1) + ' s' : Math.round(a.avgLatency) + ' ms'}</dd><span>${a.ok} ok · ${a.err} failed</span></div>
      <div><dt>Est. cost</dt><dd>${pIn || pOut ? '$' + cost.toFixed(4) : '—'}</dd><span>estimate, your prices</span></div></dl>`;
    const dayMax = Math.max(...a.byDay.map(([, v]) => v), 1);
    const trend = `<ul class="ag-bars" aria-label="Tokens per day">${a.byDay.map(([d, v]) => bar(d.slice(5), v, dayMax)).join('')}</ul>`;
    const modelMax = Math.max(...a.byModel.map((m) => m.tokens), 1);
    const models = `<ol class="ag-bars" aria-label="Models by tokens">${a.byModel.map((m, i) => bar('#' + (i + 1) + ' ' + m.model, m.tokens, modelMax, m.requests + ' req')).join('')}</ol>`;
    const splitMax = Math.max(a.input, a.output, a.cacheR, a.cacheW, 1);
    const split = `<ul class="ag-bars" aria-label="Token split">${bar('Input', a.input, splitMax, '', 'ag-in')}${bar('Output', a.output, splitMax, '', 'ag-out')}${bar('Cache read', a.cacheR, splitMax, '', 'ag-cache')}${bar('Cache write', a.cacheW, splitMax, '', 'ag-cachew')}</ul>`;
    const polMax = Math.max(...a.byPolicy.map((p) => p.saved), 1);
    const policies = a.byPolicy.length ? `<ul class="ag-bars" aria-label="Saved by policy">${a.byPolicy.map((p) => bar(p.policy, p.saved, polMax, p.requests + ' req · ' + (p.full > 0 ? Math.round(p.saved / p.full * 100) : 0) + '%')).join('')}</ul><p class="ag-note">Saved % is transcript-only, not billed tokens.</p>` : '<p class="ag-note">No policy requests yet.</p>';
    const taskMax = Math.max(...a.topTasks.map((t) => t.tokens), 1);
    const tasks = `<ul class="ag-bars" aria-label="Top tasks">${a.topTasks.map((t) => bar(t.prompt ? t.prompt.slice(0, 42) : 'Turn ' + t.turn, t.tokens, taskMax)).join('')}</ul>`;
    return `<div class="ag-root">${tiles}
      ${section('Tokens per day', trend)}
      ${section('Models (leaderboard)', models)}
      ${section('Input / output / cache', split)}
      ${section('Saved by policy T1–T7', policies)}
      ${section('Top tasks by tokens', tasks)}</div>`;
  }

  async function open() {
    const body = h('div', { class: 'ag-wrap' }, h('p', { class: 'field-hint' }, 'Loading real request ledger…'));
    openDialog({ title: 'Token Analysis', description: 'Real graphs from this chat\u2019s request ledger.', body, size: 'lg', align: 'top' });
    const send = sender();
    let data = null;
    try { if (send) data = await send('ctx.requests'); } catch (e) { data = null; }
    body.innerHTML = render(data, { input: 0, output: 0 });
  }

  function install(app) {
    appRef = app;
    for (const footer of doc.querySelectorAll('.sidebar-footer')) {
      if (footer.querySelector('.analysis-open')) continue;
      const btn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm analysis-open', onclick: () => { app.setMobileSidebar && app.setMobileSidebar(false); open(); } }, 'Analysis');
      footer.appendChild(btn);
    }
  }
  const api = { install, open, render, aggregate, rows };
  if (typeof window !== 'undefined') window.__analysisGraphs = api;
  return api;
})();
