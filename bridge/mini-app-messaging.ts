/**
 * Inter-mini-app messaging (Architecture Paper section 9, audit gap #3).
 *
 * Mini apps never talk to each other directly: every message goes through the broker,
 * which stamps the true sender, checks both manifests and the user's policy, delivers to
 * the target's isolated session, correlates replies, and audits the route. This module is
 * the router; bridge/app-browser.ts wires it to sessions, policy and audit.
 *
 * Rules enforced here (each one closes a specific attack):
 *  - The sender id is the broker's record of the calling session, never a field the sender
 *    supplies, so an app cannot pose as another app.                       (spoofing)
 *  - The sender must declare `messaging.sends: [{to, topic}]`, and the target must declare
 *    `messaging.accepts: [{from, topic}]` for that exact pair. No wildcards. (confused deputy)
 *  - The user decides each route under the key msg:<from>><to>:<topic> (decided natively
 *    before this router runs; see mini-app-native-policy.ts).               (consent)
 *  - A target that is not installed, disabled, not running, not listening, or that does
 *    not accept the route all fail with the same MESSAGE_UNAVAILABLE, so a sender cannot
 *    probe which other apps the user has installed.                        (enumeration)
 *  - Payloads are plain JSON, size-bounded; per-route and per-target inbound rates and the
 *    number of open requests per sender are capped.                        (flooding / DoS)
 *  - Request ids are broker-generated random UUIDs. A reply is accepted only from the very
 *    session the request was delivered to, once, before the timeout.       (reply forgery)
 *  - Pending requests die with either session.                             (dangling state)
 */

import { isMiniAppId, isMiniAppTopic, messagePolicyKey, identityPolicyKey } from './mini-app-native-policy';
import { declaredSharePolicyKeys, type ManifestSharing } from './mini-app-data-sharing';

export type MessagingRoute = { to: string; topic: string };
export type MessagingAccept = { from: string; topic: string };
export type ManifestMessaging = { sends: MessagingRoute[]; accepts: MessagingAccept[] };

export const MESSAGING_MAX_ROUTES = 32;
export type MessagingLimits = {
  maxPayloadBytes: number;
  requestTimeoutMs: number;
  maxRequestTimeoutMs: number;
  perRoutePerMinute: number;
  perTargetInboundPerMinute: number;
  maxPendingPerSender: number;
  /** Mailbox (apps.send with queue): messages kept for a target that is not running. */
  mailboxMaxPerRoute: number;
  mailboxMaxPerTarget: number;
  mailboxMaxTotal: number;
  mailboxMaxBytesPerTarget: number;
  mailboxTtlMs: number;
  /** Launch-on-message: how many "Open <App>?" prompts one sender may raise per minute. */
  launchPromptsPerSenderPerMinute: number;
  /** After the user declines opening a target for a sender, no new prompt for this long. */
  launchDeclineCooldownMs: number;
  /** A launch attempt that fails answers no faster than this, so timing does not reveal installs. */
  launchMinFailureMs: number;
};
export const MESSAGING_DEFAULTS: Readonly<MessagingLimits> = Object.freeze({
  maxPayloadBytes: 64 * 1024,
  requestTimeoutMs: 30_000,
  maxRequestTimeoutMs: 110_000,
  perRoutePerMinute: 60,
  perTargetInboundPerMinute: 120,
  maxPendingPerSender: 16,
  mailboxMaxPerRoute: 20,
  mailboxMaxPerTarget: 50,
  mailboxMaxTotal: 500,
  mailboxMaxBytesPerTarget: 256 * 1024,
  mailboxTtlMs: 24 * 60 * 60 * 1000,
  launchPromptsPerSenderPerMinute: 3,
  launchDeclineCooldownMs: 60_000,
  launchMinFailureMs: 1_500,
});

function messagingError(code: string, message: string): Error {
  return Object.assign(new Error(message), { name: 'NativeKitMessagingError', code });
}

