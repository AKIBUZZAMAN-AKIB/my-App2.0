#!/usr/bin/env node
// Agents > Explorer > Workflow (21-agent-workflows.js) against the bridge's answers. Runs on the mock engine.
//
// What this checks:
//   1. with the engine's subagentWorkflows feature the Workflow view opens;
//   2. a bridge that does not let the workflow actions through (the phone's
//      'subagents: unknown action "workflows"') shows a clear "install the latest
//      app build" message with Try again, never the raw bridge text;
//   3. an engine that is still starting says so;
//   4. once the bridge lets them through, Try again lists the engine's workflows (name escaped);
//   5. opening a workflow reads its runs with workflowRuns { workflowId, limit };
//   6. no page errors.
const { chromium } = require('./pw.js');
const fs = require('fs');
const path = require('path');

const EXE = process.env.EXE || (() => { const b = path.join(process.env.HOME || '/home/sprite', '.cache/ms-playwright'); const d = fs.existsSync(b) ? fs.readdirSync(b).filter((x) => x.startsWith('chromium_headless_shell-')).sort().pop() : null; return d ? path.join(b, d, 'chrome-headless-shell-linux64/chrome-headless-shell') : undefined; })();
const URL_ = process.env.URL_ || 'file://' + path.resolve(__dirname, '../../www/agent.html');
const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? '  -- ' + String(detail).slice(0, 400) : ''}`); };
const FEATURES = ['subagentQueue', 'subagentData', 'subagentReuse', 'crossSession', 'subagentGraph', 'subagentTeam', 'subagentChatAllow', 'subagentAdvanced', 'subagentWorkflows'];

// Workflow actions go to this stand-in; window.__wfMode picks how the bridge answers.
const WORKFLOW_FAKE = () => {
  window.__wfSent = [];
  window.__wfMode = 'old-bridge';
  const wf = { id: 'wf_1', name: 'Research <b>flow</b>', description: '', nodes: [{ id: 'a', kind: 'agent', label: 'Research', task: 'Find it', x: 0, y: 0 }], edges: [], lastRun: null };
  const a = window.NativeKit.agent;
  const inner = a.subagents;
  a.subagents = async (req) => {
    if (!/^workflow/.test(String(req && req.action))) return inner(req);
    window.__wfSent.push(req);
    if (window.__wfMode === 'old-bridge') throw new Error(`subagents: unknown action "${req.action}"`);
    if (window.__wfMode === 'starting') throw new Error(`subagents.${req.action}: the native agent engine is still starting. Try again in a moment.`);
    if (req.action === 'workflows') return { workflows: [wf] };
    if (req.action === 'workflowRuns') return { runs: [] };
    if (req.action === 'workflowGet') return { workflow: wf };
    return {};
  };
};

const viewText = (p) => p.evaluate(() => document.querySelector('[data-slot=workflows]')?.innerText || '');

(async () => {
  const browser = await chromium.launch({ executablePath: EXE, args: ['--no-sandbox'] });
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    await ctx.addInitScript((f) => { window.__SA_CFG = { s1features: f }; window.__MEM_CFG = { goals: true }; }, FEATURES);
    for (const f of ['mock3.js', 'mock-v2.js', 'mock-subagents.js', 'mock-memory.js', 'mock-swarm.js']) await ctx.addInitScript({ content: read(f) });
    await ctx.addInitScript(WORKFLOW_FAKE);
    const p = await ctx.newPage();
    const errs = [];
    p.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push(m.text()); });
    p.on('pageerror', (e) => errs.push('pageerror: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' <- ')));
    await p.goto(URL_);
    await p.waitForFunction(() => document.querySelector('.native-badge')?.dataset.phase === 'ready', null, { timeout: 8000 });
    await p.evaluate(() => window.__agentEngine.load(true));
    await sleep(300);

    await p.evaluate(() => window.__subagents.open(window.__app, { tab: 'workflows' }));
    await p.waitForSelector('[data-slot=workflows]', { timeout: 5000 }).catch(() => {});
    check('with the subagentWorkflows feature the Workflow view opens', await p.locator('[data-slot=workflows]').count() > 0);
    await p.waitForSelector('[data-slot=wf-error]', { timeout: 5000 }).catch(() => {});
    let t = await viewText(p);
    check('a bridge without the workflow actions shows "install the latest app build"', /Install the latest app build/.test(t), t);
    check('the raw bridge text is not shown', !/unknown action/.test(t), t);
    check('the error offers Try again', await p.locator('[data-slot=wf-retry]').isVisible());

    await p.evaluate(() => { window.__wfMode = 'starting'; });
    await p.click('[data-slot=wf-retry]');
    await sleep(200);
    t = await viewText(p);
    check('an engine still starting says so', /still starting/.test(t) && !/Install the latest/.test(t), t);

    await p.evaluate(() => { window.__wfMode = 'ok'; });
    await p.click('[data-slot=wf-retry]');
    await p.waitForSelector('[data-slot=workflows] .wf-row[data-id="wf_1"]', { timeout: 5000 }).catch(() => {});
    const listed = await p.evaluate(() => ({ rows: document.querySelectorAll('[data-slot=workflows] .wf-row').length, html: document.querySelector('[data-slot=workflows] .wf-row')?.innerHTML || '', err: !!document.querySelector('[data-slot=wf-error]') }));
    check('Try again lists the engine\u2019s workflows once the bridge lets them through', listed.rows === 1 && !listed.err, JSON.stringify(listed));
    check('the workflow name is escaped', listed.html.includes('&lt;b&gt;') && !listed.html.includes('<b>flow'), listed.html);

    await p.click('[data-slot=workflows] .wf-row[data-id="wf_1"]');
    await sleep(400);
    const runs = await p.evaluate(() => window.__wfSent.filter((r) => r.action === 'workflowRuns').pop() || null);
    check('opening a workflow reads its runs (workflowRuns with workflowId and limit)', runs && runs.workflowId === 'wf_1' && runs.limit === 15, JSON.stringify(runs));
    check('no page errors', !errs.length, errs.join(' | '));
    await ctx.close();
  } finally {
    await browser.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error('workflows suite crashed:', e);
  process.exit(1);
});
