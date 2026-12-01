import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  createMessageRouter,
  parseSendOptions,
  type MessageEnvelope,
  type MessageTarget,
} from '../bridge/mini-app-messaging';

// ---------------------------------------------------------------------------
// Android slot allocator and per-app data directories (real Java classes, javac).
// ---------------------------------------------------------------------------
const hasJavac = spawnSync('javac', ['-version']).status === 0;

function runHarness(lines: string[]): string[] {
  const root = join(__dirname, '..');
  const src = join(root, 'plugins/isolated-browser/android/src/main/java/dev/nativekit/isolatedbrowser');
  const out = mkdtempSync(join(tmpdir(), 'slot-harness-'));
  execFileSync('javac', ['-d', out, join(src, 'MiniAppSlotAllocator.java'), join(src, 'MiniAppDataDirectories.java'), join(root, 'tests/native/MiniAppSlotHarness.java')]);
  return execFileSync('java', ['-cp', out, 'dev.nativekit.isolatedbrowser.MiniAppSlotHarness'], { input: lines.join('\n') + '\n' }).toString().trim().split('\n');
}

const NONE = '000000';

describe.skipIf(!hasJavac)('Android mini-app slot allocator (javac)', () => {
  it('gives six different apps six different slots: nobody is killed while a slot is free', () => {
    const out = runHarness([
      `commit\ta.one\t${NONE}\t${NONE}\t${NONE}`,
      `commit\ta.two\t100000\t100000\t${NONE}`,
      `commit\ta.three\t110000\t110000\t${NONE}`,
      `commit\ta.four\t111000\t111000\t${NONE}`,
      `commit\ta.five\t111100\t111100\t${NONE}`,
      `commit\ta.six\t111110\t111110\t${NONE}`,
    ]);
    expect(out).toEqual(['0|new|-|-', '1|new|-|-', '2|new|-|-', '3|new|-|-', '4|new|-|-', '5|new|-|-']);
  });

  it('reuses an app\'s own warm slot instead of taking another', () => {
    const out = runHarness([
      `commit\ta.one\t${NONE}\t${NONE}\t${NONE}`,
      `commit\ta.two\t100000\t100000\t${NONE}`,
      `commit\ta.one\t110000\t010000\t${NONE}`,
    ]);
    expect(out[2]).toBe('0|reuse|-|-');
  });

  it('when all slots are taken, evicts the least recently used background app, never a protected one', () => {
    const fill = ['a', 'b', 'c', 'd', 'e', 'f'].map((id, index) => `commit\tapp.${id}\t${'1'.repeat(index).padEnd(6, '0')}\t${'1'.repeat(index).padEnd(6, '0')}\t${NONE}`);
    const out = runHarness([
      ...fill,
      'touch\t0', // app.a used again: now app.b (slot 1) is least recently used
      'choose\tapp.g\t111111\t111111\t000000',
      'choose\tapp.g\t111111\t111111\t010000', // app.b protected (on screen / exchanging)
      'choose\tapp.g\t111111\t111111\t111111', // everything protected
    ]);
    expect(out.slice(7)).toEqual(['1|new|app.b|session', '2|new|app.c|session', '-1|new|-|-']);
  });

  it('prefers a free slot, then a dead record, then an unowned leftover, then an idle warm process, then a background session', () => {
    const out = runHarness([
      'new\t3',
      'assign\t0\tapp.idle',     // live, no session: idle warm
      'assign\t1\tapp.dead',     // owner recorded, process gone
      'choose\tapp.x\t101\t000\t000', // slot 2 live with no owner: leftover; slot 1 dead record wins
      'release\t1',
      'choose\tapp.x\t100\t000\t000', // slot 1 and 2 free: lowest free
      'choose\tapp.x\t111\t000\t000', // slot 1 and 2 leftovers vs idle warm slot 0
    ]);
    expect(out.slice(3)).toEqual(['1|new|app.dead|-', 'ok', '1|new|-|-', '1|new|-|-']);
  });

  it('never lets one app id own two slots', () => {
    expect(runHarness(['assign\t0\tapp.a', 'assign\t1\tapp.a'])).toEqual(['ok', 'error:IllegalStateException']);
  });

  it('keeps each app\'s WebView data in its own directory, independent of the slot', () => {
    const out = runHarness([
      'suffix\tedu.fees',
      'suffix\tedu.results',
      'isolate\tedu.fees\tedu.results',
      'delete\tedu.fees',
      'symlink\tevil.app',
      'legacy',
    ]);
    expect(out[0]).toMatch(/^nativekit-appdata-[0-9a-f]{32}$/);
    expect(out[1]).toMatch(/^nativekit-appdata-[0-9a-f]{32}$/);
    expect(out[0]).not.toBe(out[1]);
    expect(out[2]).toBe('isolated|distinct');
    expect(out[3]).toBe('deleted');
    expect(out[4]).toBe('kept|deleted');
    expect(out[5]).toBe('clean|gone');
  });
});

