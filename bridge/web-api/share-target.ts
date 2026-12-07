/**
 * Item 16: Web Share Target (manifest `share_target`; files through NativeKit.shareTarget.files()).
 *
 * Android: MiniAppShareTargetActivity (HOST process, exported for ACTION_SEND /
 * ACTION_SEND_MULTIPLE) keeps the shared title / text / url, copies shared files (at most 10,
 * 16 MiB in total) into the host cache and brings the host up. Host JS (startShareTargetRouter)
 * takes the pending share, shows the host chooser with only the installed apps that declare a
 * matching `share_target`, are turned on and do not block `shareTarget`, and opens the picked
 * app at its action page with the GET params (`?title=&text=&url=`, names from
 * `share_target.params`). Files never go in the URL: the opened app's first session reads them
 * once with NativeKit.shareTarget.files() (chunked over the broker); the copies are deleted when
 * that session closes or the share expires.
 */
import { Capacitor } from '@capacitor/core';
import { onPlatformEvent } from './platform-events';
import { requireSession, webApiError, webPlatformPlugin, type WebApiFeature, type WebApiSession } from './types';

export type ManifestShareTarget = {
  /** Package path of the page that receives the share. */
  action: string;
  /** GET parameter names for each shared field. */
  params: { title?: string; text?: string; url?: string };
  /** File params: the MIME types / extensions each accepts. */
  files?: Array<{ name: string; accept: string[] }>;
};

export type SharedFileInfo = { name: string; type: string; size: number };
export type PendingShare = { shareId: string; title?: string; text?: string; url?: string; files: SharedFileInfo[] };

const PARAM_RE = /^[A-Za-z0-9_.\-[\]]{1,64}$/;
const ACCEPT_RE = /^(\.[A-Za-z0-9]{1,16}|[a-z0-9!#$&^_.+-]{1,64}\/(\*|[a-z0-9!#$&^_.+-]{1,64}))$/i;
const SHARE_TTL_MS = 10 * 60_000;
const CHUNK = 1024 * 1024;

function param(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !PARAM_RE.test(value)) throw new Error(`share_target.params.${what} must be a parameter name`);
  return value;
}

/**
 * Parses the manifest's `share_target` (Web App Manifest shape). `normalize` checks a package
 * path and `exists` whether the package has that file. method GET and POST are both accepted:
 * text arrives as GET params either way and files only through NativeKit.shareTarget.files().
 */
export function parseManifestShareTarget(raw: unknown, normalize: (path: string) => string, exists: (path: string) => boolean): ManifestShareTarget | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('share_target must be an object');
  const value = raw as Record<string, any>;
  const actionRaw = String(value.action ?? '').split('#')[0].split('?')[0].replace(/^\/+/, '');
  if (!actionRaw) throw new Error('share_target.action is required');
  const action = normalize(actionRaw);
  if (!exists(action) || !/\.html?$/i.test(action)) throw new Error(`share_target.action must be an HTML file in the package: ${action}`);
  if (value.method !== undefined && !['GET', 'POST'].includes(String(value.method).toUpperCase())) throw new Error('share_target.method must be GET or POST');
  const params = value.params && typeof value.params === 'object' ? value.params : {};
  const out: ManifestShareTarget = { action, params: {} };
  for (const key of ['title', 'text', 'url'] as const) {
    const name = param(params[key], key);
    if (name) out.params[key] = name;
  }
  if (params.files !== undefined) {
    const list = Array.isArray(params.files) ? params.files : [params.files];
    out.files = list.slice(0, 8).map((file: any) => {
      const name = param(file?.name, 'files.name');
      if (!name) throw new Error('share_target.params.files needs a name');
      const acceptList = (Array.isArray(file?.accept) ? file.accept : [file?.accept]).filter((item: unknown) => item !== undefined && item !== null).map(String).slice(0, 32);
      if (acceptList.length === 0 || acceptList.some((item: string) => !ACCEPT_RE.test(item))) throw new Error('share_target.params.files.accept must list MIME types or extensions');
      return { name, accept: acceptList.map((item: string) => item.toLowerCase()) };
    });
  }
  if (!out.params.title && !out.params.text && !out.params.url && !out.files?.length) throw new Error('share_target.params must name at least one of title, text, url or files');
  return out;
}

