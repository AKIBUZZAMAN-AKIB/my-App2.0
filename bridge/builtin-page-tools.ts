/*
 * Agent tools for the main app's own (built-in) pages.
 *
 * App Browser mini apps offer tools through the nativekit.agent.json in their package. A main
 * app page (www/profit.html, www/calendar.html, ...) is not a package, so it registers here
 * instead: the same nativekit.agent.json schema plus a SKILL.md, compiled into the bridge from
 * bridge/builtin-pages/<page>/. The agent sees them through the same broker
 * (bridge/mini-app-agent-tools.ts) and the same three UI tools (miniapp_tools / miniapp_skill /
 * miniapp_call), marked source "builtin". See docs/BUILTIN-PAGE-TOOLS.md.
 *
 * What this module adds to the broker for a built-in page:
 *   - storage: "sharded-json" storages read and write the main app's Data directory, confined to
 *     the provider's dataRoots; "local-storage-json" storages read and write one localStorage
 *     key of the main app, confined to the provider's localKeys. The page's own format is kept.
 *   - prepare: an optional hook that runs before each storage tool call (ProFit takes in the
 *     data it kept while it ran as a mini app, so nothing is split).
 *   - refresh: after a write, the notify topic goes to every open copy of the page over a
 *     BroadcastChannel, and a localStorage stamp lets a page that was in the background (or a
 *     WebView without BroadcastChannel, through the "storage" event) refresh when it is shown.
 *   - hidden tools: the page is loaded in a hidden frame with ?nkAgentHidden=1 and is handed the
 *     stored document with the request, so it computes the answer with its own code and never
 *     touches storage (a frame has no native bridge).
 *   - collisions: a built-in page wins over an installed mini app with the same appId; that
 *     mini app is listed as skipped with the reason, so there is one set of tools and one copy
 *     of the data.
 * The page side of the channel is www/builtin-agent-channel.js.
 */
import type { AgentToolBrokerDeps, HiddenSession, InstalledAgentApp, LocalJsonStorage, ShardedFs, SkippedAgentApp } from './mini-app-agent-tools';
import { createLocalJsonStore, parseAgentManifest, shardedStoreApi } from './mini-app-agent-tools';
import type { MessageReply, MessageTarget } from './mini-app-messaging';
import './nk-sharded-store.js';
import './profit-storage.js';
import './calendar-store.js';
import profitManifest from './builtin-pages/profit/nativekit.agent.json';
import profitSkill from './builtin-pages/profit/SKILL.md';
import calendarManifest from './builtin-pages/calendar/nativekit.agent.json';
import calendarSkill from './builtin-pages/calendar/SKILL.md';
import academicManifest from './builtin-pages/academic/nativekit.agent.json';
import academicSkill from './builtin-pages/academic/SKILL.md';

export const BUILTIN_CHANNEL = 'nativekit.builtin-pages.v1';
export const BUILTIN_STAMP_PREFIX = 'nativekit.builtinPages.changed.';
export const BUILTIN_SESSION_PREFIX = 'builtin:';

export type BuiltinPrepareContext = {
  appId: string;
  /** The main app's Data directory, unconfined (host code only, never handed to the agent). */
  dataFs: ShardedFs;
  now: () => number;
  /** The main app's localStorage (pages that moved from localStorage to native storage migrate from it). */
  localStorage?: LocalJsonStorage;
};

export type BuiltinChangeContext = BuiltinPrepareContext & {
  /** Reads the page's storage as it is now (after the change). */
  read: () => Promise<unknown>;
  /** NativeKit of the host (notifications, alarms), when the host has it. */
  nativeKit?: any;
};

export type BuiltinPageProvider = {
  appId: string;
  name: string;
  /** The page that shows the data, relative to the app root ("profit.html"). */
  page: string;
  /** The parsed nativekit.agent.json (its appId must equal appId). */
  manifest: unknown;
  skill: string;
  /** Data-relative directories the page's sharded-json storages may use (each storage path must be one, or inside one). */
  dataRoots?: string[];
  /** localStorage keys the page's local-storage-json storages may use. */
  localKeys?: string[];
  /** Hidden tools: the storage whose document is handed to the hidden page with each request. */
  hiddenData?: string;
  /** Runs before each storage tool call and undo (inside the broker's per-app lock). */
  prepare?: (ctx: BuiltinPrepareContext) => Promise<void>;
  /** Runs after each change the agent made (a write or an undo), before the page is told. */
  afterChange?: (ctx: BuiltinChangeContext) => Promise<unknown>;
};

