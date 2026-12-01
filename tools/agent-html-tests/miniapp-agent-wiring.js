// Mini-app agent tools in real headless Chromium:
//  1. www/agent.html calls appBrowser.agentTools.registerWithAgent() after boot, once, and the
//     agent then holds ui__miniapp_tools / ui__miniapp_skill / ui__miniapp_call.
//  2. Without the App Browser host (or without the uiTools feature) the chat still boots, no errors.
//  3. The host's permission dialog (bridge/mini-app-permission-dialog.ts) fits 320, 360 and 375 px
//     phones and a short landscape screen: no sideways overflow, every button on screen and at
//     least 44 px high. Screenshots go to $SHOTS (default: <tmp>/miniapp-shots).
//   node tools/agent-html-tests/miniapp-agent-wiring.js
const path = require('path');
const fs = require('fs');
const { buildSync } = require(require.resolve('esbuild', { paths: [path.resolve(__dirname, '../..')] }));
const PW = process.env.PW || require.resolve('./pw.js');
const { chromium } = require(PW);

const AGENT = `file://${path.resolve(__dirname, '../../www/agent.html')}`;
const SHOTS = process.env.SHOTS || path.join(require('os').tmpdir(), 'miniapp-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const mock = fs.readFileSync(path.join(__dirname, 'mock3.js'), 'utf8') + '\n' + fs.readFileSync(path.join(__dirname, 'mock-v2.js'), 'utf8');
const results = [];
const check = (name, ok, extra = '') => results.push(`${ok ? 'PASS' : 'FAIL'} ${name}${extra && !ok ? ` :: ${extra}` : ''}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The host side as NativeKit exposes it: registerWithAgent publishes three UI tools.
const fakeAppBrowser = () => {
  const k = window.NativeKit;
  if (!k || !k.agent) return;
  window.__miniapp = { calls: 0 };
  k.appBrowser = {
    agentTools: {
      async registerWithAgent() {
        window.__miniapp.calls++;
        for (const name of ['miniapp_tools', 'miniapp_skill', 'miniapp_call']) {
          await k.agent.registerUiTool({ name, description: name, inputSchema: { type: 'object' }, execute: async () => ({ ok: true, name }) });
        }
        return { registered: true };
      },
    },
  };
};

async function openAgent(browser, extraInit) {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 780 } });
  await ctx.addInitScript(mock);
  if (extraInit) await ctx.addInitScript(extraInit);
  const p = await ctx.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e && e.message || e)));
  await p.route(/^https?:\/\//, (route) => route.fulfill({ status: 404, body: '' }));
  await p.goto(AGENT);
  await p.waitForFunction(() => document.querySelector('.native-badge')?.dataset.phase === 'ready', null, { timeout: 10000 });
  return { p, ctx, errs };
}

const dialogBundle = buildSync({
  entryPoints: [path.resolve(__dirname, '../../bridge/mini-app-permission-dialog.ts')],
  bundle: true, write: false, format: 'iife', globalName: 'NKPermissionDialog', platform: 'browser', target: 'es2020',
}).outputFiles[0].text;

const LONG_SUMMARY = 'ProFit Habits wants to run profit.logHabit: set "Drink water (8 glasses a day, morning and evening reminders)" on 2026-12-01 to 8 with the note "felt great after the run, keep going tomorrow too". habitId=h_1733066400000_verylongidentifierwithoutspaces_abcdefghijklmnopqrstuvwxyz';

async function dialogAt(browser, width, height, dark) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: width < 700, hasTouch: width < 700, colorScheme: dark ? 'dark' : 'light' });
  const p = await ctx.newPage();
  await p.setContent('<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"></head><body style="margin:0"><p style="padding:16px">Mini app page</p></body></html>');
  await p.addScriptTag({ content: dialogBundle });
  await p.evaluate((summary) => {
    window.__choice = NKPermissionDialog.showPermissionDialog({ appId: 'com.akib.profit', appName: 'ProFit Habits with a rather long app name', tool: 'profit.logHabit', access: 'write', summary, choices: ['allow_session', 'allow_once', 'deny'] });
  }, LONG_SUMMARY);
  await p.waitForSelector('[data-nativekit-permission]');
  const m = await p.evaluate(() => {
    const vw = document.documentElement.clientWidth; const vh = window.innerHeight;
    const overlay = document.querySelector('[data-nativekit-permission]');
    const card = overlay.firstElementChild;
    const buttons = [...card.querySelectorAll('button')];
    card.scrollTop = card.scrollHeight;
    const rects = buttons.map((b) => b.getBoundingClientRect());
    return {
      vw, vh,
      scrollW: document.documentElement.scrollWidth,
      cardRight: card.getBoundingClientRect().right,
      cardHeight: card.getBoundingClientRect().height,
      buttons: rects.map((r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, h: r.height })),
      labels: buttons.map((b) => b.textContent),
      focused: document.activeElement && document.activeElement.getAttribute('data-choice'),
    };
  });
  await p.screenshot({ path: path.join(SHOTS, `permission-dialog-${width}x${height}${dark ? '-dark' : ''}.png`) });
  const tag = `${width}x${height}${dark ? ' dark' : ''}`;
  check(`dialog ${tag}: no sideways overflow`, m.scrollW <= m.vw && m.cardRight <= m.vw + 0.5, JSON.stringify(m));
  check(`dialog ${tag}: sheet fits the screen height`, m.cardHeight <= m.vh, JSON.stringify(m));
  check(`dialog ${tag}: all buttons on screen, 44 px or more`, m.buttons.length === 3 && m.buttons.every((b) => b.left >= 0 && b.right <= m.vw + 0.5 && b.top >= 0 && b.bottom <= m.vh + 0.5 && b.h >= 44), JSON.stringify(m.buttons));
  check(`dialog ${tag}: focus starts on Don't allow`, m.focused === 'deny', String(m.focused));
  await p.click('[data-choice="allow_once"]');
  check(`dialog ${tag}: tap answers and closes`, (await p.evaluate(() => window.__choice)) === 'allow_once' && !(await p.$('[data-nativekit-permission]')));
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch();
  try {
    // 1. Registered once after boot.
    const a = await openAgent(browser, fakeAppBrowser);
    await a.p.waitForFunction(() => window.__mock.uiTools.has('miniapp_call'), null, { timeout: 5000 }).catch(() => {});
    await sleep(300);
    const st = await a.p.evaluate(() => ({
      calls: window.__miniapp.calls,
      tools: ['miniapp_tools', 'miniapp_skill', 'miniapp_call'].map((n) => window.__mock.uiTools.has(n)),
      status: window.MiniAppAgentTools && window.MiniAppAgentTools.status(),
      pageTools: window.__mock.uiTools.has('render_spec'),
    }));
    check('agent.html calls registerWithAgent() once after boot', st.calls === 1, JSON.stringify(st));
    check('the agent holds miniapp_tools, miniapp_skill, miniapp_call', st.tools.every(Boolean), JSON.stringify(st));
    check('status says registered', st.status && st.status.state === 'registered', JSON.stringify(st.status));
    check('page UI tools still registered beside them', st.pageTools);
    const again = await a.p.evaluate(async () => { await window.MiniAppAgentTools.register(); return window.__miniapp.calls; });
    check('a second register() does not register again', again === 1, String(again));
    const viaTool = await a.p.evaluate(() => window.__mock.uiTools.get('miniapp_tools').execute({}, {}));
    check('the agent can call a mini-app tool', viaTool && viaTool.name === 'miniapp_tools', JSON.stringify(viaTool));
    check('no page errors (with host)', a.errs.length === 0, a.errs.join(' | '));
    await a.ctx.close();

    // 2. No App Browser host: chat boots, nothing registered, no errors.
    const b = await openAgent(browser, null);
    await sleep(300);
    const st2 = await b.p.evaluate(() => ({ status: window.MiniAppAgentTools && window.MiniAppAgentTools.status(), has: window.__mock.uiTools.has('miniapp_call') }));
    check('without the host: unavailable, nothing registered', st2.status && st2.status.state === 'unavailable' && !st2.has, JSON.stringify(st2));
    check('no page errors (without host)', b.errs.length === 0, b.errs.join(' | '));
    await b.ctx.close();

    // 3. A failing host is logged, the chat keeps working.
    const c = await openAgent(browser, () => { const k = window.NativeKit; if (k) k.appBrowser = { agentTools: { registerWithAgent: async () => { throw new Error('host refused'); } } }; });
    await sleep(300);
    const st3 = await c.p.evaluate(() => window.MiniAppAgentTools.status());
    check('a failing registration is reported, not thrown', st3.state === 'failed' && /host refused/.test(st3.error), JSON.stringify(st3));
    check('no page errors (failing host)', c.errs.length === 0, c.errs.join(' | '));
    await c.ctx.close();

    // 4. Permission dialog on narrow and short screens.
    for (const [w, h, dark] of [[320, 568], [360, 640], [375, 667], [375, 667, true], [667, 375], [320, 480]]) await dialogAt(browser, w, h, dark);
  } catch (e) {
    check('suite ran', false, String(e && e.stack || e));
  } finally {
    await browser.close();
  }
  results.forEach((line) => console.log(line));
  const failed = results.filter((line) => line.startsWith('FAIL')).length;
  console.log(`${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
