import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

// Batch E (tests/build/release). One version source of truth with a check +
// bump script, a CHANGELOG, CI gates that cannot go green without the
// artifact they claim to produce (iOS IPA on tags, unsigned device archive
// otherwise, calendar bundle freshness, coverage floor, cargo audit), a
// local crash-log export the user controls, and a deterministic sub-agent
// schema-size test. No account/signing/store decision is taken here: signed
// IPA still needs the user's Apple secrets, and the notebook bundle rebuild
// stays honestly deferred (its monorepo build files are missing).

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');
const CUSTOM_JAVA =
  'plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java';
const CUSTOM_SWIFT =
  'plugins/custom-native/ios/Sources/NativeKitCustomPlugin/NativeKitCustomPlugin.swift';

describe('versioning: app.config.json is the single source of truth', () => {
  const config = JSON.parse(read('app.config.json'));

  it('every shipped version field already agrees with the config', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.version).toBe(config.app.versionName);
    const gradle = read('android/app/build.gradle');
    expect(gradle).toContain(`versionName "${config.app.versionName}"`);
    expect(gradle).toMatch(new RegExp(`versionCode ${config.app.versionCode}\\b`));
    const pbxproj = read('ios/App/App.xcodeproj/project.pbxproj');
    for (const m of pbxproj.matchAll(/MARKETING_VERSION = ([^;]+);/g)) {
      expect(m[1].trim()).toBe(config.app.versionName);
    }
    for (const m of pbxproj.matchAll(/CURRENT_PROJECT_VERSION = ([^;]+);/g)) {
      expect(m[1].trim()).toBe(String(config.app.buildNumber));
    }
    // The build counter rule: one counter, never reused, shared by both
    // stores so a build number means the same build everywhere.
    expect(Number(config.app.buildNumber)).toBe(config.app.versionCode);
  });

  it('scripts/version.mjs check passes and bump is wired as an npm script', () => {
    expect(existsSync(path.join(root, 'scripts/version.mjs'))).toBe(true);
    const out = execFileSync('node', ['scripts/version.mjs', 'check'], {
      cwd: root,
      encoding: 'utf8',
    });
    expect(out).toContain(config.app.versionName);
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['version:check']).toContain('scripts/version.mjs');
    expect(pkg.scripts['version:bump']).toContain('scripts/version.mjs');
  });

  it('CI versionCode stamp derives from the config counter, not 100+run', () => {
    const android = read('.github/workflows/android.yml');
    expect(android).not.toContain('100 + RUN_NUMBER');
    expect(android).toContain('versionCode');
    expect(android).toMatch(/100000/);
    expect(android).toContain('app.config.json');
  });

  it('verify CI runs the version check', () => {
    expect(read('.github/workflows/verify.yml')).toContain('scripts/version.mjs check');
  });
});

describe('CHANGELOG and releasing docs exist and are honest', () => {
  it('CHANGELOG.md follows Keep a Changelog with the audit batches', () => {
    const changelog = read('CHANGELOG.md');
    expect(changelog).toContain('## [Unreleased]');
    for (const hash of ['fe7d1ea', 'c92405b', '2e04ba8', '15d493f', 'f5971c6', '73ddbab', '499eee4', 'f1e9c44']) {
      expect(changelog, hash).toContain(hash);
    }
    // Deferred items are named, not silently dropped.
    expect(changelog).toMatch(/notebook/i);
    expect(changelog).toMatch(/plaintext|SecureStore/i);
  });

  it('docs/RELEASING.md states the version, tag and signing rules', () => {
    const doc = read('docs/RELEASING.md');
    expect(doc).toContain('app.config.json');
    expect(doc).toContain('version:bump');
    expect(doc).toMatch(/versionCode/);
    expect(doc).toMatch(/CURRENT_PROJECT_VERSION|build number/i);
    expect(doc).toMatch(/IPA/);
  });
});

