/**
 * Shared host-side pieces of the mini-app web-platform APIs (see WEB_API_TODO.md).
 *
 * Each feature module (bridge/web-api/<feature>.ts) contributes:
 * - broker methods (host JS, run after authorize(): native policy gate, own-origin check,
 *   trusted prompt for entry calls, handle check for follow-up calls),
 * - `@subscribe` listeners for its events,
 * - its page shim source (standard API names, injected after the NativeKit bootstrap),
 * - a release hook that frees what a closed session still holds.
 *
 * The policy data (capability, method -> capability, handle keys, prompt texts) stays in
 * mini-app-native-policy.ts like every other capability, so the generated Java/Swift tables
 * come from one place; a test checks the two agree.
 */
import { Capacitor } from '@capacitor/core';
import { NativeKitIsolatedBrowser, NativeKitWebPlatform, type NativeKitWebPlatformPlugin } from '@nativekit/isolated-browser';

export type WebApiSession = { id: string; app: { id: string; manifest?: any }; renderer: 'iframe' | 'isolated'; nativeOrigin?: string };
export type WebApiContext = { app: { id: string; manifest?: any }; policy?: any; session?: WebApiSession; callId?: number };
export type WebApiMethod = { capability: any; run: (context: WebApiContext, args: any[]) => Promise<any> | any };
export type WebApiEmit = (payload: any) => void;
export type WebApiListener = { capability: any; setup: () => Promise<any> | any };

export interface WebApiFeature {
  /** Item id in WEB_API_TODO.md. */
  id: string;
  /** Standard API names the shim provides (WEB_API_SHIMS). */
  shims: readonly string[];
  /** Broker methods, created once per method table. */
  methods?: (nativeKit: any) => Record<string, WebApiMethod>;
  /** `@subscribe` events of this feature (event name -> listener). */
  listeners?: (nativeKit: any, session: WebApiSession, emit: WebApiEmit, options: any) => Record<string, WebApiListener>;
  /** Broker methods that wait for the user (pickers, choosers): the page waits longer for them. */
  longMethods?: readonly string[];
  /** Page shim: a block of statements run inside the shim IIFE, after the prelude. */
  shim: string;
  /** Frees what a closed session still holds (native resources, handles). */
  release?: (session: WebApiSession) => Promise<void> | void;
}

/** An error whose `code` the page shim maps to a DOMException name. */
export function webApiError(code: WebApiErrorCode, message: string): Error {
  return Object.assign(new Error(message), { name: 'NativeKitWebApiError', code });
}

/** Error codes shared by host JS, the native plugin and the page shim prelude. */
export type WebApiErrorCode =
  | 'NOT_SUPPORTED' | 'INVALID_STATE' | 'NOT_FOUND' | 'ABORTED' | 'NOT_ALLOWED' | 'SECURITY'
  | 'NETWORK' | 'NOT_READABLE' | 'DATA' | 'TYPE_MISMATCH' | 'QUOTA' | 'TYPE' | 'OPERATION'
  | 'INVALID_MODIFICATION' | 'NO_MODIFICATION';

export function requireSession(context: WebApiContext): WebApiSession {
  const session = context.session;
  if (!session || session.renderer !== 'isolated' || session.app.id !== context.app.id) {
    throw webApiError('SECURITY', 'Web platform APIs are only available to the app in its isolated renderer');
  }
  return session;
}

/** The host-process web-platform plugin, or NotSupported when the build has none (web/dev). */
export function webPlatformPlugin(): NativeKitWebPlatformPlugin {
  if (!Capacitor.isPluginAvailable('NativeKitWebPlatform')) throw webApiError('NOT_SUPPORTED', 'This device does not support this web API');
  return NativeKitWebPlatform;
}

export function isolatedBrowserPlugin(): any {
  if (!Capacitor.isPluginAvailable('NativeKitIsolatedBrowser')) throw webApiError('NOT_SUPPORTED', 'This device does not support this web API');
  return NativeKitIsolatedBrowser;
}

