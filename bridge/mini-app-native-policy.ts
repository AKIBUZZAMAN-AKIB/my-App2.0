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
  'networkStatus', 'appInfo', 'pushNotifications', 'miniUI', 'floatingUI', 'homeWidget', 'identity', 'messaging',
  'dataSharing',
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
  'identity.status': 'identity',
  'identity.getToken': 'identity',
  'identity.request': 'identity',
  'apps.send': 'messaging',
  'apps.request': 'messaging',
  'apps.reply': 'messaging',
  'appData.get': 'preferences',
  'appData.getMany': 'preferences',
  'appData.put': 'preferences',
  'appData.patch': 'preferences',
  'appData.delete': 'preferences',
  'appData.bulk': 'preferences',
  'appData.list': 'preferences',
  'appData.keys': 'preferences',
  'appData.query': 'preferences',
  'appData.count': 'preferences',
  'appData.clear': 'preferences',
  'appData.collections': 'preferences',
  'appData.usage': 'preferences',
  'tools.list': 'preferences',
  'tools.skill': 'preferences',
  'tools.call': 'preferences',
  'tools.result': 'preferences',
  'tools.handle': 'preferences',
  'tools.respond': 'preferences',
  'data.publish': 'dataSharing',
  'data.unpublish': 'dataSharing',
  'data.listPublished': 'dataSharing',
  'data.read': 'dataSharing',
  // Key-based shared storage (bridge/mini-app-shared-storage.ts).
  'data.storeGet': 'dataSharing',
  'data.storeSet': 'dataSharing',
  'data.storeDelete': 'dataSharing',
  'data.storeList': 'dataSharing',
  'data.createKey': 'dataSharing',
  'data.listKeys': 'dataSharing',
  'data.revokeKey': 'dataSharing',
  'data.listGrants': 'dataSharing',
  'data.revokeGrant': 'dataSharing',
  'data.redeemKey': 'dataSharing',
  'data.myGrants': 'dataSharing',
  'data.releaseGrant': 'dataSharing',
  'data.sharedGet': 'dataSharing',
  'data.sharedList': 'dataSharing',
  'data.sharedSet': 'dataSharing',
  'data.sharedDelete': 'dataSharing',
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
  'apps.message': 'messaging',
  'appData.change': 'preferences',
  'tools.request': 'preferences',
});

/** The policy key a subscription is decided under (matches the audited method name). */
export function miniAppSubscriptionPolicyMethod(eventName: string): string {
  return eventName === 'location.watch' || eventName === 'http.stream' ? eventName : `events.${eventName}`;
}

/**
 * Broker methods answered without a policy decision. `@capabilities` and `@unsubscribe`
 * only touch the caller's own state; `apps.reply` can only answer a request that the
 * broker itself routed to this exact session, and that request was already decided
 * under the sender's `msg:` key (see bridge/mini-app-messaging.ts).
 */
export const MINI_APP_CONTROL_METHODS: readonly string[] = Object.freeze(['@capabilities', '@unsubscribe', 'apps.reply',
  'tools.list', 'tools.skill', 'tools.call', 'tools.result', 'tools.handle', 'tools.respond']);

/**
 * Tools broker methods (bridge/mini-app-tools.ts). They are control methods: listing and
 * skills are public metadata; every tools.call is decided by the broker's own host-owned
 * consent (read once / write each time) for that caller, target and tool; tools.handle and
 * tools.respond only register or answer requests the broker routed to this very session.
 */
export const MINI_APP_TOOL_CONTROL_METHODS: readonly string[] = Object.freeze(['tools.list', 'tools.skill', 'tools.call', 'tools.result', 'tools.handle', 'tools.respond']);

/**
 * Methods decided under a key built from their arguments rather than the method name, so
 * the user can allow one service or one sender -> target -> topic route without allowing
 * every other one in the same capability.
 *
 *   identity: identity:<service>              (identity.getToken / identity.request)
 *   message:  msg:<fromApp>><toApp>:<topic>   (apps.send / apps.request)
 *   share:    share:<readerApp>><ownerApp>:<key> (data.read; reader = the calling app)
 *   sread:    sread:<readerApp>><ownerApp>:<store>  (data.sharedGet / data.sharedList)
 *   swrite:   swrite:<readerApp>><ownerApp>:<store> (data.sharedSet / data.sharedDelete)
 *
 * sread / swrite keys are never declared in a manifest: the reader cannot know the owner in
 * advance. They exist only as native "share grants" that the user confirmed in native trusted
 * UI when the reader redeemed an access key the owner generated (see
 * bridge/mini-app-shared-storage.ts). Without such a grant the native gate blocks them.
 *
 * The same rules are implemented natively in MiniAppPolicyKeys.java / .swift; the parity
 * test runs both against the vectors in tests/mini-app-native-policy.test.ts.
 */
