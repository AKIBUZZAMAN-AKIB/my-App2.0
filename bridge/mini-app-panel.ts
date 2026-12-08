/**
 * Mini-app control panel model.
 *
 * The native "App info & permissions" sheet owns no policy state and is drawn by
 * the trusted HOST, never inside a mini-app process: on Android by
 * MiniAppTrustedUiActivity in the host process (the mini-app slot process can only
 * ask for it to be opened, with no payload), on iOS by UIKit in the app process
 * while the mini app's page runs in its own WebContent process. Its requests reach
 * the host bridge as isolatedBrowserPanelRequest events marked source 'host'; the
 * host bridge
 * (app-browser.ts) answers with a snapshot built here from the real stores
 * (IndexedDB 'policies', 'audit', 'netstats', plus appUsage) and applies changes
 * through the same setCapabilityDecision / setMethodDecision / setNetworkMode /
 * cleanupApp functions the bridge enforces on every native call.
 */

export const MINI_APP_PANEL_ACTIONS = Object.freeze(['snapshot', 'setCapability', 'setMethod', 'setNetworkMode', 'setAllowedHosts', 'setBlockedHosts', 'revokeToolGrant', 'clearData', 'clearActivity', 'close'] as const);
export type MiniAppPanelAction = typeof MINI_APP_PANEL_ACTIONS[number];

export type MiniAppPanelRequest =
  | { action: 'snapshot' }
  | { action: 'setCapability'; capability: string; decision: 'allow' | 'ask' | 'block' }
  | { action: 'setMethod'; method: string; decision: 'allow' | 'ask' | 'block' | 'inherit' }
  | { action: 'setNetworkMode'; mode: 'sandboxed' | 'hosts' | 'full' }
  | { action: 'setAllowedHosts'; hosts: string[]; mode?: 'sandboxed' | 'hosts' | 'full' }
  | { action: 'setBlockedHosts'; hosts: string[] }
  /** Revokes data-access grants (bridge/mini-app-tools.ts); an empty payload revokes every grant involving the app. */
  | { action: 'revokeToolGrant'; caller?: string; target?: string; tool?: string }
  | { action: 'clearData' }
  | { action: 'clearActivity' }
  | { action: 'close' };

const DECISIONS = new Set(['allow', 'ask', 'block']);
const NETWORK_MODES = new Set(['sandboxed', 'hosts', 'full']);
const NAME_RE = /^[A-Za-z][A-Za-z0-9._-]{0,99}$/;

/** Human labels for each capability (kept in step with APP_BROWSER_CAPABILITIES). */
export const CAPABILITY_LABELS: Record<string, { label: string; description: string }> = {
  permissions: { label: 'Permission status', description: 'Check and request system permissions' },
  http: { label: 'Network requests', description: 'Make web requests through the host' },
  camera: { label: 'Camera & photos', description: 'Take photos and pick images' },
  location: { label: 'Location', description: 'Your location while the app is open' },
  backgroundLocation: { label: 'Background location', description: 'Your location when the app is closed' },
  haptics: { label: 'Vibration', description: 'Vibrate and play haptic feedback' },
  notifications: { label: 'Notifications', description: 'Show and schedule notifications' },
  alarms: { label: 'Alarms', description: 'Schedule exact alarms' },
  background: { label: 'Background work', description: 'Run tasks while the app is closed' },
  preferences: { label: 'Preferences', description: 'Save small settings on this device' },
  secureStorage: { label: 'Secure storage', description: 'Save secrets in encrypted storage' },
  sqlite: { label: 'Database', description: 'Use its own SQLite databases' },
  filesystem: { label: 'Files', description: 'Read and write files in its own folder' },
  fileTransfer: { label: 'Downloads & uploads', description: 'Transfer files over the network' },
  sharing: { label: 'Share', description: 'Open the system share sheet' },
  networkStatus: { label: 'Connection status', description: 'See whether you are online' },
  appInfo: { label: 'App & device info', description: 'Read app version and device details' },
  pushNotifications: { label: 'Push messages', description: 'Receive push messages forwarded by the host' },
  browser: { label: 'Open links', description: 'Open web pages in the system browser' },
  miniUI: { label: 'Mini UI', description: 'Show compact UI outside the app' },
  floatingUI: { label: 'Floating UI', description: 'Show a floating bubble over other apps' },
  homeWidget: { label: 'Home widget', description: 'Put a widget on your home screen' },
  identity: { label: 'Your account', description: 'Use your super-app sign-in with this app\'s own services (a separate, limited token per service)' },
  messaging: { label: 'Talk to other apps', description: 'Send messages to the specific apps and topics it declares' },
  dataSharing: { label: 'Share saved data', description: 'Publish named data for the specific apps it lists, and read data other apps offer it (you approve each one)' },
};