/** Message shape on the channel (both directions). */
export type BuiltinChannelMessage =
  | { v: 1; type: 'notify'; appId: string; topic: string; payload: unknown; stamp: number }
  | { v: 1; type: 'request'; appId: string; session: string; id: string; topic: string; payload: unknown }
  | { v: 1; type: 'ready'; appId: string; session: string }
  | { v: 1; type: 'reply'; appId: string; session: string; id: string; ok: boolean; payload?: unknown; error?: string };

export type BuiltinTransport = {
  post: (message: BuiltinChannelMessage) => void;
  subscribe: (listener: (message: BuiltinChannelMessage) => void) => () => void;
};

export type BuiltinHiddenFrame = { close: () => void };

export type BuiltinHostDeps = {
  dataFs: ShardedFs;
  localStorage: LocalJsonStorage;
  transport?: BuiltinTransport;
  /** Opens url in a hidden frame (the app shell's document). */
  openHiddenFrame?: (url: string) => BuiltinHiddenFrame;
  providers?: BuiltinPageProvider[];
  now?: () => number;
  randomId?: () => string;
  hash?: (text: string) => string;
  /** appIds whose built-in tools are turned off (they are then listed as skipped). */
  disabled?: () => Promise<Iterable<string>> | Iterable<string>;
  readyTimeoutMs?: number;
  /** The host's NativeKit (built-in pages that schedule reminders after a change). */
  nativeKit?: () => any;
};

// ---------------------------------------------------------------------------------------------
// Registry

/** ProFit: before every tool call, take in what the user changed in the old ProFit mini app. */
async function prepareProfit(ctx: BuiltinPrepareContext): Promise<void> {
  const api = (globalThis as any).ProFitStorage;
  if (!api || typeof api.importMiniAppCopy !== 'function') throw new Error('profit-storage.js is not loaded');
  const result = await api.importMiniAppCopy({ lib: shardedStoreApi(), fs: ctx.dataFs, now: ctx.now });
  if (result?.status === 'error') throw new Error(`could not take in the ProFit mini app data: ${result.error}`);
}

function calendarApi(): any {
  const api = (globalThis as any).CalendarStore;
  if (!api || typeof api.ensureStore !== 'function') throw new Error('calendar-store.js is not loaded');
  return api;
}

/** Calendar: before every tool call, move what an older build left in localStorage into native storage. */
async function prepareCalendar(ctx: BuiltinPrepareContext): Promise<void> {
  const api = calendarApi();
  const result = await api.ensureStore({ lib: shardedStoreApi(), fs: ctx.dataFs, now: ctx.now, localStorage: ctx.localStorage, seed: [] });
  if (result?.status === 'corrupt') throw new Error('the saved calendar could not be read; open the Calendar page to recover it');
}

/** Calendar: after every change the agent made, make the device's reminders and alarms match the events. */
async function calendarChanged(ctx: BuiltinChangeContext): Promise<unknown> {
  const api = calendarApi();
  const nk = ctx.nativeKit;
  if (!nk) return { skipped: 'no NativeKit in this host' };
  const doc = api.normalizeDoc(await ctx.read());
  return api.reconcile({ nk, doc, now: ctx.now, interactive: false });
}

export const BUILTIN_PAGE_PROVIDERS: BuiltinPageProvider[] = [
  {
    appId: 'com.akib.profit',
    name: 'ProFit Habits',
    page: 'profit.html',
    manifest: profitManifest,
    skill: profitSkill,
    dataRoots: ['profit/store'],
    hiddenData: 'profit.data',
    prepare: prepareProfit,
  },
  {
    appId: 'com.akib.calendar',
    name: 'Calendar',
    page: 'calendar.html',
    manifest: calendarManifest,
    skill: calendarSkill,
    dataRoots: ['calendar/store'],
    prepare: prepareCalendar,
    afterChange: calendarChanged,
  },
  {
    appId: 'com.akib.academic',
    name: 'Academic (VU Hub)',
    page: 'academic.html',
    manifest: academicManifest,
    skill: academicSkill,
    localKeys: ['vuhub.prefs.v1'],
  },
];

// ---------------------------------------------------------------------------------------------
// Confinement

const PATH_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;

