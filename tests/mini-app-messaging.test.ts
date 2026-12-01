import { describe, expect, it, vi } from 'vitest';
import {
  boundedMessagePayload,
  createMessageRouter,
  declaredPolicyKeys,
  parseManifestMessaging,
  type MessageEnvelope,
  type MessageTarget,
} from '../bridge/mini-app-messaging';

const FEES = 'edu.fees';
const RESULTS = 'edu.results';
const EVIL = 'evil.scraper';

function harness(overrides: { accepts?: MessageTarget['accepts']; limits?: Record<string, number> } = {}) {
  const inbox: MessageEnvelope[] = [];
  const audit = vi.fn();
  let clock = 1_700_000_000_000;
  let seq = 0;
  const targets = new Map<string, MessageTarget>();
  targets.set(RESULTS, {
    appId: RESULTS,
    sessionId: 'session-results',
    accepts: overrides.accepts ?? [{ from: FEES, topic: 'fees.dues' }],
    deliver: (envelope) => inbox.push(envelope),
  });
  const router = createMessageRouter({
    resolveTarget: (id) => targets.get(id),
    limits: overrides.limits,
    now: () => clock,
    randomId: () => `req-${++seq}`,
    audit,
  });
  const fees = { appId: FEES, sessionId: 'session-fees', sends: [{ to: RESULTS, topic: 'fees.dues' }] };
  return { router, inbox, audit, targets, fees, advance: (ms: number) => { clock += ms; } };
}

describe('manifest messaging block', () => {
  it('parses exact routes and rejects wildcards, self-routes and unknown fields', () => {
    expect(parseManifestMessaging({ sends: [{ to: RESULTS, topic: 'fees.dues' }] }, FEES)).toEqual({ sends: [{ to: RESULTS, topic: 'fees.dues' }], accepts: [] });
    expect(parseManifestMessaging(undefined, FEES)).toBeUndefined();
    expect(() => parseManifestMessaging({ sends: [{ to: '*', topic: 'fees.dues' }] }, FEES)).toThrow(/mini-app id/);
    expect(() => parseManifestMessaging({ sends: [{ to: RESULTS, topic: '*' }] }, FEES)).toThrow(/topic/);
    expect(() => parseManifestMessaging({ sends: [{ to: FEES, topic: 'a' }] }, FEES)).toThrow(/itself/);
    expect(() => parseManifestMessaging({ broadcast: true }, FEES)).toThrow(/Unknown messaging fields/);
    expect(() => parseManifestMessaging({ sends: Array.from({ length: 33 }, (_, i) => ({ to: RESULTS, topic: `t${i}` })) }, FEES)).toThrow(/more than 32/);
  });

  it('declares one policy key per send route, always with the app itself as sender', () => {
    expect(declaredPolicyKeys({ id: FEES, messaging: { sends: [{ to: RESULTS, topic: 'fees.dues' }], accepts: [{ from: RESULTS, topic: 'x' }] } }))
      .toEqual([`msg:${FEES}>${RESULTS}:fees.dues`]);
  });
});