export function capabilityLabel(capability: string): { label: string; description: string } {
  const known = CAPABILITY_LABELS[capability];
  if (known) return known;
  const label = capability.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase());
  return { label, description: '' };
}

/**
 * Origin check for an isolatedBrowserPanelRequest event: the only way a grant,
 * revocation or other policy change reaches the bridge from native UI. Accepted
 * only when the native host marked it as coming from its own trusted panel
 * (source 'host'), it names a live isolated session, and the app id the host
 * stamped matches the app that session was opened for. Everything else (no
 * source, any other source, unknown session, another app's id) is rejected.
 */
export function isHostPanelRequest(
  event: { source?: unknown; sessionId?: unknown; appId?: unknown; requestId?: unknown } | null | undefined,
  session: { renderer: string; app: { id: string } } | null | undefined,
): boolean {
  if (!event || event.source !== 'host' || !session || session.renderer !== 'isolated') return false;
  if (typeof event.requestId !== 'string' || !event.requestId) return false;
  return typeof event.appId === 'string' && event.appId === session.app.id;
}

/** Validates and narrows a panel request coming from the native UI. Throws on anything else. */
export function parseMiniAppPanelRequest(action: unknown, payload: unknown): MiniAppPanelRequest {
  if (typeof action !== 'string' || !(MINI_APP_PANEL_ACTIONS as readonly string[]).includes(action)) throw new Error('Unknown control panel action');
  let body: any = payload;
  if (typeof payload === 'string') {
    if (payload.length > 20_000) throw new Error('Control panel payload is too large');
    try { body = payload ? JSON.parse(payload) : {}; } catch { throw new Error('Control panel payload is not valid JSON'); }
  }
  if (body == null) body = {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new Error('Control panel payload must be an object');
  switch (action) {
    case 'setCapability':
      if (typeof body.capability !== 'string' || !NAME_RE.test(body.capability)) throw new Error('Invalid capability');
      if (!DECISIONS.has(body.decision)) throw new Error('Decision must be allow, ask, or block');
      return { action, capability: body.capability, decision: body.decision };
    case 'setMethod':
      if (typeof body.method !== 'string' || body.method.length > 120) throw new Error('Invalid method');
      if (body.decision !== 'inherit' && !DECISIONS.has(body.decision)) throw new Error('Decision must be inherit, allow, ask, or block');
      return { action, method: body.method, decision: body.decision };
    case 'setNetworkMode':
      if (!NETWORK_MODES.has(body.mode)) throw new Error('Network mode must be sandboxed, hosts, or full');
      return { action, mode: body.mode };
    case 'setAllowedHosts':
    case 'setBlockedHosts': {
      // The list the user typed in the panel: an array, or one text blob (one site per line).
      const raw = typeof body.hosts === 'string' ? body.hosts.split(/[\s,]+/) : body.hosts;
      if (!Array.isArray(raw) || raw.length > 200) throw new Error('Sites must be a list of at most 200 entries');
      const hosts = raw.map((item: unknown) => String(item ?? '').trim()).filter((item: string) => item.length > 0 && item.length <= 300);
      if (action === 'setAllowedHosts' && body.mode !== undefined) {
        if (!['sandboxed', 'hosts', 'full'].includes(body.mode)) throw new Error('Network mode must be "sandboxed", "hosts" or "full"');
        return { action, hosts, mode: body.mode };
      }
      return { action, hosts };
    }
    case 'revokeToolGrant': {
      const field = (value: unknown, name: string) => {
        if (value === undefined || value === null || value === '') return undefined;
        if (typeof value !== 'string' || value.length > 160 || !/^[A-Za-z0-9*][A-Za-z0-9_.*-]*$/.test(value)) throw new Error(`Invalid ${name}`);
        return value;
      };
      const caller = field(body.caller, 'caller'); const target = field(body.target, 'target'); const tool = field(body.tool, 'tool');
      return { action, ...(caller ? { caller } : {}), ...(target ? { target } : {}), ...(tool ? { tool } : {}) };
    }
    default:
      return { action } as MiniAppPanelRequest;
  }
}

type Decision = 'allow' | 'ask' | 'block';

export type MiniAppPanelInput = {
  app: {
    id: string;
    integrity: string;
    installedAt?: string;
    updatedAt?: string;
    totalBytes?: number;
    fileCount?: number;
    manifest: { name: string; version: string; description?: string; requestedCapabilities: string[]; allowedHosts: string[]; networkMode?: string };
  };
  renderer: 'isolated' | 'iframe' | string;
  policy: {
    enabled: boolean;
    capabilityDecisions: Record<string, Decision>;
    methodDecisions: Record<string, Decision>;
    allowedHosts: string[];
    blockedHosts?: string[];
    customHosts?: boolean;
    networkMode?: string;
  };
  capabilities: readonly string[];
  /** method -> capability, from the bridge's method table. */
  methodCapabilities: Record<string, string>;
  /** Effective decision resolver (getAppBrowserPermissionDecision). */
  effective: (method: string, capability: string) => Decision;
  /** Audit rows for this app, any order. */
  audit: Array<{ method: string; capability: string; outcome: string; timestamp: string; durationMs: number; error?: string }>;
  auditLimit: number;
  netUsage?: { count: number; hosts: Record<string, number>; updatedAt?: string } | null;
  usage?: Record<string, any> | null;
  usageError?: string;
  /** Capabilities the host build does not provide (feature flags off). */
  unavailable?: Record<string, string>;
  /** Data access (bridge/mini-app-tools.ts): tools this app offers and grants involving it. */
  toolAccess?: { tools: Array<{ name: string; description: string; mode: string }>; grants: Array<Record<string, unknown>> };
};

const OUTCOME_LABELS: Record<string, string> = {
  success: 'Allowed',
  denied: 'Denied',
  rate_limited: 'Rate limited',
  error: 'Error',
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.floor(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Builds the JSON snapshot rendered by the native control panel. */
export function buildMiniAppPanelSnapshot(input: MiniAppPanelInput): Record<string, any> {
  const { app, policy } = input;
  const requested = new Set(app.manifest.requestedCapabilities);
  const callsByMethod = new Map<string, number>();
  const callsByCapability = new Map<string, number>();
  for (const row of input.audit) {
    callsByMethod.set(row.method, (callsByMethod.get(row.method) ?? 0) + 1);
    callsByCapability.set(row.capability, (callsByCapability.get(row.capability) ?? 0) + 1);
  }
  const methodsByCapability = new Map<string, string[]>();
  for (const [method, capability] of Object.entries(input.methodCapabilities)) {
    const list = methodsByCapability.get(capability) ?? [];
    list.push(method);
    methodsByCapability.set(capability, list);
  }
  const capabilities = input.capabilities.map((id) => {
    const { label, description } = capabilityLabel(id);
    const decision: Decision = policy.capabilityDecisions[id] ?? 'block';
    const methods = (methodsByCapability.get(id) ?? []).sort().map((method) => ({
      method,
      decision: policy.methodDecisions[method] ?? 'inherit',
      effective: policy.enabled ? input.effective(method, id) : 'block',
      calls: callsByMethod.get(method) ?? 0,
    }));
    return {
      id, label, description, decision,
      requested: requested.has(id),
      calls: callsByCapability.get(id) ?? 0,
      unavailable: input.unavailable?.[id] ?? '',
      methods,
    };
  });
  // Requested first, then by recent use, then alphabetically: what the user most likely wants to change.
  capabilities.sort((a, b) => Number(b.requested) - Number(a.requested) || b.calls - a.calls || a.label.localeCompare(b.label));

  const net = input.netUsage ?? { count: 0, hosts: {} };
  const hosts = Object.entries(net.hosts ?? {})
    .filter(([, count]) => Number.isFinite(count) && count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([host, count]) => ({ host, count }));

  const entries = [...input.audit]
    .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)))
    .slice(0, 30)
    .map((row) => ({
      method: row.method,
      capability: row.capability,
      outcome: row.outcome,
      outcomeLabel: OUTCOME_LABELS[row.outcome] ?? row.outcome,
      timestamp: row.timestamp,
      durationMs: Math.max(0, Math.round(row.durationMs || 0)),
      error: row.error ? String(row.error).slice(0, 160) : '',
    }));

  const usage = input.usage;
  let storage: Record<string, any>;
  if (!usage) {
    storage = { ok: false, error: input.usageError || 'Storage usage is unavailable.' };
  } else {
    const s = usage.storage ?? {};
    const rows: Array<{ label: string; value: string }> = [];
    if (s.filesystem) rows.push({ label: 'Files', value: `${formatBytes(Number(s.filesystem.bytes))} in ${Number(s.filesystem.files) || 0} files` });
    else rows.push({ label: 'Files', value: 'Not available in this build' });
    rows.push({ label: 'Preferences', value: `${Number(s.preferenceKeys) || 0} keys` });
    rows.push({ label: 'Secure storage', value: `${Number(s.secureStorageKeys) || 0} keys` });
    rows.push({ label: 'Databases', value: String(Number(s.databases) || 0) });
    const scheduled = usage.scheduled ?? {};
    if (scheduled.notifications != null) rows.push({ label: 'Scheduled notifications', value: String(scheduled.notifications) });
    if (scheduled.alarms != null) rows.push({ label: 'Alarms', value: String(scheduled.alarms) });
    const active = usage.active ?? {};
    rows.push({ label: 'Active subscriptions', value: String(Number(active.subscriptions) || 0) });
    storage = { ok: true, rows, filesystemBytes: s.filesystem ? Number(s.filesystem.bytes) || 0 : null };
  }

  const integrity = String(app.integrity ?? '');
  return {
    enabled: policy.enabled,
    app: {
      id: app.id,
      name: app.manifest.name,
      version: app.manifest.version,
      description: app.manifest.description ?? '',
      integrity,
      integrityShort: integrity.length > 28 ? `${integrity.slice(0, 18)}…${integrity.slice(-8)}` : integrity,
      installedAt: app.installedAt ?? '',
      updatedAt: app.updatedAt ?? '',
      totalBytes: Number(app.totalBytes) || 0,
      fileCount: Number(app.fileCount) || 0,
      renderer: input.renderer,
    },
    capabilities,
    network: {
      mode: policy.networkMode ?? 'full',
      modeFromDefault: app.manifest.networkMode == null,
      allowedHosts: [...policy.allowedHosts],
      /** True once the user edited the allowed list themselves. */
      customHosts: policy.customHosts === true,
      /** Sites the user blocked; refused in every mode. */
      blockedHosts: [...(policy.blockedHosts ?? [])],
      totalRequests: Number(net.count) || 0,
      updatedAt: net.updatedAt ?? '',
      hosts,
    },
    audit: { total: input.audit.length, limit: input.auditLimit, entries },
    storage,
    toolAccess: {
      tools: (input.toolAccess?.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description, mode: tool.mode })),
      grants: [...(input.toolAccess?.grants ?? [])],
    },
  };
}
