import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// The shared bottom bar (www/shell/nav.*) is injected into every main page at
// build time. These checks pin the contract the apps rely on: the bar is in the
// first frame, never blinks on an app switch, keeps every app above it, and is
// a frosted surface with no hard top line.
const read = (file: string) => readFileSync(path.join(process.cwd(), file), 'utf8');
const navJs = read('www/shell/nav.js');
const navCss = read('www/shell/nav.css');
const runtimeCss = read('www/shell/runtime.css');
const themeBoot = read('www/shell/theme-boot.js');
const prepareWeb = read('scripts/prepare-web.mjs');

describe('bottom bar — always there', () => {
  it('is injected as a blocking script, so it mounts before the first frame', () => {
    expect(prepareWeb).toContain(`'<script src="./shell/nav.js" data-myapp-nav></script>'`);
    expect(prepareWeb).not.toContain('<script defer src="./shell/nav.js"');
  });

  it('mounts as soon as <body> exists instead of waiting for DOMContentLoaded', () => {
    expect(navJs).toMatch(/watcher\.observe\(document\.documentElement, \{ childList: true \}\)/);
    expect(navJs).toContain('if (mounted || !document.body) return;');
  });

  it('never hides or moves: not for the keyboard, not while switching apps', () => {
    expect(navCss).not.toMatch(/mnLeaving|data-mn-leaving/);
    expect(navCss).not.toContain('data-hidden');
    expect(navJs).not.toMatch(/conceal\(|setHidden\(true\)/);
    // coming back from another app repairs stale state
    expect(navJs).toContain("document.addEventListener('visibilitychange'");
    expect(navJs).toContain("window.addEventListener('focus', repair)");
  });

  it('is not lifted by the keyboard: no keyboard-only layout overrides remain', () => {
    expect(runtimeCss).not.toMatch(/html\.nk-keyboard[^{]*\{[^}]*(padding-bottom|translate|height)/);
    expect(runtimeCss).not.toMatch(/--mn-safe-bottom: 0px/);
  });
});

describe('bottom bar — sliding pill', () => {
  it('slides one pill between tabs with a spring and carries the slide across pages', () => {
    expect(navJs).toContain("class=\"mn-pill\"");
    expect(navCss).toMatch(/\.mn-pill \{[^}]*transform: translateX\(calc\(var\(--mn-i, 0\) \* 100%\)\)/);
    expect(navCss).toMatch(/transition: transform var\(--mn-spring-ms\) var\(--mn-spring\)/);
    expect(navJs).toContain("const SLIDE_KEY = 'mn:slide';");
    expect(navJs).toContain('delay: -elapsed');
  });

  it('respects reduced motion', () => {
    expect(navCss).toMatch(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.mn-pill/);
    expect(navJs).toContain('prefers-reduced-motion: reduce');
  });

  it('uses the same spring curve in the stylesheet and the script', () => {
    const fromCss = /--mn-spring: (linear\([^)]*\));/.exec(navCss)?.[1];
    const fromJs = /const SPRING = '(linear\([^)]*\))';/.exec(navJs)?.[1];
    expect(fromCss).toBeTruthy();
    expect(fromCss).toBe(fromJs);
  });
});

describe('bottom bar — frosted glass', () => {
  it('blurs what is behind it and has no hard top border', () => {
    expect(navCss).toContain('backdrop-filter: blur(22px) saturate(180%)');
    expect(navCss).toContain('-webkit-backdrop-filter: blur(22px) saturate(180%)');
    expect(navCss).not.toMatch(/border-top:\s*1px/);
    expect(navCss).toMatch(/\.mn-nav \{[^}]*border: 0;/);
  });

  it('falls back to a solid, readable bar where the WebView cannot blur', () => {
    expect(navCss).toContain('@supports (not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))))');
    expect(navCss).toMatch(/\.mn-nav \{[^}]*background: var\(--mn-page-color\);/);
  });

  it('has light and dark tones', () => {
    expect(navCss).toContain('html[data-mn-tone="dark"]');
    expect(navCss).toContain('html[data-mn-tone="light"]');
    expect(navCss).toContain('@media (prefers-color-scheme: dark)');
  });
});

describe('bottom bar — apps stay above it', () => {
  it('pads screen-tall frames and lifts floating buttons by the bar height', () => {
    expect(runtimeCss).toMatch(/\[data-mn-frame\] \{[^}]*padding-bottom: calc\(var\(--mn-frame-pad, 0px\) \+ var\(--mn-frame-extra, var\(--mn-reserve/);
    expect(runtimeCss).toMatch(/\[data-mn-lift\] \{[^}]*translate: 0 calc\(-1 \* var\(--mn-reserve/);
  });

  it('never pads the same frame twice and lets a page opt out', () => {
    expect(navJs).toContain("if (el.hasAttribute('data-mn-frame')) return false;");
    expect(navJs).toContain('meta[name="mn-bottom-clearance"]');
  });

  it('remembers the bottom inset so the first frame already clears the phone buttons', () => {
    expect(navJs).toContain("localStorage.setItem('mn:inset-bottom', bottom)");
    expect(themeBoot).toContain("localStorage.getItem('mn:inset-bottom')");
  });
});

describe('keyboard covers the page instead of resizing it', () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const activity = read('android/app/src/main/java/com/myapp/suite/MainActivity.java');
  const configure = read('scripts/configure-native.mjs');
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  const runtimeJs = read('www/shell/runtime.js');

  it('never shrinks the WebView and keeps the bottom inset constant', () => {
    expect(activity).not.toContain('available < full');
    expect(activity).toContain('SOFT_INPUT_ADJUST_NOTHING');
    expect(activity).toMatch(/int bottom = Math\.round\(lastInsetBottom \/ density\);/);
    expect(manifest).toContain('windowSoftInputMode="adjustNothing"');
    expect(configure).toContain('windowSoftInputMode="adjustNothing"');
    expect(configure).toContain('SOFT_INPUT_ADJUST_NOTHING');
  });

  it('re-measures when the app comes back to the front', () => {
    expect(activity).toMatch(/onResume\(\)[\s\S]*appliedImeHeight = -1;[\s\S]*requestApplyInsets/);
  });

  it('scrolls the focused field above the keyboard and restores what it lifted', () => {
    expect(runtimeJs).toContain('function revealField');
    expect(runtimeJs).toContain('function restoreLifted');
    expect(runtimeJs).toContain('--keyboard-height');
  });
});