/** Apply a window-level state to the session's slot (wake lock, orientation, PiP, NFC). */
export async function slotControl(session: WebApiSession, action: string, args: Record<string, unknown> = {}): Promise<any> {
  return isolatedBrowserPlugin().slotControl({ sessionId: session.id, action, args });
}

/**
 * Per-session handles: a random id the page holds for something the user granted in this
 * session (a picked file, a connected device). Follow-up calls (MINI_APP_HANDLE_POLICY_KEYS)
 * must name a handle of their own session and kind, or they fail with NotFound.
 */
type HandleEntry = { kind: string; value: any };
const sessionHandles = new Map<string, Map<string, HandleEntry>>();
/** Large folders are walked handle by handle (a child handle each), so 512 was too few. */
export const MAX_HANDLES_PER_SESSION = 4096;

export function putHandle(session: WebApiSession, kind: string, value: any): string {
  let handles = sessionHandles.get(session.id);
  if (!handles) { handles = new Map(); sessionHandles.set(session.id, handles); }
  if (handles.size >= MAX_HANDLES_PER_SESSION) throw webApiError('QUOTA', 'Too many open handles');
  const id = `${kind}_${crypto.randomUUID().replaceAll('-', '')}`;
  handles.set(id, { kind, value });
  return id;
}

export function getHandle<T = any>(session: WebApiSession, kind: string, id: unknown): T {
  const entry = typeof id === 'string' ? sessionHandles.get(session.id)?.get(id) : undefined;
  if (!entry || entry.kind !== kind) throw webApiError('NOT_FOUND', 'The handle is not valid in this session');
  return entry.value as T;
}

export function findHandles<T = any>(session: WebApiSession, kind: string): Array<[string, T]> {
  return Array.from(sessionHandles.get(session.id)?.entries() ?? []).filter(([, entry]) => entry.kind === kind).map(([id, entry]) => [id, entry.value as T]);
}

export function dropHandle(session: WebApiSession, id: unknown): void {
  if (typeof id === 'string') sessionHandles.get(session.id)?.delete(id);
}

export function dropSessionHandles(sessionId: string): void {
  sessionHandles.delete(sessionId);
}

/** One running operation per session and kind (a picker, a share sheet): InvalidState otherwise. */
const running = new Set<string>();
export async function exclusive<T>(session: WebApiSession, kind: string, action: () => Promise<T>): Promise<T> {
  const key = `${session.id}\u0000${kind}`;
  if (running.has(key)) throw webApiError('INVALID_STATE', `A ${kind} request is already in progress`);
  running.add(key);
  try { return await action(); } finally { running.delete(key); }
}

export function boundedText(value: unknown, max: number, label: string): string {
  const text = String(value ?? '');
  if (text.length > max) throw webApiError('TYPE', `${label} is longer than ${max} characters`);
  return text;
}

export function boundedInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

/**
 * Slot window events (isolatedBrowserSlotEvent): app-browser.ts checks the event's session
 * and app against its own session record, then hands it here. A feature only acts on events
 * of a session it is currently serving (a live subscription or a pending call), so an
 * unsolicited event from a slot reaches nobody.
 */
type SlotEventHandler = (sessionId: string, data: any) => void;
const slotEventHandlers = new Map<string, Set<SlotEventHandler>>();
export function onSlotEvent(event: string, handler: SlotEventHandler): () => void {
  let handlers = slotEventHandlers.get(event);
  if (!handlers) { handlers = new Set(); slotEventHandlers.set(event, handlers); }
  handlers.add(handler);
  return () => { handlers?.delete(handler); };
}
export function dispatchSlotEvent(sessionId: string, event: string, data: any): void {
  for (const handler of slotEventHandlers.get(event) ?? []) { try { handler(sessionId, data ?? {}); } catch { /* one feature never breaks another */ } }
}