/** A Data-relative fs confined to roots: every path must be a root or inside one, with no `..`. */
export function confinedFs(base: ShardedFs, roots: string[], label: string): ShardedFs {
  const clean = roots.map((root) => root.replace(/\/+$/, ''));
  const check = (path: string) => {
    const text = String(path ?? '');
    const segments = text.split('/');
    if (!text || text.startsWith('/') || segments.some((segment) => !segment || segment === '.' || segment === '..' || !PATH_SEGMENT_RE.test(segment))) {
      throw Object.assign(new Error(`${label}: path ${JSON.stringify(text)} is not allowed`), { code: 'STORAGE_PATH_DENIED' });
    }
    if (!clean.some((root) => text === root || text.startsWith(`${root}/`))) {
      throw Object.assign(new Error(`${label}: ${text} is outside the page's data (${clean.join(', ') || 'none'})`), { code: 'STORAGE_PATH_DENIED' });
    }
    return text;
  };
  return {
    read: (path) => base.read(check(path)),
    write: (path, text) => base.write(check(path), text),
    remove: (path) => base.remove(check(path)),
    list: (path) => base.list(check(path)),
  };
}

/** localStorage confined to keys. */
export function confinedLocalStorage(base: LocalJsonStorage, keys: string[], label: string): LocalJsonStorage {
  const check = (key: string) => {
    if (!keys.includes(key)) throw Object.assign(new Error(`${label}: localStorage key ${JSON.stringify(key)} is not the page's`), { code: 'STORAGE_PATH_DENIED' });
    return key;
  };
  return {
    getItem: (key) => base.getItem(check(key)),
    setItem: (key, value) => base.setItem(check(key), value),
  };
}

// ---------------------------------------------------------------------------------------------
// Host

type ParsedProvider = { provider: BuiltinPageProvider; entry?: InstalledAgentApp; error?: string };

function storagesFit(provider: BuiltinPageProvider, entry: InstalledAgentApp): string | undefined {
  for (const [name, decl] of Object.entries(entry.manifest.storage)) {
    if (decl.backend === 'local-storage-json') {
      if (!(provider.localKeys ?? []).includes(decl.key)) return `storage ${name}: key ${decl.key} is not in the provider's localKeys`;
    } else {
      const roots = (provider.dataRoots ?? []).map((root) => root.replace(/\/+$/, ''));
      if (!roots.some((root) => decl.path === root || decl.path.startsWith(`${root}/`))) return `storage ${name}: path ${decl.path} is not inside the provider's dataRoots`;
    }
  }
  if (provider.hiddenData && !entry.manifest.storage[provider.hiddenData]) return `hiddenData ${provider.hiddenData} is not a declared storage`;
  return undefined;
}

