/**
 * Native policy enforcement point (PEP) tables for mini apps.
 *
 * The allow / ask / block decision for a mini-app broker call is made by the native
 * isolated-browser plugin (Android: MiniAppPolicyStore + NativeKitIsolatedBrowserPlugin,
 * iOS: MiniAppPolicyStore.swift + NativeKitIsolatedBrowserPlugin.swift), from a policy
 * store that host JavaScript cannot write. The native side therefore needs its own copy
 * of "which broker method belongs to which capability": if host JS supplied that
 * mapping, a compromised host WebView could relabel camera.getPhoto as appInfo.
 *
 * This file is the single source for that mapping. The native tables
 * (MiniAppMethodCapabilities.java / MiniAppMethodCapabilities.swift) are rendered from
 * it, and tests/mini-app-native-policy.test.ts fails CI when they drift, when a broker
 * method has no entry, or when an entry disagrees with the JS method table.
 *
 * Regenerate after changing a broker method:
 *   node --experimental-strip-types scripts/gen-mini-app-policy-tables.mts
 */

export const MINI_APP_POLICY_CAPABILITIES: readonly string[] = Object.freeze([
  'permissions', 'http', 'camera', 'location', 'backgroundLocation', 'haptics', 'notifications', 'alarms',
  'background', 'preferences', 'secureStorage', 'sqlite', 'filesystem', 'fileTransfer', 'browser', 'sharing',
  'networkStatus', 'appInfo', 'pushNotifications', 'miniUI', 'floatingUI', 'homeWidget',
]);

/** Broker method -> capability. Every method the in-app NativeKit object exposes is listed. */
export const MINI_APP_METHOD_CAPABILITIES: Readonly<Record<string, string>> = Object.freeze({
  'permissions.check': 'permissions',
  'permissions.requestCamera': 'permissions',
  'permissions.requestLocation': 'permissions',
  'permissions.requestNotifications': 'permissions',
  'permissions.openAppSettings': 'permissions',
  'http.request': 'http',
  'http.get': 'http',
  'http.post': 'http',
  'camera.getPhoto': 'camera',
  'camera.pickImages': 'camera',
  'location.current': 'location',
  'backgroundLocation.start': 'backgroundLocation',
  'backgroundLocation.stop': 'backgroundLocation',
  'backgroundLocation.status': 'backgroundLocation',
  'haptics.impact': 'haptics',
  'haptics.notification': 'haptics',
  'haptics.vibrate': 'haptics',
  'notifications.check': 'notifications',
  'notifications.request': 'notifications',
  'notifications.schedule': 'notifications',
  'notifications.cancel': 'notifications',
  'alarms.capabilities': 'alarms',
  'alarms.requestExactAccess': 'alarms',
  'alarms.requestFullScreenAccess': 'alarms',
  'alarms.schedule': 'alarms',
  'alarms.cancel': 'alarms',
  'alarms.list': 'alarms',
  'alarms.stop': 'alarms',
  'background.dispatch': 'background',
  'background.runSyncNow': 'background',
  'background.checkPermissions': 'background',
  'background.requestPermissions': 'background',
  'preferences.set': 'preferences',
  'preferences.get': 'preferences',
  'preferences.remove': 'preferences',
  'preferences.setJSON': 'preferences',
  'preferences.getJSON': 'preferences',
  'secureStorage.set': 'secureStorage',
  'secureStorage.get': 'secureStorage',
  'secureStorage.remove': 'secureStorage',
  'sqlite.open': 'sqlite',
  'sqlite.execute': 'sqlite',
  'sqlite.run': 'sqlite',
  'sqlite.query': 'sqlite',
  'sqlite.close': 'sqlite',
  'sqlite.delete': 'sqlite',
  'filesystem.readFile': 'filesystem',
  'filesystem.writeFile': 'filesystem',
  'filesystem.appendFile': 'filesystem',
  'filesystem.deleteFile': 'filesystem',
  'filesystem.mkdir': 'filesystem',
  'filesystem.rmdir': 'filesystem',
  'filesystem.readdir': 'filesystem',
  'filesystem.stat': 'filesystem',
  'transfer.download': 'fileTransfer',
  'transfer.upload': 'fileTransfer',
  'browser.open': 'browser',
  'share.canShare': 'sharing',
  'share.show': 'sharing',
  'network.status': 'networkStatus',
  'app.info': 'appInfo',
  'app.state': 'appInfo',
  'miniUI.publish': 'miniUI',
  'miniUI.list': 'miniUI',
  'miniUI.get': 'miniUI',
  'miniUI.remove': 'miniUI',
  'floatingUI.publish': 'floatingUI',
  'floatingUI.list': 'floatingUI',
  'floatingUI.get': 'floatingUI',
  'floatingUI.remove': 'floatingUI',
  'floatingUI.checkPermission': 'floatingUI',
  'floatingUI.requestPermission': 'floatingUI',
  'floatingUI.show': 'floatingUI',
  'floatingUI.hide': 'floatingUI',
  'homeWidget.publish': 'homeWidget',
  'homeWidget.list': 'homeWidget',
  'homeWidget.get': 'homeWidget',
  'homeWidget.remove': 'homeWidget',
  'homeWidget.activate': 'homeWidget',
  'homeWidget.requestPin': 'homeWidget',
});