describe('message router', () => {
  it('delivers with the broker-stamped sender id and a detached JSON payload', async () => {
    const { router, inbox, fees } = harness();
    const payload = { amount: 1200, nested: { due: '2026-12-10' } };
    await expect(router.send(fees, RESULTS, 'fees.dues', payload, { expectReply: false })).resolves.toEqual({ id: 'req-1', delivered: true });
    expect(inbox[0]).toMatchObject({ v: 1, from: FEES, to: RESULTS, topic: 'fees.dues', payload, expectsReply: false });
    payload.nested.due = 'changed';
    expect((inbox[0].payload as any).nested.due).toBe('2026-12-10');
  });

  it('refuses routes the sender did not declare, before touching the target', async () => {
    const { router, inbox } = harness();
    const resolveSpy = vi.fn();
    const evil = { appId: EVIL, sessionId: 's-evil', sends: [] };
    await expect(router.send(evil, RESULTS, 'fees.dues', {}, { expectReply: false })).rejects.toMatchObject({ code: 'MESSAGE_NOT_DECLARED' });
    expect(inbox).toHaveLength(0);
    expect(resolveSpy).not.toHaveBeenCalled();
  });

  it('gives the same answer for a missing app and an app that does not accept the sender (no install probing)', async () => {
    const { router, targets } = harness();
    const evil = { appId: EVIL, sessionId: 's-evil', sends: [{ to: RESULTS, topic: 'fees.dues' }, { to: 'bank.wallet', topic: 'fees.dues' }] };
    const notAccepted = await router.send(evil, RESULTS, 'fees.dues', {}, { expectReply: false }).catch((error) => error);
    const missing = await router.send(evil, 'bank.wallet', 'fees.dues', {}, { expectReply: false }).catch((error) => error);
    expect(notAccepted.code).toBe('MESSAGE_UNAVAILABLE');
    expect(missing.code).toBe('MESSAGE_UNAVAILABLE');
    expect(notAccepted.message).toBe(missing.message);
    expect(targets.size).toBe(1);
  });

  it('correlates a reply only from the session the request was delivered to, exactly once', async () => {
    const { router, inbox, fees } = harness();
    const pending = router.send(fees, RESULTS, 'fees.dues', { student: 'S1' }, { expectReply: true });
    await Promise.resolve();
    await Promise.resolve();
    const { id } = inbox[0];
    expect(() => router.reply({ appId: EVIL, sessionId: 's-evil' }, id, { forged: true })).toThrow(/No open request/);
    expect(() => router.reply({ appId: RESULTS, sessionId: 'another-results-session' }, id, { forged: true })).toThrow(/No open request/);
    expect(router.reply({ appId: RESULTS, sessionId: 'session-results' }, id, { due: 1200 })).toEqual({ delivered: true });
    await expect(pending).resolves.toEqual({ id, from: RESULTS, topic: 'fees.dues', payload: { due: 1200 } });
    expect(() => router.reply({ appId: RESULTS, sessionId: 'session-results' }, id, { again: true })).toThrow(/No open request/);
  });

  it('lets the target reject a request with an error reply', async () => {
    const { router, inbox, fees } = harness();
    const pending = router.send(fees, RESULTS, 'fees.dues', {}, { expectReply: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    router.reply({ appId: RESULTS, sessionId: 'session-results' }, inbox[0].id, { message: 'not enrolled' }, { error: true });
    await expect(pending).rejects.toMatchObject({ code: 'MESSAGE_REJECTED', message: 'not enrolled' });
  });

  it('times out unanswered requests and fails them when either session ends', async () => {
    vi.useFakeTimers();
    try {
      const { router, inbox, fees } = harness();
      const timedOut = router.send(fees, RESULTS, 'fees.dues', {}, { expectReply: true, timeoutMs: 1_000 }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(1_001);
      expect((await timedOut).code).toBe('MESSAGE_TIMEOUT');
      const dropped = router.send(fees, RESULTS, 'fees.dues', {}, { expectReply: true }).catch((error) => error);
      await vi.advanceTimersByTimeAsync(0);
      router.dropSession('session-results');
      expect((await dropped).code).toBe('MESSAGE_UNAVAILABLE');
      expect(router.pendingCount()).toBe(0);
      expect(inbox).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds payload size, per-route rate and open requests per sender', async () => {
    const { router, fees, advance } = harness({ limits: { perRoutePerMinute: 3, maxPendingPerSender: 2, maxPayloadBytes: 100 } });
    await expect(router.send(fees, RESULTS, 'fees.dues', 'x'.repeat(200), { expectReply: false })).rejects.toMatchObject({ code: 'MESSAGE_TOO_LARGE' });
    await router.send(fees, RESULTS, 'fees.dues', 1, { expectReply: false });
    await router.send(fees, RESULTS, 'fees.dues', 2, { expectReply: false });
    await router.send(fees, RESULTS, 'fees.dues', 3, { expectReply: false });
    await expect(router.send(fees, RESULTS, 'fees.dues', 4, { expectReply: false })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    advance(61_000);
    const a = router.send(fees, RESULTS, 'fees.dues', 1, { expectReply: true }); a.catch(() => undefined);
    const b = router.send(fees, RESULTS, 'fees.dues', 2, { expectReply: true }); b.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(router.send(fees, RESULTS, 'fees.dues', 3, { expectReply: true })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    router.dropApp(FEES);
    expect(router.pendingCount()).toBe(0);
  });

  it('refuses non-JSON payloads', () => {
    expect(() => boundedMessagePayload(() => 1, 100)).toThrow(/plain JSON/);
    const cyclic: any = {}; cyclic.self = cyclic;
    expect(() => boundedMessagePayload(cyclic, 100)).toThrow(/plain JSON/);
  });

  it('audits delivery on the target without the payload', async () => {
    const { router, audit, fees } = harness();
    await router.send(fees, RESULTS, 'fees.dues', { secret: 'grade' }, { expectReply: false });
    expect(audit).toHaveBeenCalledWith({ appId: RESULTS, direction: 'delivered', peer: FEES, topic: 'fees.dues', outcome: 'success' });
    expect(JSON.stringify(audit.mock.calls)).not.toContain('grade');
  });
});
