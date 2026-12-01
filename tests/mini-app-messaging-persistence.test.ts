import { describe, expect, it, vi } from 'vitest';
import { createMessageRouter, HOST_AGENT_SENDER, type MessageEnvelope, type MessageTarget } from '../bridge/mini-app-messaging';

const FEES = 'edu.fees';
const RESULTS = 'edu.results';
const PROFIT = 'com.akib.profit';

function diskStore() {
  let saved: unknown;
  const save = vi.fn(async (snapshot: unknown) => { saved = JSON.parse(JSON.stringify(snapshot)); });
  return { store: { load: async () => saved, save }, get saved() { return saved as any; }, save };
}

function router(options: { disk: ReturnType<typeof diskStore>; targets?: Map<string, MessageTarget>; clock?: { now: number }; hostTopics?: string[] }) {
  const targets = options.targets ?? new Map<string, MessageTarget>();
  const clock = options.clock ?? { now: 1_700_000_000_000 };
  let seq = 0;
  return createMessageRouter({
    resolveTarget: (id) => targets.get(id),
    mailboxAllowed: () => true,
    mailboxStore: options.disk.store,
    hostTopicAllowed: (appId, topic) => appId === PROFIT && (options.hostTopics ?? ['profit.refresh', 'agent.tool.profit.analytics']).includes(topic),
    now: () => clock.now,
    randomId: () => `id-${++seq}-${Math.random().toString(36).slice(2, 8)}`,
  });
}

describe('persisted mailbox', () => {
  it('survives a host restart and is delivered once to the next session', async () => {
    const disk = diskStore();
    const first = router({ disk });
    const fees = { appId: FEES, sessionId: 's-fees', sends: [{ to: RESULTS, topic: 'fees.dues' }] };
    const result = await first.send(fees, RESULTS, 'fees.dues', { due: 5 }, { expectReply: false, queue: true });
    expect(result).toMatchObject({ queued: true });
    await first.flushMailbox();
    expect(disk.saved.entries).toHaveLength(1);

    // Restart: a brand-new router, same disk.
    const inbox: MessageEnvelope[] = [];
    const second = router({ disk });
    await second.ready();
    const delivered = await second.deliverQueued({ appId: RESULTS, sessionId: 's-results', accepts: [{ from: FEES, topic: 'fees.dues' }], deliver: (env) => inbox.push(env) });
    expect(delivered).toBe(1);
    expect(inbox[0]).toMatchObject({ from: FEES, topic: 'fees.dues', payload: { due: 5 } });
    await second.flushMailbox();
    expect(disk.saved.entries).toHaveLength(0);
    const third = router({ disk });
    expect(await third.deliverQueued({ appId: RESULTS, sessionId: 's2', accepts: [{ from: FEES, topic: 'fees.dues' }], deliver: (env) => inbox.push(env) })).toBe(0);
  });

  it('drops expired and malformed entries on restore', async () => {
    const disk = diskStore();
    const clock = { now: 1_700_000_000_000 };
    await disk.store.save({ v: 1, entries: [
      { envelope: { v: 1, id: 'ok', from: FEES, to: RESULTS, topic: 'fees.dues', payload: 1, expectsReply: false, sentAt: 'x' }, bytes: 1, expiresAt: clock.now + 1000 },
      { envelope: { v: 1, id: 'old', from: FEES, to: RESULTS, topic: 'fees.dues', payload: 1, expectsReply: false, sentAt: 'x' }, bytes: 1, expiresAt: clock.now - 1 },
      { envelope: { v: 1, id: 'bad', from: '*', to: RESULTS, topic: 'fees.dues', expectsReply: false, sentAt: 'x' }, bytes: 1, expiresAt: clock.now + 1000 },
      'junk',
    ] } as any);
    const inbox: MessageEnvelope[] = [];
    const r = router({ disk, clock });
    await r.deliverQueued({ appId: RESULTS, sessionId: 's', accepts: [{ from: FEES, topic: 'fees.dues' }], deliver: (env) => inbox.push(env) });
    expect(inbox.map((env) => env.id)).toEqual(['ok']);
  });

  it('a corrupt or failing store does not break messaging', async () => {
    const r = createMessageRouter({
      resolveTarget: () => undefined,
      mailboxAllowed: () => true,
      mailboxStore: { load: async () => { throw new Error('disk'); }, save: async () => { throw new Error('disk'); } },
    });
    await r.ready();
    const fees = { appId: FEES, sessionId: 's', sends: [{ to: RESULTS, topic: 'fees.dues' }] };
    await expect(r.send(fees, RESULTS, 'fees.dues', 1, { expectReply: false, queue: true })).resolves.toMatchObject({ queued: true });
    await r.flushMailbox();
  });
});

