import { describe, expect, it } from 'vitest';
import { createAppDataStore, createMemoryAppDataBackend, type AppDataChange } from '../bridge/mini-app-app-data';
import { createToolBroker, parseManifestTools, validateAgainstSchema, parseToolTarget, type ToolDecision, type ToolProvider } from '../bridge/mini-app-tools';
import { PROFIT_APP_ID, PROFIT_TOOLS, PROFIT_SKILL, profitToolHandler, isoDate } from '../bridge/profit-tools';
import { MINI_APP_METHOD_CAPABILITIES, MINI_APP_CONTROL_METHODS, MINI_APP_TOOL_CONTROL_METHODS } from '../bridge/mini-app-native-policy';

function setup(options: { decisions?: ToolDecision[]; providers?: ToolProvider[]; runInApp?: any } = {}) {
  const changes: AppDataChange[] = [];
  const appData = createAppDataStore({ backend: createMemoryAppDataBackend(), onChange: (change) => changes.push(change) });
  const prefs = new Map<string, string>();
  const prompts: any[] = [];
  const decisions = [...(options.decisions ?? [])];
  const providers: ToolProvider[] = options.providers ?? [{ appId: PROFIT_APP_ID, name: 'ProFit', builtin: true, enabled: true, tools: PROFIT_TOOLS, skill: PROFIT_SKILL }];
  const broker = createToolBroker({
    providers: async () => providers,
    appData,
    builtinHandlers: { [PROFIT_APP_ID]: profitToolHandler },
    runInApp: options.runInApp,
    confirm: async (request) => { prompts.push(request); return decisions.shift() ?? 'deny'; },
    storage: { get: async (key) => prefs.get(key) ?? null, set: async (key, value) => { prefs.set(key, value); } },
  });
  return { appData, broker, prompts, changes, prefs };
}

const seed = {
  groups: [{ id: 'g1', name: 'Health', color: '#3b82f6' }],
  habits: [
    { id: 'h1700000000000', groupId: 'g1', name: 'Walk', type: 'check', minTarget: 0, target: 1, freq: { weekDays: [], monthDays: [] }, growth: { enabled: false, freq: 7, step: 1, unit: 'abs' } },
    { id: 'h1700000000001', groupId: 'g1', name: 'Pushups', type: 'count', minTarget: 10, target: 10, freq: { weekDays: [], monthDays: [] }, growth: { enabled: false, freq: 7, step: 1, unit: 'abs' } },
  ],
  logs: {} as Record<string, unknown>,
};

describe('appData store', () => {
  it('namespaces by app, validates and emits changes', async () => {
    const { appData, changes } = setup();
    const a = appData.forApp('com.example.one');
    const b = appData.forApp('com.example.two');
    await a.put('notes', 'k1', { title: 'x', n: 1 });
    expect(await a.get('notes', 'k1')).toEqual({ title: 'x', n: 1 });
    expect(await b.get('notes', 'k1')).toBeUndefined();
    await a.patch('notes', 'k1', { n: 2 });
    expect(await a.query('notes', { where: { n: { $gte: 2 } } })).toHaveLength(1);
    expect(await a.count('notes')).toBe(1);
    expect((await a.delete('notes', 'k1')).deleted).toBe(true);
    expect(changes.map((c) => c.op)).toEqual(['put', 'put', 'delete']);
    expect(() => a.put('bad name!', 'k', 1)).toThrow(/Collection/);
    expect(() => a.put('notes', 'k', undefined)).toThrow(/undefined/);
    expect(() => appData.forApp('../evil')).toThrow();
  });

  it('enforces the per-app quota', async () => {
    const appData = createAppDataStore({ backend: createMemoryAppDataBackend(), limits: { maxBytesPerApp: 50 } });
    const a = appData.forApp('com.example.one');
    await a.put('c', 'k', 'x'.repeat(20));
    await expect(a.put('c', 'k2', 'y'.repeat(40))).rejects.toThrow(/limited/);
  });
});

describe('manifest tools', () => {
  it('parses and rejects invalid declarations', () => {
    const tools = parseManifestTools([
      { name: 'getNote', description: 'Read a note', mode: 'read', input: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }, direct: { op: 'get', collection: 'notes' } },
      { name: 'addNote', description: 'Add', mode: 'write', input: { type: 'object' } },
    ]);
    expect(tools[0].direct).toEqual({ op: 'get', collection: 'notes' });
    expect(() => parseManifestTools([{ name: 'x', description: 'd', mode: 'read', input: { type: 'object' }, direct: { op: 'put', collection: 'c' } }])).toThrow(/mode must be "write"/);
    expect(() => parseManifestTools([{ name: 'x', description: 'd', direct: { op: 'get', collection: 'c' } }])).toThrow(/input schema/);
    expect(() => parseManifestTools([{ name: 'Bad', description: 'd' }])).toThrow(/name/);
    expect(parseToolTarget('com.nativekit.profit.markDone')).toEqual({ appId: 'com.nativekit.profit', tool: 'markDone' });
  });

  it('validates values against schemas', () => {
    const schema = { type: 'object', required: ['a'], properties: { a: { type: 'integer', minimum: 1 } }, additionalProperties: false };
    expect(validateAgainstSchema(schema, { a: 2 })).toBeUndefined();
    expect(validateAgainstSchema(schema, {})).toMatch(/required/);
    expect(validateAgainstSchema(schema, { a: 0 })).toMatch(/>=/);
    expect(validateAgainstSchema(schema, { a: 1, b: 1 })).toMatch(/not allowed/);
  });
});

