import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const src = readFileSync(path.join(root, 'tools/agent-html-src/75-analysis-graphs.js'), 'utf8');
const html = readFileSync(path.join(root, 'www/agent.html'), 'utf8');

function load() {
  const fn = new Function('window', 'doc', 'h', 'openDialog', 'nativeKit', src + '; return AnalysisGraphs;');
  return fn({}, { querySelectorAll: () => [] }, () => ({}), () => {}, undefined);
}

const now = Date.now();
const data = {
  turns: [
    { turn: 1, prompt: 'first task', list: [
      { at: now - 2 * 864e5, model: 'deepseek/deepseek-v4.1-flash:free', policy: 'T6', inputTokens: 10000, outputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 100, savedTokens: 5000, fullTokens: 20000, latencyMs: 3000, status: 'ok' },
      { at: now - 2 * 864e5 + 36e5, model: 'google/gemini-3.8-flash', policy: 'T1', inputTokens: 2000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, savedTokens: 9000, fullTokens: 10000, latencyMs: 1500, status: 'error' },
    ] },
    { turn: 2, prompt: 'second <script> task', list: [
      { at: now - 36e5, model: 'deepseek/deepseek-v4.1-flash:free', policy: 'T6', inputTokens: 8000, outputTokens: 2000, cacheReadTokens: 3000, cacheWriteTokens: 0, savedTokens: 4000, fullTokens: 16000, latencyMs: 4000, status: 'ok' },
    ] },
  ],
};

describe('analysis graphs upgrade', () => {
  it('renders heatmap, line, pie, bars, summary and filters from ledger rows', () => {
    const api = load();
    const out = api.render(data, { input: 0, output: 0 }, { range: 'all', model: '' });
    for (const s of ['Activity heatmap', 'Token trend, last 90 days (line)', 'Share by model (pie)',
      'Input / output / cache (pie)', 'Tokens per day, last 14 days (bars)', 'Providers (bars)',
      'Saved by policy T1–T7', 'Success / failure (pie)', 'Avg latency trend',
      'Biggest model', 'Busiest hour', 'data-ag-range="today"', 'data-ag-model',
      'transcript-only, not billed', 'ag-heat-cell', '<polyline', '<circle']) {
      expect(out).toContain(s);
    }
    expect(out).not.toContain('<script> task');
    expect(out).toContain('Known cost</dt><dd>—</dd>');
    expect(out).toContain('price unknown — not counted as free');
  });

  it('filters by range and model, empty filter state is designed', () => {
    const api = load();
    const today = api.render(data, null, { range: 'today', model: '' });
    expect(today).toContain('1 requests');
    const none = api.render(data, null, { range: 'all', model: 'nope/model' });
    expect(none).toContain('No requests match this filter');
    expect(api.render({ turns: [] }, null, {})).toContain('No requests recorded');
  });

  it('aggregate derives provider, heat and hour from rows', () => {
    const api = load();
    const a = api.aggregate(api.rows(data));
    expect(a.byProvider.map((p: any) => p.provider)).toContain('deepseek');
    expect(a.heat.size).toBeGreaterThan(0);
    expect(a.byHour.reduce((s: number, v: number) => s + v, 0)).toBe(23500);
    expect(a.ok).toBe(2); expect(a.err).toBe(1);
  });

  it('zoom/pan helpers clamp, downsample caps points, render is cached', () => {
    const api = load();
    expect(api.zoomTransform(99, 5, 5).scale).toBe(6);
    expect(api.zoomTransform(0.2, 5, 5)).toMatchObject({ scale: 1, tx: 0, ty: 0 });
    expect(api.downsample(Array.from({ length: 500 }, (_, i) => i)).length).toBeLessThanOrEqual(61);
    const out = api.render(data, null, { range: 'all', model: '' });
    expect(out).toContain('data-ag-zoom="in"');
    expect(out).toContain('ag-view');
    expect(api.render(data, null, { range: 'all', model: '' })).toBe(out);
  });

  it('shipped agent.html carries the upgraded module', () => {
    expect(html).toContain('Activity heatmap (day × hour)');
    expect(html).toContain('ag-heat-cell');
  });
  it('shows known/unknown cost, per-provider cost and route group/algorithm breakdown', () => {
    const api = load();
    const routed = { turns: [{ turn: 1, prompt: 'x', list: [
      { at: now, model: 'demo/coder-1', provider: 'openrouter', accountId: 'a1',
        routeGroup: 'cheapest', routeAlgorithm: 'cheapest', costUsd: 0.0123, costSource: 'server',
        inputTokens: 20000, outputTokens: 2000, savedTokens: 0, fullTokens: 22000, latencyMs: 1000, status: 'ok' },
      { at: now, model: 'web-demo', provider: 'claude-web', routeGroup: 'cheapest',
        routeAlgorithm: 'cheapest', costUsd: null, costSource: 'unknown',
        inputTokens: 8000, outputTokens: 1500, savedTokens: 0, fullTokens: 9500, latencyMs: 1000, status: 'ok' },
    ] }], total: { requests: 2, costUsd: 0.0123, costKnownRequests: 1, byProvider: [] } };
    const out = api.render(routed, null, { range: 'all', model: '' });
    expect(out).toContain('Known cost');
    expect(out).toContain('1 priced · 1 unknown');
    expect(out).toContain('price unknown — not counted as free');
    expect(out).toContain('Routing groups &amp; algorithms');
    expect(out).toContain('cheapest · cheapest');
    expect(out).toContain('Whole chat:');
    const a = api.aggregate(api.rows(routed));
    expect(a.costKnown).toBe(1); expect(a.costUnknown).toBe(1);
    expect(a.byRoute[0].requests).toBe(2);
    expect(a.byProvider.find((x: any) => x.provider === 'openrouter').costUsd).toBeCloseTo(0.0123);
  });

});