describe('iOS CI cannot go green without the artifact it claims', () => {
  const ios = read('.github/workflows/ios.yml');

  it('a v* tag without signing secrets fails instead of warning green', () => {
    expect(ios).toMatch(/refs\/tags\/v\*/);
    // The signing gate must hard-fail on tags when secrets are missing.
    const gate = ios.slice(ios.indexOf('Evaluate Apple signing availability'));
    expect(gate).toMatch(/GITHUB_REF.*refs\/tags\/v\*[\s\S]{0,400}::error::/);
  });

  it('an unsigned device archive is built and checked when no IPA is exported', () => {
    expect(ios).toContain('CODE_SIGNING_ALLOWED=NO');
    expect(ios).toMatch(/generic\/platform=iOS(?! Simulator)/);
    expect(ios).toContain('.xcarchive');
    expect(ios).toMatch(/test -d .*\.app|find .*\.app/);
  });

  it('the simulator build upload fails when the .app is missing', () => {
    const upload = ios.slice(ios.indexOf('Upload unsigned Simulator build'));
    expect(upload.slice(0, 600)).toContain('if-no-files-found: error');
  });
});

describe('CI freshness, coverage and supply-chain gates', () => {
  const verify = read('.github/workflows/verify.yml');

  it('verify workflow declares least-privilege permissions', () => {
    expect(verify).toMatch(/permissions:\s*\n\s*contents: read/);
  });

  it('calendar bundle freshness is gated (rebuild + diff)', () => {
    expect(verify).toContain('build:calendar');
    expect(verify).toContain('www/calendar-app');
    expect(verify).toContain('pnpm');
  });

  it('agent.html freshness stays gated', () => {
    expect(verify).toContain('tools/agent-html-src/build.py');
    expect(verify).toContain('www/agent.html');
  });

  it('coverage runs in CI with a floor set from the measured baseline', () => {
    expect(verify).toContain('--coverage');
    const vitest = read('vitest.config.ts');
    expect(vitest).toContain('thresholds');
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.devDependencies['@vitest/coverage-v8']).toBeTruthy();
    // Slow machines must not flake the suite on hook timeouts.
    expect(vitest).toContain('hookTimeout');
  });

  it('cargo audit gates Rust dependencies (F13)', () => {
    expect(verify).toContain('cargo audit');
  });

  it('app-browser CSP contract runs in CI (audit F7)', () => {
    expect(verify).toContain('test:browser:csp');
    // The harness itself must stay runnable: .md text loader, fresh Chrome
    // profile, hosts-mode manifest (all three had silently rotted).
    const harness = read('scripts/test-app-browser-csp.mjs');
    expect(harness).toContain("loader: { '.md': 'text' }");
    expect(harness).toContain('--user-data-dir=');
    expect(harness).toContain("networkMode:'hosts'");
  });

  it('release profile pins panic=unwind so the FFI catch_unwind boundary holds', () => {
    const cargo = read('plugins/native-agent/rust/native-agent-ffi/Cargo.toml');
    expect(cargo).toMatch(/\[profile\.release\][\s\S]*panic = "unwind"/);
  });
});

describe('crash-log export is local, user-controlled and redacted', () => {
  it('Android plugin reads only the internal crash log and re-redacts', () => {
    const java = read(CUSTOM_JAVA);
    expect(java).toContain('getCrashLog');
    expect(java).toContain('nk_crash.log');
    expect(java).toContain('getFilesDir()');
    expect(java).not.toMatch(/getCrashLog[\s\S]{0,2000}getExternalFilesDir/);
    expect(java).toContain('clearCrashLog');
  });

  it('iOS plugin exposes the same export contract', () => {
    const swift = read(CUSTOM_SWIFT);
    expect(swift).toContain('"getCrashLog"');
    expect(swift).toContain('"clearCrashLog"');
    expect(swift).toContain('nk_crash.log');
  });

  it('bridge and typings expose diagnostics without a network path', () => {
    const bridge = read('bridge/nativekit.ts');
    expect(bridge).toContain('diagnostics');
    expect(bridge).toContain('getCrashLog');
    expect(read('plugins/custom-native/index.d.ts')).toContain('getCrashLog');
    expect(read('types/nativekit.d.ts.template')).toContain('getCrashLog');
  });

  it('Settings offers plain-English copy/download/clear beside the event log', () => {
    const agent = read('www/agent.html');
    const general = agent.slice(
      agent.indexOf('const generalSection'),
      agent.indexOf('const sections = {'),
    );
    expect(general).toContain('Crash log');
    expect(general).toContain('Copy crash log');
    expect(general).toContain('Download crash log');
    expect(general).toContain('Clear crash log');
    expect(general).toMatch(/nothing is sent/i);
    // After the event-log row it belongs with. (Batch D's Advanced
    // accordion was reverted by user decision 2026-12-15; this field
    // lives in the restored pre-D General section.)
    const label = general.indexOf("field-label' }, 'Crash log'");
    expect(label).toBeGreaterThan(general.indexOf('Event log entries'));
    expect(label).toBeLessThan(general.indexOf('Keyboard shortcuts'));
  });

  it('corrupt_quarantined toast survived the Batch D revert', () => {
    expect(existsSync(path.join(root, 'tools/agent-html-src/73-state-notices.js'))).toBe(true);
    const agent = read('www/agent.html');
    expect(agent).toContain('@@BEGIN js:73-state-notices');
    expect(agent).toContain('StateNotices.install(app);');
    expect(agent).toContain('state.corrupt_quarantined');
  });
});

