/**
 * Mini-app tools + skills: how the assistant (the host agent) and other mini apps read and
 * write an app's data, with the host as the only broker.
 *
 *   - An app declares tools in its manifest (`tools: [{ name, description, mode, input,
 *     output, direct? }]`) and ships a `SKILL.md` that explains how to use them. Built-in
 *     apps (ProFit) register the same shape from the host.
 *   - Nobody touches another app's storage. Every call goes through this broker, which picks
 *     the cheapest way to run it:
 *       (a) direct  – a storage tool the app declared with `direct` and a schema runs against
 *                     the app's own appData namespace without opening the app (built-in apps
 *                     run their host-side handler here);
 *       (b) headless – otherwise the host opens the app's isolated WebView hidden, calls the
 *                     handler the app registered with `NativeKit.tools.handle`, returns the
 *                     result and closes it (10 s timeout; counts toward the open-app limit);
 *       (c) mailbox – when the app cannot run now, the request (same request-id format) is
 *                     queued and the app answers it the next time it opens; the caller
 *                     fetches the result later with `result(requestId)`.
 *   - Permissions are host-owned: a read needs the user's OK once per caller and app; every
 *     write asks the user (Allow once / Always / Deny) unless they chose Always. Grants are
 *     listed and revocable in the app's control panel. Every write is audited, inputs and
 *     outputs are validated against the declared schema, calls are rate-limited.
 *   - SKILL.md of a third-party app is untrusted text for the agent to read; it grants
 *     nothing. Enforcement is only the host permission and schema checks here.
 */
import type { AppDataChange, createAppDataStore } from './mini-app-app-data';

export type ToolMode = 'read' | 'write';
export type JsonSchema = Record<string, unknown>;
export type DirectStorageOp = 'get' | 'list' | 'query' | 'count' | 'put' | 'patch' | 'delete';
export type MiniAppToolSpec = {
  name: string;
  description: string;
  mode: ToolMode;
  input?: JsonSchema;
  output?: JsonSchema;
  /** Direct storage tool: runs on the app's appData without opening it. */
  direct?: { op: DirectStorageOp; collection: string; key?: string };
};

export type ToolProvider = {
  appId: string;
  name: string;
  builtin: boolean;
  enabled: boolean;
  tools: MiniAppToolSpec[];
  skill?: string;
};

export type ToolCaller = { kind: 'agent' } | { kind: 'app'; appId: string; sessionId?: string };
export type ToolDecision = 'allow_once' | 'allow_always' | 'deny';
export type ToolGrant = { caller: string; target: string; tool: string; mode: ToolMode; grantedAt: string };
export type MailboxEntry = {
  requestId: string; caller: string; target: string; tool: string; input: unknown;
  createdAt: number; expiresAt: number; status: 'pending' | 'done' | 'failed';
  result?: unknown; error?: { code: string; message: string };
};
export type ToolCallResult =
  | { status: 'ok'; requestId: string; via: 'builtin' | 'direct' | 'app'; result: unknown }
  | { status: 'queued'; requestId: string; via: 'mailbox'; message: string };
export type ToolAuditEntry = { caller: string; target: string; tool: string; mode: ToolMode; via: string; outcome: 'success' | 'denied' | 'error' | 'queued'; error?: string; requestId: string; timestamp: string };

export class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.name = 'ToolError'; this.code = code; }
}

const TOOL_NAME_RE = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const DIRECT_OPS: readonly DirectStorageOp[] = ['get', 'list', 'query', 'count', 'put', 'patch', 'delete'];
const WRITE_OPS = new Set<DirectStorageOp>(['put', 'patch', 'delete']);
const SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
export const MAX_TOOLS_PER_APP = 64;
export const MAX_SKILL_BYTES = 32 * 1024;
export const MAX_TOOL_INPUT_BYTES = 256 * 1024;
export const HEADLESS_TIMEOUT_MS = 10_000;
const MAILBOX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAILBOX_MAX = 200;
export const TOOL_GRANTS_KEY = 'nk.tools.grants.v1';
export const TOOL_MAILBOX_KEY = 'nk.tools.mailbox.v1';
export const TOOL_ACTIVITY_KEY = 'nk.tools.activity.v1';

