import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
const navCss = read('www/shell/nav.css');
const hostJs = read('www/shell/host.js');
const hostCss = read('www/shell/host.css');
const indexHtml = read('www/index.html');
const themeBoot = read('www/shell/theme-boot.js');
const prepare = read('scripts/prepare-web.mjs');
const java = read('android/app/src/main/java/com/myapp/suite/MainActivity.java');

describe('bottom bar has one fixed size', () => {
  it('uses px for every size, no rem/em/vh/dvh', () => {
    const stripped = navCss.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(stripped.match(/\d(rem|em|vh|dvh|svh|lvh)\b/g) ?? []).toEqual([]);
  });
  it('gives each frame an explicit height (an iframe does not stretch with top+bottom)', () => {
    expect(hostCss).toMatch(/\.mn-frame\s*\{[^}]*height:\s*calc\(100%/);
  });

  it('is 56px plus the bottom inset, in the bar and in the space the apps keep', () => {
    expect(navCss).toMatch(/--mn-h:\s*56px/);
    expect(read('www/shell/runtime.css')).toMatch(/--mn-bar-h:\s*56px/);
  });
  it('ignores text scaling and press feedback never changes a size', () => {
    expect(navCss).toMatch(/text-size-adjust:\s*100%/);
    expect(navCss).not.toMatch(/\.mn-tab:active\s*\{[^}]*scale/);
    expect(navCss).not.toMatch(/aria-current="page"\]\s*\.mn-ico\s*\{[^}]*scale/);
  });
  it('the WebView text zoom follows the system font scale, capped 85-130', () => {
    expect(java).not.toContain('setTextZoom(100)');
    expect(java).toContain('getConfiguration().fontScale');
    expect(java).toMatch(/Math\.max\(85, Math\.min\(130, Math\.round\(fontScale \* 100f\)\)\)/);
    expect(java).toContain('setTextZoom(zoom)');
  });
  it('iOS page zoom follows Dynamic Type, capped 0.85-1.30, and tracks changes', () => {
    const swift = read('ios/App/App/SceneDelegate.swift');
    expect(swift).toContain('preferredFont(forTextStyle: .body)');
    expect(swift).toMatch(/min\(1\.30, max\(0\.85,/);
    expect(swift).toContain('webView.pageZoom = zoom');
    expect(swift).toContain('UIContentSizeCategory.didChangeNotification');
  });
  it('the shell page restores the last insets before the first paint', () => {
    expect(indexHtml).toContain("mn:inset-bottom");
    expect(indexHtml).toContain("mn:inset-top");
    expect(indexHtml.indexOf('mn:inset-bottom')).toBeLessThan(indexHtml.indexOf('src="./shell/host.js"'));
  });
});

describe('persistent shell', () => {
  it('owns the single bar and keeps frames alive (hidden by CSS, never reloaded)', () => {
    expect(hostJs).toContain('buildBar');
    expect(hostCss).toMatch(/\.mn-frame\s*\{[^}]*visibility:\s*hidden/);
    expect(hostCss).toMatch(/bottom:\s*var\(--mn-bar-space,\s*56px\)/);
    expect(hostJs).not.toMatch(/location\.href\s*=/);
  });
  it('preloads the other tabs when idle, calendar first', () => {
    expect(hostJs).toContain('requestIdleCallback');
    expect(hostJs).toMatch(/PRELOAD = \['calendar'/);
  });
  it('forwards visibility to hidden tabs and handles back and deep links', () => {
    expect(hostJs).toContain('visibilitychange');
    expect(hostJs).toContain('myapp:back');
    expect(hostJs).toContain('onBackButton');
    expect(hostJs).toContain('onUrlOpen');
  });
  it('gives each frame zero bottom reserve, so sheets rest on the bar', () => {
    for (const v of ['--nav-height', '--mn-bar-space', '--safe-area-inset-bottom'])
      expect(hostJs).toContain(`set('${v}', '0px')`);
  });
  it('apps share the top window Capacitor and the build injects the child scripts', () => {
    expect(read('www/shell/capalias.js')).toContain('window.parent.Capacitor');
    expect(prepare).toContain('shell/capalias.js');
    expect(prepare).toContain('shell/child.js');
  });
  it('a standalone main page redirects into the shell, a frame registers with it', () => {
    const run = (win: Record<string, unknown>) => {
      const calls: string[] = [];
      const root = { dataset: {} as Record<string, string>, style: { setProperty() {}, backgroundColor: '' } };
      const top: Record<string, unknown> = {};
      const w: Record<string, unknown> = {
        location: { search: '', hash: '', pathname: '/calendar.html', replace: (u: string) => calls.push(u) },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        ...win,
      };
      w.window = w;
      w.top = (win.top as unknown) ?? w;
      void top;
      vm.runInNewContext(themeBoot, {
        window: w,
        document: { documentElement: root, querySelector: () => null },
        ...w,
      });
      return { calls, root, w };
    };
    const alone = run({});
    expect(alone.calls[0]).toMatch(/^\.\/index\.html\?go=/);
    const shell = { attach: () => ({ color: '#123456' }) };
    const parent = { __MYAPP_SHELL__: shell };
    const frame: Record<string, unknown> = { parent, top: parent };
    const inFrame = run(frame);
    expect(inFrame.calls).toEqual([]);
    expect(inFrame.root.dataset.mnShellChild).toBe('true');
  });
});

describe('calendar opens without any placeholder screen', () => {
  const tpl = read('apps/my-calendar/native/template.html');
  it('has an empty root and no skeleton, demo grid or pulse', () => {
    expect(tpl).toContain('<div id="root"></div>');
    expect(tpl).not.toMatch(/pulse|skeleton|__BOOT_|boot-first-paint|class="b"/i);
  });
  it('boot-first-paint files are gone', () => {
    expect(() => read('apps/my-calendar/native/boot-first-paint.js')).toThrow();
  });
  it('bottom sheets sit on the bar with a shared --nav-height fallback', () => {
    const css = read('apps/my-calendar/src/app/globals.css');
    expect(css).toMatch(/\[data-mn-sheet="bottom"\][^}]*bottom:\s*var\(--nav-height/);
    expect(css).toMatch(/max-height:\s*calc\(100dvh - var\(--nav-height/);
  });
});

describe('hidden tabs pause motion and media (frames stay alive)', () => {
  const childJs = read('www/shell/child.js');
  const runtimeCss = read('www/shell/runtime.css');

  class FakeEvent {
    type: string;
    constructor(type: string) { this.type = type; }
  }
  class FakeCustomEvent extends FakeEvent {
    detail: unknown;
    constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail; }
  }
  class Target {
    listeners = new Map<string, Array<(event: never) => void>>();
    addEventListener(type: string, fn: (event: never) => void) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    dispatchEvent(event: FakeEvent) {
      (this.listeners.get(event.type) ?? []).forEach((fn) => fn(event as never));
      return true;
    }
  }
  const classList = () => {
    const set = new Set<string>();
    return {
      toggle: (name: string, on?: boolean) => { if (on) set.add(name); else set.delete(name); return !!on; },
      contains: (name: string) => set.has(name),
      add: (name: string) => set.add(name),
      remove: (name: string) => set.delete(name),
    };
  };
  const style = () => {
    const props = new Map<string, string>();
    return {
      setProperty: (k: string, v: string) => props.set(k, v),
      getPropertyValue: (k: string) => props.get(k) ?? '',
      background: '',
      backgroundColor: '',
    };
  };
  const media = (paused: boolean) => ({
    paused,
    pauseCalls: 0,
    playCalls: 0,
    pause() { this.pauseCalls += 1; this.paused = true; },
    play() { this.playCalls += 1; this.paused = false; },
  });

  function makeChild(href: string, mediaEls: unknown[]) {
    const doc = new Target() as Record<string, unknown> & Target;
    doc.documentElement = { classList: classList(), style: style(), dataset: {} };
    doc.body = {};
    doc.querySelectorAll = (sel: string) => (sel.includes('video') ? mediaEls : []);
    doc.elementFromPoint = () => null;
    const win = new Target() as Record<string, unknown> & Target;
    win.window = win;
    win.document = doc;
    win.location = { href };
    win.Event = FakeEvent;
    win.CustomEvent = FakeCustomEvent;
    win.setTimeout = () => 0;
    win.innerWidth = 390;
    win.getComputedStyle = () => ({ backgroundColor: 'rgb(1, 2, 3)', getPropertyValue: () => '' });
    return win;
  }

  function makeShell() {
    const frames: Array<Record<string, unknown> & Target> = [];
    const stage = { append: (el: never) => frames.push(el) };
    const tabs = Array.from({ length: 5 }, () => ({ setAttribute() {}, removeAttribute() {} }));
    const nav = {
      dataset: {} as Record<string, string>, style: style(), innerHTML: '',
      setAttribute() {}, addEventListener() {}, querySelectorAll: () => tabs,
    };
    const doc = new Target() as Record<string, unknown> & Target;
    doc.documentElement = { classList: classList(), style: style(), dataset: {} };
    doc.body = { append() {} };
    doc.getElementById = (id: string) => (id === 'mnStage' ? stage : { style: style() });
    doc.createElement = (tag: string) => {
      if (tag === 'nav') return nav;
      if (tag === 'canvas') return { getContext: () => null, width: 0, height: 0 };
      const el = new Target() as Record<string, unknown> & Target;
      el.classList = classList();
      el.dataset = {};
      el.setAttribute = () => {};
      el.contentWindow = null;
      return el;
    };
    const win = new Target() as Record<string, unknown> & Target;
    win.window = win;
    win.document = doc;
    win.location = { href: 'http://localhost/index.html', origin: 'http://localhost', search: '', hash: '' };
    win.localStorage = { getItem: () => null, setItem() {} };
    win.navigator = { deviceMemory: 8 };
    win.setTimeout = () => 0;
    win.requestAnimationFrame = (fn: () => void) => fn();
    vm.runInNewContext(hostJs, {
      window: win,
      document: doc,
      navigator: win.navigator,
      getComputedStyle: () => ({ backgroundColor: 'rgb(1, 2, 3)', getPropertyValue: () => '' }),
      MutationObserver: class { observe() {} },
      requestAnimationFrame: win.requestAnimationFrame,
      setTimeout: () => 0,
      URL,
      console,
    });
    return { frames, shell: win.__MYAPP_SHELL__ as { open: (href: string) => void } };
  }

  function runChild(win: Record<string, unknown> & Target, shell: unknown) {
    win.__MN_CHILD__ = true;
    win.parent = { __MYAPP_SHELL__: shell };
    vm.runInNewContext(childJs, {
      window: win,
      document: win.document,
      Element: class {},
      MutationObserver: class { observe() {} },
      URL,
      console,
    });
  }

  const rootOf = (win: Record<string, unknown>) =>
    (win.document as { documentElement: { classList: { contains: (n: string) => boolean } } }).documentElement;
  const docOf = (win: Record<string, unknown>) =>
    win.document as { hidden: boolean; visibilityState: string };

  it('switching tabs flips document.hidden, dispatches tabhide/tabshow, pauses media, never evicts', () => {
    const { frames, shell } = makeShell();
    const homePlaying = media(false);
    const homePaused = media(true);
    const home = makeChild('http://localhost/home.html', [homePlaying, homePaused]);
    frames[0].contentWindow = home;
    frames[0].dispatchEvent(new FakeEvent('load'));
    runChild(home, shell);
    expect(docOf(home).hidden).toBe(false);
    expect(rootOf(home).classList.contains('mn-tab-hidden')).toBe(false);

    shell.open('./calendar.html');
    expect(docOf(home).hidden).toBe(true);
    expect(docOf(home).visibilityState).toBe('hidden');
    expect(rootOf(home).classList.contains('mn-tab-hidden')).toBe(true);
    expect(homePlaying.pauseCalls).toBe(1);
    expect(homePlaying.paused).toBe(true);
    expect(homePaused.pauseCalls).toBe(0);

    const calPlaying = media(false);
    const calendar = makeChild('http://localhost/calendar.html', [calPlaying]);
    frames[1].contentWindow = calendar;
    frames[1].dispatchEvent(new FakeEvent('load'));
    runChild(calendar, shell);
    expect(docOf(calendar).hidden).toBe(false);
    expect(rootOf(calendar).classList.contains('mn-tab-hidden')).toBe(false);
    expect(frames).toHaveLength(2); // both frames kept alive, none evicted

    shell.open('./home.html');
    expect(docOf(home).hidden).toBe(false);
    expect(rootOf(home).classList.contains('mn-tab-hidden')).toBe(false);
    expect(homePlaying.playCalls).toBe(0); // media is not auto-resumed
    expect(homePlaying.paused).toBe(true);
    expect(docOf(calendar).hidden).toBe(true);
    expect(rootOf(calendar).classList.contains('mn-tab-hidden')).toBe(true);
    expect(calPlaying.pauseCalls).toBe(1);
    expect(frames).toHaveLength(2);
  });

  it('a preloaded frame that starts hidden is paused from the start', () => {
    const win = makeChild('http://localhost/agent.html', []);
    Object.defineProperty(win.document as object, 'hidden', { configurable: true, get: () => true });
    runChild(win, { tabOfWindow: () => null, tabForUrl: () => null, open() {}, report() {} });
    expect(rootOf(win).classList.contains('mn-tab-hidden')).toBe(true);
  });

  it('the hidden class pauses CSS animations, and the agent indicator timer skips hidden ticks', () => {
    expect(runtimeCss).toMatch(/html\.mn-tab-hidden \*[\s\S]*?animation-play-state:\s*paused/);
    const agentHtml = read('www/agent.html');
    const at = agentHtml.indexOf('class IndicatorView');
    expect(at).toBeGreaterThan(-1);
    const block = agentHtml.slice(at, at + 3000);
    expect(block).toContain('setInterval(() => this.tick(), 500)');
    expect(block.indexOf('tick() {')).toBeLessThan(block.indexOf('if (document.hidden) return;'));
  });
});

describe('README describes the shell as it is', () => {
  const readme = read('README.md');
  it('no longer claims pages run outside frames', () => {
    expect(readme).not.toMatch(/Nothing is mounted inside an iframe/i);
    expect(readme).not.toMatch(/runs as its own top-level page/i);
    expect(readme).not.toMatch(/Navigation is therefore full-document/i);
    expect(readme).not.toMatch(/launcher redirect/i);
  });
  it('documents index.html -> host.js frames -> child.js/capalias', () => {
    expect(readme).toContain('shell/host.js');
    expect(readme).toContain('shell/child.js');
    expect(readme).toContain('shell/capalias.js');
    expect(readme).toMatch(/keeps every main app alive\s+in its own `<iframe>`/);
  });
});