function accepts(accept: string[], file: SharedFileInfo): boolean {
  const type = file.type.toLowerCase();
  const name = file.name.toLowerCase();
  return accept.some((entry) => entry.startsWith('.') ? name.endsWith(entry)
    : entry.endsWith('/*') ? type.startsWith(entry.slice(0, -1)) : type === entry);
}

/** Whether an app's share_target can take this share (every file accepted; some text field for text). */
export function shareTargetAccepts(target: ManifestShareTarget, share: PendingShare): boolean {
  if (share.files.length > 0) {
    if (!target.files?.length) return false;
    if (!share.files.every((file) => target.files!.some((entry) => accepts(entry.accept, file)))) return false;
  }
  const hasText = Boolean(share.title || share.text || share.url);
  if (hasText && share.files.length === 0) return Boolean(target.params.title || target.params.text || target.params.url);
  return true;
}

/** The query the action page opens with (`?title=..&text=..&url=..`, only the fields it names). */
export function shareTargetQuery(target: ManifestShareTarget, share: Pick<PendingShare, 'title' | 'text' | 'url'>): string {
  const search = new URLSearchParams();
  let text = share.text ?? '';
  // An app without a url param still gets the link: in its text, as Chrome does.
  if (share.url && !target.params.url) text = text ? `${text} ${share.url}` : share.url;
  if (target.params.title && share.title) search.append(target.params.title, share.title.slice(0, 1000));
  if (target.params.text && text) search.append(target.params.text, text.slice(0, 4000));
  if (target.params.url && share.url) search.append(target.params.url, share.url.slice(0, 2000));
  const query = search.toString();
  return query ? `?${query}` : '';
}

export type ShareCandidate = { id: string; name: string; shareTarget: ManifestShareTarget };
export type ShareTargetRouterDeps = {
  /** Installed apps with a share_target that are turned on and do not block shareTarget. */
  candidates: () => Promise<ShareCandidate[]>;
  /** Open the app at its action page. */
  launch: (appId: string, start: { path: string; query: string }) => Promise<void>;
};

type Routed = { shareId: string; files: SharedFileInfo[]; appId: string; sessionId?: string; listed: boolean; expires: number };
const awaitingByApp = new Map<string, Routed>();
const bySession = new Map<string, Routed>();

function discard(shareId: string): void {
  try { void webPlatformPlugin().shareTargetDiscard({ shareId }).catch(() => undefined); } catch { /* no plugin */ }
}

function expireAwaiting(): void {
  const now = Date.now();
  for (const [appId, routed] of Array.from(awaitingByApp)) if (routed.expires < now) { awaitingByApp.delete(appId); discard(routed.shareId); }
}

function normalizePending(raw: any): PendingShare | undefined {
  if (!raw || typeof raw.shareId !== 'string' || !/^[A-Za-z0-9-]{8,64}$/.test(raw.shareId)) return undefined;
  const text = (value: unknown, max: number) => typeof value === 'string' && value ? value.slice(0, max) : undefined;
  const files = (Array.isArray(raw.files) ? raw.files : []).slice(0, 10).map((file: any) => ({
    name: String(file?.name ?? 'file').slice(0, 255), type: String(file?.type ?? 'application/octet-stream').slice(0, 255), size: Math.max(0, Number(file?.size) || 0),
  }));
  return { shareId: raw.shareId, title: text(raw.title, 1000), text: text(raw.text, 4000), url: text(raw.url, 2000), files };
}

/**
 * Routes shares from other Android apps to the mini app the user picks. Call once when the
 * host starts; returns the stopper.
 */