function parseRoutes<T extends 'to' | 'from'>(value: unknown, peerKey: T, label: string, selfId: string): Array<Record<T, string> & { topic: string }> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`messaging.${label} must be an array`);
  if (value.length > MESSAGING_MAX_ROUTES) throw new Error(`messaging.${label} lists more than ${MESSAGING_MAX_ROUTES} routes`);
  const seen = new Set<string>();
  const routes: Array<Record<T, string> & { topic: string }> = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`messaging.${label} entries must be objects`);
    const peer = (entry as Record<string, unknown>)[peerKey];
    const topic = (entry as Record<string, unknown>).topic;
    if (!isMiniAppId(peer)) throw new Error(`messaging.${label}[].${peerKey} must be a mini-app id`);
    if (peer === selfId) throw new Error(`messaging.${label}[].${peerKey} cannot be the app itself`);
    if (!isMiniAppTopic(topic)) throw new Error(`messaging.${label}[].topic must be a lowercase topic like "fees.dues"`);
    const key = `${peer}\u0000${topic}`;
    if (seen.has(key)) continue;
    seen.add(key);
    routes.push({ [peerKey]: peer, topic } as Record<T, string> & { topic: string });
  }
  return routes;
}

/** Validates the manifest `messaging` block. Undefined when the app does not message. */
export function parseManifestMessaging(value: unknown, selfId: string): ManifestMessaging | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('messaging must be an object');
  const raw = value as Record<string, unknown>;
  const unknownKeys = Object.keys(raw).filter((key) => key !== 'sends' && key !== 'accepts');
  if (unknownKeys.length) throw new Error(`Unknown messaging fields: ${unknownKeys.join(', ')}`);
  const sends = parseRoutes(raw.sends, 'to', 'sends', selfId);
  const accepts = parseRoutes(raw.accepts, 'from', 'accepts', selfId);
  if (!sends.length && !accepts.length) return undefined;
  return { sends, accepts };
}

/**
 * Every keyed policy key a manifest declares. Native blocks any keyed call whose key is not
 * in this list, so a package cannot even raise a prompt for a route it did not declare.
 */
export function declaredPolicyKeys(manifest: { id: string; messaging?: ManifestMessaging; identity?: { services: Array<{ service: string }> }; sharing?: ManifestSharing }): string[] {
  const keys = new Set<string>();
  for (const route of manifest.messaging?.sends ?? []) keys.add(messagePolicyKey(manifest.id, route.to, route.topic));
  for (const entry of manifest.identity?.services ?? []) keys.add(identityPolicyKey(entry.service));
  for (const key of declaredSharePolicyKeys(manifest.id, manifest.sharing)) keys.add(key);
  return Array.from(keys).sort();
}

export function boundedMessagePayload(value: unknown, maxBytes: number): unknown {
  if (value === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(value);
  } catch {
    throw messagingError('MESSAGE_INVALID', 'Message payload must be plain JSON');
  }
  if (text === undefined) throw messagingError('MESSAGE_INVALID', 'Message payload must be plain JSON');
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw messagingError('MESSAGE_TOO_LARGE', `Message payload exceeds ${maxBytes} bytes`);
  // Re-parse: the target receives a structural copy with no prototypes, getters or functions.
  return JSON.parse(text);
}

export type MessageEnvelope = {
  v: 1;
  id: string;
  from: string;
  to: string;
  topic: string;
  payload: unknown;
  expectsReply: boolean;
  sentAt: string;
};

export type MessageReply = { id: string; from: string; topic: string; payload: unknown };

/** A live target session, as the host resolves it. */
export type MessageTarget = {
  appId: string;
  sessionId: string;
  accepts: MessagingAccept[];
  deliver: (envelope: MessageEnvelope) => void;
};

export type MessageSender = { appId: string; sessionId: string; sends: MessagingRoute[] };

export type SendOptions = {
  expectReply: boolean;
  timeoutMs?: unknown;
  /** Ask the user to open the target when it is not running (apps.request defaults to true). */
  open?: unknown;
  /** apps.send only: keep the message host-side until the target opens. */
  queue?: unknown;
};

