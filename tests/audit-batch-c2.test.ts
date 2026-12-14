import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Batch C2 (UI B-series remaining P2/P3): B6-B19 + P3 group.
// Behavioural where a harness can reach the code, static contract where the
// code needs a real DOM/WebView (same approach as audit-batch-b2).

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const src = (name: string) => read(`tools/agent-html-src/${name}`);

// ------------------------------------------------------------------- B6
describe('B6 steer failure keeps the text recoverable', () => {
  const code = src('71-steer.js');
  it('failed bubble offers Retry and Edit, not only Dismiss', () => {
    expect(code).toContain("'steer-retry'");
    expect(code).toContain("'steer-edit'");
    expect(code).toContain("'Retry'");
    expect(code).toContain("'Edit'");
  });
  it('resend does not overwrite a non-empty composer draft silently', () => {
    const resend = code.slice(code.indexOf('function resend'));
    expect(resend.slice(0, 1200)).toContain('Replace your draft?');
    expect(resend.slice(0, 1200)).toMatch(/draft\.trim\(\)/);
  });
});

// ------------------------------------------------------------------- B7
describe('B7 vault never reads a secret just to paint', () => {
  const code = src('20-vault.js');
  it('MCP token existence comes from a names-only flag, not secureGet on paint', () => {
    expect(code).not.toContain('bridge.secureGet(MCP_TOKEN_PREFIX');
    expect(code).toMatch(/MCP_TOKEN_INDEX|mcpTokenIndex/);
  });
  it('key/token inputs are cleared only after a successful save', () => {
    // editProvider / editMcp used to blank the field before awaiting the write.
    expect(code).not.toMatch(/save\.disabled = true;\s*value\.value = '';/);
  });
  it('a failed index save after creating a secret rolls the secret back', () => {
    expect(code).toMatch(/secureRemove\(SECRET_PREFIX \+ key\)/);
  });
});

// ------------------------------------------------------------------- B8
describe('B8 policy draft survives a chat switch; orphan CSS ships', () => {
  const code = src('59-context-policy.js');
  it('draft is stashed per chat instead of dropped', () => {
    expect(code).toMatch(/draftStash|stashDraft/);
    expect(code).not.toContain('draft = null; jsonText = null; builder = null; }');
  });
  it('Discard changes asks first', () => {
    const at = code.indexOf("'rules-revert'");
    expect(code.slice(at, at + 400)).toMatch(/confirm/);
  });
  it('exclusions section carries its own save bar', () => {
    expect(code).toMatch(/exclusionsView\(\)[^]*dirtyBar|dirtyBar\(\)[^]*exclusions/);
  });
  it('build.py splices CSS-only modules and agent.html contains 64-panel-sticky', () => {
    expect(read('tools/agent-html-src/build.py')).toMatch(/css.*only|glob\('\[0-9\]\[0-9\]-\*\.css'\)/i);
    expect(read('www/agent.html')).toContain('@@BEGIN css:64-panel-sticky');
  });
});

// ------------------------------------------------------------------- B9
describe('B9 re-render keeps keyboard focus / approval edits', () => {
  it('59 paint captures and restores focus', () => {
    const code = src('59-context-policy.js');
    const paint = code.slice(code.indexOf('function paint()'));
    expect(paint.slice(0, 2600)).toMatch(/captureFocus|activeElement/);
    expect(paint.slice(0, 2600)).toMatch(/restoreFocus|\.focus\(\)/);
  });
  it('58 paint captures and restores focus', () => {
    const code = src('58-context-tree.js');
    const paint = code.slice(code.indexOf('function paint(force)'));
    expect(paint.slice(0, 2000)).toMatch(/captureFocus|restoreFocus/);
  });
  it('approvals tray reuses the card node per request id', () => {
    const code = src('12-approvals.js');
    expect(code).toMatch(/cardNodes|rowCache|nodesById/);
  });
});

// ------------------------------------------------------------------ B10
describe('B10 plugin TypeScript contract matches the UI', () => {
  const defs = read('plugins/native-agent/src/definitions.ts');
  it('steer accepts text, id and mode', () => {
    expect(defs).toMatch(/steer\(options: \{ text: string; id\?: string; mode\?: 'steer' \| 'update' \}\)/);
  });
  it('eventType uses the union and the union has steer/context/subagent events', () => {
    expect(defs).toMatch(/eventType: NativeAgentEventType/);
    for (const ev of ['steer.accepted', 'steer.applied', 'steer.unapplied', 'context.policy', 'subagent.started', 'subagent.finished']) {
      expect(defs).toContain(`'${ev}'`);
    }
  });
  it('feature-flag doc lists flags the UI checks', () => {
    const doc = defs.slice(defs.indexOf('Feature flags:'), defs.indexOf('features: string[]'));
    expect(doc).toContain('subagentChatAllow');
  });
});