describe('sub-agent schema size test is deterministic', () => {
  it('measures with an uncalibrated meter, not global learned state', () => {
    const subagents = read('plugins/native-agent/rust/native-agent-ffi/src/subagents.rs');
    const test = subagents.slice(subagents.indexOf('fn subagent_tool_schemas_stay_compact'));
    expect(test.slice(0, 600)).toContain('uncalibrated');
    const tokens = read('plugins/native-agent/rust/native-agent-ffi/src/tokens.rs');
    expect(tokens).toContain('fn for_model_uncalibrated');
  });
});

describe('www/agent.html inline scripts parse (Batch D blank-page regression)', () => {
  // Batch D wrapped Settings in details.advanced and dropped a closing
  // paren: the whole agent page was a SyntaxError and rendered blank, and
  // no test noticed because they only string-matched the file. Parse every
  // inline JS script the way the browser would. Script tags sit on their
  // own lines in this file; non-JS payloads (text/plain CSS,
  // application/gzip-base64 libraries) are skipped by type.
  const extractInlineScripts = (html: string): string[] => {
    const scripts: string[] = [];
    let current: string[] | null = null;
    for (const line of html.split('\n')) {
      if (current === null) {
        const open = line.match(/^\s*<script(\s[^>]*)?>\s*$/);
        if (open) {
          const attrs = open[1] ?? '';
          const type = attrs.match(/type="([^"]+)"/)?.[1];
          if (!/\bsrc=/.test(attrs) && (!type || type === 'text/javascript')) current = [];
        }
      } else if (/^\s*<\/script>\s*$/.test(line)) {
        scripts.push(current.join('\n'));
        current = null;
      } else {
        current.push(line);
      }
    }
    return scripts;
  };

  it('every inline script in the shipped page is syntactically valid', () => {
    const scripts = extractInlineScripts(read('www/agent.html'));
    expect(scripts.length).toBeGreaterThanOrEqual(3);
    // The main script is the bulk of the page; guard against extracting air.
    expect(Math.max(...scripts.map((s) => s.length))).toBeGreaterThan(1_000_000);
    for (const [i, script] of scripts.entries()) {
      expect(() => new vm.Script(script, { filename: `agent.html:inline-${i}` }), `inline script ${i}`).not.toThrow();
    }
  });

  it('the extractor + parser would have caught the Batch D paren drop', () => {
    const broken = [
      '<script>',
      "return h('div', null, h('details', null, h('div', null,",
      "  h('dl', null, h('dd', null, keys('Esc'))))));",
      '</script>',
    ].join('\n');
    const [script] = extractInlineScripts(broken);
    expect(() => new vm.Script(script)).toThrow(SyntaxError);
  });
});

describe('notebook bundle deferral is documented with its blockers', () => {
  it('RELEASING/CHANGELOG name the missing monorepo build files', () => {
    const docs = read('CHANGELOG.md') + read('docs/RELEASING.md');
    expect(docs).toContain('apps/my-notebook/tsconfig.json');
    expect(docs).toContain('scripts/build.mjs');
  });
});