/** Reads the developer-facing apps.send / apps.request options. */
export function parseSendOptions(value: unknown, expectReply: boolean): SendOptions {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  if (raw.open !== undefined && typeof raw.open !== 'boolean') throw messagingError('MESSAGE_INVALID', 'open must be a boolean');
  if (raw.queue !== undefined && typeof raw.queue !== 'boolean') throw messagingError('MESSAGE_INVALID', 'queue must be a boolean');
  if (expectReply && raw.queue === true) throw messagingError('MESSAGE_INVALID', 'Only apps.send can be queued; a request needs a running target');
  return { expectReply, timeoutMs: raw.timeoutMs, open: raw.open ?? expectReply, queue: raw.queue === true };
}

type Queued = { envelope: MessageEnvelope; bytes: number; expiresAt: number };

/** Sender id of messages the host itself sends (agent tools): never a valid mini-app id. */
export const HOST_AGENT_SENDER = 'nativekit:host';

/** On-disk mailbox: the host persists queued messages so a restart does not lose them. */
export type MailboxStore = {
  load: () => Promise<unknown> | unknown;
  save: (snapshot: { v: 1; entries: Queued[] }) => Promise<void> | void;
};

function restoredEntries(raw: unknown, at: number): Queued[] {
  const list = raw && typeof raw === 'object' && (raw as any).v === 1 && Array.isArray((raw as any).entries) ? (raw as any).entries as unknown[] : [];
  const out: Queued[] = [];
  for (const item of list) {
    const entry = item as any;
    const envelope = entry?.envelope;
    if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || typeof envelope.id !== 'string' || !envelope.id) continue;
    if (!(isMiniAppId(envelope.from) || envelope.from === HOST_AGENT_SENDER) || !isMiniAppId(envelope.to) || !isMiniAppTopic(envelope.topic)) continue;
    if (envelope.expectsReply !== false || typeof envelope.sentAt !== 'string') continue;
    if (typeof entry.bytes !== 'number' || typeof entry.expiresAt !== 'number' || entry.expiresAt <= at) continue;
    out.push({ envelope: { v: 1, id: envelope.id, from: envelope.from, to: envelope.to, topic: envelope.topic, payload: envelope.payload, expectsReply: false, sentAt: envelope.sentAt }, bytes: entry.bytes, expiresAt: entry.expiresAt });
  }
  return out;
}

export type MessageAuditEvent = {
  appId: string;
  direction: 'delivered' | 'replied';
  peer: string;
  topic: string;
  outcome: 'success' | 'error';
  error?: string;
};

type Pending = {
  id: string;
  from: string;
  to: string;
  topic: string;
  senderSessionId: string;
  targetSessionId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (reply: MessageReply) => void;
  reject: (error: Error) => void;
};

export type MessageRouterOptions = {
  /** Resolves a target only when it is installed, enabled, running and listening. */
  resolveTarget: (appId: string) => Promise<MessageTarget | undefined> | MessageTarget | undefined;
  /**
   * Launch-on-message (WeChat navigateToMiniProgram hand-off): the host shows its own
   * trusted "Open <App>?" prompt and, when the user agrees, opens the target and resolves
   * it once it is running and listening. Undefined when the user declined, the app is not
   * installed or not enabled, or the launch failed; the router answers all of these with
   * the same MESSAGE_UNAVAILABLE. 'declined' lets the router apply its cool-down.
   */
  launchTarget?: (appId: string, sender: MessageSender) => Promise<MessageTarget | 'declined' | undefined>;
  /**
   * Mailbox delivery check, run again when a queued message is delivered: the target is
   * installed and enabled, both manifests still declare the route, and the user still
   * allows it. Messages that fail it are dropped silently.
   */
  mailboxAllowed?: (message: MessageEnvelope) => Promise<boolean> | boolean;
  /** Persists the mailbox (host storage). Without it the mailbox lives in memory only. */
  mailboxStore?: MailboxStore;
  /**
   * Host-originated messages (from HOST_AGENT_SENDER): may this app receive this topic?
   * The host answers from the app's verified agent manifest (notify / hidden-launch topics).
   */
  hostTopicAllowed?: (appId: string, topic: string) => Promise<boolean> | boolean;
  limits?: Partial<MessagingLimits>;
  now?: () => number;
  randomId?: () => string;
  audit?: (event: MessageAuditEvent) => void;
};