// ---------------------------------------------------------------------------
// Manifest parsing and schema validation
// ---------------------------------------------------------------------------

function checkSchemaShape(schema: unknown, path: string, depth = 0): JsonSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new ToolError('INVALID_MANIFEST', `${path} must be a JSON schema object`);
  if (depth > 8) throw new ToolError('INVALID_MANIFEST', `${path} is nested too deeply`);
  const value = schema as JsonSchema;
  const types = Array.isArray(value.type) ? value.type : value.type === undefined ? [] : [value.type];
  for (const type of types) if (!SCHEMA_TYPES.has(String(type))) throw new ToolError('INVALID_MANIFEST', `${path}.type has unsupported type ${String(type)}`);
  if (value.properties !== undefined) {
    if (!value.properties || typeof value.properties !== 'object' || Array.isArray(value.properties)) throw new ToolError('INVALID_MANIFEST', `${path}.properties must be an object`);
    for (const [key, child] of Object.entries(value.properties as Record<string, unknown>)) checkSchemaShape(child, `${path}.properties.${key}`, depth + 1);
  }
  if (value.items !== undefined) checkSchemaShape(value.items, `${path}.items`, depth + 1);
  if (value.required !== undefined && !(Array.isArray(value.required) && value.required.every((item) => typeof item === 'string'))) throw new ToolError('INVALID_MANIFEST', `${path}.required must be a string array`);
  if (value.enum !== undefined && !Array.isArray(value.enum)) throw new ToolError('INVALID_MANIFEST', `${path}.enum must be an array`);
  if (value.pattern !== undefined) { try { new RegExp(String(value.pattern)); } catch { throw new ToolError('INVALID_MANIFEST', `${path}.pattern is not a valid regular expression`); } }
  return value;
}