// ---------------------------------------------------------------------------
// Launch-on-message and the mailbox (TypeScript router).
// ---------------------------------------------------------------------------
const FEES = 'edu.fees';
const RESULTS = 'edu.results';

function harness(options: { launch?: 'agree' | 'declined' | 'missing'; mailboxAllowed?: boolean; limits?: Record<string, number> } = {}) {
  const inbox: MessageEnvelope[] = [];
  let clock = 1_700_000_000_000;
  let seq = 0;
  const running = new Map<string, MessageTarget>();
  const target: MessageTarget = { appId: RESULTS, sessionId: 'session-results', accepts: [{ from: FEES, topic: 'fees.dues' }], deliver: (envelope) => inbox.push(envelope) };
  const launchTarget = vi.fn(async () => {
    if (options.launch === 'agree') { running.set(RESULTS, target); return target; }
    if (options.launch === 'declined') return 'declined' as const;
    return undefined;
  });
  const router = createMessageRouter({
    resolveTarget: (id) => running.get(id),
    launchTarget: options.launch ? launchTarget : undefined,
    mailboxAllowed: () => options.mailboxAllowed ?? true,
    limits: { launchMinFailureMs: 0, ...(options.limits ?? {}) },
    now: () => clock,
    randomId: () => `id-${++seq}`,
  });
  const fees = { appId: FEES, sessionId: 'session-fees', sends: [{ to: RESULTS, topic: 'fees.dues' }, { to: 'edu.other', topic: 'fees.dues' }] };
  return { router, inbox, running, target, fees, launchTarget, advance: (ms: number) => { clock += ms; } };
}

describe('send options', () => {
  it('opens by default for requests, never queues a request', () => {
    expect(parseSendOptions(undefined, true)).toMatchObject({ expectReply: true, open: true, queue: false });
    expect(parseSendOptions(undefined, false)).toMatchObject({ expectReply: false, open: false, queue: false });
    expect(parseSendOptions({ queue: true }, false)).toMatchObject({ queue: true });
    expect(() => parseSendOptions({ queue: true }, true)).toThrow(/Only apps.send/);
    expect(() => parseSendOptions({ open: 'yes' }, false)).toThrow(/boolean/);
  });
});

describe('launch-on-message', () => {
  it('asks the host to open a target that is not running, then delivers', async () => {
    const { router, inbox, fees, launchTarget } = harness({ launch: 'agree' });
    await expect(router.send(fees, RESULTS, 'fees.dues', { a: 1 }, parseSendOptions({ open: true }, false))).resolves.toEqual({ id: 'id-1', delivered: true });
    expect(launchTarget).toHaveBeenCalledTimes(1);
    expect(inbox).toHaveLength(1);
  });

  it('opens the target for a request and resolves with its reply', async () => {
    const { router, fees } = harness({ launch: 'agree' });
    const pending = router.send(fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true));
    await vi.waitFor(() => expect(router.busySessionIds()).toEqual(['session-fees', 'session-results']));
    router.reply({ appId: RESULTS, sessionId: 'session-results' }, 'id-1', { ok: true });
    await expect(pending).resolves.toMatchObject({ payload: { ok: true } });
  });

  it('answers a declined prompt and an app that is not installed the same way, and cools down after a decline', async () => {
    const declined = harness({ launch: 'declined' });
    const missing = harness({ launch: 'missing' });
    const a = await declined.router.send(declined.fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true)).catch((error) => error);
    const b = await missing.router.send(missing.fees, 'edu.other', 'fees.dues', null, parseSendOptions({}, true)).catch((error) => error);
    expect(a.code).toBe('MESSAGE_UNAVAILABLE');
    expect(b.code).toBe('MESSAGE_UNAVAILABLE');
    expect(a.message).toBe(b.message);
    await declined.router.send(declined.fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true)).catch(() => undefined);
    expect(declined.launchTarget).toHaveBeenCalledTimes(1);
  });

  it('waits a minimum time before failing so timing does not reveal installs', async () => {
    const { router, fees } = harness({ launch: 'missing', limits: { launchMinFailureMs: 120 } });
    const started = Date.now();
    await router.send(fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true)).catch(() => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it('rate-limits open prompts per sender', async () => {
    const { router, fees } = harness({ launch: 'missing', limits: { launchPromptsPerSenderPerMinute: 2, perRoutePerMinute: 100 } });
    const codes: string[] = [];
    for (let i = 0; i < 3; i += 1) codes.push(await router.send(fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true)).catch((error) => error.code));
    expect(codes).toEqual(['MESSAGE_UNAVAILABLE', 'MESSAGE_UNAVAILABLE', 'RATE_LIMITED']);
  });

  it('does not prompt for apps.send unless asked to', async () => {
    const { router, fees, launchTarget } = harness({ launch: 'agree' });
    await expect(router.send(fees, RESULTS, 'fees.dues', null, parseSendOptions({}, false))).rejects.toMatchObject({ code: 'MESSAGE_UNAVAILABLE' });
    expect(launchTarget).not.toHaveBeenCalled();
  });

  it('still enforces the target\'s accept list after launching', async () => {
    const { router, fees, target } = harness({ launch: 'agree' });
    target.accepts = [];
    await expect(router.send(fees, RESULTS, 'fees.dues', null, parseSendOptions({}, true))).rejects.toMatchObject({ code: 'MESSAGE_UNAVAILABLE' });
  });
});