class WindowCounter {
  private hits = new Map<string, number[]>();
  constructor(private readonly windowMs: number, private readonly now: () => number) {}
  take(key: string, limit: number): boolean {
    const cutoff = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((at) => at > cutoff);
    if (list.length >= limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(this.now());
    this.hits.set(key, list);
    return true;
  }
  forget(predicate: (key: string) => boolean): void {
    for (const key of Array.from(this.hits.keys())) if (predicate(key)) this.hits.delete(key);
  }
}

export function createMessageRouter(options: MessageRouterOptions) {
  const limits: MessagingLimits = { ...MESSAGING_DEFAULTS, ...(options.limits ?? {}) };
  const now = options.now ?? (() => Date.now());
  const randomId = options.randomId ?? (() => crypto.randomUUID());
  const pending = new Map<string, Pending>();
  const routeCounter = new WindowCounter(60_000, now);
  const inboundCounter = new WindowCounter(60_000, now);
  const audit = (event: MessageAuditEvent) => {
    try { options.audit?.(event); } catch { /* audit must never break delivery */ }
  };
  const unavailable = () => messagingError('MESSAGE_UNAVAILABLE', 'The target app is not available for this message');
  const mailbox = new Map<string, Queued[]>();
  const launchCounter = new WindowCounter(60_000, now);
  const declinedUntil = new Map<string, number>();
  const launching = new Map<string, Promise<MessageTarget | 'declined' | undefined>>();
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));

  // Persistence: every change is written (serialized, latest state wins); restore runs once at start.
  let saveChain: Promise<void> = Promise.resolve();
  let saveQueued = false;
  function persist(): void {
    if (!options.mailboxStore || saveQueued) return;
    saveQueued = true;
    saveChain = saveChain.then(async () => {
      saveQueued = false;
      const entries = Array.from(mailbox.values()).flat();
      try { await options.mailboxStore!.save({ v: 1, entries }); } catch { /* keep in memory; next change retries */ }
    });
  }
  const ready: Promise<void> = (async () => {
    if (!options.mailboxStore) return;
    let raw: unknown;
    try { raw = await options.mailboxStore.load(); } catch { return; }
    const restored = restoredEntries(raw, now());
    if (!restored.length) return;
    const seen = new Set(Array.from(mailbox.values()).flat().map((entry) => entry.envelope.id));
    for (const entry of restored) {
      if (seen.has(entry.envelope.id)) continue;
      const list = mailbox.get(entry.envelope.to) ?? [];
      if (list.length >= limits.mailboxMaxPerTarget) continue;
      // Restored (older) messages go before anything queued since start.
      list.unshift(entry);
      list.sort((a, b) => a.expiresAt - b.expiresAt);
      mailbox.set(entry.envelope.to, list);
    }
    persist();
  })();

  function pruneMailbox(): void {
    const at = now();
    let changed = false;
    for (const [to, list] of Array.from(mailbox.entries())) {
      const live = list.filter((entry) => entry.expiresAt > at);
      if (live.length !== list.length) changed = true;
      if (live.length) mailbox.set(to, live); else mailbox.delete(to);
    }
    if (changed) persist();
  }

  /** Queues a message for a target that is not running. Over-limit messages evict the oldest of the same route. */
  function enqueue(envelope: MessageEnvelope): void {
    pruneMailbox();
    const bytes = new TextEncoder().encode(JSON.stringify(envelope.payload)).byteLength;
    // Work on a copy: a rejected message leaves the queue exactly as it was.
    const list = [...(mailbox.get(envelope.to) ?? [])];
    const sameRoute = (entry: Queued) => entry.envelope.from === envelope.from && entry.envelope.topic === envelope.topic;
    if (list.filter(sameRoute).length >= limits.mailboxMaxPerRoute) list.splice(list.findIndex(sameRoute), 1);
    const others = Array.from(mailbox.entries()).reduce((sum, [to, items]) => to === envelope.to ? sum : sum + items.length, 0);
    const over = () => list.length >= limits.mailboxMaxPerTarget
      || list.reduce((sum, entry) => sum + entry.bytes, 0) + bytes > limits.mailboxMaxBytesPerTarget
      || others + list.length >= limits.mailboxMaxTotal;
    // When full, only this sender's own oldest messages to this target make room, never another sender's.
    while (over()) {
      const index = list.findIndex((entry) => entry.envelope.from === envelope.from);
      if (index < 0) throw messagingError('RATE_LIMITED', 'Too many messages are waiting for apps that are not open');
      list.splice(index, 1);
    }
    list.push({ envelope, bytes, expiresAt: now() + limits.mailboxTtlMs });
    mailbox.set(envelope.to, list);
    persist();
  }

  /**
   * The target opened and is listening: deliver what is queued for it, oldest first,
   * after checking each message again against the manifests and the user's policy.
   */
  async function deliverQueued(target: MessageTarget): Promise<number> {
    await ready;
    pruneMailbox();
    const list = mailbox.get(target.appId);
    if (!list?.length) return 0;
    mailbox.delete(target.appId);
    persist();
    let delivered = 0;
    for (const entry of list) {
      const { envelope } = entry;
      let allowed = false;
      try {
        allowed = envelope.from === HOST_AGENT_SENDER
          ? (options.hostTopicAllowed ? await options.hostTopicAllowed(target.appId, envelope.topic) === true : false)
          : target.accepts.some((accept) => accept.from === envelope.from && accept.topic === envelope.topic)
            && (options.mailboxAllowed ? await options.mailboxAllowed(envelope) : false);
      } catch { allowed = false; }
      if (!allowed) {
        audit({ appId: target.appId, direction: 'delivered', peer: envelope.from, topic: envelope.topic, outcome: 'error', error: 'queued message no longer allowed' });
        continue;
      }
      try {
        target.deliver(envelope);
        delivered += 1;
        audit({ appId: target.appId, direction: 'delivered', peer: envelope.from, topic: envelope.topic, outcome: 'success' });
      } catch {
        audit({ appId: target.appId, direction: 'delivered', peer: envelope.from, topic: envelope.topic, outcome: 'error', error: 'delivery failed' });
      }
    }
    return delivered;
  }

  /** Launch-on-message: one prompt per target at a time, rate-limited, uniform failure timing. */
  async function launch(to: string, sender: MessageSender): Promise<MessageTarget | undefined> {
    if (!options.launchTarget) return undefined;
    const started = now();
    const coolKey = `${sender.appId}>${to}`;
    const fail = async () => {
      await sleep(limits.launchMinFailureMs - (now() - started));
      return undefined;
    };
    if ((declinedUntil.get(coolKey) ?? 0) > now()) return fail();
    if (!launchCounter.take(sender.appId, limits.launchPromptsPerSenderPerMinute)) throw messagingError('RATE_LIMITED', 'Too many requests to open other apps; try again shortly');
    let attempt = launching.get(to);
    if (!attempt) {
      attempt = Promise.resolve().then(() => options.launchTarget!(to, sender)).catch(() => undefined);
      launching.set(to, attempt);
      attempt.finally(() => { if (launching.get(to) === attempt) launching.delete(to); }).catch(() => undefined);
    }
    const result = await attempt;
    if (result === 'declined') {
      declinedUntil.set(coolKey, now() + limits.launchDeclineCooldownMs);
      return fail();
    }
    if (!result) return fail();
    return result;
  }

  async function send(sender: MessageSender, to: unknown, topic: unknown, payload: unknown, sendOptions: SendOptions): Promise<MessageReply | { id: string; delivered: true } | { id: string; queued: true }> {
    if (!isMiniAppId(to)) throw messagingError('MESSAGE_INVALID', 'Message target must be a mini-app id');
    if (!isMiniAppTopic(topic)) throw messagingError('MESSAGE_INVALID', 'Message topic must be a lowercase topic like "fees.dues"');
    if (to === sender.appId) throw messagingError('MESSAGE_INVALID', 'An app cannot message itself through the broker');
    if (!sender.sends.some((route) => route.to === to && route.topic === topic)) {
      // The caller's own manifest: a clear developer error, no information about other apps.
      throw messagingError('MESSAGE_NOT_DECLARED', `messaging.sends does not declare ${to} / ${topic}`);
    }
    const body = boundedMessagePayload(payload, limits.maxPayloadBytes);
    if (!routeCounter.take(`${sender.appId}>${to}:${topic}`, limits.perRoutePerMinute)) throw messagingError('RATE_LIMITED', 'Too many messages on this route; try again shortly');
    let timeoutMs = limits.requestTimeoutMs;
    if (sendOptions.expectReply) {
      if (sendOptions.timeoutMs !== undefined) {
        const value = Number(sendOptions.timeoutMs);
        if (!Number.isFinite(value)) throw messagingError('MESSAGE_INVALID', 'timeoutMs must be a number');
        timeoutMs = Math.min(limits.maxRequestTimeoutMs, Math.max(1_000, Math.floor(value)));
      }
      let open = 0;
      for (const entry of pending.values()) if (entry.senderSessionId === sender.sessionId) open += 1;
      if (open >= limits.maxPendingPerSender) throw messagingError('RATE_LIMITED', 'Too many requests are waiting for replies');
    }

    const makeEnvelope = (): MessageEnvelope => ({
      v: 1,
      id: randomId(),
      from: sender.appId,
      to,
      topic,
      payload: body,
      expectsReply: sendOptions.expectReply,
      sentAt: new Date(now()).toISOString(),
    });
    let target = await options.resolveTarget(to);
    if (!target && !sendOptions.expectReply && sendOptions.queue === true) {
      // Mailbox: the same answer whether or not the target is installed. The host
      // checks the target, both manifests and the user's policy again at delivery,
      // and drops what fails, so queuing reveals nothing about other apps.
      const envelope = makeEnvelope();
      enqueue(envelope);
      return { id: envelope.id, queued: true };
    }
    if (!target && sendOptions.open === true) target = await launch(to, sender);
    if (!target || target.appId !== to || !target.accepts.some((entry) => entry.from === sender.appId && entry.topic === topic)) throw unavailable();
    if (!inboundCounter.take(to, limits.perTargetInboundPerMinute)) throw messagingError('RATE_LIMITED', 'The target app is receiving too many messages; try again shortly');

    const envelope: MessageEnvelope = {
      v: 1,
      id: randomId(),
      from: sender.appId,
      to,
      topic,
      payload: body,
      expectsReply: sendOptions.expectReply,
      sentAt: new Date(now()).toISOString(),
    };

    if (!sendOptions.expectReply) {
      try {
        target.deliver(envelope);
      } catch {
        audit({ appId: to, direction: 'delivered', peer: sender.appId, topic, outcome: 'error', error: 'delivery failed' });
        throw unavailable();
      }
      audit({ appId: to, direction: 'delivered', peer: sender.appId, topic, outcome: 'success' });
      return { id: envelope.id, delivered: true };
    }

    return new Promise<MessageReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(envelope.id)) reject(messagingError('MESSAGE_TIMEOUT', `${to} did not reply to ${topic} within ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(envelope.id, {
        id: envelope.id, from: sender.appId, to, topic,
        senderSessionId: sender.sessionId, targetSessionId: target.sessionId,
        timer, resolve, reject,
      });
      try {
        target.deliver(envelope);
        audit({ appId: to, direction: 'delivered', peer: sender.appId, topic, outcome: 'success' });
      } catch {
        clearTimeout(timer);
        pending.delete(envelope.id);
        audit({ appId: to, direction: 'delivered', peer: sender.appId, topic, outcome: 'error', error: 'delivery failed' });
        reject(unavailable());
      }
    });
  }

  /** The target answers a request. Only the session the request was delivered to may answer, once. */
  function reply(replier: { appId: string; sessionId: string }, id: unknown, payload: unknown, replyOptions?: unknown): { delivered: true } {
    const entry = typeof id === 'string' ? pending.get(id) : undefined;
    if (!entry || entry.targetSessionId !== replier.sessionId || entry.to !== replier.appId) {
      // Same answer for unknown, expired, already answered, and someone else's request.
      throw messagingError('MESSAGE_UNKNOWN_REQUEST', 'No open request with that id is addressed to this app');
    }
    const opts = replyOptions && typeof replyOptions === 'object' && !Array.isArray(replyOptions) ? replyOptions as Record<string, unknown> : {};
    const isError = opts.error === true;
    let body: unknown;
    try {
      body = boundedMessagePayload(payload, limits.maxPayloadBytes);
    } catch (error) {
      // A bad reply payload does not consume the request; the target may retry.
      throw error;
    }
    pending.delete(entry.id);
    clearTimeout(entry.timer);
    audit({ appId: entry.to, direction: 'replied', peer: entry.from, topic: entry.topic, outcome: isError ? 'error' : 'success' });
    if (isError) {
      const message = typeof body === 'string' ? body.slice(0, 300) : typeof (body as any)?.message === 'string' ? String((body as any).message).slice(0, 300) : 'The target app rejected the request';
      entry.reject(Object.assign(messagingError('MESSAGE_REJECTED', message), { data: body }));
    } else {
      entry.resolve({ id: entry.id, from: entry.to, topic: entry.topic, payload: body });
    }
    return { delivered: true };
  }

  /** A session ended: its open requests fail and requests it was asked to answer fail too. */
  function dropSession(sessionId: string): void {
    for (const entry of Array.from(pending.values())) {
      if (entry.senderSessionId !== sessionId && entry.targetSessionId !== sessionId) continue;
      pending.delete(entry.id);
      clearTimeout(entry.timer);
      entry.reject(entry.targetSessionId === sessionId ? unavailable() : messagingError('MESSAGE_CANCELLED', 'The sending session ended'));
    }
  }

  /** An app was disabled, removed, or lost its messaging permission. */
  function dropApp(appId: string): void {
    for (const entry of Array.from(pending.values())) {
      if (entry.from !== appId && entry.to !== appId) continue;
      pending.delete(entry.id);
      clearTimeout(entry.timer);
      entry.reject(entry.to === appId ? unavailable() : messagingError('MESSAGE_CANCELLED', 'The sending app lost access'));
    }
    routeCounter.forget((key) => key.startsWith(`${appId}>`));
    // Queued messages from or to the app go too.
    mailbox.delete(appId);
    for (const [to, list] of Array.from(mailbox.entries())) {
      const kept = list.filter((entry) => entry.envelope.from !== appId);
      if (kept.length) mailbox.set(to, kept); else mailbox.delete(to);
    }
    persist();
  }

  async function hostAllowed(appId: string, topic: string): Promise<boolean> {
    try { return options.hostTopicAllowed ? await options.hostTopicAllowed(appId, topic) === true : false; } catch { return false; }
  }

  function hostEnvelope(to: string, topic: string, body: unknown, expectsReply: boolean): MessageEnvelope {
    return { v: 1, id: randomId(), from: HOST_AGENT_SENDER, to, topic, payload: body, expectsReply, sentAt: new Date(now()).toISOString() };
  }

  /**
   * The host (agent tools) notifies an app: delivered now when it is running and listening,
   * else queued in the persisted mailbox when queue is true. Only topics the app's verified
   * agent manifest declares (hostTopicAllowed) are allowed.
   */
  async function hostSend(to: string, topic: string, payload: unknown, sendOptions: { queue?: boolean } = {}): Promise<{ id: string; delivered: true } | { id: string; queued: true } | { id: string; dropped: true }> {
    if (!isMiniAppId(to)) throw messagingError('MESSAGE_INVALID', 'Message target must be a mini-app id');
    if (!isMiniAppTopic(topic)) throw messagingError('MESSAGE_INVALID', 'Message topic must be a lowercase topic like "fees.dues"');
    if (!await hostAllowed(to, topic)) throw messagingError('MESSAGE_NOT_DECLARED', `${to} does not declare host topic ${topic}`);
    const body = boundedMessagePayload(payload, limits.maxPayloadBytes);
    const target = await options.resolveTarget(to);
    if (target && target.appId === to) {
      const envelope = hostEnvelope(to, topic, body, false);
      try {
        target.deliver(envelope);
        audit({ appId: to, direction: 'delivered', peer: HOST_AGENT_SENDER, topic, outcome: 'success' });
        return { id: envelope.id, delivered: true };
      } catch {
        audit({ appId: to, direction: 'delivered', peer: HOST_AGENT_SENDER, topic, outcome: 'error', error: 'delivery failed' });
      }
    }
    const envelope = hostEnvelope(to, topic, body, false);
    if (sendOptions.queue) {
      await ready;
      enqueue(envelope);
      return { id: envelope.id, queued: true };
    }
    return { id: envelope.id, dropped: true };
  }

  /**
   * The host asks a running (possibly hidden) app session for a result; the app answers with
   * apps.reply. Rejects with MESSAGE_TIMEOUT after timeoutMs (bounded like apps.request).
   */
  async function hostRequest(target: MessageTarget, topic: string, payload: unknown, requestOptions: { timeoutMs?: number } = {}): Promise<MessageReply> {
    if (!isMiniAppTopic(topic)) throw messagingError('MESSAGE_INVALID', 'Message topic must be a lowercase topic like "fees.dues"');
    if (!await hostAllowed(target.appId, topic)) throw messagingError('MESSAGE_NOT_DECLARED', `${target.appId} does not declare host topic ${topic}`);
    const body = boundedMessagePayload(payload, limits.maxPayloadBytes);
    const timeoutMs = Math.min(limits.maxRequestTimeoutMs, Math.max(1_000, Math.floor(Number(requestOptions.timeoutMs ?? limits.requestTimeoutMs)) || limits.requestTimeoutMs));
    const envelope = hostEnvelope(target.appId, topic, body, true);
    return new Promise<MessageReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(envelope.id)) reject(messagingError('MESSAGE_TIMEOUT', `${target.appId} did not reply to ${topic} within ${timeoutMs} ms`));
      }, timeoutMs);
      pending.set(envelope.id, {
        id: envelope.id, from: HOST_AGENT_SENDER, to: target.appId, topic,
        senderSessionId: `${HOST_AGENT_SENDER}:${envelope.id}`, targetSessionId: target.sessionId,
        timer, resolve, reject,
      });
      try {
        target.deliver(envelope);
        audit({ appId: target.appId, direction: 'delivered', peer: HOST_AGENT_SENDER, topic, outcome: 'success' });
      } catch {
        clearTimeout(timer);
        pending.delete(envelope.id);
        audit({ appId: target.appId, direction: 'delivered', peer: HOST_AGENT_SENDER, topic, outcome: 'error', error: 'delivery failed' });
        reject(unavailable());
      }
    });
  }

  return {
    send,
    reply,
    dropSession,
    dropApp,
    deliverQueued,
    hostSend,
    hostRequest,
    /** Resolves once the persisted mailbox was restored. */
    ready: () => ready,
    /** Resolves once every mailbox change so far was handed to the store. */
    flushMailbox: async () => { await ready; await saveChain; },
    pendingCount: () => pending.size,
    queuedCount: (appId?: string) => { pruneMailbox(); return appId ? (mailbox.get(appId)?.length ?? 0) : Array.from(mailbox.values()).reduce((sum, items) => sum + items.length, 0); },
    /** Sessions with an open request (either side): their slots must not be recycled. */
    busySessionIds: () => { const ids = new Set<string>(); for (const entry of pending.values()) { ids.add(entry.senderSessionId); ids.add(entry.targetSessionId); } return Array.from(ids); },
  };
}

export type MessageRouter = ReturnType<typeof createMessageRouter>;
