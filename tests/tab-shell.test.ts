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
  it('the WebView text zoom is pinned to 100', () => {
    expect(java).toContain('setTextZoom(100)');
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
