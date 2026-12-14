import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { webPushFeature } from '../bridge/web-api/push-sync';

// Batch C3 (security F-series + governance G-series leftovers).
// Behavioural where a harness can reach the code, static contract where the
// code is native (Java/Swift cannot run on this Linux VM — device verification
// is still owed for every native change asserted here).

const root = path.resolve(__dirname, '..');
const read = (p: string) => readFileSync(path.join(root, p), 'utf8');

const CUSTOM_JAVA = 'plugins/custom-native/android/src/main/java/dev/nativekit/custom/NativeKitCustomPlugin.java';
const CUSTOM_SWIFT = 'plugins/custom-native/ios/Sources/NativeKitCustomPlugin/NativeKitCustomPlugin.swift';

describe('F4b startSSE native https defence-in-depth', () => {
  it('Android rejects cleartext except a local endpoint', () => {
    const java = read(CUSTOM_JAVA);
    expect(java).toContain('isLocalStreamHost');
    expect(java).not.toContain('"https".equals(parsed.getScheme()) || "http".equals(parsed.getScheme())');
    // Link-local / cloud-metadata must not count as "local".
    expect(java).toContain('169');
  });
  it('iOS rejects cleartext except a local endpoint', () => {
    const swift = read(CUSTOM_SWIFT);
    expect(swift).toContain('isLocalStreamHost');
    expect(swift).not.toContain('["http", "https"].contains(url.scheme');
  });
});

describe('F7 leftover: dead confirmBiometric interface removed', () => {
  it('MainActivity exposes no global-callback biometric confirm', () => {
    const main = read('android/app/src/main/java/com/myapp/suite/MainActivity.java');
    expect(main).not.toContain('void confirmBiometric');
    expect(main).not.toContain('__nativeConfirm');
  });
  it('BiometricGate has no caller-controlled confirm left', () => {
    const gate = read('android/app/src/main/java/com/myapp/suite/BiometricGate.java');
    expect(gate).not.toContain('static void confirm');
  });
});

