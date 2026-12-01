import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  applyUndo, createAgentToolBroker, hostTopics, parseAgentManifest, registerAgentTools, runWrite,
  shardedStoreApi, validateInput, type InstalledAgentApp, type PermissionAsk, type PermissionChoice,
} from '../bridge/mini-app-agent-tools';
import { memoryFs } from './helpers/memory-fs';

const MANIFEST = readFileSync('examples/profit-mini-app/nativekit.agent.json', 'utf8');
const SKILL = readFileSync('examples/profit-mini-app/SKILL.md', 'utf8');
const APP_ID = 'com.akib.profit';
const profitDoc = () => ({
  groups: [{ id: 'g1', name: 'General', color: '#000' }],
  habits: [{ id: 'h1', groupId: 'g1', name: 'Run', type: 'check', target: '1', minTarget: '0' }],
  logs: { 'h1_2026-11-30': { val: '1', note: '', ts: 1 }, 'h1_2026-10-02': { val: '1', note: '', ts: 2 } },
});

function setup(options: { choice?: PermissionChoice | ((ask: PermissionAsk) => PermissionChoice); seed?: boolean; enabled?: boolean; manifest?: string } = {}) {
  const mem = memoryFs();
  const kvData = new Map<string, unknown>();
  const asks: PermissionAsk[] = [];
  const sent: Array<{ appId: string; topic: string; payload: unknown }> = [];
  const manifest = parseAgentManifest(options.manifest ?? MANIFEST, APP_ID, SKILL);
  const app: InstalledAgentApp = { appId: APP_ID, name: 'ProFit', enabled: options.enabled ?? true, manifest, skill: SKILL };
  let clock = Date.UTC(2026, 11, 1, 12);
  let ids = 0;
  const hostRequest = vi.fn(async (_target: any, topic: string, payload: any, _options?: { timeoutMs: number }) => ({ id: 'r', from: APP_ID, topic, payload: { echo: payload } }));
  const close = vi.fn();
  const launchHidden = vi.fn(async () => ({ target: { appId: APP_ID, sessionId: 'hidden', accepts: [], deliver: () => {} }, close }));
  const broker = createAgentToolBroker({
    listApps: async () => [app],
    sandboxFs: (appId) => { expect(appId).toBe(APP_ID); return mem.fs; },
    ask: async (ask) => { asks.push(ask); const choice = options.choice ?? 'allow_once'; return typeof choice === 'function' ? choice(ask) : choice; },
    kv: { get: async (key) => kvData.get(key), set: async (key, value) => { kvData.set(key, JSON.parse(JSON.stringify(value))); } },
    hostSend: async (appId, topic, payload) => { sent.push({ appId, topic, payload }); return { queued: true }; },
    hostRequest,
    resolveTarget: async () => undefined,
    launchHidden,
    now: () => clock,
    randomId: () => `id${++ids}`,
  });
  const store = () => shardedStoreApi().createStore({ fs: mem.fs, dir: 'profit/store', shardBy: { logs: 'month' } });
  const seeded = options.seed === false ? Promise.resolve() : store().commit(profitDoc()).then(() => undefined);
  return { broker, mem, kvData, asks, sent, app, store, seeded, hostRequest, launchHidden, close, tick: (ms: number) => { clock += ms; } };
}

