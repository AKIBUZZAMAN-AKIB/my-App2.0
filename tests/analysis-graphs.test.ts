import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/75-analysis-graphs.js'), 'utf8');
const css = readFileSync(path.join(root, 'tools/agent-html-src/75-analysis-graphs.css'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');
const bridge = readFileSync(path.join(root, 'bridge/nativekit.ts'), 'utf8');

function load() {
  const fn = new Function('window', 'doc', 'h', 'openDialog', 'nativeKit', 'icon', 'openPopover', 'menuItem',
    src + '; return AnalysisGraphs;');
  return fn({}, { querySelectorAll: () => [] }, () => ({}), () => {}, undefined, () => null, undefined, undefined);
}

const agg = (over: any = {}) => ({
  requests: 0, ok: 0, errors: 0, overflows: 0, inputTokens: 0, outputTokens: 0,
  cacheReadTokens: 0, cacheWriteTokens: 0, fullTokens: 0, sentTokens: 0,
  savedTokens: 0, savedPct: 0, costUsd: 0, costKnown: 0, costUnknown: 0,
  avgLatencyMs: 0, latencyCount: 0, costIncluded: 0, costFree: 0, costList: 0,
  costServer: 0, billedTokens: 0, errorRatePct: 0, cacheHitPct: 0, ...over,
});
const today = Math.floor(Date.now() / 864e5);
const data = {
  scope: 'all',
  totals: agg({
    requests: 12, ok: 10, errors: 2, overflows: 1, chats: 3, sessions: 5, subagents: 2,
    inputTokens: 120000, outputTokens: 20000, cacheReadTokens: 30000, cacheWriteTokens: 4000,
    fullTokens: 150000, sentTokens: 100000, billedTokens: 140000,
    errorRatePct: 16.7, cacheHitPct: 25,
    savedTokens: 50000, savedPct: 33.3, costUsd: 0.42, costKnown: 11, costUnknown: 1,
    costServer: 6, costList: 2, costFree: 1, costIncluded: 2,
    avgLatencyMs: 2400, latencyP50Ms: 1800, latencyP95Ms: 6200, latencySample: 12,
    latencySampleTruncated: false,
  }),
  previous: agg({ requests: 10, ok: 9, errors: 1, inputTokens: 100000, outputTokens: 10000,
    costUsd: 0.30, costKnown: 9, costUnknown: 1, avgLatencyMs: 2000, cacheHitPct: 20 }),
  topTasks: [{ ...agg({ requests: 5, ok: 5, inputTokens: 60000, outputTokens: 9000,
    costUsd: 0.20, costKnown: 5, avgLatencyMs: 2100 }), chatId: 'chat-a', turn: 2, label: 'fix the build' }],
  dimensions: {
    chat: { totalGroups: 2, rows: [
      { ...agg({ requests: 9, ok: 8, errors: 1, inputTokens: 90000, outputTokens: 15000, costUsd: 0.42, costKnown: 9 }), key: 'chat-a', label: 'chat-a' },
      { ...agg({ requests: 3, ok: 2, errors: 1, inputTokens: 30000, outputTokens: 5000, costIncluded: 2, costKnown: 2, costUnknown: 1 }), key: null, label: null },
    ], other: null },
    session: { totalGroups: 1, rows: [{ ...agg({ requests: 4, inputTokens: 40000, outputTokens: 6000 }), key: 'subagent:sa_1', label: 'subagent:sa_1' }], other: null },
    subagent: { totalGroups: 1, rows: [{ ...agg({ requests: 4, ok: 4, inputTokens: 40000, outputTokens: 6000, costIncluded: 4, costKnown: 4 }), key: 'sa_1', label: 'Researcher' }], other: null },
    provider: {
      totalGroups: 3,
      rows: [
        { ...agg({ requests: 7, ok: 7, inputTokens: 80000, outputTokens: 12000, costUsd: 0.42, costKnown: 7 }), key: 'openrouter', label: 'openrouter' },
        { ...agg({ requests: 4, ok: 3, errors: 1, inputTokens: 35000, outputTokens: 7000, costUnknown: 4 }), key: 'kilo', label: 'kilo' },
      ],
      other: { ...agg({ requests: 1, errors: 1, inputTokens: 5000, outputTokens: 1000 }), key: '__other__', label: 'Other (1 more)', groups: 1 },
    },
    account: { totalGroups: 1, rows: [{ ...agg({ requests: 7, inputTokens: 80000, outputTokens: 12000 }), key: 'a1', label: 'Main key' }], other: null },
    model: { totalGroups: 1, rows: [{ ...agg({ requests: 7, inputTokens: 80000, outputTokens: 12000 }), key: 'demo/coder-1', label: 'demo/coder-1' }], other: null },
    group: { totalGroups: 1, rows: [{ ...agg({ requests: 11, inputTokens: 115000, outputTokens: 19000 }), key: 'cheapest', label: 'Cheapest first' }], other: null },
    algorithm: { totalGroups: 1, rows: [{ ...agg({ requests: 11, inputTokens: 115000, outputTokens: 19000 }), key: 'cheapest', label: 'cheapest' }], other: null },
    policy: { totalGroups: 1, rows: [{ ...agg({ requests: 9, inputTokens: 90000, outputTokens: 15000, savedTokens: 50000 }), key: 'T6', label: 'T6' }], other: null },
  },
  series: [
    { ...agg({ requests: 5, ok: 4, errors: 1, inputTokens: 50000, outputTokens: 8000, cacheReadTokens: 10000, avgLatencyMs: 2000 }), day: today - 1 },
    { ...agg({ requests: 7, ok: 6, errors: 1, inputTokens: 70000, outputTokens: 12000, cacheReadTokens: 20000, avgLatencyMs: 2800 }), day: today },
  ],
  seriesTruncated: false,
  heatmap: { today, cells: [{ day: today, hour: 10, requests: 7, tokens: 82000, errors: 1 }] },
  facets: {
    chat: { rows: [{ key: 'chat-a', label: 'chat-a', requests: 9 }], truncated: false },
    session: { rows: [{ key: 'subagent:sa_1', label: 'subagent:sa_1', requests: 4 }], truncated: false },
    subagent: { rows: [{ key: 'sa_1', label: 'Researcher', requests: 4 }], truncated: false },
    provider: { rows: [{ key: 'openrouter', label: 'openrouter', requests: 7 }, { key: 'kilo', label: 'kilo', requests: 4 }], truncated: false },
    account: { rows: [{ key: 'a1', label: 'Main key', requests: 7 }], truncated: false },
    model: { rows: [], truncated: false }, group: { rows: [], truncated: false },
    algorithm: { rows: [], truncated: false }, policy: { rows: [], truncated: false },
    status: { rows: [{ key: 'ok', label: 'ok', requests: 10 }], truncated: false },
    kind: { rows: [], truncated: false },
  },
  rows: [{
    seq: 9, sessionKey: 'subagent:sa_1', chatId: 'chat-a', sessionId: 'subagent:sa_1',
    subagentId: 'sa_1', subagentLabel: 'Researcher', turn: 2, step: 1, kind: 'step', status: 'ok',
    fullTokens: 29000, sentTokens: 20000,
    model: 'demo/coder-1', provider: 'openrouter', accountId: 'a1', accountLabel: 'Main key',
    routeGroup: 'cheapest', groupName: 'Cheapest first', routeAlgorithm: 'cheapest', policy: 'T6',
    inputTokens: 20000, outputTokens: 2000, cacheReadTokens: 5000, cacheWriteTokens: 0,
    savedTokens: 9000, latencyMs: 1800, costUsd: 0.06, costSource: 'server',
    prompt: 'fix <script> build', at: Date.now(),
  }],
  rowsTotal: 12, rowsTruncated: true, rowLimit: 100,
};

describe('analysis / usage (batch 3)', () => {
  it('renders KPI tiles, sticky filters, dimensions, charts, heatmap and log from analysis.query data', () => {
    const api = load();
    const out = api.render(data, api.defaultState());
    for (const s of [
      'data-ag-range="today"', 'data-ag-range="7d"', 'data-ag-range="30d"', 'data-ag-range="90d"', 'data-ag-range="all"',
      'data-ag-scope="all"', 'data-ag-scope="chat"', 'All chats', 'This chat',
      'data-ag-filter="chatId"', 'data-ag-filter="sessionId"', 'data-ag-filter="subagentId"',
      'data-ag-filter="provider"', 'data-ag-filter="accountId"', 'data-ag-filter="model"',
      'data-ag-filter="group"', 'data-ag-filter="algorithm"', 'data-ag-filter="status"',
      'data-ag-export="csv"', 'data-ag-export="json"',
      'Requests', '83% success', 'Chats / sessions / sub-agents', '3 / 5 / 2',
      'Tokens in / out', 'Cache read / write', '25% cache hit',
      'Known cost', '$0.42', '6 server-priced', '2 list-priced', '1 free',
      '2 included in plan', '1 price unknown',
      'Latency p50 / p95', 'Saved by policy', 'transcript-only',
      'Compare with previous period', '+20% vs',
      'data-ag-dimension="chat"', 'data-ag-dimension="session"', 'data-ag-dimension="subagent"',
      'data-ag-dimension="provider"', 'data-ag-dimension="account"', 'data-ag-dimension="model"',
      'data-ag-dimension="group"', 'data-ag-dimension="algorithm"', 'data-ag-dimension="policy"',
      'Other (1 more)', 'Share of tokens', 'Top chats &amp; tasks', 'Top tasks (chat turns)',
      'fix the build', 'Tokens per day', 'Cost per day', 'Latency &amp; failures',
      'Error rate per day', 'Cache efficiency &amp; saved vs billed', 'Billed / reported',
      'Daily heatmap', 'ag-day-cell',
      'Activity heatmap (last 7 days × hour)', 'ag-heat-cell', 'Request log',
      'sub-agent Researcher', 'ag-log-detail', 'Chat → session → sub-agent',
      'Showing the newest 1 of 12 matching requests',
      'Main key', 'Cheapest first', 'data-ag-drill="provider=openrouter"',
      'Real ledger only',
    ]) expect(out).toContain(s);
    expect(out).not.toContain('<select');
    expect(out).not.toContain('<script> build');
    expect(css).toContain('.ag-sticky{position:sticky');
  });

  it('dimension switcher re-renders from the same payload (account labels, group names)', () => {
    const api = load();
    const st = { ...api.defaultState(), dimension: 'account' };
    expect(api.render(data, st)).toContain('#1 Main key');
    expect(api.render(data, { ...st, dimension: 'group' })).toContain('#1 Cheapest first');
    expect(api.render(data, { ...st, dimension: 'policy' })).toContain('data-ag-drill="policy=T6"');
    expect(api.render(data, { ...st, dimension: 'chat' })).toContain('data-ag-drill="chatId=chat-a"');
    expect(api.render(data, { ...st, dimension: 'session' })).toContain('data-ag-drill="sessionId=subagent:sa_1"');
    const sub = api.render(data, { ...st, dimension: 'subagent' });
    expect(sub).toContain('#1 Researcher');
    expect(sub).toContain('data-ag-drill="subagentId=sa_1"');
    expect(sub).toContain('included in plan');
  });

  it('export CSV/JSON carries identity and cost basis; queryParams carries drilldown filters', () => {
    const api = load();
    const csv = api.rowsToCsv(data.rows);
    expect(csv).toContain('chatId,sessionId,subagentId');
    expect(csv).toContain('chat-a,subagent:sa_1,sa_1,Researcher');
    expect(csv).toContain('fix <script> build');
    const json = JSON.parse(api.exportJson(data));
    expect(json.rows[0].subagentId).toBe('sa_1');
    expect(json.totals.costIncluded).toBe(2);
    const p = api.queryParams({ ...api.defaultState(), chatId: 'chat-a',
      sessionId: 'subagent:sa_1', subagentId: 'sa_1' }, Date.now());
    expect(p.chatId).toBe('chat-a');
    expect(p.sessionId).toBe('subagent:sa_1');
    expect(p.subagentId).toBe('sa_1');
    expect(src).toContain("state.dimension = 'session'");
    expect(src).toContain("state.dimension = 'subagent'");
    expect(src).toContain('limit: 5000');
  });

  it('empty ledger, no-match and error states are distinct', () => {
    const api = load();
    const empty = { totals: agg(), dimensions: {}, series: [], heatmap: { today, cells: [] },
      facets: { provider: { rows: [] } }, rows: [], rowsTotal: 0, rowsTruncated: false };
    expect(api.render(empty, api.defaultState())).toContain('No requests recorded yet');
    expect(api.render(empty, { ...api.defaultState(), scope: 'chat' })).toContain('in this chat');
    const filtered = { ...empty, facets: { provider: { rows: [{ key: 'kilo', label: 'kilo', requests: 2 }] } } };
    const noMatch = api.render(filtered, { ...api.defaultState(), provider: 'nope' });
    expect(noMatch).toContain('No requests match this view');
    expect(noMatch).toContain('data-ag-clear');
    expect(api.render(null, api.defaultState())).toContain('could not read the request ledger');
  });

  it('queryParams maps range/scope/filters to the engine contract', () => {
    const api = load();
    const now = new Date('2026-12-27T12:00:00').getTime();
    const p = api.queryParams({ ...api.defaultState(), range: '7d', scope: 'chat', provider: 'kilo', status: 'error' }, now);
    expect(p.scope).toBe('chat');
    expect(p.provider).toBe('kilo');
    expect(p.status).toBe('error');
    expect(p.toMs).toBe(now);
    expect(p.fromMs).toBe(new Date('2026-12-21T00:00:00').getTime());
    expect(typeof p.tzOffsetMinutes).toBe('number');
    expect(api.queryParams({ ...api.defaultState(), range: 'all' }, now).fromMs).toBeUndefined();
    expect(api.queryParams({ ...api.defaultState(), range: 'today' }, now).fromMs)
      .toBe(new Date('2026-12-27T00:00:00').getTime());
  });

  it('zoom helpers clamp and downsample caps points', () => {
    const api = load();
    expect(api.zoomTransform(99, 5, 5).scale).toBe(6);
    expect(api.zoomTransform(0.2, 5, 5)).toMatchObject({ scale: 1, tx: 0, ty: 0 });
    expect(api.downsample(Array.from({ length: 500 }, (_, i) => i)).length).toBeLessThanOrEqual(61);
  });

  it('final review fixes: kind filter, stale-load guard, cache not double-stacked', () => {
    const api = load();
    const p = api.queryParams({ ...api.defaultState(), kind: 'summary' }, Date.now());
    expect(p.kind).toBe('summary');
    expect(src).toContain("['kind', 'Kind', 'kind']");
    expect(src).toContain('seq !== loadSeq');
    expect(src).toContain('inside input, not stacked');
    expect(src).not.toContain("['Cache', (d.cacheReadTokens");
  });

  it('Settings tab + sidebar shortcut share one home; bridge allowlists analysis.query', () => {
    expect(html).toContain("['analysis', 'Analysis']");
    expect(html).toContain('window.__analysisGraphs?.settingsSection');
    expect(html).toContain("openSettings('analysis')");
    expect(html).toContain('analysis-open');
    expect(html).toContain('Activity heatmap (last 7 days × hour)');
    expect(src).toContain("action: 'analysis.query'");
    expect(src).not.toContain("send('ctx.requests')");
    expect(bridge).toContain("'analysis.query'");
    expect(bridge).toContain('SUBAGENT_ANALYSIS_ACTIONS');
  });
});