describe('tool broker + ProFit', () => {
  it('asks once for reads, every time for writes, and stores Always', async () => {
    const { appData, broker, prompts } = setup({ decisions: ['allow_once', 'allow_once', 'allow_always'] });
    await appData.forApp(PROFIT_APP_ID).put('data', 'main', structuredClone(seed));
    const listed = await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.listHabits`, {});
    expect(listed.status).toBe('ok');
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.getSummary`, {});
    expect(prompts).toHaveLength(1); // read granted once
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.markDone`, { habitId: 'h1700000000000' });
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.markDone`, { habitId: 'h1700000000001' });
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.markDone`, { habitId: 'h1700000000001' });
    expect(prompts).toHaveLength(3); // once + once + always, then no prompt
    const doc: any = await appData.forApp(PROFIT_APP_ID).get('data', 'main');
    const today = isoDate(new Date());
    expect(doc.logs[`h1700000000000_${today}`].val).toBe(1);
    expect(doc.logs[`h1700000000001_${today}`].val).toBe('10');
    expect((await broker.listGrants()).map((g) => g.tool).sort()).toEqual(['*read', 'markDone']);
    expect(await broker.revokeGrants({ tool: 'markDone' })).toBe(1);
  });

  it('denies, validates input and covers habit CRUD', async () => {
    const { appData, broker } = setup({ decisions: ['deny', 'allow_always', 'allow_always', 'allow_always', 'allow_always', 'allow_always', 'allow_always'] });
    await appData.forApp(PROFIT_APP_ID).put('data', 'main', structuredClone(seed));
    await expect(broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.addGroup`, { name: 'X' })).rejects.toThrow(/did not allow/);
    await expect(broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.logHabit`, { habitId: 'h1700000000000' })).rejects.toThrow(/required/);
    const added: any = await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.addHabit`, { name: 'Read', type: 'duration', target: 30 });
    const id = added.result.habit.id;
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.logHabit`, { habitId: id, value: 45, date: '2026-01-02' });
    const logs: any = await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.getLogs`, { habitId: id, from: '2026-01-01', to: '2026-01-31' });
    expect(logs.result.logs).toEqual([expect.objectContaining({ date: '2026-01-02', value: '45', success: true })]);
    await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.updateHabit`, { habitId: id, name: 'Reading' });
    const deleted: any = await broker.call({ kind: 'agent' }, `${PROFIT_APP_ID}.deleteHabit`, { habitId: id });
    expect(deleted.result).toEqual(expect.objectContaining({ name: 'Reading', logsRemoved: 1 }));
    expect((await broker.activity()).some((entry) => entry.tool === 'deleteHabit' && entry.outcome === 'success')).toBe(true);
  });

  it('queues to the mailbox when the app cannot run, and completes later', async () => {
    const provider: ToolProvider = { appId: 'com.example.notes', name: 'Notes', builtin: false, enabled: true, tools: parseManifestTools([{ name: 'summarize', description: 'Summarize notes', mode: 'read', input: { type: 'object' } }]) };
    const { broker } = setup({ providers: [provider], decisions: ['allow_once'], runInApp: async () => ({ status: 'unavailable', reason: 'closed' }) });
    const queued = await broker.call({ kind: 'app', appId: 'com.example.other' }, 'com.example.notes.summarize', {});
    expect(queued.status).toBe('queued');
    expect(await broker.pendingFor('com.example.notes')).toHaveLength(1);
    expect(await broker.complete('com.example.notes', queued.requestId, { ok: true, result: { text: 'hi' } })).toBe(true);
    expect(await broker.result({ kind: 'app', appId: 'com.example.other' }, queued.requestId)).toEqual(expect.objectContaining({ status: 'done', result: { text: 'hi' } }));
    // Another caller cannot read it.
    expect(await broker.result({ kind: 'agent' }, queued.requestId)).toEqual({ status: 'unknown', requestId: queued.requestId });
  });

  it('runs direct storage tools without opening the app', async () => {
    const provider: ToolProvider = { appId: 'com.example.notes', name: 'Notes', builtin: false, enabled: true, tools: parseManifestTools([{ name: 'getNote', description: 'Get', mode: 'read', input: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } }, direct: { op: 'get', collection: 'notes' } }]) };
    const { appData, broker } = setup({ providers: [provider], decisions: ['allow_once'], runInApp: async () => { throw new Error('must not open'); } });
    await appData.forApp('com.example.notes').put('notes', 'a', { t: 1 });
    const result: any = await broker.call({ kind: 'agent' }, 'com.example.notes.getNote', { key: 'a' });
    expect(result).toEqual(expect.objectContaining({ status: 'ok', via: 'direct', result: { key: 'a', value: { t: 1 } } }));
  });
});

describe('policy tables', () => {
  it('lists the new bridge methods and keeps tools as control methods', () => {
    for (const method of ['appData.get', 'appData.put', 'tools.call', 'tools.handle', 'tools.respond']) expect(MINI_APP_METHOD_CAPABILITIES[method]).toBeTruthy();
    for (const method of MINI_APP_TOOL_CONTROL_METHODS) expect(MINI_APP_CONTROL_METHODS).toContain(method);
  });
});