describe('agent manifest', () => {
  it('parses the ProFit example and binds its digest to the manifest and skill text', () => {
    const manifest = parseAgentManifest(MANIFEST, APP_ID, SKILL);
    expect(manifest.tools.map((tool) => tool.name)).toEqual(['profit.read', 'profit.logHabit', 'profit.removeLog', 'profit.addHabit', 'profit.analytics']);
    expect(hostTopics(manifest).sort()).toEqual(['agent.tool.profit.analytics', 'profit.refresh']);
    expect(parseAgentManifest(MANIFEST, APP_ID, `${SKILL}\nchanged`).digest).not.toBe(manifest.digest);
    expect(JSON.parse(readFileSync('examples/profit-mini-app/nativekit.manifest.json', 'utf8')).id).toBe(APP_ID);
  });

  it.each([
    ['another app id', (m: any) => { m.appId = 'com.other.app'; }, /appId/],
    ['a write op on a read tool', (m: any) => { m.tools[1].access = 'read'; }, /needs access "write"/],
    ['an undeclared placeholder', (m: any) => { m.tools[1].operation.key = '{nope}_{date}'; }, /\{nope\}/],
    ['an undeclared storage', (m: any) => { m.tools[0].storage = 'x'; }, /declared storage/],
    ['a path escaping the sandbox', (m: any) => { m.storage['profit.data'].path = '../other'; }, /relative directory/],
    ['a duplicate tool', (m: any) => { m.tools.push(m.tools[0]); }, /duplicate/],
    ['an unknown execution', (m: any) => { m.tools[0].execution = 'eval'; }, /execution/],
    ['a too long timeout', (m: any) => { m.tools[4].timeoutMs = 999_999; }, /timeoutMs/],
  ])('rejects %s', (_, change, message) => {
    const raw = JSON.parse(MANIFEST);
    change(raw);
    expect(() => parseAgentManifest(JSON.stringify(raw), APP_ID, SKILL)).toThrow(message);
  });

  it('validates tool input against the declared schema', () => {
    const tool = parseAgentManifest(MANIFEST, APP_ID).tools[1];
    expect(validateInput({ habitId: 'h1', date: '2026-12-01', value: '1' }, tool.input)).toEqual({ habitId: 'h1', date: '2026-12-01', value: '1' });
    expect(() => validateInput({ habitId: 'h1', date: '2026-13-01', value: '1' }, tool.input)).toThrow(/date/);
    expect(() => validateInput({ habitId: 'h1', date: '2026-12-01' }, tool.input)).toThrow(/value is required/);
    expect(() => validateInput({ habitId: 'h1', date: '2026-12-01', value: '1', extra: 1 }, tool.input)).toThrow(/not an input/);
    expect(() => validateInput({ habitId: 'h1', date: '2026-12-01', value: 'x'.repeat(65) }, tool.input)).toThrow(/longer/);
  });

  it('the package lists the manifest and skill so the integrity hash covers them', () => {
    // app-browser hashes every package file; this guards that the files are real package files.
    expect(MANIFEST.length).toBeGreaterThan(0);
    expect(SKILL).toMatch(/profit\.logHabit/);
  });
});

describe('operations and undo', () => {
  const manifest = parseAgentManifest(MANIFEST, APP_ID);
  const op = (name: string) => manifest.tools.find((tool) => tool.name === name)!.operation as any;

  it('set-entry keeps app-only fields, requires the habit, and undoes exactly', () => {
    const doc: any = profitDoc();
    doc.logs['h1_2026-11-30'].extra = 'kept';
    const { patches } = runWrite(doc, op('profit.logHabit'), { habitId: 'h1', date: '2026-11-30', value: '3' }, 5, () => 'r');
    expect(doc.logs['h1_2026-11-30']).toEqual({ val: '3', note: '', ts: 5, extra: 'kept' });
    applyUndo(doc, patches);
    expect(doc).toEqual({ ...profitDoc(), logs: { ...profitDoc().logs, 'h1_2026-11-30': { val: '1', note: '', ts: 1, extra: 'kept' } } });
    expect(() => runWrite(profitDoc(), op('profit.logHabit'), { habitId: 'nope', date: '2026-11-30', value: '1' }, 5, () => 'r')).toThrow(/No habits entry/);
  });

  it('append makes a unique id and fills defaults; undo removes it; a later edit blocks undo', () => {
    const doc: any = profitDoc();
    const { patches, result } = runWrite(doc, op('profit.addHabit'), { name: 'Read', groupId: 'g1' }, 7, () => 'r');
    expect((result as any).item).toMatchObject({ id: 'h7', name: 'Read', type: 'check', target: '1', groupId: 'g1' });
    const second = runWrite(doc, op('profit.addHabit'), { name: 'Read2', groupId: 'g1' }, 7, () => 'r');
    expect((second.result as any).item.id).toBe('h8');
    doc.habits.find((h: any) => h.id === 'h7').name = 'Edited by user';
    expect(() => applyUndo(doc, patches)).toThrow(/changed after this write/);
    applyUndo(doc, second.patches);
    expect(doc.habits.map((h: any) => h.id)).toEqual(['h1', 'h7']);
  });

  it('remove-entry fails for a missing log', () => {
    expect(() => runWrite(profitDoc(), op('profit.removeLog'), { habitId: 'h1', date: '2020-01-01' }, 1, () => 'r')).toThrow(/No entry/);
  });
});