export function createBuiltinPageTools(deps: BuiltinHostDeps) {
  const providers = deps.providers ?? BUILTIN_PAGE_PROVIDERS;
  const now = deps.now ?? (() => Date.now());
  const randomId = deps.randomId ?? (() => Math.random().toString(36).slice(2, 10) + now().toString(36));
  const readyTimeoutMs = deps.readyTimeoutMs ?? 12_000;
  const byId = new Map(providers.map((provider) => [provider.appId, provider]));
  let parsed: ParsedProvider[] | undefined;

  function parseAll(): ParsedProvider[] {
    if (parsed) return parsed;
    parsed = providers.map((provider) => {
      try {
        const entry: InstalledAgentApp = {
          appId: provider.appId,
          name: provider.name,
          enabled: true,
          manifest: parseAgentManifest(JSON.stringify(provider.manifest), provider.appId, provider.skill, deps.hash, { builtin: true }),
          skill: provider.skill,
          source: 'builtin',
          page: provider.page,
        };
        const misfit = storagesFit(provider, entry);
        if (misfit) return { provider, error: misfit };
        return { provider, entry };
      } catch (error: any) {
        return { provider, error: `invalid built-in manifest: ${error?.message ?? String(error)}` };
      }
    });
    return parsed;
  }

  async function disabledSet(): Promise<Set<string>> {
    try { return new Set(await deps.disabled?.() ?? []); } catch { return new Set(); }
  }

  async function listApps(): Promise<InstalledAgentApp[]> {
    const off = await disabledSet();
    return parseAll().filter((item) => item.entry).map((item) => ({ ...item.entry!, enabled: !off.has(item.provider.appId) }));
  }

  async function listSkipped(): Promise<SkippedAgentApp[]> {
    return parseAll().filter((item) => item.error).map((item) => ({ appId: item.provider.appId, name: item.provider.name, source: 'builtin' as const, reason: item.error! }));
  }

  const has = (appId: string) => byId.has(appId);
  const provider = (appId: string) => {
    const found = byId.get(appId);
    if (!found) throw Object.assign(new Error(`${appId} is not a built-in page`), { code: 'TOOL_UNAVAILABLE' });
    return found;
  };

  function sandboxFs(appId: string): ShardedFs {
    const p = provider(appId);
    return confinedFs(deps.dataFs, p.dataRoots ?? [], p.name);
  }

  function localJson(appId: string): LocalJsonStorage {
    const p = provider(appId);
    return confinedLocalStorage(deps.localStorage, p.localKeys ?? [], p.name);
  }

  async function prepare(appId: string): Promise<void> {
    const p = provider(appId);
    if (p.prepare) await p.prepare({ appId, dataFs: deps.dataFs, now, localStorage: deps.localStorage });
  }

  /** Tells every open copy of the page (live refresh) and stamps the change for pages shown later. */
  async function runAfterChange(appId: string): Promise<void> {
    const p = byId.get(appId);
    if (!p?.afterChange) return;
    const entry = parseAll().find((item) => item.provider.appId === appId)?.entry;
    const decl = Object.values(entry?.manifest.storage ?? {})[0] as any;
    const read = async () => {
      if (!decl) return {};
      if (decl.backend === 'local-storage-json') {
        const text = localJson(appId).getItem(decl.key);
        return text ? JSON.parse(text) : {};
      }
      const store = shardedStoreApi().createStore({ fs: sandboxFs(appId), dir: decl.path, shardBy: decl.shardBy ?? {}, now });
      const loaded = await store.load();
      return loaded.data ?? {};
    };
    try {
      await p.afterChange({ appId, dataFs: deps.dataFs, now, localStorage: deps.localStorage, read, nativeKit: deps.nativeKit?.() });
    } catch (error) {
      console.warn(`[builtin-pages] ${p.name}: after-change step failed`, error);
    }
  }

  async function hostSend(appId: string, topic: string, payload: unknown): Promise<{ delivered: boolean }> {
    await runAfterChange(appId);
    const stamp = now();
    try { deps.localStorage.setItem(BUILTIN_STAMP_PREFIX + appId, JSON.stringify({ topic, stamp })); } catch { /* storage full: the channel still carries it */ }
    let delivered = false;
    try { deps.transport?.post({ v: 1, type: 'notify', appId, topic, payload, stamp }); delivered = !!deps.transport; } catch { delivered = false; }
    return { delivered };
  }

  function waitFor<T>(match: (message: BuiltinChannelMessage) => T | undefined, timeoutMs: number, what: string): Promise<T> {
    const transport = deps.transport;
    if (!transport) return Promise.reject(Object.assign(new Error('The page channel is not available'), { code: 'MESSAGE_UNAVAILABLE' }));
    return new Promise<T>((resolve, reject) => {
      let unsubscribe: () => void = () => {};
      const timer = setTimeout(() => { unsubscribe(); reject(Object.assign(new Error(`${what} timed out`), { code: 'MESSAGE_TIMEOUT' })); }, timeoutMs);
      unsubscribe = transport.subscribe((message) => {
        let value: T | undefined;
        try { value = match(message); } catch (error) { clearTimeout(timer); unsubscribe(); reject(error); return; }
        if (value !== undefined) { clearTimeout(timer); unsubscribe(); resolve(value); }
      });
    });
  }

  /** Built-in hidden tools always run in a fresh hidden copy of the page, on the stored data. */
  function resolveTarget(_appId: string): MessageTarget | undefined {
    return undefined;
  }

  async function launchHidden(appId: string): Promise<HiddenSession> {
    const p = provider(appId);
    if (!deps.openHiddenFrame) throw Object.assign(new Error('Hidden pages are not available here'), { code: 'TOOL_UNAVAILABLE' });
    const session = `${BUILTIN_SESSION_PREFIX}${appId}:${randomId()}`;
    const ready = waitFor((message) => message.type === 'ready' && message.appId === appId && message.session === session ? true : undefined, readyTimeoutMs, `${p.name} start`);
    const separator = p.page.includes('?') ? '&' : '?';
    const frame = deps.openHiddenFrame(`./${p.page}${separator}nkAgentHidden=1&nkAgentSession=${encodeURIComponent(session)}`);
    try { await ready; }
    catch (error) { try { frame.close(); } catch { /* gone */ } throw new Error(`${p.name} did not start in time`); }
    const target: MessageTarget = { appId, sessionId: session, accepts: [], deliver: () => { /* requests go through hostRequest */ } };
    return { target, close: () => { try { frame.close(); } catch { /* gone */ } } };
  }

  async function loadHiddenData(app: BuiltinPageProvider): Promise<unknown> {
    if (!app.hiddenData) return undefined;
    const entry = parseAll().find((item) => item.provider.appId === app.appId)?.entry;
    const decl = entry?.manifest.storage[app.hiddenData];
    if (!decl) return undefined;
    await prepare(app.appId);
    const store = decl.backend === 'local-storage-json'
      ? createLocalJsonStore(localJson(app.appId), decl.key)
      : shardedStoreApi().createStore({ fs: sandboxFs(app.appId), dir: decl.path, shardBy: decl.shardBy, now });
    const loaded = await store.load();
    if (loaded.status === 'empty') throw Object.assign(new Error(`${app.name} has no saved data on this device yet; open it once first`), { code: 'STORAGE_EMPTY' });
    if (loaded.status !== 'ok' && loaded.status !== 'recovered') throw Object.assign(new Error(`${app.name}'s saved data cannot be read`), { code: 'STORAGE_CORRUPT' });
    return loaded.data;
  }

  async function hostRequest(target: MessageTarget, topic: string, payload: unknown, options: { timeoutMs: number }): Promise<MessageReply> {
    const p = provider(target.appId);
    const data = await loadHiddenData(p);
    const id = randomId();
    const reply = waitFor((message) => {
      if (message.type !== 'reply' || message.id !== id || message.session !== target.sessionId) return undefined;
      if (!message.ok) throw Object.assign(new Error(message.error || `${p.name} refused the request`), { code: 'MESSAGE_REJECTED' });
      return message;
    }, options.timeoutMs, `${p.name} ${topic}`);
    const body = { ...(payload && typeof payload === 'object' ? payload as Record<string, unknown> : { value: payload }), ...(data !== undefined ? { data } : {}) };
    deps.transport!.post({ v: 1, type: 'request', appId: target.appId, session: target.sessionId, id, topic, payload: body });
    const message = await reply;
    return { id, from: target.appId, topic, payload: (message as any).payload };
  }

  return { listApps, listSkipped, has, sandboxFs, localJson, prepare, hostSend, resolveTarget, launchHidden, hostRequest, providers };
}