/** `@subscribe` event name -> capability. */
export const MINI_APP_SUBSCRIPTION_CAPABILITIES: Readonly<Record<string, string>> = Object.freeze({
  'location.watch': 'location',
  'http.stream': 'http',
  'network.change': 'networkStatus',
  'app.stateChange': 'appInfo',
  'backgroundLocation.location': 'backgroundLocation',
  'alarms.fired': 'alarms',
  'notifications.received': 'notifications',
  'notifications.action': 'notifications',
  'push.received': 'pushNotifications',
  'push.action': 'pushNotifications',
});

/** The policy key a subscription is decided under (matches the audited method name). */
export function miniAppSubscriptionPolicyMethod(eventName: string): string {
  return eventName === 'location.watch' || eventName === 'http.stream' ? eventName : `events.${eventName}`;
}

const HEADER = 'GENERATED from bridge/mini-app-native-policy.ts by scripts/gen-mini-app-policy-tables.mts. Do not edit by hand.';

function sortedEntries(table: Readonly<Record<string, string>>): Array<[string, string]> {
  return Object.entries(table).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function renderJavaMiniAppPolicyTables(): string {
  const lines: string[] = [];
  lines.push('package dev.nativekit.isolatedbrowser;', '', 'import java.util.Collections;', 'import java.util.HashMap;', 'import java.util.Map;', '');
  lines.push(`/** ${HEADER} */`);
  lines.push('final class MiniAppMethodCapabilities {');
  lines.push('    static final String[] CAPABILITIES = new String[] {');
  for (const capability of MINI_APP_POLICY_CAPABILITIES) lines.push(`        "${capability}",`);
  lines.push('    };', '');
  lines.push('    static final Map<String, String> METHODS;');
  lines.push('    static final Map<String, String> SUBSCRIPTIONS;', '');
  lines.push('    static {');
  lines.push('        Map<String, String> methods = new HashMap<>();');
  for (const [method, capability] of sortedEntries(MINI_APP_METHOD_CAPABILITIES)) lines.push(`        methods.put("${method}", "${capability}");`);
  lines.push('        METHODS = Collections.unmodifiableMap(methods);');
  lines.push('        Map<String, String> subscriptions = new HashMap<>();');
  for (const [event, capability] of sortedEntries(MINI_APP_SUBSCRIPTION_CAPABILITIES)) lines.push(`        subscriptions.put("${event}", "${capability}");`);
  lines.push('        SUBSCRIPTIONS = Collections.unmodifiableMap(subscriptions);');
  lines.push('    }', '');
  lines.push('    private MiniAppMethodCapabilities() {}', '}', '');
  return lines.join('\n');
}

export function renderSwiftMiniAppPolicyTables(): string {
  const lines: string[] = [];
  lines.push('import Foundation', '');
  lines.push(`/// ${HEADER}`);
  lines.push('enum MiniAppMethodCapabilities {');
  lines.push('    static let capabilities: [String] = [');
  for (const capability of MINI_APP_POLICY_CAPABILITIES) lines.push(`        "${capability}",`);
  lines.push('    ]', '');
  lines.push('    static let methods: [String: String] = [');
  for (const [method, capability] of sortedEntries(MINI_APP_METHOD_CAPABILITIES)) lines.push(`        "${method}": "${capability}",`);
  lines.push('    ]', '');
  lines.push('    static let subscriptions: [String: String] = [');
  for (const [event, capability] of sortedEntries(MINI_APP_SUBSCRIPTION_CAPABILITIES)) lines.push(`        "${event}": "${capability}",`);
  lines.push('    ]', '}', '');
  return lines.join('\n');
}