describe('host-originated messages (agent tools)', () => {
  it('hostSend delivers to a running app, else queues to disk; undeclared topics are refused', async () => {
    const disk = diskStore();
    const targets = new Map<string, MessageTarget>();
    const r = router({ disk, targets });
    expect(await r.hostSend(PROFIT, 'profit.refresh', { x: 1 }, { queue: true })).toMatchObject({ queued: true });
    await r.flushMailbox();
    expect(disk.saved.entries[0].envelope).toMatchObject({ from: HOST_AGENT_SENDER, to: PROFIT, topic: 'profit.refresh' });

    const inbox: MessageEnvelope[] = [];
    const target = { appId: PROFIT, sessionId: 'p1', accepts: [], deliver: (env: MessageEnvelope) => inbox.push(env) };
    // Queued host messages are delivered even though the app's manifest accepts nothing from peers.
    const restarted = router({ disk, targets });
    expect(await restarted.deliverQueued(target)).toBe(1);
    targets.set(PROFIT, target);
    expect(await restarted.hostSend(PROFIT, 'profit.refresh', null)).toMatchObject({ delivered: true });
    expect(inbox).toHaveLength(2);
    await expect(restarted.hostSend(PROFIT, 'profit.secret', null)).rejects.toMatchObject({ code: 'MESSAGE_NOT_DECLARED' });
    await expect(restarted.hostSend('edu.fees', 'profit.refresh', null)).rejects.toMatchObject({ code: 'MESSAGE_NOT_DECLARED' });
  });

  it('hostRequest resolves with the app reply and times out otherwise', async () => {
    vi.useFakeTimers();
    try {
      const disk = diskStore();
      const r = router({ disk });
      const inbox: MessageEnvelope[] = [];
      const target = { appId: PROFIT, sessionId: 'p1', accepts: [], deliver: (env: MessageEnvelope) => inbox.push(env) };
      const answered = r.hostRequest(target, 'agent.tool.profit.analytics', { tool: 'profit.analytics' }, { timeoutMs: 2000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(inbox[0]).toMatchObject({ from: HOST_AGENT_SENDER, expectsReply: true });
      r.reply({ appId: PROFIT, sessionId: 'p1' }, inbox[0].id, { streak: 3 });
      await expect(answered).resolves.toMatchObject({ payload: { streak: 3 } });

      const silent = r.hostRequest(target, 'agent.tool.profit.analytics', {}, { timeoutMs: 2000 });
      const check = expect(silent).rejects.toMatchObject({ code: 'MESSAGE_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2500);
      await check;
      // Another session cannot answer for the app.
      const other = r.hostRequest(target, 'agent.tool.profit.analytics', {}, { timeoutMs: 2000 });
      await vi.advanceTimersByTimeAsync(0);
      expect(() => r.reply({ appId: PROFIT, sessionId: 'p2' }, inbox.at(-1)!.id, {})).toThrow();
      const done = expect(other).rejects.toMatchObject({ code: 'MESSAGE_TIMEOUT' });
      await vi.advanceTimersByTimeAsync(2500);
      await done;
    } finally { vi.useRealTimers(); }
  });
});