describe('F8 permission hygiene (safe part)', () => {
  const manifest = read('android/app/src/main/AndroidManifest.xml');
  it('no USE_EXACT_ALARM (SCHEDULE_EXACT_ALARM + setAlarmClock cover alarms)', () => {
    expect(manifest).not.toContain('android.permission.USE_EXACT_ALARM');
    expect(manifest).toContain('SCHEDULE_EXACT_ALARM');
  });
  it('FOREGROUND_SERVICE declared once', () => {
    const hits = manifest.match(/android\.permission\.FOREGROUND_SERVICE"/g) || [];
    expect(hits.length).toBe(1);
  });
});

describe('F10 push token in secure storage', () => {
  function harness() {
    const prefs = new Map<string, string>();
    const secure = new Map<string, string>();
    let regCb: any;
    const nativeKit: any = {
      preferences: {
        get: async (k: string) => prefs.get(k) ?? null,
        set: async (k: string, v: string) => { prefs.set(k, v); },
        remove: async (k: string) => { prefs.delete(k); },
      },
      secureStorage: {
        get: async (k: string) => secure.get(k) ?? null,
        set: async (k: string, v: string) => { secure.set(k, v); },
        remove: async (k: string) => { secure.delete(k); },
      },
      push: {
        onRegistration: async (cb: any) => { regCb = cb; return { remove: async () => {} }; },
        onRegistrationError: async () => ({ remove: async () => {} }),
        register: async () => { regCb({ value: 'fcm-token-123' }); },
      },
    };
    const ctx: any = { app: { id: 'demo' }, session: { renderer: 'isolated', app: { id: 'demo' } } };
    return { prefs, secure, nativeKit, ctx };
  }

  it('subscribe stores the token in secure storage, not plaintext preferences', async () => {
    const { prefs, secure, nativeKit, ctx } = harness();
    const methods = webPushFeature.methods!(nativeKit);
    const sub = await methods['webPush.subscribe'].run(ctx, []);
    expect(sub.token).toBe('fcm-token-123');
    expect([...secure.values()]).toContain('fcm-token-123');
    expect([...prefs.values()].join(' ')).not.toContain('fcm-token-123');
    const again = await methods['webPush.getSubscription'].run(ctx, []);
    expect(again.token).toBe('fcm-token-123');
  });

  it('a legacy plaintext token is migrated and the plaintext copy removed', async () => {
    const { prefs, secure, nativeKit, ctx } = harness();
    prefs.set('nativekit.webApi.push.apps', JSON.stringify(['demo']));
    prefs.set('nativekit.webApi.push.token', 'legacy-token');
    const methods = webPushFeature.methods!(nativeKit);
    const sub = await methods['webPush.getSubscription'].run(ctx, []);
    expect(sub.token).toBe('legacy-token');
    expect([...secure.values()]).toContain('legacy-token');
    expect(prefs.has('nativekit.webApi.push.token')).toBe(false);
  });

  it('a failing secure store during migration still returns the legacy token', async () => {
    const { prefs, nativeKit, ctx } = harness();
    prefs.set('nativekit.webApi.push.apps', JSON.stringify(['demo']));
    prefs.set('nativekit.webApi.push.token', 'legacy-token');
    nativeKit.secureStorage.set = async () => { throw new Error('keystore unavailable'); };
    const methods = webPushFeature.methods!(nativeKit);
    const sub = await methods['webPush.getSubscription'].run(ctx, []);
    expect(sub.token).toBe('legacy-token');
    // Migration did not happen, so the only copy must not be deleted.
    expect(prefs.get('nativekit.webApi.push.token')).toBe('legacy-token');
  });
});

describe('F11 crash log stays internal, capped and redacted', () => {
  const main = read('android/app/src/main/java/com/myapp/suite/MainActivity.java');
  it('writes under internal files dir, not external storage', () => {
    const crash = main.slice(main.indexOf('private void installCrashLogger'), main.indexOf('private void applyBlendWindow'));
    expect(crash).not.toContain('getExternalFilesDir');
    expect(crash).toContain('getFilesDir()');
  });
  it('caps/rotates the log and redacts urls/paths from messages', () => {
    expect(main).toContain('CRASH_LOG_MAX_BYTES');
    expect(main).toContain('redactCrashText');
  });
});

describe('F12 iOS widget app-group allowlist', () => {
  it('JS-supplied suite must be the app group of this bundle', () => {
    const swift = read('plugins/widget/ios/Sources/NativeKitWidgetPlugin/NativeKitWidgetPlugin.swift');
    expect(swift).toContain('group." + identifier');
    expect(swift).not.toContain('UserDefaults(suiteName: suite)');
  });
  it('entitlements carry the real group, not the placeholder', () => {
    const ent = read('plugins/widget/ios/WidgetExtension/NativeKitWidget.entitlements');
    expect(ent).not.toContain('YOUR_BUNDLE_IDENTIFIER');
    expect(ent).toContain('group.com.myapp.suite');
  });
});

describe('F14 share-target queue is bounded', () => {
  it('receive() refuses new shares while too many are still untaken', () => {
    const java = read('plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/WebShareTarget.java');
    expect(java).toContain('MAX_PENDING_SHARES');
  });
});

describe('F15 SecureStore key-invalidation recovery', () => {
  it('Android store resets a permanently invalidated key instead of throwing forever', () => {
    const java = read('plugins/custom-native/android/src/main/java/dev/nativekit/custom/SecureStore.java');
    expect(java).toContain('KeyPermanentlyInvalidatedException');
    expect(java).toContain('resetAfterInvalidation');
  });
});

describe('F16 openUrl scheme parity', () => {
  it('iOS allows the same https/tel/mailto/sms set as Android', () => {
    const swift = read(CUSTOM_SWIFT);
    expect(swift).toContain('"tel"');
    expect(swift).toContain('"mailto"');
    expect(swift).toContain('"sms"');
  });
});

describe('G4 canMessage precedence is explained in the team UI', () => {
  it('source and shipped page say the picked list overrides topology/allow edges', () => {
    for (const p of ['tools/agent-html-src/15-agent-team.js', 'www/agent.html']) {
      const src = read(p);
      expect(src, p).toContain('team-can-precedence');
      expect(src, p).toContain('overrides the topology');
    }
  });
});

describe('G6 saved percentage is labelled an estimate', () => {
  it('source and shipped page say transcript-only estimate', () => {
    for (const p of ['tools/agent-html-src/59-context-policy.js', 'www/agent.html']) {
      const src = read(p);
      expect(src, p).toContain('transcriptSavedPct');
      expect(src, p).toContain('transcript only');
    }
  });
});

describe('C3 fixes survive native regeneration (generator template + config)', () => {
  const generator = read('scripts/configure-native.mjs');
  it('F7: template has no dead confirmBiometric interface to regenerate', () => {
    expect(generator).not.toContain('confirmBiometric');
    expect(generator).not.toContain('BiometricGate.confirm');
    expect(generator).not.toContain('__nativeConfirm');
  });
  it('F11: template crash logger is internal, capped and redacted like the shipped file', () => {
    expect(generator).not.toContain('getExternalFilesDir');
    expect(generator).toContain('CRASH_LOG_MAX_BYTES');
    expect(generator).toContain('redactCrashText');
    expect(generator).toContain('getFilesDir()');
  });
  it('F8: config asks for schedule-only exact alarms, so USE_EXACT_ALARM cannot return', () => {
    const config = JSON.parse(read('app.config.json'));
    expect(config.android.exactAlarmPermissionMode).toBe('schedule');
  });
  it('F8: floating-widget permissions do not re-declare FOREGROUND_SERVICE', () => {
    const block = generator.slice(
      generator.indexOf('const floatingPermissions'),
      generator.indexOf('const cameraFeature'),
    );
    expect(block).not.toContain('FOREGROUND_SERVICE"');
    expect(block).toContain('FOREGROUND_SERVICE_SPECIAL_USE');
    // The base permission still comes from the deduplicated permission set
    // whenever the floating service can run.
    expect(generator).toContain('wc.floating.enabled');
  });
});
