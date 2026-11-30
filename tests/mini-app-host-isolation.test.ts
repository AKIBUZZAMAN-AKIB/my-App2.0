import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isHostPanelRequest } from '../bridge/mini-app-panel';

const read = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');
const JAVA = 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser/';
const broker = read(`${JAVA}IsolatedBrowserBrokerService.java`);
const activity = read(`${JAVA}IsolatedBrowserActivity.java`);
const plugin = read(`${JAVA}NativeKitIsolatedBrowserPlugin.java`);
const trusted = read(`${JAVA}MiniAppTrustedUiActivity.java`);
const registry = read(`${JAVA}TrustedUiRegistry.java`);
const slots = read(`${JAVA}MiniAppProcessSlots.java`);
const cleanup = read(`${JAVA}IsolatedStorageCleanupService.java`);
const manifest = read('plugins/isolated-browser/android/src/main/AndroidManifest.xml');

/** Mirrors MiniAppProcessSlots.slotFor (first 4 bytes of SHA-256, big-endian signed int, floorMod). */
function slotFor(appId: string, count = 4): number {
  const value = createHash('sha256').update(appId, 'utf8').digest().readInt32BE(0);
  return ((value % count) + count) % count;
}

function manifestComponent(name: string): string | undefined {
  const escaped = name.replace(/[.$]/g, (c) => `\\${c}`);
  return manifest.match(new RegExp(`<(?:activity|service)\\s+android:name="${escaped}"[\\s\\S]*?/>`))?.[0];
}