export type MiniAppKeyedKind = 'identity' | 'message' | 'share' | 'sread' | 'swrite';
export const MINI_APP_KEYED_METHODS: Readonly<Record<string, MiniAppKeyedKind>> = Object.freeze({
  'identity.getToken': 'identity',
  'identity.request': 'identity',
  'apps.send': 'message',
  'apps.request': 'message',
  'data.read': 'share',
  'data.sharedGet': 'sread',
  'data.sharedList': 'sread',
  'data.sharedSet': 'swrite',
  'data.sharedDelete': 'swrite',
});

export const MINI_APP_ID_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$/;
export const MINI_APP_TOPIC_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
export const MINI_APP_SERVICE_RE = /^[a-z][a-z0-9-]{0,39}$/;
export const MINI_APP_MAX_ID_LENGTH = 120;
export const MINI_APP_MAX_TOPIC_LENGTH = 64;
/** Longest policy key: msg: + id + > + id + : + topic. Stores reject longer keys. */
export const MINI_APP_MAX_POLICY_KEY_LENGTH = 320;

export function isMiniAppId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MINI_APP_MAX_ID_LENGTH && MINI_APP_ID_RE.test(value);
}
export function isMiniAppTopic(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MINI_APP_MAX_TOPIC_LENGTH && MINI_APP_TOPIC_RE.test(value);
}
export function isMiniAppService(value: unknown): value is string {
  return typeof value === 'string' && MINI_APP_SERVICE_RE.test(value);
}

export function identityPolicyKey(service: string): string {
  if (!isMiniAppService(service)) throw new Error('Invalid identity service id');
  return `identity:${service}`;
}
export function messagePolicyKey(fromApp: string, toApp: string, topic: string): string {
  if (!isMiniAppId(fromApp) || !isMiniAppId(toApp) || !isMiniAppTopic(topic)) throw new Error('Invalid message route');
  return `msg:${fromApp}>${toApp}:${topic}`;
}
/** Shared-data read: the reader (always the calling app) reads one named entry the owner published. */
export function sharePolicyKey(readerApp: string, ownerApp: string, key: string): string {
  if (!isMiniAppId(readerApp) || !isMiniAppId(ownerApp) || !isMiniAppTopic(key) || readerApp === ownerApp) throw new Error('Invalid shared-data key');
  return `share:${readerApp}>${ownerApp}:${key}`;
}

/** Key-based shared storage: the reader (always the calling app) reads or writes one store of the owner. */
export function storeGrantPolicyKey(kind: 'sread' | 'swrite', readerApp: string, ownerApp: string, store: string): string {
  if ((kind !== 'sread' && kind !== 'swrite') || !isMiniAppId(readerApp) || !isMiniAppId(ownerApp) || !isMiniAppTopic(store) || readerApp === ownerApp) throw new Error('Invalid shared-storage key');
  return `${kind}:${readerApp}>${ownerApp}:${store}`;
}

export type ParsedMiniAppPolicyKey =
  | { kind: 'identity'; capability: 'identity'; service: string }
  | { kind: 'message'; capability: 'messaging'; from: string; to: string; topic: string }
  | { kind: 'share'; capability: 'dataSharing'; reader: string; owner: string; key: string }
  | { kind: 'sread' | 'swrite'; capability: 'dataSharing'; reader: string; owner: string; store: string };

/** Parses a keyed policy key; undefined when the key is not a well-formed keyed key. */
export function parseMiniAppPolicyKey(key: unknown): ParsedMiniAppPolicyKey | undefined {
  if (typeof key !== 'string' || key.length > MINI_APP_MAX_POLICY_KEY_LENGTH) return undefined;
  if (key.startsWith('identity:')) {
    const service = key.slice(9);
    return isMiniAppService(service) ? { kind: 'identity', capability: 'identity', service } : undefined;
  }
  if (key.startsWith('msg:')) {
    const body = key.slice(4);
    const arrow = body.indexOf('>');
    const colon = body.indexOf(':', arrow + 1);
    if (arrow <= 0 || colon <= arrow + 1) return undefined;
    const from = body.slice(0, arrow);
    const to = body.slice(arrow + 1, colon);
    const topic = body.slice(colon + 1);
    if (!isMiniAppId(from) || !isMiniAppId(to) || !isMiniAppTopic(topic)) return undefined;
    return { kind: 'message', capability: 'messaging', from, to, topic };
  }
  if (key.startsWith('share:')) {
    const body = key.slice(6);
    const arrow = body.indexOf('>');
    const colon = body.indexOf(':', arrow + 1);
    if (arrow <= 0 || colon <= arrow + 1) return undefined;
    const reader = body.slice(0, arrow);
    const owner = body.slice(arrow + 1, colon);
    const name = body.slice(colon + 1);
    if (!isMiniAppId(reader) || !isMiniAppId(owner) || !isMiniAppTopic(name) || reader === owner) return undefined;
    return { kind: 'share', capability: 'dataSharing', reader, owner, key: name };
  }
  for (const kind of ['sread', 'swrite'] as const) {
    if (!key.startsWith(`${kind}:`)) continue;
    const body = key.slice(kind.length + 1);
    const arrow = body.indexOf('>');
    const colon = body.indexOf(':', arrow + 1);
    if (arrow <= 0 || colon <= arrow + 1) return undefined;
    const reader = body.slice(0, arrow);
    const owner = body.slice(arrow + 1, colon);
    const store = body.slice(colon + 1);
    if (!isMiniAppId(reader) || !isMiniAppId(owner) || !isMiniAppTopic(store) || reader === owner) return undefined;
    return { kind, capability: 'dataSharing', reader, owner, store };
  }
  return undefined;
}