describe('mailbox', () => {
  it('queues for a target that is not running with the same answer whether or not it is installed', async () => {
    const { router, fees } = harness();
    await expect(router.send(fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false))).resolves.toEqual({ id: 'id-1', queued: true });
    await expect(router.send(fees, 'edu.other', 'fees.dues', 2, parseSendOptions({ queue: true }, false))).resolves.toEqual({ id: 'id-2', queued: true });
    expect(router.queuedCount()).toBe(2);
  });

  it('delivers queued messages in order when the target opens, after checking them again', async () => {
    const { router, inbox, fees, target } = harness();
    for (const n of [1, 2, 3]) await router.send(fees, RESULTS, 'fees.dues', n, parseSendOptions({ queue: true }, false));
    await expect(router.deliverQueued(target)).resolves.toBe(3);
    expect(inbox.map((envelope) => envelope.payload)).toEqual([1, 2, 3]);
    expect(router.queuedCount(RESULTS)).toBe(0);
  });

  it('drops queued messages that the policy or the target\'s accept list no longer allows', async () => {
    const blocked = harness({ mailboxAllowed: false });
    await blocked.router.send(blocked.fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false));
    await expect(blocked.router.deliverQueued(blocked.target)).resolves.toBe(0);
    const changed = harness();
    await changed.router.send(changed.fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false));
    changed.target.accepts = [];
    await expect(changed.router.deliverQueued(changed.target)).resolves.toBe(0);
    expect(changed.inbox).toHaveLength(0);
  });

  it('expires queued messages after the TTL', async () => {
    const { router, fees, target, advance } = harness({ limits: { mailboxTtlMs: 1_000 } });
    await router.send(fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false));
    advance(1_001);
    expect(router.queuedCount()).toBe(0);
    await expect(router.deliverQueued(target)).resolves.toBe(0);
  });

  it('caps the queue per route, keeping the newest', async () => {
    const { router, inbox, fees, target } = harness({ limits: { mailboxMaxPerRoute: 2 } });
    for (const n of [1, 2, 3]) await router.send(fees, RESULTS, 'fees.dues', n, parseSendOptions({ queue: true }, false));
    await router.deliverQueued(target);
    expect(inbox.map((envelope) => envelope.payload)).toEqual([2, 3]);
  });

  it('caps bytes per target and the total', async () => {
    const { router, fees } = harness({ limits: { mailboxMaxBytesPerTarget: 10, mailboxMaxTotal: 1 } });
    await router.send(fees, RESULTS, 'fees.dues', '1234567', parseSendOptions({ queue: true }, false));
    // Replaces the sender's own older message rather than growing past the cap.
    await router.send(fees, RESULTS, 'fees.dues', '7654321', parseSendOptions({ queue: true }, false));
    expect(router.queuedCount()).toBe(1);
    await expect(router.send(fees, RESULTS, 'fees.dues', 'x'.repeat(20), parseSendOptions({ queue: true }, false))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('delivers live when the target is running, and forgets queued mail of a removed app', async () => {
    const { router, inbox, fees, running, target } = harness();
    await router.send(fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false));
    router.dropApp(FEES);
    expect(router.queuedCount()).toBe(0);
    running.set(RESULTS, target);
    await expect(router.send(fees, RESULTS, 'fees.dues', 2, parseSendOptions({ queue: true }, false))).resolves.toEqual({ id: 'id-2', delivered: true });
    expect(inbox).toHaveLength(1);
  });

  it('still requires the sender\'s own manifest route and the route rate limit to queue', async () => {
    const { router, fees } = harness({ limits: { perRoutePerMinute: 1 } });
    await expect(router.send(fees, 'edu.undeclared', 'fees.dues', 1, parseSendOptions({ queue: true }, false))).rejects.toMatchObject({ code: 'MESSAGE_NOT_DECLARED' });
    await router.send(fees, RESULTS, 'fees.dues', 1, parseSendOptions({ queue: true }, false));
    await expect(router.send(fees, RESULTS, 'fees.dues', 2, parseSendOptions({ queue: true }, false))).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});