describe('host-only grants: panel requests', () => {
  const session = { renderer: 'isolated', app: { id: 'edu.fees' } };
  const event = { source: 'host', sessionId: 's1', appId: 'edu.fees', requestId: 'r1' };

  it('accepts a panel request the native host marked as its own', () => {
    expect(isHostPanelRequest(event, session)).toBe(true);
  });

  it('rejects panel requests that did not come from the host', () => {
    expect(isHostPanelRequest({ ...event, source: undefined }, session)).toBe(false);
    expect(isHostPanelRequest({ ...event, source: 'miniApp' }, session)).toBe(false);
    expect(isHostPanelRequest({ ...event, source: 'HOST' }, session)).toBe(false);
  });

  it('rejects a request stamped for another app, an unknown session or a non-isolated session', () => {
    expect(isHostPanelRequest({ ...event, appId: 'edu.fees.x' }, session)).toBe(false);
    expect(isHostPanelRequest(event, undefined)).toBe(false);
    expect(isHostPanelRequest(event, { renderer: 'iframe', app: { id: 'edu.fees' } })).toBe(false);
    expect(isHostPanelRequest({ ...event, requestId: '' }, session)).toBe(false);
    expect(isHostPanelRequest(null, session)).toBe(false);
  });

  it('gates the bridge listener on the host origin check', () => {
    const bridge = read('bridge/app-browser.ts');
    expect(bridge).toMatch(/addListener\('isolatedBrowserPanelRequest'[\s\S]{0,1200}?isHostPanelRequest\(event, session\)/);
  });
});

describe('host-only grants: Android broker rejects grants from a mini-app process', () => {
  it('has no slot-channel message that grants, revokes or answers a prompt', () => {
    expect(broker).toMatch(/static boolean isGrantMessage\(int what\)[\s\S]*?MSG_PERMISSION_RESULT[\s\S]*?MSG_PANEL_REQUEST/);
    expect(broker).toMatch(/case MSG_PERMISSION_RESULT:\s*case MSG_PANEL_REQUEST:[\s\S]*?rejectGrantAttempt\(record, message\.what\)/);
    expect(broker).not.toContain('static boolean requestPermission(');
    expect(broker).not.toContain('static boolean deliverPanelResponse(');
    expect(broker).not.toContain('onPanelRequest(');
  });

  it('reports a grant attempt as a policy violation that the slot cannot forge or suppress', () => {
    expect(broker).toContain('STATUS_POLICY_VIOLATION = "policyViolation"');
    expect(broker).toMatch(/private static void rejectGrantAttempt[\s\S]*?notifyStatus\(record, STATUS_POLICY_VIOLATION/);
    // A slot's own MSG_STATUS can never claim host-only states.
    expect(broker).toMatch(/case MSG_STATUS:[\s\S]*?STATUS_POLICY_VIOLATION\.equals\(state\) \|\| "processGone"\.equals\(state\)\) return true/);
  });

  it('kills the offending mini-app process and ends the session on a policy violation', () => {
    expect(plugin).toMatch(/STATUS_POLICY_VIOLATION\.equals\(state\)[\s\S]*?unregisterSession\(sessionId, false\)[\s\S]*?endTrustedUi\(sessionId[\s\S]*?MiniAppProcessSlots\.kill\(getContext\(\), slot\)[\s\S]*?"processGone"/);
  });

  it('lets the mini app only ask for the panel, with no payload', () => {
    expect(activity).toMatch(/private void requestTrustedPanel\(\)[\s\S]*?MSG_PANEL_OPEN[\s\S]*?output\.setData\(sessionBundle\(\)\)/);
    expect(activity).not.toContain('MiniAppControlPanel');
    expect(activity).not.toContain('AlertDialog');
    expect(activity).not.toContain('MSG_PANEL_REQUEST');
    expect(activity).not.toContain('MSG_PERMISSION_RESULT');
    expect(broker).toMatch(/case MSG_PANEL_OPEN:[\s\S]*?PANEL_OPEN_MIN_INTERVAL_MS[\s\S]*?onPanelOpen\(record\.sessionId, record\.appId\)/);
  });
});

describe('host-only grants: trusted consent UI runs in the host process', () => {
  it('declares the trusted UI without android:process and not exported', () => {
    const component = manifestComponent('dev.nativekit.isolatedbrowser.MiniAppTrustedUiActivity');
    expect(component).toBeDefined();
    expect(component).not.toContain('android:process');
    expect(component).toContain('android:exported="false"');
  });

  it('opens only for a live one-time host nonce and returns the tap in-process', () => {
    expect(trusted).toMatch(/TrustedUiRegistry\.claim\(getIntent\(\)\.getStringExtra\(EXTRA_NONCE\), this\)/);
    expect(trusted).toMatch(/if \(ticket == null\) \{ finish\(\); return; \}/);
    expect(trusted).toContain('TrustedUiRegistry.decide(nonce, action)');
    expect(registry).toContain('new SecureRandom()');
    expect(registry).toMatch(/static synchronized Ticket claim[\s\S]*?ticket\.activity != null\) return null/);
  });

  it('treats a prompt that closes without a tap as a refusal', () => {
    expect(trusted).toContain('consentDialog.setOnDismissListener(dialog -> decide(nonce, "block_once"))');
    expect(trusted).toMatch(/onDestroy[\s\S]*?TrustedUiRegistry\.decide\(ticket\.nonce, "block_once"\)/);
  });

  it('guards consent UI against overlays and tapjacking', () => {
    expect(trusted).toContain('setHideOverlayWindows(true)');
    expect(trusted).toContain('setFilterTouchesWhenObscured(true)');
    expect(manifest).toContain('android.permission.HIDE_OVERLAY_WINDOWS');
  });

  it('resolves the host bridge permission call only from the trusted UI decision', () => {
    expect(plugin).toMatch(/TrustedUiRegistry\.issueConsent\([\s\S]*?result\.put\("action", action\)[\s\S]*?call\.resolve\(result\)/);
    expect(plugin).toContain('launchTrustedUi(ticket.nonce)');
  });

  it('wires the host panel to the host bridge with the host-stamped origin', () => {
    expect(plugin).toMatch(/@Override public void request\(String sessionId, String appId[\s\S]*?event\.put\("source", "host"\)[\s\S]*?"isolatedBrowserPanelRequest"/);
    const ios = read('plugins/isolated-browser/ios/Sources/NativeKitIsolatedBrowserPlugin/NativeKitIsolatedBrowserPlugin.swift');
    expect(ios).toContain('"source": "host"');
  });
});

describe('per-app processes and channel binding', () => {
  it('declares one process per slot, each with its own activity and cleanup service', () => {
    const processes = new Set<string>();
    for (let slot = 0; slot < 4; slot += 1) {
      const shell = manifestComponent(`dev.nativekit.isolatedbrowser.IsolatedBrowserActivity$Slot${slot}`);
      const clean = manifestComponent(`dev.nativekit.isolatedbrowser.IsolatedStorageCleanupService$Slot${slot}`);
      expect(shell).toContain(`android:process=":nativekit_app${slot}"`);
      expect(shell).toContain('android:exported="false"');
      expect(clean).toContain(`android:process=":nativekit_app${slot}"`);
      processes.add(`:nativekit_app${slot}`);
      expect(activity).toContain(`class Slot${slot} extends IsolatedBrowserActivity { @Override int processSlot() { return ${slot}; } }`);
      expect(cleanup).toContain(`class Slot${slot} extends IsolatedStorageCleanupService { @Override int processSlot() { return ${slot}; } }`);
    }
    expect(processes.size).toBe(4);
    expect(slots).toContain('SLOT_COUNT = 4');
    // The base shell class is no longer declared, so nothing runs mini apps in a shared process.
    expect(manifestComponent('dev.nativekit.isolatedbrowser.IsolatedBrowserActivity')).toBeUndefined();
  });

  it('gives each slot process its own WebView data directory', () => {
    expect(activity).toContain('WebView.setDataDirectorySuffix(MiniAppProcessSlots.dataDirectorySuffix(slot))');
    expect(slots).toContain('DATA_DIRECTORY_PREFIX = "nativekit-app-slot-"');
    expect(activity).not.toContain('setDataDirectorySuffix("nativekit-isolated-v1")');
  });

  it('maps an app id to a stable slot', () => {
    expect(slots).toMatch(/MessageDigest\.getInstance\("SHA-256"\)[\s\S]*?Math\.floorMod\(value, SLOT_COUNT\)/);
    for (const id of ['edu.fees', 'edu.fees.x', 'com.example.app']) {
      expect(slotFor(id)).toBe(slotFor(id));
      expect(slotFor(id)).toBeGreaterThanOrEqual(0);
      expect(slotFor(id)).toBeLessThan(4);
    }
    const spread = new Set(Array.from({ length: 64 }, (_, i) => slotFor(`app.${i}`)));
    expect(spread.size).toBe(4);
  });

  it('never lets two app ids share a live process', () => {
    expect(slots).toMatch(/static boolean prepare\(Context context, int slot, String appId\)[\s\S]*?if \(appId\.equals\(owners\[slot\]\)\) return true;[\s\S]*?android\.os\.Process\.killProcess\(pid\)[\s\S]*?if \(SystemClock\.uptimeMillis\(\) > deadline\) return false;[\s\S]*?owners\[slot\] = appId;/);
    expect(plugin).toMatch(/int slot = MiniAppProcessSlots\.slotFor\(appId\);\s*if \(!MiniAppProcessSlots\.prepare\(getContext\(\), slot, appId\)\) throw/);
    expect(plugin).toContain('MiniAppProcessSlots.forget(IsolatedBrowserBrokerService.slotOf(sessionId), appId)');
  });

  it('binds each session channel to its app id in the host, not by the mini app', () => {
    expect(broker).toMatch(/static Messenger registerSession\(String sessionId, String appId, String token, String rendererToken, int slot\)/);
    expect(broker).toContain('this.channel = new Messenger(new Handler(Looper.getMainLooper(), message -> handleSessionMessage(this, message)));');
    expect(broker).toMatch(/private static boolean handleSessionMessage\(SessionRecord record, Message message\)/);
    // The service binder itself accepts no messages.
    expect(broker).toContain('private final IBinder liveness = new Binder();');
    expect(broker).toContain('@Override public IBinder onBind(Intent intent) { return liveness; }');
    expect(broker).not.toContain('sessions.get(data.getString("sessionId"');
    expect(plugin).toMatch(/registerSession\(sessionId, appId, token, rendererToken, slot\)[\s\S]*?new Intent\(getContext\(\), MiniAppProcessSlots\.activityClass\(slot\)\)[\s\S]*?putExtra\(IsolatedBrowserActivity\.EXTRA_CHANNEL, channel\)/);
    expect(activity).toContain('broker = channel;');
    expect(activity).toMatch(/intent\.getIntExtra\(EXTRA_SLOT, -1\) != processSlot\(\) \|\| MiniAppProcessSlots\.slotFor\(appId\) != processSlot\(\)/);
  });

  it('deletes app data in the app\'s own slot process and in the pre-slot directory', () => {
    expect(plugin).toMatch(/runCleanup\(MiniAppProcessSlots\.cleanupServiceClass\(slot\), appId[\s\S]*?runCleanup\(IsolatedStorageCleanupService\.class, appId/);
    expect(cleanup).toContain('MiniAppProcessSlots.slotFor(appId) != slot');
  });
});