// ------------------------------------------------------------------ B11
describe('B11 preload is conservative when memory is unknown', () => {
  it('unknown deviceMemory does not preload every tab', () => {
    const host = read('www/shell/host.js');
    const list = host.slice(host.indexOf('function preloadList'), host.indexOf('function queuePreload'));
    expect(list).toMatch(/!mem|mem === 0|Number\.isFinite/);
    expect(list).not.toMatch(/if \(mem && mem <= 3\)[^\n]*\n\s*return PRELOAD;/);
  });
});

// ------------------------------------------------------------------ B12
describe('B12 listener/observer leaks', () => {
  it('frameHandlers cannot pin removed frames forever', () => {
    const html = read('www/agent.html');
    expect(html).toMatch(/frameHandlers = new WeakMap|frameHandlers\.delete/);
  });
  it('controls disconnects a select observer when the select is removed', () => {
    const code = read('www/shell/controls.js');
    expect(code).toMatch(/__mcObserver|observer\.disconnect|obs\.disconnect/);
    expect(code).toContain('removedNodes');
  });
});

// ------------------------------------------------------------------ B13
describe('B13 error state is not empty state; calendar has a fallback', () => {
  it('more.html shows an error with Retry when list() fails', () => {
    const code = read('www/more.html');
    expect(code).toMatch(/loadError|Could not load/);
    expect(code).toMatch(/Retry/);
    expect(code).not.toContain('catch { installed = []; }');
  });
  it('calendar template has a loading/error fallback and main.tsx an ErrorBoundary', () => {
    expect(read('apps/my-calendar/native/template.html')).toMatch(/Loading calendar|calendar-fallback/);
    expect(read('apps/my-calendar/native/main.tsx')).toMatch(/ErrorBoundary|componentDidCatch|getDerivedStateFromError/);
  });
});

// ------------------------------------------------------------------ B14
describe('B14 ProFit zoom + keyboard reachability', () => {
  const code = read('www/profit.html');
  it('zoom is not disabled', () => {
    expect(code).not.toContain('user-scalable=no');
    expect(code).not.toContain('maximum-scale=1.0');
  });
  it('FAB is a labelled button-role control and focus is visible', () => {
    expect(code).toMatch(/class="fab"[^>]*role="button"[^>]*tabindex="0"[^>]*aria-label=/);
    expect(code).toContain(':focus-visible');
  });
  it('picker controls are keyboard-operable', () => {
    expect(code).toMatch(/pill\.tabIndex = 0|pill\.setAttribute\('role', 'button'\)/);
    expect(code).toMatch(/type-card[^>]*tabindex="0"/);
    expect(code).toMatch(/keydown[^]*Enter|Enter[^]*keydown/);
  });
});

// ------------------------------------------------------------------ B15
describe('B15 permission dialog focus trap / restore / describedby', () => {
  const code = read('bridge/mini-app-permission-dialog.ts');
  it('traps Tab, restores focus, and describes itself', () => {
    expect(code).toContain('aria-describedby');
    expect(code).toMatch(/previouslyFocused|restoreFocus|activeElement/);
    expect(code).toMatch(/'Tab'|"Tab"/);
  });
});

// ------------------------------------------------------------------ B16
describe('B16 Home list widget URL allowlist', () => {
  it('javascript: and other schemes never reach href', () => {
    const code = read('www/home.html');
    expect(code).toMatch(/safeUrl|safeHref/);
    const list = code.slice(code.indexOf('R.list'));
    expect(list.slice(0, 700)).not.toContain('href="${esc(i.url)}"');
  });
});

// ------------------------------------------------------------------ B17
describe('B17 builtin channel origin + stamp sanity', () => {
  function loadChannel() {
    const code = read('www/builtin-agent-channel.js');
    const listeners: Record<string, Function[]> = {};
    let reloads = 0;
    const store = new Map<string, string>();
    const sandbox: any = {
      console,
      URLSearchParams,
      BroadcastChannel: undefined,
      document: {
        currentScript: { getAttribute: () => 'com.akib.calendar' },
        visibilityState: 'visible',
        addEventListener: () => {},
      },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
      sessionStorage: { getItem: (k: string) => store.get('s:' + k) ?? null, setItem: (k: string, v: string) => store.set('s:' + k, v) },
      location: { search: '', origin: 'https://app.example', reload: () => { reloads++; } },
      addEventListener: (t: string, fn: Function) => { (listeners[t] ||= []).push(fn); },
    };
    sandbox.window = sandbox;
    sandbox.parent = sandbox;
    vm.runInNewContext(code, sandbox);
    const send = (origin: string, data: any) => (listeners.message || []).forEach((fn) => fn({ origin, data }));
    return { sandbox, send, reloads: () => reloads };
  }
  const notify = (stamp: number) => ({ v: 1, nkBuiltin: true, appId: 'com.akib.calendar', type: 'notify', topic: 'x', stamp });

  it("a sandboxed frame (origin 'null') cannot trigger a reload", () => {
    const c = loadChannel();
    c.send('null', notify(Date.now()));
    expect(c.reloads()).toBe(0);
  });
  it('a far-future stamp does not poison later real notifies', () => {
    const c = loadChannel();
    let heard = 0;
    c.sandbox.NKBuiltinAgent.onRefresh(() => { heard++; });
    c.send('https://app.example', notify(Date.now() + 10 * 365 * 24 * 3600 * 1000));
    c.send('https://app.example', notify(Date.now()));
    expect(heard).toBe(1);
  });
});

