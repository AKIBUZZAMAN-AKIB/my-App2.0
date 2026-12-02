import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// The status bar inset is applied exactly once (by the native layer), and every
// panel stays above the bottom bar. These checks pin both contracts.
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
const themeBoot = read('www/shell/theme-boot.js');
const runtimeCss = read('www/shell/runtime.css');
const navJs = read('www/shell/nav.js');
const mainActivity = read('android/app/src/main/java/com/myapp/suite/MainActivity.java');

// env(safe-area-inset-top) that is NOT the fallback of the published variable.
const RAW_TOP_ENV = /(?<!var\(--safe-area-inset-top,\s*)(?<!var\(--mn-safe-top,\s*)env\(safe-area-inset-top/g;

describe('top safe area — one source of truth', () => {
  const pages = readdirSync(path.join(process.cwd(), 'www')).filter((f) => f.endsWith('.html'));

  it.each(pages)('%s never reads the raw env() top inset', (page) => {
    const html = read(`www/${page}`);
    expect(html.match(RAW_TOP_ENV) ?? []).toEqual([]);
  });

  it('the calendar source and its first-paint template do not read it either', () => {
    expect(read('apps/my-calendar/native/template.html').match(RAW_TOP_ENV) ?? []).toEqual([]);
    expect(read('apps/my-calendar/src/features/calendar/header/calendar-header.tsx').match(RAW_TOP_ENV) ?? []).toEqual([]);
  });

  it('native clears the inset the WebView would see a second time, cutout included', () => {
    expect(mainActivity).toContain('boolean clearTop = !edgeToEdgePage && lastInsetTop > 0;');
    expect(mainActivity).toContain('out.setDisplayCutout(null)');
    expect(mainActivity).toContain('int top = edgeToEdgePage ? Math.round(lastInsetTop / density) : 0;');
  });

  const run = (opts: { native: boolean; edge: boolean; embedded: boolean; stored?: string }) => {
    const props: Record<string, string> = {};
    const root = {
      dataset: {} as Record<string, string>,
      style: { setProperty: (k: string, v: string) => { props[k] = v; }, getPropertyValue: (k: string) => props[k] ?? '' },
    };
    const win: Record<string, unknown> = {
      localStorage: { getItem: (k: string) => (k === 'mn:inset-top' ? opts.stored ?? null : null) },
    };
    win.parent = opts.embedded ? {} : win;
    if (opts.native) win.NativeKitImmersive = { setEdgeToEdge: () => {} };
    const doc = {
      documentElement: root,
      querySelector: () => (opts.edge ? { getAttribute: () => 'on' } : null),
    };
    vm.runInNewContext(themeBoot, { window: win, document: doc });
    return { props, root };
  };

  it('a normal page in the native shell starts with a 0 top inset (no env() fallback in the first frame)', () => {
    expect(run({ native: true, edge: false, embedded: false }).props['--safe-area-inset-top']).toBe('0px');
  });

  it('an embedded page adds nothing: the host page owns the inset', () => {
    const { props, root } = run({ native: false, edge: false, embedded: true });
    expect(props['--safe-area-inset-top']).toBe('0px');
    expect(root.dataset.mnEmbedded).toBe('true');
  });

  it('an edge-to-edge page restores the last real inset, and a plain browser is left to env()', () => {
    expect(run({ native: true, edge: true, embedded: false, stored: '28px' }).props['--safe-area-inset-top']).toBe('28px');
    expect(run({ native: false, edge: false, embedded: false }).props['--safe-area-inset-top']).toBeUndefined();
  });

  it('nav.js remembers the real top inset only for edge pages', () => {
    expect(navJs).toContain("root.dataset.mnEdge === 'true'");
    expect(navJs).toContain("localStorage.setItem('mn:inset-top', top)");
  });
});

describe('bottom reservation — one variable, panels stay above the bar', () => {
  it('defines --nav-height as the bar plus the system inset', () => {
    expect(runtimeCss).toMatch(/--nav-height: var\(--mn-reserve, var\(--mn-bar-space\)\);/);
    expect(runtimeCss).toContain('--app-visible-height');
    // never derived from the keyboard
    expect(runtimeCss).not.toMatch(/--nav-height:[^;]*keyboard/);
  });

  it('measures fixed panels against the bar and moves them with top/bottom, not transforms', () => {
    expect(navJs).toContain('function guardPanels()');
    expect(navJs).toContain("'[data-radix-popper-content-wrapper]");
    expect(navJs).toContain("el.style.setProperty('bottom'");
    expect(navJs).toContain("el.style.setProperty('top'");
    expect(navJs).toContain("panel.style.setProperty('max-height'");
    const guard = navJs.slice(navJs.indexOf('function guardPanels()'), navJs.indexOf('function schedulePanels'));
    expect(guard).not.toMatch(/style\.(transform|translate)|setProperty\('(transform|translate)'/);
  });

  it('puts a panel back as the page placed it and ignores its own style writes', () => {
    expect(navJs).toContain('function restorePanel(el)');
    expect(navJs).toContain('panelObserver.takeRecords()');
    expect(navJs).toContain('watchPanels();');
  });

  it('leaves whole-screen layers, running animations and the lifted FABs alone', () => {
    expect(navJs).toContain('r.height < vh * 0.95');
    expect(navJs).toContain("a.playState === 'running'");
    expect(navJs).toContain("el.hasAttribute('data-mn-lift') || el.hasAttribute('data-mn-frame')");
  });
});