/**
 * The policy key a broker call is decided and audited under. Plain methods use their own
 * name; keyed methods derive the key from their arguments and the calling app's id (the
 * caller never names its own sender id). Returns undefined for malformed keyed arguments,
 * which callers must deny.
 */
export function miniAppPolicyKey(appId: string, method: string, args: unknown): string | undefined {
  const kind = MINI_APP_KEYED_METHODS[method];
  if (!kind) return method;
  const list = Array.isArray(args) ? args : [];
  try {
    if (kind === 'identity') return identityPolicyKey(list[0] as string);
    if (kind === 'share') return sharePolicyKey(appId, list[0] as string, list[1] as string);
    if (kind === 'sread' || kind === 'swrite') return storeGrantPolicyKey(kind, appId, list[0] as string, list[1] as string);
    return messagePolicyKey(appId, list[0] as string, list[1] as string);
  } catch {
    return undefined;
  }
}

/** Capability for any policy key: a method, a subscription key, or a keyed key. */
export function capabilityForMiniAppPolicyKey(key: string): string | undefined {
  const parsed = parseMiniAppPolicyKey(key);
  if (parsed) return parsed.capability;
  if (MINI_APP_METHOD_CAPABILITIES[key]) return MINI_APP_METHOD_CAPABILITIES[key];
  if (key.startsWith('events.')) return MINI_APP_SUBSCRIPTION_CAPABILITIES[key.slice(7)];
  return MINI_APP_SUBSCRIPTION_CAPABILITIES[key];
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
  lines.push('    static final Map<String, String> SUBSCRIPTIONS;');
  lines.push('    /** Methods decided under an argument-derived key: method -> "identity" | "message" | "share" | "sread" | "swrite". */');
  lines.push('    static final Map<String, String> KEYED;');
  lines.push('    static final java.util.Set<String> CONTROL;', '');
  lines.push('    static {');
  lines.push('        Map<String, String> methods = new HashMap<>();');
  for (const [method, capability] of sortedEntries(MINI_APP_METHOD_CAPABILITIES)) lines.push(`        methods.put("${method}", "${capability}");`);
  lines.push('        METHODS = Collections.unmodifiableMap(methods);');
  lines.push('        Map<String, String> subscriptions = new HashMap<>();');
  for (const [event, capability] of sortedEntries(MINI_APP_SUBSCRIPTION_CAPABILITIES)) lines.push(`        subscriptions.put("${event}", "${capability}");`);
  lines.push('        SUBSCRIPTIONS = Collections.unmodifiableMap(subscriptions);');
  lines.push('        Map<String, String> keyed = new HashMap<>();');
  for (const [method, kind] of sortedEntries(MINI_APP_KEYED_METHODS)) lines.push(`        keyed.put("${method}", "${kind}");`);
  lines.push('        KEYED = Collections.unmodifiableMap(keyed);');
  lines.push('        java.util.Set<String> control = new java.util.HashSet<>();');
  for (const method of MINI_APP_CONTROL_METHODS) lines.push(`        control.add("${method}");`);
  lines.push('        CONTROL = Collections.unmodifiableSet(control);');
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
  lines.push('    ]', '');
  lines.push('    /// Methods decided under an argument-derived key: method -> "identity" | "message" | "share" | "sread" | "swrite".');
  lines.push('    static let keyed: [String: String] = [');
  for (const [method, kind] of sortedEntries(MINI_APP_KEYED_METHODS)) lines.push(`        "${method}": "${kind}",`);
  lines.push('    ]', '');
  lines.push('    static let control: Set<String> = [');
  for (const method of MINI_APP_CONTROL_METHODS) lines.push(`        "${method}",`);
  lines.push('    ]', '}', '');
  return lines.join('\n');
}