// ------------------------------------------------------------------ B18
describe('B18 sanitizers', () => {
  it('openshelf strips meta refresh, formaction/xlink and CSS url()/@import', () => {
    const code = read('www/openshelf.html');
    const fn = code.slice(code.indexOf('function sanitizeHtmlDocument'));
    const body = fn.slice(0, 1600);
    expect(body).toContain('meta');
    expect(body).toMatch(/formaction/);
    expect(body).toMatch(/xlink/);
    expect(body).toMatch(/@import|url\\\(/);
  });
  it('notebook mdToHtml sanitizes raw HTML from note titles', () => {
    const code = read('apps/my-notebook/web/src/utils/md.ts');
    expect(code).toMatch(/sanitize|DOMPurify/);
    expect(code).not.toMatch(/return addAttributes\(snarkdown\(markdown\)/);
  });
});

// ------------------------------------------------------------------ B19
describe('B19 polling is not always-on', () => {
  it('home fallback polling is seconds-scale, tick is demand-driven', () => {
    const code = read('www/home.html');
    expect(code).not.toMatch(/checkState\(\); \}, 1000\)/);
    expect(code).not.toMatch(/checkExternal\(\); \}, 2000\)/);
    expect(code).not.toMatch(/\}, 100\);/);
  });
  it('bluetooth metrics render is visibility-gated', () => {
    const code = read('www/Bluetooth.html');
    const at = code.indexOf('accumulate time spent');
    expect(code.slice(at, at + 400)).toContain('visibilityState');
  });
});

// ------------------------------------------------------------------- P3
describe('P3 group', () => {
  it('destructive confirm fails closed when window.confirm is missing', () => {
    expect(src('58-context-tree.js')).not.toMatch(/if \(!confirmed && ask &&/);
    expect(src('59-context-policy.js')).not.toMatch(/typeof window\.confirm === 'function' && !window\.confirm/);
  });
  it('undo window is longer than 5 seconds', () => {
    const code = src('58-context-tree.js');
    const m = code.match(/commitDelete\(\), (\d+)\)/);
    expect(Number(m?.[1])).toBeGreaterThan(5000);
    expect(src('58-context-tree.css')).not.toContain('cc-undo-timer 5s');
  });
  it('policy mode/save/pin have in-flight guards', () => {
    const code = src('59-context-policy.js');
    expect(code).toMatch(/modeSeq|actionBusy|inFlight/);
  });
  it('vault paint is sequence-guarded', () => {
    expect(src('20-vault.js')).toMatch(/paintSeq/);
  });
  it('GenUI oversize state warns instead of silently dropping; entries expire', () => {
    const code = src('51-genui.js');
    expect(code).toMatch(/too large|not saved/i);
    expect(code).toMatch(/30 \* 24|EXPIRY|expire/i);
  });
  it('home save failure is surfaced', () => {
    const code = read('www/home.html');
    const save = code.slice(code.indexOf('function save('));
    expect(save.slice(0, 500)).toMatch(/toast|saveFailed/);
  });
  it('host pages install a global error handler', () => {
    expect(read('www/shell/controls.js')).toMatch(/unhandledrejection/);
  });
  it('appearance mount binds its click listener once', () => {
    expect(src('61-settings-shell.js')).toMatch(/appearanceBound|dataset\.bound|_bound/);
  });
  it('deep link keeps its hash fragment', () => {
    const host = read('www/shell/host.js');
    const at = host.indexOf('onUrlOpen');
    expect(host.slice(at, at + 1200)).toContain('hash');
  });
  it('markdown safeHref rejects protocol-relative URLs; images do not leak referrer', () => {
    const html = read('www/agent.html');
    const fn = html.slice(html.indexOf('function safeHref'));
    const body = fn.slice(0, fn.indexOf('\n  }') + 4);
    const safeHref = new Function(`${body}; return safeHref;`)() as (u: string) => string | null;
    expect(safeHref('//evil.example/x')).not.toBe('//evil.example/x');
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('https://example.com')).toBe('https://example.com');
    expect(html).toMatch(/referrerpolicy.{0,30}no-referrer/);
  });
});