/** Parses `manifest.tools`. Throws ToolError('INVALID_MANIFEST') with a precise path. */
export function parseManifestTools(value: unknown): MiniAppToolSpec[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ToolError('INVALID_MANIFEST', 'tools must be an array');
  if (value.length > MAX_TOOLS_PER_APP) throw new ToolError('INVALID_MANIFEST', `tools may list at most ${MAX_TOOLS_PER_APP} tools`);
  const seen = new Set<string>();
  return value.map((raw, index) => {
    const path = `tools[${index}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('INVALID_MANIFEST', `${path} must be an object`);
    const item = raw as Record<string, unknown>;
    const name = String(item.name ?? '');
    if (!TOOL_NAME_RE.test(name)) throw new ToolError('INVALID_MANIFEST', `${path}.name must start with a lowercase letter and use letters, digits or _ (max 64)`);
    if (seen.has(name)) throw new ToolError('INVALID_MANIFEST', `${path}.name ${name} is listed twice`);
    seen.add(name);
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (!description || description.length > 1000) throw new ToolError('INVALID_MANIFEST', `${path}.description must be 1-1000 characters`);
    const mode = item.mode ?? 'read';
    if (mode !== 'read' && mode !== 'write') throw new ToolError('INVALID_MANIFEST', `${path}.mode must be "read" or "write"`);
    const input = item.input ?? item.schema ?? undefined;
    const spec: MiniAppToolSpec = { name, description, mode };
    if (input !== undefined) spec.input = checkSchemaShape(input, `${path}.input`);
    if (item.output !== undefined) spec.output = checkSchemaShape(item.output, `${path}.output`);
    if (item.direct !== undefined && item.direct !== false) {
      const direct = item.direct as Record<string, unknown>;
      if (!direct || typeof direct !== 'object') throw new ToolError('INVALID_MANIFEST', `${path}.direct must be { op, collection, key? }`);
      const op = String(direct.op ?? '') as DirectStorageOp;
      if (!DIRECT_OPS.includes(op)) throw new ToolError('INVALID_MANIFEST', `${path}.direct.op must be one of ${DIRECT_OPS.join(', ')}`);
      if (WRITE_OPS.has(op) && mode !== 'write') throw new ToolError('INVALID_MANIFEST', `${path}.direct.op ${op} writes data, so mode must be "write"`);
      if (!spec.input) throw new ToolError('INVALID_MANIFEST', `${path} is direct, so it must declare an input schema`);
      const collection = String(direct.collection ?? '');
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(collection)) throw new ToolError('INVALID_MANIFEST', `${path}.direct.collection is invalid`);
      spec.direct = { op, collection, ...(typeof direct.key === 'string' && direct.key ? { key: direct.key.slice(0, 512) } : {}) };
    }
    return spec;
  });
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Validates a value against the supported JSON-schema subset. Returns an error message or undefined. */
export function validateAgainstSchema(schema: JsonSchema | undefined, value: unknown, path = 'input', depth = 0): string | undefined {
  if (!schema) return undefined;
  if (depth > 32) return `${path} is nested too deeply`;
  const actual = typeOf(value);
  const types = Array.isArray(schema.type) ? schema.type.map(String) : schema.type === undefined ? [] : [String(schema.type)];
  if (types.length && !types.some((type) => type === actual || (type === 'number' && actual === 'integer'))) return `${path} must be ${types.join(' or ')}`;
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) return `${path} must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(', ')}`;
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) return `${path} is shorter than ${schema.minLength}`;
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) return `${path} is longer than ${schema.maxLength}`;
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) return `${path} does not match ${schema.pattern}`;
    if (schema.format === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${path} must be a date (YYYY-MM-DD)`;
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return `${path} has more than ${schema.maxItems} items`;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return `${path} has fewer than ${schema.minItems} items`;
    if (schema.items) for (let i = 0; i < value.length; i++) { const error = validateAgainstSchema(schema.items as JsonSchema, value[i], `${path}[${i}]`, depth + 1); if (error) return error; }
  }
  if (actual === 'object') {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const key of (schema.required as string[] | undefined) ?? []) if (record[key] === undefined) return `${path}.${key} is required`;
    for (const [key, child] of Object.entries(record)) {
      if (properties[key]) { const error = validateAgainstSchema(properties[key], child, `${path}.${key}`, depth + 1); if (error) return error; }
      else if (schema.additionalProperties === false) return `${path}.${key} is not allowed`;
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') { const error = validateAgainstSchema(schema.additionalProperties as JsonSchema, child, `${path}.${key}`, depth + 1); if (error) return error; }
    }
  }
  return undefined;
}

/** `appId.tool` -> parts. App ids contain dots, so the tool is after the last dot. */
export function parseToolTarget(target: unknown, tool?: unknown): { appId: string; tool: string } {
  if (typeof tool === 'string' && tool) return { appId: String(target ?? ''), tool };
  const text = String(target ?? '');
  const at = text.lastIndexOf('.');
  if (at <= 0 || at === text.length - 1) throw new ToolError('INVALID_TOOL', 'Tool target must be "<appId>.<tool>"');
  return { appId: text.slice(0, at), tool: text.slice(at + 1) };
}