export type BuiltinPageTools = ReturnType<typeof createBuiltinPageTools>;

/**
 * Joins the built-in pages to the mini-app broker deps. A built-in page wins over an installed
 * mini app with the same appId: that mini app's tools are hidden and it is listed as skipped,
 * so the agent has one set of tools and one copy of the data for that appId.
 */
export function withBuiltinPages(mini: AgentToolBrokerDeps, builtin: BuiltinPageTools): AgentToolBrokerDeps {
  const isBuiltinSession = (target: MessageTarget) => builtin.has(target.appId) && String(target.sessionId).startsWith(BUILTIN_SESSION_PREFIX);
  const shadowReason = (appId: string) => `the main app's built-in page provides ${appId}; this mini app's tools are hidden so the agent reads and writes one copy of the data`;
  return {
    ...mini,
    listApps: async () => {
      const [own, apps] = await Promise.all([builtin.listApps(), mini.listApps()]);
      return [...own, ...apps.filter((app) => !builtin.has(app.appId))];
    },
    listSkipped: async () => {
      const [own, apps, skipped] = await Promise.all([
        builtin.listSkipped(),
        mini.listApps().catch(() => [] as InstalledAgentApp[]),
        (mini.listSkipped?.() ?? Promise.resolve([] as SkippedAgentApp[])).catch(() => [] as SkippedAgentApp[]),
      ]);
      const shadowed = apps.filter((app) => builtin.has(app.appId)).map((app): SkippedAgentApp => ({ appId: app.appId, name: app.name, source: 'miniapp', reason: shadowReason(app.appId) }));
      return [...own, ...shadowed, ...skipped.map((entry) => builtin.has(entry.appId) ? { ...entry, source: 'miniapp' as const, reason: `${entry.reason}; ${shadowReason(entry.appId)}` } : entry)];
    },
    sandboxFs: (appId) => builtin.has(appId) ? builtin.sandboxFs(appId) : mini.sandboxFs(appId),
    localJson: (appId) => builtin.has(appId) ? builtin.localJson(appId) : (mini.localJson ? mini.localJson(appId) : (() => { throw new Error(`${appId} has no localStorage access`); })()),
    prepare: async (appId) => { if (builtin.has(appId)) await builtin.prepare(appId); else await mini.prepare?.(appId); },
    hostSend: (appId, topic, payload) => builtin.has(appId) ? builtin.hostSend(appId, topic, payload) : mini.hostSend(appId, topic, payload),
    hostRequest: (target, topic, payload, options) => isBuiltinSession(target) ? builtin.hostRequest(target, topic, payload, options) : mini.hostRequest(target, topic, payload, options),
    resolveTarget: (appId) => builtin.has(appId) ? builtin.resolveTarget(appId) : mini.resolveTarget(appId),
    launchHidden: (appId) => builtin.has(appId) ? builtin.launchHidden(appId) : mini.launchHidden(appId),
  };
}