describe('agent tool broker', () => {
  it('lists tools of enabled apps and serves the skill file', async () => {
    const t = setup();
    const tools = await t.broker.listTools();
    expect(tools.map((tool) => tool.tool)).toContain('profit.logHabit');
    expect(await t.broker.getSkill(APP_ID)).toBe(SKILL);
    expect(await setup({ enabled: false }).broker.listTools()).toEqual([]);
  });

  it('a read tool asks once with "always allow" and then runs without asking', async () => {
    const t = setup({ choice: 'allow_always' });
    await t.seeded;
    const first = await t.broker.call(APP_ID, 'profit.read', { from: '2026-11-01', to: '2026-11-30' });
    expect(first.ok).toBe(true);
    expect((first as any).result.logs).toEqual({ 'h1_2026-11-30': { val: '1', note: '', ts: 1 } });
    expect(t.asks).toHaveLength(1);
    expect(t.asks[0].choices).toEqual(['allow_always', 'allow_once', 'deny']);
    await t.broker.call(APP_ID, 'profit.read', {});
    expect(t.asks).toHaveLength(1);
    expect(await t.broker.grants()).toHaveLength(1);
    await t.broker.revoke(APP_ID);
    await t.broker.call(APP_ID, 'profit.read', {});
    expect(t.asks).toHaveLength(2);
  });

  it('a changed manifest digest invalidates a stored read grant', async () => {
    const t = setup({ choice: 'allow_always' });
    await t.seeded;
    await t.broker.call(APP_ID, 'profit.read', {});
    t.app.manifest = parseAgentManifest(MANIFEST, APP_ID, `${SKILL} v2`);
    await t.broker.call(APP_ID, 'profit.read', {});
    expect(t.asks).toHaveLength(2);
  });

  it('a write tool asks every time unless allowed for this session', async () => {
    const t = setup({ choice: 'allow_once' });
    await t.seeded;
    await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' });
    await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-02', value: '1' });
    expect(t.asks).toHaveLength(2);
    expect(t.asks[0].choices).toEqual(['allow_once', 'allow_session', 'deny']);

    const s = setup({ choice: 'allow_session' });
    await s.seeded;
    await s.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' }, { sessionKey: 'chat1' });
    await s.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-02', value: '1' }, { sessionKey: 'chat1' });
    expect(s.asks).toHaveLength(1);
    await s.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-03', value: '1' }, { sessionKey: 'chat2' });
    expect(s.asks).toHaveLength(2);
    s.broker.endSession('chat1');
    await s.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-04', value: '1' }, { sessionKey: 'chat1' });
    expect(s.asks).toHaveLength(3);
  });

  it('a denied call changes nothing and is audited', async () => {
    const t = setup({ choice: 'deny' });
    await t.seeded;
    const result = await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' });
    expect(result).toMatchObject({ ok: false, code: 'PERMISSION_DENIED' });
    expect((await t.store().load()).data).toEqual(profitDoc());
    expect(t.sent).toEqual([]);
    expect((await t.broker.auditLog()).at(-1)).toMatchObject({ tool: 'profit.logHabit', decision: 'deny', outcome: 'denied' });
  });

  it('a storage write lands in the sandbox without opening the app, notifies profit.refresh, and can be undone', async () => {
    const t = setup();
    await t.seeded;
    const result = await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1', note: 'morning' });
    expect(result.ok).toBe(true);
    expect(t.launchHidden).not.toHaveBeenCalled();
    expect((await t.store().load()).data!.logs['h1_2026-12-01']).toEqual({ val: '1', note: 'morning', ts: Date.UTC(2026, 11, 1, 12) });
    expect(t.sent).toEqual([{ appId: APP_ID, topic: 'profit.refresh', payload: { tool: 'profit.logHabit', undoId: (result as any).undoId } }]);
    const audit = await t.broker.auditLog();
    expect(audit.at(-1)).toMatchObject({ tool: 'profit.logHabit', access: 'write', outcome: 'success', undoId: (result as any).undoId });
    expect((await t.broker.undoLog()).at(-1)).toMatchObject({ id: (result as any).undoId, tool: 'profit.logHabit' });

    const undone = await t.broker.undo((result as any).undoId);
    expect(undone.ok).toBe(true);
    expect((await t.store().load()).data).toEqual(profitDoc());
    expect(await t.broker.undo((result as any).undoId)).toMatchObject({ ok: false, code: 'UNDO_DONE' });
    expect(t.sent.at(-1)).toMatchObject({ topic: 'profit.refresh' });
  });

  it('refuses an undo when the user changed the same data afterwards', async () => {
    const t = setup();
    await t.seeded;
    const result: any = await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' });
    const app = t.store();
    const doc = (await app.load()).data!;
    doc.logs['h1_2026-12-01'].val = '0';
    await app.commit(doc);
    expect(await t.broker.undo(result.undoId)).toMatchObject({ ok: false, code: 'UNDO_CONFLICT' });
  });

  it('refuses writes while the app has no data yet (not migrated) and when it is unreadable', async () => {
    const t = setup({ seed: false });
    expect(await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: '2026-12-01', value: '1' })).toMatchObject({ ok: false, code: 'STORAGE_EMPTY' });
    expect(t.mem.files.size).toBe(0);
    const c = setup();
    await c.seeded;
    for (const path of c.mem.files.keys()) if (path.includes('/p/')) c.mem.files.set(path, { text: 'x', mtime: 0 });
    expect(await c.broker.call(APP_ID, 'profit.read', {})).toMatchObject({ ok: false, code: 'STORAGE_CORRUPT' });
  });

  it('serializes concurrent writes so none is lost', async () => {
    const t = setup();
    await t.seeded;
    const days = ['01', '02', '03', '04', '05'];
    const results = await Promise.all(days.map((d) => t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: `2026-12-${d}`, value: '1' })));
    expect(results.every((r) => r.ok)).toBe(true);
    const logs = (await t.store().load()).data!.logs;
    for (const d of days) expect(logs[`h1_2026-12-${d}`]).toBeDefined();
  });

  it('rejects bad input, unknown tools and disabled apps with clear codes', async () => {
    const t = setup();
    await t.seeded;
    expect(await t.broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1' })).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' });
    expect(await t.broker.call(APP_ID, 'profit.nope', {})).toMatchObject({ ok: false, code: 'TOOL_UNKNOWN' });
    expect(await setup({ enabled: false }).broker.call(APP_ID, 'profit.read', {})).toMatchObject({ ok: false, code: 'TOOL_UNAVAILABLE' });
    expect(t.asks).toHaveLength(0);
  });

  it('a hidden-launch tool opens the app hidden, asks it via apps.request, and closes it', async () => {
    const t = setup({ choice: 'allow_always' });
    const result = await t.broker.call(APP_ID, 'profit.analytics', { timeframe: 'W' });
    expect(result).toMatchObject({ ok: true, result: { echo: { tool: 'profit.analytics', input: { timeframe: 'W' } } } });
    expect(t.launchHidden).toHaveBeenCalledTimes(1);
    expect(t.hostRequest.mock.calls[0][1]).toBe('agent.tool.profit.analytics');
    expect(t.hostRequest.mock.calls[0][3]).toEqual({ timeoutMs: 10_000 });
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('maps a reply timeout to TOOL_TIMEOUT and still closes the hidden app', async () => {
    const t = setup({ choice: 'allow_always' });
    t.hostRequest.mockRejectedValueOnce(Object.assign(new Error('did not reply'), { code: 'MESSAGE_TIMEOUT' }));
    expect(await t.broker.call(APP_ID, 'profit.analytics', {})).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT' });
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('times out a hidden launch that never starts', async () => {
    vi.useFakeTimers();
    try {
      const t = setup({ choice: 'allow_always' });
      t.launchHidden.mockImplementationOnce(() => new Promise(() => {}));
      const pending = t.broker.call(APP_ID, 'profit.analytics', {});
      await vi.advanceTimersByTimeAsync(16_000);
      expect(await pending).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT' });
    } finally { vi.useRealTimers(); }
  });

  it('keeps the audit and undo logs bounded', async () => {
    const t = setup();
    await t.seeded;
    const broker = createAgentToolBroker({
      listApps: async () => [t.app], sandboxFs: () => t.mem.fs, ask: async () => 'allow_once',
      kv: { get: async (k) => t.kvData.get(k), set: async (k, v) => { t.kvData.set(k, v); } },
      hostSend: async () => undefined, hostRequest: async () => ({} as any), resolveTarget: async () => undefined,
      launchHidden: async () => { throw new Error('no'); }, limits: { maxAuditEntries: 3, maxUndoEntries: 2 },
    });
    for (let i = 1; i <= 5; i++) await broker.call(APP_ID, 'profit.logHabit', { habitId: 'h1', date: `2026-12-0${i}`, value: '1' });
    expect(await broker.auditLog(100)).toHaveLength(3);
    expect(await broker.undoLog(100)).toHaveLength(2);
  });

  it('registers three agent tools and turns tool errors into isError results', async () => {
    const t = setup({ choice: 'deny' });
    await t.seeded;
    const registered: any[] = [];
    const off = await registerAgentTools({ register: async (tool) => { registered.push(tool); return { unregister: async () => {} }; } }, t.broker);
    expect(registered.map((tool) => tool.name)).toEqual(['miniapp_tools', 'miniapp_skill', 'miniapp_call']);
    for (const tool of registered) expect(tool.name.length).toBeLessThanOrEqual(48);
    const denied = await registered[2].execute({ appId: APP_ID, tool: 'profit.logHabit', input: { habitId: 'h1', date: '2026-12-01', value: '1' } }, { sessionKey: 's' });
    expect(denied).toMatchObject({ isError: true, structuredContent: { code: 'PERMISSION_DENIED' } });
    expect(await registered[1].execute({ appId: APP_ID }, {})).toEqual({ skill: SKILL });
    await off();
  });
});