export function summarizeInput(input: unknown, max = 300): string {
  let text: string;
  try { text = JSON.stringify(input ?? {}); } catch { text = '[unserializable]'; }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// ---------------------------------------------------------------------------
// Broker
// ---------------------------------------------------------------------------

type AppDataStore = ReturnType<typeof createAppDataStore>;
export type BuiltinToolHandler = (tool: string, input: any, context: { data: ReturnType<AppDataStore['forApp']>; caller: string; now: Date }) => Promise<unknown>;
export type RunInAppResult = { status: 'done'; result: unknown } | { status: 'failed'; error: { code: string; message: string } } | { status: 'unavailable'; reason: string };

export type ToolBrokerOptions = {
  providers: () => Promise<ToolProvider[]>;
  appData: AppDataStore;
  builtinHandlers?: Record<string, BuiltinToolHandler>;
  /** Runs a tool inside the app: in an open session with a handler, else headless. */
  runInApp?: (request: { appId: string; tool: string; requestId: string; input: unknown; caller: string; timeoutMs: number }) => Promise<RunInAppResult>;
  /** Host-owned consent prompt (native dialog for app callers, host dialog for the agent). */
  confirm: (request: { caller: ToolCaller; callerLabel: string; target: string; targetLabel: string; tool: string; mode: ToolMode; description: string; summary: string; firstRead: boolean }) => Promise<ToolDecision>;
  storage: { get(key: string): Promise<string | null | undefined>; set(key: string, value: string): Promise<void> };
  audit?: (entry: ToolAuditEntry) => void;
  notifyChange?: (change: AppDataChange) => void;
  now?: () => number;
  rateLimits?: { readPerMinute: number; writePerMinute: number };
};

export function callerId(caller: ToolCaller): string { return caller.kind === 'agent' ? 'agent' : caller.appId; }

export function createToolBroker(options: ToolBrokerOptions) {
  const now = options.now ?? (() => Date.now());
  const limits = options.rateLimits ?? { readPerMinute: 60, writePerMinute: 20 };
  const windows = new Map<string, number[]>();
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(action: () => Promise<T>): Promise<T> => { const next = queue.then(action, action); queue = next.catch(() => undefined); return next; };

  async function readJson<T>(key: string, fallback: T): Promise<T> {
    try { const raw = await options.storage.get(key); return raw ? JSON.parse(raw) as T : fallback; } catch { return fallback; }
  }
  const writeJson = (key: string, value: unknown) => options.storage.set(key, JSON.stringify(value));
  const grantKey = (caller: string, target: string, tool: string) => `${caller}|${target}|${tool}`;

  function rateLimit(caller: string, target: string, mode: ToolMode): void {
    const key = `${caller}|${target}|${mode}`;
    const cutoff = now() - 60_000;
    const hits = (windows.get(key) ?? []).filter((at) => at > cutoff);
    if (hits.length >= (mode === 'write' ? limits.writePerMinute : limits.readPerMinute)) throw new ToolError('RATE_LIMITED', `Too many ${mode} calls to ${target}; try again in a minute`);
    hits.push(now()); windows.set(key, hits);
  }

  async function findProvider(appId: string): Promise<ToolProvider> {
    const provider = (await options.providers()).find((item) => item.appId === appId);
    if (!provider) throw new ToolError('APP_NOT_FOUND', `No installed app ${appId} offers tools`);
    if (!provider.enabled) throw new ToolError('APP_DISABLED', `${provider.name} is turned off`);
    return provider;
  }

  async function labelFor(id: string): Promise<string> {
    if (id === 'agent') return 'Assistant';
    return (await options.providers().catch(() => [])).find((item) => item.appId === id)?.name ?? id;
  }

  async function authorizeCall(caller: ToolCaller, provider: ToolProvider, spec: MiniAppToolSpec, input: unknown): Promise<'stored' | 'once'> {
    const id = callerId(caller);
    const grants = await readJson<Record<string, ToolGrant>>(TOOL_GRANTS_KEY, {});
    const stored = grants[grantKey(id, provider.appId, spec.name)];
    // A read is granted once per caller -> app (any read tool of that app).
    const readGrant = grants[grantKey(id, provider.appId, '*read')];
    if (spec.mode === 'read' && (readGrant || stored)) return 'stored';
    if (spec.mode === 'write' && stored?.mode === 'write') return 'stored';
    const decision = await options.confirm({
      caller, callerLabel: await labelFor(id), target: provider.appId, targetLabel: provider.name, tool: spec.name,
      mode: spec.mode, description: spec.description, summary: summarizeInput(input), firstRead: spec.mode === 'read',
    });
    if (decision === 'deny') throw new ToolError('PERMISSION_DENIED', `You did not allow ${spec.mode === 'write' ? 'changing' : 'reading'} ${provider.name} data`);
    if (spec.mode === 'read' || decision === 'allow_always') {
      await serial(async () => {
        const latest = await readJson<Record<string, ToolGrant>>(TOOL_GRANTS_KEY, {});
        const key = spec.mode === 'read' ? grantKey(id, provider.appId, '*read') : grantKey(id, provider.appId, spec.name);
        latest[key] = { caller: id, target: provider.appId, tool: spec.mode === 'read' ? '*read' : spec.name, mode: spec.mode, grantedAt: new Date(now()).toISOString() };
        await writeJson(TOOL_GRANTS_KEY, latest);
      });
      return 'stored';
    }
    return 'once';
  }

  async function runDirect(provider: ToolProvider, spec: MiniAppToolSpec, input: any, caller: string): Promise<unknown> {
    const direct = spec.direct!;
    const data = options.appData.forApp(provider.appId, { source: 'host', caller, tool: spec.name });
    const key = direct.key ?? input?.key;
    switch (direct.op) {
      case 'get': return { key, value: (await data.get(direct.collection, key)) ?? null };
      case 'list': return { rows: await data.list(direct.collection, { prefix: input?.prefix, limit: input?.limit, offset: input?.offset }) };
      case 'query': return { rows: await data.query(direct.collection, { where: input?.where, prefix: input?.prefix, limit: input?.limit, offset: input?.offset }) };
      case 'count': return { count: await data.count(direct.collection, { prefix: input?.prefix }) };
      case 'put': return data.put(direct.collection, key, input?.value);
      case 'patch': return data.patch(direct.collection, key, input?.value);
      case 'delete': return data.delete(direct.collection, key);
    }
  }

  async function logActivity(entry: ToolAuditEntry): Promise<void> {
    try { options.audit?.(entry); } catch { /* never break a call */ }
    if (entry.mode !== 'write' && entry.outcome === 'success') return;
    await serial(async () => {
      const list = await readJson<ToolAuditEntry[]>(TOOL_ACTIVITY_KEY, []);
      list.push(entry);
      await writeJson(TOOL_ACTIVITY_KEY, list.slice(-300));
    }).catch(() => undefined);
  }

  async function enqueue(entry: MailboxEntry): Promise<void> {
    await serial(async () => {
      const list = (await readJson<MailboxEntry[]>(TOOL_MAILBOX_KEY, [])).filter((item) => item.expiresAt > now());
      if (list.filter((item) => item.status === 'pending' && item.target === entry.target).length >= 50) throw new ToolError('MAILBOX_FULL', `Too many requests are waiting for ${entry.target}`);
      list.push(entry);
      await writeJson(TOOL_MAILBOX_KEY, list.slice(-MAILBOX_MAX));
    });
  }

  const broker = {
    /** Tool discovery: every enabled app's tools, and whether it has a skill file. */
    async listTools(): Promise<Array<{ appId: string; name: string; builtin: boolean; hasSkill: boolean; tools: MiniAppToolSpec[] }>> {
      return (await options.providers()).filter((item) => item.enabled && item.tools.length).map((item) => ({
        appId: item.appId, name: item.name, builtin: item.builtin, hasSkill: !!item.skill, tools: item.tools,
      }));
    },
    /** The app's SKILL.md. Third-party skill text is untrusted: it explains, it grants nothing. */
    async getSkill(appId: string): Promise<{ appId: string; name: string; builtin: boolean; trusted: boolean; skill: string; tools: MiniAppToolSpec[] }> {
      const provider = await findProvider(appId);
      return { appId, name: provider.name, builtin: provider.builtin, trusted: provider.builtin, skill: provider.skill ?? '', tools: provider.tools };
    },
    async call(caller: ToolCaller, target: unknown, toolOrInput?: unknown, maybeInput?: unknown, callOptions: { timeoutMs?: number } = {}): Promise<ToolCallResult> {
      const explicitTool = typeof toolOrInput === 'string' && maybeInput !== undefined ? toolOrInput : undefined;
      const parsed = parseToolTarget(target, explicitTool);
      const input = explicitTool ? maybeInput : (toolOrInput ?? {});
      const id = callerId(caller);
      const requestId = crypto.randomUUID();
      const provider = await findProvider(parsed.appId);
      if (caller.kind === 'app' && caller.appId === provider.appId) throw new ToolError('INVALID_TOOL', 'Use your own storage directly; tools are for other callers');
      const spec = provider.tools.find((item) => item.name === parsed.tool);
      if (!spec) throw new ToolError('TOOL_NOT_FOUND', `${provider.name} has no tool ${parsed.tool}`);
      let size = 0; try { size = new TextEncoder().encode(JSON.stringify(input ?? {})).length; } catch { throw new ToolError('INVALID_INPUT', 'Tool input must be JSON'); }
      if (size > MAX_TOOL_INPUT_BYTES) throw new ToolError('INVALID_INPUT', `Tool input exceeds ${MAX_TOOL_INPUT_BYTES} bytes`);
      const inputError = validateAgainstSchema(spec.input, input ?? {});
      if (inputError) throw new ToolError('INVALID_INPUT', inputError);
      const base = { caller: id, target: provider.appId, tool: spec.name, mode: spec.mode, requestId, timestamp: new Date(now()).toISOString() };
      try {
        rateLimit(id, provider.appId, spec.mode);
        await authorizeCall(caller, provider, spec, input);
      } catch (error) {
        await logActivity({ ...base, via: 'host', outcome: 'denied', error: (error as ToolError).code ?? 'PERMISSION_DENIED' });
        throw error;
      }
      let via: 'builtin' | 'direct' | 'app' = 'app';
      try {
        let result: unknown;
        const builtin = provider.builtin ? options.builtinHandlers?.[provider.appId] : undefined;
        if (builtin) {
          via = 'builtin';
          result = await builtin(spec.name, input ?? {}, { data: options.appData.forApp(provider.appId, { source: 'host', caller: id, tool: spec.name }), caller: id, now: new Date(now()) });
        } else if (spec.direct) {
          via = 'direct';
          result = await runDirect(provider, spec, input ?? {}, id);
        } else {
          const outcome = options.runInApp
            ? await options.runInApp({ appId: provider.appId, tool: spec.name, requestId, input: input ?? {}, caller: id, timeoutMs: Math.min(HEADLESS_TIMEOUT_MS, Math.max(1000, callOptions.timeoutMs ?? HEADLESS_TIMEOUT_MS)) })
            : { status: 'unavailable' as const, reason: 'Apps cannot run tools on this build' };
          if (outcome.status === 'failed') throw new ToolError(outcome.error.code || 'TOOL_FAILED', outcome.error.message);
          if (outcome.status === 'unavailable') {
            await enqueue({ requestId, caller: id, target: provider.appId, tool: spec.name, input: input ?? {}, createdAt: now(), expiresAt: now() + MAILBOX_TTL_MS, status: 'pending' });
            await logActivity({ ...base, via: 'mailbox', outcome: 'queued' });
            return { status: 'queued', requestId, via: 'mailbox', message: `${provider.name} could not run now (${outcome.reason}). The request waits until the app is opened; fetch the answer with this request id.` };
          }
          result = outcome.result;
        }
        const outputError = validateAgainstSchema(spec.output, result, 'output');
        if (outputError) throw new ToolError('TOOL_OUTPUT_INVALID', outputError);
        await logActivity({ ...base, via, outcome: 'success' });
        return { status: 'ok', requestId, via, result };
      } catch (error) {
        await logActivity({ ...base, via, outcome: 'error', error: (error as ToolError).code ?? 'TOOL_FAILED' });
        throw error;
      }
    },
    /** The answer to a queued request, for the caller that sent it. */
    async result(caller: ToolCaller, requestId: string): Promise<MailboxEntry | { status: 'unknown'; requestId: string }> {
      const entry = (await readJson<MailboxEntry[]>(TOOL_MAILBOX_KEY, [])).find((item) => item.requestId === requestId && item.caller === callerId(caller));
      return entry ?? { status: 'unknown', requestId };
    },
    /** Requests waiting for an app (handed over when it opens and registers handlers). */
    async pendingFor(appId: string): Promise<MailboxEntry[]> {
      return (await readJson<MailboxEntry[]>(TOOL_MAILBOX_KEY, [])).filter((item) => item.target === appId && item.status === 'pending' && item.expiresAt > now());
    },
    async complete(appId: string, requestId: string, outcome: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }): Promise<boolean> {
      return serial(async () => {
        const list = await readJson<MailboxEntry[]>(TOOL_MAILBOX_KEY, []);
        const entry = list.find((item) => item.requestId === requestId && item.target === appId && item.status === 'pending');
        if (!entry) return false;
        if (outcome.ok) {
          const provider = (await options.providers()).find((item) => item.appId === appId);
          const spec = provider?.tools.find((item) => item.name === entry.tool);
          const outputError = validateAgainstSchema(spec?.output, outcome.result, 'output');
          if (outputError) { entry.status = 'failed'; entry.error = { code: 'TOOL_OUTPUT_INVALID', message: outputError }; }
          else { entry.status = 'done'; entry.result = outcome.result; }
        } else { entry.status = 'failed'; entry.error = { code: String(outcome.error.code || 'TOOL_FAILED').slice(0, 64), message: String(outcome.error.message || 'Tool failed').slice(0, 500) }; }
        await writeJson(TOOL_MAILBOX_KEY, list);
        return true;
      });
    },
    async listGrants(appId?: string): Promise<ToolGrant[]> {
      const grants = Object.values(await readJson<Record<string, ToolGrant>>(TOOL_GRANTS_KEY, {}));
      return appId ? grants.filter((grant) => grant.target === appId || grant.caller === appId) : grants;
    },
    /** Revokes matching grants; omit a field to match any. Returns how many were removed. */
    async revokeGrants(filter: { caller?: string; target?: string; tool?: string; appId?: string } = {}): Promise<number> {
      return serial(async () => {
        const grants = await readJson<Record<string, ToolGrant>>(TOOL_GRANTS_KEY, {});
        let removed = 0;
        for (const [key, grant] of Object.entries(grants)) {
          if (filter.caller && grant.caller !== filter.caller) continue;
          if (filter.target && grant.target !== filter.target) continue;
          if (filter.tool && grant.tool !== filter.tool) continue;
          if (filter.appId && grant.caller !== filter.appId && grant.target !== filter.appId) continue;
          delete grants[key]; removed += 1;
        }
        if (removed) await writeJson(TOOL_GRANTS_KEY, grants);
        return removed;
      });
    },
    async activity(appId?: string, limit = 50): Promise<ToolAuditEntry[]> {
      const list = await readJson<ToolAuditEntry[]>(TOOL_ACTIVITY_KEY, []);
      return (appId ? list.filter((item) => item.target === appId || item.caller === appId) : list).slice(-limit).reverse();
    },
    /** Panel data for one app: the tools it offers and every grant that involves it. */
    async panelSnapshot(appId: string): Promise<{ tools: Array<Pick<MiniAppToolSpec, 'name' | 'description' | 'mode'>>; grants: Array<ToolGrant & { callerLabel: string; targetLabel: string; summary: string }> }> {
      const provider = (await options.providers()).find((item) => item.appId === appId);
      const grants = await broker.listGrants(appId);
      return {
        tools: (provider?.tools ?? []).map(({ name, description, mode }) => ({ name, description, mode })),
        grants: await Promise.all(grants.map(async (grant) => ({
          ...grant, callerLabel: await labelFor(grant.caller), targetLabel: await labelFor(grant.target),
          summary: grant.tool === '*read' ? 'May read data' : `May always run ${grant.tool} (writes)`,
        }))),
      };
    },
    notifyChange: (change: AppDataChange) => options.notifyChange?.(change),
  };
  return broker;
}

export type ToolBroker = ReturnType<typeof createToolBroker>;