// ---------------------------------------------------------------------------------------------
// Browser transport: BroadcastChannel to every same-origin page, plus postMessage to and from
// hidden frames (a frame without BroadcastChannel still works).

export function browserTransport(win: any = globalThis): BuiltinTransport {
  const listeners = new Set<(message: BuiltinChannelMessage) => void>();
  const frames = new Set<any>();
  const seen: string[] = [];
  const valid = (data: any): data is BuiltinChannelMessage => !!data && typeof data === 'object' && data.v === 1 && typeof data.type === 'string' && typeof data.appId === 'string' && data.nkBuiltin === true;
  const dispatch = (data: any) => {
    if (!valid(data)) return;
    const key = `${data.type}:${(data as any).session ?? ''}:${(data as any).id ?? (data as any).stamp ?? ''}`;
    if (seen.includes(key)) return;
    seen.push(key); if (seen.length > 200) seen.shift();
    for (const listener of Array.from(listeners)) { try { listener(data); } catch { /* listener error */ } }
  };
  let channel: any;
  try { channel = typeof win.BroadcastChannel === 'function' ? new win.BroadcastChannel(BUILTIN_CHANNEL) : undefined; } catch { channel = undefined; }
  if (channel) channel.onmessage = (event: any) => dispatch(event?.data);
  try { win.addEventListener?.('message', (event: any) => { if (!event || event.origin === undefined || event.origin === win.location?.origin || event.origin === 'null') dispatch(event?.data); }); } catch { /* no window */ }
  return {
    post: (message) => {
      const data = { ...message, nkBuiltin: true };
      try { channel?.postMessage(data); } catch { /* closed */ }
      for (const frame of Array.from(frames)) { try { frame.postMessage(data, win.location?.origin ?? '*'); } catch { frames.delete(frame); } }
    },
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    // exposed for openHiddenFrame
    addFrame: (frame: any) => frames.add(frame),
    removeFrame: (frame: any) => frames.delete(frame),
  } as BuiltinTransport & { addFrame: (frame: any) => void; removeFrame: (frame: any) => void };
}

/** Hidden frame in the given document, registered with the transport for postMessage delivery. */
export function browserHiddenFrame(doc: any, transport: ReturnType<typeof browserTransport>): (url: string) => BuiltinHiddenFrame {
  return (url: string) => {
    const container = doc.createElement('div');
    container.style.cssText = 'position:fixed;width:1px;height:1px;left:-10000px;top:0;overflow:hidden;opacity:0;pointer-events:none';
    container.setAttribute('aria-hidden', 'true');
    const frame = doc.createElement('iframe');
    frame.setAttribute('tabindex', '-1');
    frame.setAttribute('title', 'agent tool');
    frame.src = url;
    container.append(frame);
    doc.body.append(container);
    const target = () => frame.contentWindow;
    // The WindowProxy stays the same across the frame's navigation, so it can be registered now
    // (the page may announce itself before the load event).
    if (target()) (transport as any).addFrame(target());
    frame.addEventListener('load', () => { const win = target(); if (win) (transport as any).addFrame(win); });
    return {
      close: () => {
        const win = target();
        if (win) (transport as any).removeFrame(win);
        container.remove();
      },
    };
  };
}