export function startShareTargetRouter(deps: ShareTargetRouterDeps): () => void {
  if (!Capacitor.isPluginAvailable('NativeKitWebPlatform')) return () => undefined;
  let busy = false;
  let again = false;
  const check = async (): Promise<void> => {
    if (busy) { again = true; return; }
    busy = true;
    try {
      do {
        again = false;
        expireAwaiting();
        const share = normalizePending((await webPlatformPlugin().shareTargetPending())?.share);
        if (!share) continue;
        const candidates = (await deps.candidates().catch(() => [] as ShareCandidate[])).filter((app) => shareTargetAccepts(app.shareTarget, share));
        let picked: string | undefined;
        try {
          const answer: any = await webPlatformPlugin().shareTargetChoose({ shareId: share.shareId, apps: candidates.map((app) => ({ id: app.id, name: app.name })) });
          picked = typeof answer?.appId === 'string' ? answer.appId : undefined;
        } catch { picked = undefined; }
        const app = candidates.find((candidate) => candidate.id === picked);
        if (!app) { discard(share.shareId); continue; }
        const previous = awaitingByApp.get(app.id);
        if (previous) discard(previous.shareId);
        if (share.files.length > 0) awaitingByApp.set(app.id, { shareId: share.shareId, files: share.files, appId: app.id, listed: false, expires: Date.now() + SHARE_TTL_MS });
        else discard(share.shareId);
        try { await deps.launch(app.id, { path: app.shareTarget.action, query: shareTargetQuery(app.shareTarget, share) }); }
        catch { const routed = awaitingByApp.get(app.id); if (routed?.shareId === share.shareId) { awaitingByApp.delete(app.id); discard(share.shareId); } }
      } while (again);
    } catch { /* the next incoming event retries */ } finally { busy = false; }
  };
  const remove = onPlatformEvent('shareTarget', 'incoming', () => { void check(); });
  // The share-sheet entry is shown only while an installed mini app can receive shares.
  let lastEnabled: boolean | undefined;
  const syncEntry = async (): Promise<void> => {
    try {
      const enabled = (await deps.candidates()).some((app) => !!app.shareTarget);
      if (enabled === lastEnabled) return;
      const plugin: any = webPlatformPlugin();
      if (typeof plugin.shareTargetSetEnabled !== 'function') return;
      await plugin.shareTargetSetEnabled({ enabled });
      lastEnabled = enabled;
    } catch { /* kept as it was; the next sync retries */ }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') void syncEntry(); };
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('nativekit-apps-changed', onVisible);
  void syncEntry();
  void check();
  return () => { remove(); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('nativekit-apps-changed', onVisible); };
}

function routedFor(session: WebApiSession): Routed | undefined {
  const own = bySession.get(session.id);
  if (own) return own;
  expireAwaiting();
  const waiting = awaitingByApp.get(session.app.id);
  if (!waiting) return undefined;
  awaitingByApp.delete(session.app.id);
  waiting.sessionId = session.id;
  bySession.set(session.id, waiting);
  return waiting;
}

export const shareTargetFeature: WebApiFeature = {
  id: 'shareTarget',
  shims: ['NativeKit.shareTarget'],
  methods: () => ({
    'shareTarget.files': {
      capability: 'shareTarget',
      run: async (context) => {
        const session = requireSession(context);
        const routed = routedFor(session);
        if (!routed || routed.listed) return { files: [] };
        routed.listed = true;
        return { files: routed.files.map((file, index) => ({ index, name: file.name, type: file.type, size: file.size })) };
      },
    },
    'shareTarget.read': {
      capability: 'shareTarget',
      run: async (context, [options]) => {
        const session = requireSession(context);
        const routed = bySession.get(session.id);
        if (!routed || !routed.listed) throw webApiError('NOT_FOUND', 'No shared files for this session');
        const index = Number(options?.index);
        const offset = Number(options?.offset ?? 0);
        if (!Number.isInteger(index) || index < 0 || index >= routed.files.length) throw webApiError('NOT_FOUND', 'No such shared file');
        if (!Number.isInteger(offset) || offset < 0) throw webApiError('TYPE', 'offset must be a non-negative integer');
        const result: any = await webPlatformPlugin().shareTargetRead({ shareId: routed.shareId, index, offset, length: CHUNK });
        return { data: typeof result?.data === 'string' ? result.data : '', eof: result?.eof === true };
      },
    },
  }),
  release: (session) => {
    const routed = bySession.get(session.id);
    if (!routed) return;
    bySession.delete(session.id);
    discard(routed.shareId);
  },
  shim: String.raw`
    {
      const target = kit().shareTarget || (kit().shareTarget = {});
      let taken = null;
      target.files = () => {
        if (taken) return taken.then(() => []);
        taken = callDom('shareTarget.files', [], 'NotAllowedError').then(async (result) => {
          const out = [];
          for (const file of (result && result.files) || []) {
            const parts = [];
            let offset = 0;
            for (;;) {
              const chunk = await callDom('shareTarget.read', [{ index: file.index, offset }], 'NotReadableError');
              const bytes = b64ToBytes(chunk && chunk.data);
              if (bytes.byteLength) parts.push(bytes);
              offset += bytes.byteLength;
              if (!chunk || chunk.eof || bytes.byteLength === 0) break;
            }
            out.push(new File(parts, file.name, { type: file.type }));
          }
          return out;
        });
        return taken;
      };
    }
`,
};
