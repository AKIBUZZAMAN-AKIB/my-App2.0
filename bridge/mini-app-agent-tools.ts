/**
 * Mini-app agent tools: the host side of docs/MINI-APP-AGENT-TOOLS.md.
 *
 * A mini-app package may declare tools for the assistant in `nativekit.agent.json` and explain
 * them in a skill file (`SKILL.md`). Both are package files, so they are covered by the package
 * integrity hash: a changed tool list is a changed package (the host disables it until the user
 * enables it again), and grants are bound to the digest of the agent manifest.
 *
 * Execution:
 *   - storage tools: the host reads/writes the app's own sandbox directly (sharded JSON store,
 *     bridge/nk-sharded-store.js), without opening the app, then notifies the app (`notify`
 *     topic, e.g. profit.refresh) so an open UI reloads. Declarative operations only: read,
 *     set-entry, remove-entry, append, update-item. Writes are three-way merged with what the
 *     app wrote meanwhile, recorded in the undo log, and refused while the store is empty
 *     (the app has not migrated its data yet) or unreadable.
 *   - hidden-launch tools: the host opens the app hidden (or uses a running session), sends an
 *     `apps.request` envelope from the host and waits for `apps.reply`, with a timeout.
 *
 * Permissions (asked in the host's trusted UI, never by the app):
 *   - read tool: asked once; "Always allow" is remembered per app + tool + manifest digest.
 *   - write tool: asked every time; "Allow for this chat" lasts for the agent session only.
 * Every call is written to the audit log; every storage write to the undo log.
 *
 * Built-in pages (bridge/builtin-page-tools.ts) use the same manifest schema and this same
 * broker: their entries carry source "builtin", their storage tools reach the main app's own
 * data (confined to the page's declared roots/keys), and they may also declare a
 * "local-storage-json" storage for pages that keep one JSON document in localStorage.
 */
import './nk-sharded-store.js';
import { isMiniAppId, isMiniAppTopic } from './mini-app-native-policy';
import type { MessageReply, MessageTarget } from './mini-app-messaging';

// ---------------------------------------------------------------------------------------------
// Sharded store (plain JS, shared byte for byte with mini-app packages)

export type ShardedFs = {
  read: (path: string) => Promise<string | null> | string | null;
  write: (path: string, text: string) => Promise<unknown> | unknown;
  remove: (path: string) => Promise<unknown> | unknown;
  list: (path: string) => Promise<Array<{ name: string; mtime?: number }>> | Array<{ name: string; mtime?: number }>;
};
export type ShardedLoad = { status: 'ok' | 'empty' | 'recovered' | 'corrupt'; data: Record<string, any> | null; seq: number; problems: string[] };
export type ShardedStore = {
  load: () => Promise<ShardedLoad>;
  commit: (data: unknown, options?: { replace?: boolean }) => Promise<{ seq: number; data: Record<string, any>; merged: boolean; written: number }>;
  collectGarbage: () => Promise<number>;
  readonly baseSeq: number | undefined;
  readonly quarantined: boolean;
};
export type ShardedStoreApi = {
  FORMAT: string;
  VERSION: number;
  MAX_PIECE_BYTES: number;
  createStore: (options: { fs: ShardedFs; dir: string; shardBy?: Record<string, 'month'>; maxPieceBytes?: number; gcGraceMs?: number; now?: () => number }) => ShardedStore;
  merge3: (base: unknown, ours: unknown, theirs: unknown, shardBy?: Record<string, 'month'>) => Record<string, any>;
  splitText: (text: string, maxBytes: number) => string[];
  utf8Length: (text: string) => number;
  hash: (text: string) => string;
};

export function shardedStoreApi(): ShardedStoreApi {
  const api = (globalThis as any).NKShardedStore as ShardedStoreApi | undefined;
  if (!api || typeof api.createStore !== 'function') throw new Error('nk-sharded-store.js is not loaded');
  return api;
}

// ---------------------------------------------------------------------------------------------
// Manifest

export const AGENT_MANIFEST_FILE = 'nativekit.agent.json';
export const AGENT_LIMITS = {
  maxTools: 32,
  maxDescription: 500,
  maxSkillBytes: 64 * 1024,
  maxManifestBytes: 64 * 1024,
  maxInputBytes: 16 * 1024,
  maxResultBytes: 256 * 1024,
  maxAuditEntries: 500,
  maxUndoEntries: 50,
  maxUndoBytes: 512 * 1024,
  hiddenLaunchTimeoutMs: 15_000,
  defaultToolTimeoutMs: 10_000,
  maxToolTimeoutMs: 30_000,
};

export type JsonSchemaLite = {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'object' | 'array';
  enum?: unknown[];
  format?: 'date' | 'date-time';
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  description?: string;
  properties?: Record<string, JsonSchemaLite>;
  required?: string[];
};

export type StorageDecl =
  | { backend: 'sharded-json'; directory: 'Data'; path: string; shardBy: Record<string, 'month'>; description?: string }
  /** Built-in pages only: one JSON document under a localStorage key of the main app. */
  | { backend: 'local-storage-json'; key: string; description?: string };
/** optional: when the input was not given, the check is skipped (the reference is optional). */
export type RequireRef = { field: string; match: string; input: string; optional?: boolean };
export type Operation =
  /** filter: a map field keyed "..._YYYY-MM-DD", or a list field whose items carry a date or
   *  ISO date-time in itemKey (and optionally itemEndKey, for items that span days). */
  | { op: 'read'; filter?: { field: string; from?: string; to?: string; itemKey?: string; itemEndKey?: string }; fields?: string[] }
  /** Sets top-level fields of the document (only the ones whose inputs were given). */
  | { op: 'set-fields'; set: Record<string, unknown>; require?: RequireRef[] }
  | { op: 'set-entry'; field: string; key: string; value: unknown; require?: RequireRef[] }
  | { op: 'remove-entry'; field: string; key: string; require?: RequireRef[] }
  | { op: 'append'; field: string; item: unknown; id?: { prefix: string; style: 'timestamp' | 'random' | 'number' }; defaults?: Record<string, unknown>; require?: RequireRef[] }
  | { op: 'update-item'; field: string; match: { key: string; input: string }; set: unknown; require?: RequireRef[] }
  | { op: 'remove-item'; field: string; match: { key: string; input: string }; require?: RequireRef[] };

export type AgentTool = {
  name: string;
  description: string;
  access: 'read' | 'write';
  execution: 'storage' | 'hidden-launch';
  input: JsonSchemaLite;
  storage?: string;
  operation?: Operation;
  notify?: { topic: string };
  topic?: string;
  timeoutMs?: number;
};

export type AgentManifest = {
  schemaVersion: 1;
  appId: string;
  skill?: string;
  storage: Record<string, StorageDecl>;
  tools: AgentTool[];
  /** Hash of the manifest text and the skill text: grants are bound to it. */
  digest: string;
};

export class AgentToolError extends Error {
  constructor(public readonly code: string, message: string) { super(message); this.name = 'AgentToolError'; }
}
const fail = (code: string, message: string): never => { throw new AgentToolError(code, message); };

const TOOL_NAME_RE = /^[a-z][a-z0-9]*(?:\.[A-Za-z][A-Za-z0-9]*){1,3}$/;
const FIELD_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const STORE_PATH_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+){0,4}$/;
const LOCAL_KEY_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
/** ISO 8601 date and time, with optional seconds/fraction and an optional Z or ±hh:mm offset. */
const DATE_TIME_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,3})?)?(Z|[+-]([01]\d|2[0-3]):?[0-5]\d)?$/;
const PLACEHOLDER_RE = /\{(\$?[A-Za-z_][A-Za-z0-9_]*)\}/g;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const isObject = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);

function parseSchema(raw: unknown, where: string, depth = 0): JsonSchemaLite {
  if (!isObject(raw)) return fail('AGENT_MANIFEST_INVALID', `${where} must be an object`);
  if (depth > 4) fail('AGENT_MANIFEST_INVALID', `${where} is nested too deeply`);
  const out: JsonSchemaLite = {};
  if (raw.type !== undefined) {
    if (!['string', 'number', 'integer', 'boolean', 'object', 'array'].includes(raw.type)) fail('AGENT_MANIFEST_INVALID', `${where}.type is not supported`);
    out.type = raw.type;
  }
  if (raw.enum !== undefined) {
    if (!Array.isArray(raw.enum) || !raw.enum.length || raw.enum.length > 50 || raw.enum.some((v: unknown) => v !== null && typeof v === 'object')) fail('AGENT_MANIFEST_INVALID', `${where}.enum must list 1-50 plain values`);
    out.enum = raw.enum.slice();
  }
  if (raw.format !== undefined) { if (raw.format !== 'date' && raw.format !== 'date-time') fail('AGENT_MANIFEST_INVALID', `${where}.format must be "date" or "date-time"`); out.format = raw.format; }
  for (const key of ['maxLength', 'minimum', 'maximum'] as const) {
    if (raw[key] !== undefined) { if (typeof raw[key] !== 'number' || !Number.isFinite(raw[key])) fail('AGENT_MANIFEST_INVALID', `${where}.${key} must be a number`); out[key] = raw[key]; }
  }
  if (typeof raw.description === 'string') out.description = raw.description.slice(0, AGENT_LIMITS.maxDescription);
  if (raw.properties !== undefined) {
    if (!isObject(raw.properties)) fail('AGENT_MANIFEST_INVALID', `${where}.properties must be an object`);
    out.properties = {};
    for (const [name, child] of Object.entries(raw.properties)) {
      if (!FIELD_RE.test(name)) fail('AGENT_MANIFEST_INVALID', `${where}.properties has an invalid name: ${name}`);
      out.properties[name] = parseSchema(child, `${where}.properties.${name}`, depth + 1);
    }
  }
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || raw.required.some((name: unknown) => typeof name !== 'string' || !out.properties?.[name as string])) fail('AGENT_MANIFEST_INVALID', `${where}.required must name declared properties`);
    out.required = raw.required.slice();
  }
  return out;
}

function placeholders(template: unknown, found: Set<string> = new Set()): Set<string> {
  if (typeof template === 'string') { for (const match of template.matchAll(PLACEHOLDER_RE)) found.add(match[1]); }
  else if (Array.isArray(template)) template.forEach((item) => placeholders(item, found));
  else if (isObject(template)) Object.values(template).forEach((item) => placeholders(item, found));
  return found;
}

function checkPlaceholders(template: unknown, input: JsonSchemaLite, where: string): void {
  for (const name of placeholders(template)) {
    if (name === '$now' || name === '$today') continue;
    if (!input.properties?.[name]) fail('AGENT_MANIFEST_INVALID', `${where} uses {${name}}, which the tool input does not declare`);
  }
}

function parseRequire(raw: unknown, input: JsonSchemaLite, where: string): RequireRef[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 4) return fail('AGENT_MANIFEST_INVALID', `${where} must be a list`);
  return raw.map((item, index) => {
    if (!isObject(item) || !FIELD_RE.test(item.field) || !FIELD_RE.test(item.match) || typeof item.input !== 'string' || !input.properties?.[item.input]) fail('AGENT_MANIFEST_INVALID', `${where}[${index}] needs field, match and a declared input`);
    if (item.optional !== undefined && typeof item.optional !== 'boolean') fail('AGENT_MANIFEST_INVALID', `${where}[${index}].optional must be a boolean`);
    return { field: item.field, match: item.match, input: item.input, ...(item.optional ? { optional: true } : {}) };
  });
}

function parseOperation(raw: unknown, tool: { access: string; input: JsonSchemaLite }, where: string): Operation {
  if (!isObject(raw)) return fail('AGENT_MANIFEST_INVALID', `${where} is required for storage tools`);
  const field = raw.field;
  const needField = () => { if (!FIELD_RE.test(field)) fail('AGENT_MANIFEST_INVALID', `${where}.field is invalid`); };
  const needWrite = () => { if (tool.access !== 'write') fail('AGENT_MANIFEST_INVALID', `${where}: ${raw.op} needs access "write"`); };
  switch (raw.op) {
    case 'read': {
      if (tool.access !== 'read') fail('AGENT_MANIFEST_INVALID', `${where}: read needs access "read"`);
      let fields: string[] | undefined;
      if (raw.fields !== undefined) {
        if (!Array.isArray(raw.fields) || !raw.fields.length || raw.fields.length > 16 || raw.fields.some((name: unknown) => typeof name !== 'string' || !FIELD_RE.test(name))) fail('AGENT_MANIFEST_INVALID', `${where}.fields must list 1-16 top-level field names`);
        fields = raw.fields.slice();
      }
      if (raw.filter === undefined) return fields ? { op: 'read', fields } : { op: 'read' };
      const filter = raw.filter;
      if (!isObject(filter) || !FIELD_RE.test(filter.field)) return fail('AGENT_MANIFEST_INVALID', `${where}.filter.field is invalid`);
      for (const key of ['from', 'to']) if (filter[key] !== undefined && !tool.input.properties?.[filter[key]]) fail('AGENT_MANIFEST_INVALID', `${where}.filter.${key} must name a declared input`);
      for (const key of ['itemKey', 'itemEndKey']) if (filter[key] !== undefined && !FIELD_RE.test(filter[key])) fail('AGENT_MANIFEST_INVALID', `${where}.filter.${key} is invalid`);
      if (filter.itemEndKey !== undefined && filter.itemKey === undefined) fail('AGENT_MANIFEST_INVALID', `${where}.filter.itemEndKey needs itemKey`);
      const parsedFilter: { field: string; from?: string; to?: string; itemKey?: string; itemEndKey?: string } = { field: filter.field, from: filter.from, to: filter.to };
      if (filter.itemKey !== undefined) parsedFilter.itemKey = filter.itemKey;
      if (filter.itemEndKey !== undefined) parsedFilter.itemEndKey = filter.itemEndKey;
      return { op: 'read', filter: parsedFilter, ...(fields ? { fields } : {}) };
    }
    case 'set-entry':
      needWrite(); needField();
      if (typeof raw.key !== 'string' || !raw.key) fail('AGENT_MANIFEST_INVALID', `${where}.key must be a template string`);
      checkPlaceholders(raw.key, tool.input, `${where}.key`); checkPlaceholders(raw.value, tool.input, `${where}.value`);
      if (raw.value === undefined) fail('AGENT_MANIFEST_INVALID', `${where}.value is required`);
      return { op: 'set-entry', field, key: raw.key, value: raw.value, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    case 'remove-entry':
      needWrite(); needField();
      if (typeof raw.key !== 'string' || !raw.key) fail('AGENT_MANIFEST_INVALID', `${where}.key must be a template string`);
      checkPlaceholders(raw.key, tool.input, `${where}.key`);
      return { op: 'remove-entry', field, key: raw.key, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    case 'append': {
      needWrite(); needField();
      if (!isObject(raw.item)) fail('AGENT_MANIFEST_INVALID', `${where}.item must be an object template`);
      checkPlaceholders(raw.item, tool.input, `${where}.item`);
      let id: { prefix: string; style: 'timestamp' | 'random' | 'number' } | undefined;
      if (raw.id !== undefined) {
        if (!isObject(raw.id) || typeof raw.id.prefix !== 'string' || !/^[A-Za-z0-9_-]{0,16}$/.test(raw.id.prefix) || !['timestamp', 'random', 'number'].includes(raw.id.style)) fail('AGENT_MANIFEST_INVALID', `${where}.id needs prefix and style "timestamp", "random" or "number"`);
        if (raw.id.style === 'number' && raw.id.prefix !== '') fail('AGENT_MANIFEST_INVALID', `${where}.id: style "number" takes an empty prefix`);
        id = { prefix: raw.id.prefix, style: raw.id.style };
      }
      if (raw.defaults !== undefined && !isObject(raw.defaults)) fail('AGENT_MANIFEST_INVALID', `${where}.defaults must be an object`);
      for (const name of Object.keys(raw.defaults ?? {})) if (!tool.input.properties?.[name]) fail('AGENT_MANIFEST_INVALID', `${where}.defaults.${name} is not a declared input`);
      return { op: 'append', field, item: raw.item, id, defaults: raw.defaults, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    }
    case 'update-item':
      needWrite(); needField();
      if (!isObject(raw.match) || !FIELD_RE.test(raw.match.key) || !tool.input.properties?.[raw.match.input]) fail('AGENT_MANIFEST_INVALID', `${where}.match needs key and a declared input`);
      if (!isObject(raw.set)) fail('AGENT_MANIFEST_INVALID', `${where}.set must be an object template`);
      checkPlaceholders(raw.set, tool.input, `${where}.set`);
      if (Object.keys(raw.set).includes(raw.match.key)) fail('AGENT_MANIFEST_INVALID', `${where}.set must not change ${raw.match.key}`);
      return { op: 'update-item', field, match: { key: raw.match.key, input: raw.match.input }, set: raw.set, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    case 'set-fields':
      needWrite();
      if (!isObject(raw.set) || !Object.keys(raw.set).length || Object.keys(raw.set).some((name) => !FIELD_RE.test(name))) fail('AGENT_MANIFEST_INVALID', `${where}.set must map top-level field names to templates`);
      return { op: 'set-fields', set: raw.set, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    case 'remove-item':
      needWrite(); needField();
      if (!isObject(raw.match) || !FIELD_RE.test(raw.match.key) || !tool.input.properties?.[raw.match.input]) fail('AGENT_MANIFEST_INVALID', `${where}.match needs key and a declared input`);
      return { op: 'remove-item', field, match: { key: raw.match.key, input: raw.match.input }, require: parseRequire(raw.require, tool.input, `${where}.require`) };
    default:
      return fail('AGENT_MANIFEST_INVALID', `${where}.op is not supported`);
  }
}

/** Validates nativekit.agent.json (and binds it to the skill text) for the package of appId. */
export type ManifestOptions = {
  /** Built-in page provider: allows the "local-storage-json" backend. */
  builtin?: boolean;
};

export function parseAgentManifest(text: string, appId: string, skillText = '', hash: (text: string) => string = (t) => shardedStoreApi().hash(t), options: ManifestOptions = {}): AgentManifest {
  if (typeof text !== 'string' || new TextEncoder().encode(text).byteLength > AGENT_LIMITS.maxManifestBytes) fail('AGENT_MANIFEST_INVALID', `${AGENT_MANIFEST_FILE} is missing or too large`);
  if (new TextEncoder().encode(skillText).byteLength > AGENT_LIMITS.maxSkillBytes) fail('AGENT_MANIFEST_INVALID', 'The skill file is too large');
  let raw: any;
  try { raw = JSON.parse(text); } catch { return fail('AGENT_MANIFEST_INVALID', `${AGENT_MANIFEST_FILE} is not valid JSON`); }
  if (!isObject(raw) || raw.schemaVersion !== 1) fail('AGENT_MANIFEST_INVALID', 'schemaVersion must be 1');
  if (!isMiniAppId(appId) || raw.appId !== appId) fail('AGENT_MANIFEST_INVALID', 'appId must match the package id');
  if (raw.skill !== undefined && (typeof raw.skill !== 'string' || !/^[A-Za-z0-9_./-]{1,80}\.md$/.test(raw.skill) || raw.skill.includes('..'))) fail('AGENT_MANIFEST_INVALID', 'skill must be a package-relative .md path');
  const storage: Record<string, StorageDecl> = {};
  if (raw.storage !== undefined) {
    if (!isObject(raw.storage)) fail('AGENT_MANIFEST_INVALID', 'storage must be an object');
    for (const [name, decl] of Object.entries<any>(raw.storage)) {
      if (!TOOL_NAME_RE.test(name) && !FIELD_RE.test(name)) fail('AGENT_MANIFEST_INVALID', `storage name ${name} is invalid`);
      if (isObject(decl) && decl.backend === 'local-storage-json') {
        if (!options.builtin) fail('AGENT_MANIFEST_INVALID', `storage ${name}: backend "local-storage-json" is only available to built-in pages`);
        if (typeof decl.key !== 'string' || !LOCAL_KEY_RE.test(decl.key)) fail('AGENT_MANIFEST_INVALID', `storage ${name}: key must be a localStorage key like "app-data.v1"`);
        storage[name] = { backend: 'local-storage-json', key: decl.key, description: typeof decl.description === 'string' ? decl.description.slice(0, AGENT_LIMITS.maxDescription) : undefined };
        continue;
      }
      if (!isObject(decl) || decl.backend !== 'sharded-json') fail('AGENT_MANIFEST_INVALID', `storage ${name}: backend must be "sharded-json"${options.builtin ? ' or "local-storage-json"' : ''}`);
      if ((decl.directory ?? 'Data') !== 'Data') fail('AGENT_MANIFEST_INVALID', `storage ${name}: directory must be "Data"`);
      if (typeof decl.path !== 'string' || !STORE_PATH_RE.test(decl.path)) fail('AGENT_MANIFEST_INVALID', `storage ${name}: path must be a relative directory like "app/store"`);
      const shardBy: Record<string, 'month'> = {};
      if (decl.shardBy !== undefined) {
        if (!isObject(decl.shardBy)) fail('AGENT_MANIFEST_INVALID', `storage ${name}: shardBy must be an object`);
        for (const [field, mode] of Object.entries(decl.shardBy)) {
          if (!FIELD_RE.test(field) || mode !== 'month') fail('AGENT_MANIFEST_INVALID', `storage ${name}: shardBy.${field} must be "month"`);
          shardBy[field] = 'month';
        }
      }
      storage[name] = { backend: 'sharded-json', directory: 'Data', path: decl.path, shardBy, description: typeof decl.description === 'string' ? decl.description.slice(0, AGENT_LIMITS.maxDescription) : undefined };
    }
  }
  if (!Array.isArray(raw.tools) || !raw.tools.length || raw.tools.length > AGENT_LIMITS.maxTools) fail('AGENT_MANIFEST_INVALID', `tools must list 1-${AGENT_LIMITS.maxTools} tools`);
  const names = new Set<string>();
  const tools = raw.tools.map((item: any, index: number): AgentTool => {
    const where = `tools[${index}]`;
    if (!isObject(item) || typeof item.name !== 'string' || !TOOL_NAME_RE.test(item.name)) fail('AGENT_MANIFEST_INVALID', `${where}.name must look like "app.doThing"`);
    if (names.has(item.name)) fail('AGENT_MANIFEST_INVALID', `${where}.name is a duplicate`);
    names.add(item.name);
    if (typeof item.description !== 'string' || !item.description.trim()) fail('AGENT_MANIFEST_INVALID', `${where}.description is required`);
    if (item.access !== 'read' && item.access !== 'write') fail('AGENT_MANIFEST_INVALID', `${where}.access must be "read" or "write"`);
    const input = parseSchema(item.input ?? { type: 'object', properties: {} }, `${where}.input`);
    if (input.type !== 'object') fail('AGENT_MANIFEST_INVALID', `${where}.input.type must be "object"`);
    const tool: AgentTool = { name: item.name, description: item.description.slice(0, AGENT_LIMITS.maxDescription), access: item.access, execution: item.execution, input };
    if (item.notify !== undefined) {
      if (!isObject(item.notify) || !isMiniAppTopic(item.notify.topic)) fail('AGENT_MANIFEST_INVALID', `${where}.notify.topic must be a lowercase topic`);
      tool.notify = { topic: item.notify.topic };
    }
    if (item.execution === 'storage') {
      if (typeof item.storage !== 'string' || !storage[item.storage]) fail('AGENT_MANIFEST_INVALID', `${where}.storage must name a declared storage`);
      tool.storage = item.storage;
      tool.operation = parseOperation(item.operation, tool, `${where}.operation`);
    } else if (item.execution === 'hidden-launch') {
      if (!isMiniAppTopic(item.topic)) fail('AGENT_MANIFEST_INVALID', `${where}.topic must be a lowercase topic`);
      tool.topic = item.topic;
      if (item.timeoutMs !== undefined) {
        if (typeof item.timeoutMs !== 'number' || !(item.timeoutMs >= 1000) || item.timeoutMs > AGENT_LIMITS.maxToolTimeoutMs) fail('AGENT_MANIFEST_INVALID', `${where}.timeoutMs must be 1000-${AGENT_LIMITS.maxToolTimeoutMs}`);
        tool.timeoutMs = item.timeoutMs;
      }
    } else {
      fail('AGENT_MANIFEST_INVALID', `${where}.execution must be "storage" or "hidden-launch"`);
    }
    return tool;
  });
  return { schemaVersion: 1, appId, skill: raw.skill, storage, tools, digest: hash(text + '\u0000' + skillText) };
}

/** Topics the host may send to this app: notify topics and hidden-launch request topics. */
export function hostTopics(manifest: AgentManifest): string[] {
  const topics = new Set<string>();
  for (const tool of manifest.tools) {
    if (tool.notify) topics.add(tool.notify.topic);
    if (tool.topic) topics.add(tool.topic);
  }
  return Array.from(topics);
}

// ---------------------------------------------------------------------------------------------
// Input validation and templates

function validateValue(value: unknown, schema: JsonSchemaLite, where: string): void {
  if (schema.enum && !schema.enum.some((option) => option === value)) fail('TOOL_INPUT_INVALID', `${where} must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`);
  switch (schema.type) {
    case 'string':
      if (typeof value !== 'string') fail('TOOL_INPUT_INVALID', `${where} must be a string`);
      if (schema.maxLength !== undefined && (value as string).length > schema.maxLength) fail('TOOL_INPUT_INVALID', `${where} is longer than ${schema.maxLength}`);
      if (schema.format === 'date' && !DATE_RE.test(value as string)) fail('TOOL_INPUT_INVALID', `${where} must be a date YYYY-MM-DD`);
      if (schema.format === 'date-time' && (!DATE_TIME_RE.test(value as string) || Number.isNaN(Date.parse(value as string)))) fail('TOOL_INPUT_INVALID', `${where} must be a date and time like 2026-12-05T14:30 or 2026-12-05T14:30:00+06:00`);
      break;
    case 'number': case 'integer':
      if (typeof value !== 'number' || !Number.isFinite(value) || (schema.type === 'integer' && !Number.isInteger(value))) fail('TOOL_INPUT_INVALID', `${where} must be ${schema.type === 'integer' ? 'an integer' : 'a number'}`);
      if (schema.minimum !== undefined && (value as number) < schema.minimum) fail('TOOL_INPUT_INVALID', `${where} must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && (value as number) > schema.maximum) fail('TOOL_INPUT_INVALID', `${where} must be at most ${schema.maximum}`);
      break;
    case 'boolean': if (typeof value !== 'boolean') fail('TOOL_INPUT_INVALID', `${where} must be true or false`); break;
    case 'array': if (!Array.isArray(value)) fail('TOOL_INPUT_INVALID', `${where} must be a list`); break;
    case 'object': {
      if (!isObject(value)) fail('TOOL_INPUT_INVALID', `${where} must be an object`);
      const obj = value as Record<string, unknown>;
      for (const name of schema.required ?? []) if (obj[name] === undefined) fail('TOOL_INPUT_INVALID', `${where === 'input' ? '' : where + '.'}${name} is required`);
      if (schema.properties) {
        for (const [name, child] of Object.entries(obj)) {
          const childSchema = schema.properties[name];
          if (!childSchema) fail('TOOL_INPUT_INVALID', `${name} is not an input of this tool`);
          if (child !== undefined) validateValue(child, childSchema, where === 'input' ? name : `${where}.${name}`);
        }
      }
      break;
    }
    default:
      if (value !== null && typeof value === 'object' && !Array.isArray(value) && JSON.stringify(value).length > 4096) fail('TOOL_INPUT_INVALID', `${where} is too large`);
  }
}

export function validateInput(input: unknown, schema: JsonSchemaLite): Record<string, unknown> {
  const value = input === undefined || input === null ? {} : input;
  let bytes = 0;
  try { bytes = new TextEncoder().encode(JSON.stringify(value)).byteLength; } catch { fail('TOOL_INPUT_INVALID', 'input must be plain JSON'); }
  if (bytes > AGENT_LIMITS.maxInputBytes) fail('TOOL_INPUT_INVALID', 'input is too large');
  validateValue(value, schema, 'input');
  const out = JSON.parse(JSON.stringify(value));
  // Date-times are stored the way pages store them (Date#toISOString, UTC). A value without an
  // offset is the device's local time, as the user means it.
  for (const [name, child] of Object.entries(schema.properties ?? {})) {
    if (child.format === 'date-time' && typeof out[name] === 'string') out[name] = new Date(out[name]).toISOString();
  }
  return out;
}

type TemplateContext = { input: Record<string, unknown>; now: number; today: string };

function lookup(name: string, ctx: TemplateContext): unknown {
  if (name === '$now') return ctx.now;
  if (name === '$today') return ctx.today;
  return ctx.input[name];
}

/** "{x}" alone is replaced by the raw input value (omitted when absent); other strings interpolate. */
/** The device's local calendar date (YYYY-MM-DD); mini apps such as ProFit key days by local date. */
export function localDate(now: number): string {
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function renderTemplate(template: unknown, ctx: TemplateContext): unknown {
  if (typeof template === 'string') {
    const exact = /^\{(\$?[A-Za-z_][A-Za-z0-9_]*)\}$/.exec(template);
    if (exact) return lookup(exact[1], ctx);
    return template.replace(PLACEHOLDER_RE, (_, name: string) => {
      const value = lookup(name, ctx);
      if (value === undefined || value === null) fail('TOOL_INPUT_INVALID', `${name} is required`);
      return String(value);
    });
  }
  if (Array.isArray(template)) return template.map((item) => renderTemplate(item, ctx)).filter((item) => item !== undefined);
  if (isObject(template)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(template)) {
      const rendered = renderTemplate(value, ctx);
      if (rendered !== undefined) out[key] = rendered;
    }
    return out;
  }
  return template;
}

// ---------------------------------------------------------------------------------------------
// Operations on a document (pure, unit-tested)

export type UndoPatch =
  | { kind: 'entry'; field: string; key: string; before?: unknown; after?: unknown }
  | { kind: 'item'; field: string; idKey: string; id: string; index: number; before?: unknown; after?: unknown }
  | { kind: 'field'; field: string; before?: unknown; after?: unknown };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const clone = <T>(value: T): T => value === undefined ? value : JSON.parse(JSON.stringify(value));

function keyDate(key: string): string | undefined {
  const match = /(\d{4}-\d{2}-\d{2})$/.exec(key);
  return match ? match[1] : undefined;
}

/** The local calendar date (YYYY-MM-DD) of a stored date or ISO date-time, or undefined. */
function itemDate(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : localDate(time);
}

function checkRefs(doc: Record<string, any>, refs: RequireRef[] | undefined, input: Record<string, unknown>): void {
  for (const ref of refs ?? []) {
    const list = doc[ref.field];
    const wanted = input[ref.input];
    if (wanted === undefined && ref.optional) continue;
    if (!Array.isArray(list) || !list.some((item) => isObject(item) && item[ref.match] === wanted)) {
      fail('TOOL_NOT_FOUND', `No ${ref.field} entry has ${ref.match} ${JSON.stringify(wanted)}`);
    }
  }
}

export function runRead(doc: Record<string, any>, operation: Extract<Operation, { op: 'read' }>, input: Record<string, unknown>): Record<string, any> {
  const out = operation.fields
    ? Object.fromEntries(operation.fields.filter((name) => doc[name] !== undefined).map((name) => [name, clone(doc[name])]))
    : clone(doc);
  const filter = operation.filter;
  if (filter && filter.itemKey && Array.isArray(out[filter.field])) {
    const from = filter.from ? input[filter.from] as string | undefined : undefined;
    const to = filter.to ? input[filter.to] as string | undefined : undefined;
    if (from || to) {
      out[filter.field] = (out[filter.field] as unknown[]).filter((item) => {
        if (!isObject(item)) return false;
        const start = itemDate(item[filter.itemKey!]);
        if (!start) return false;
        const end = (filter.itemEndKey && itemDate(item[filter.itemEndKey])) || start;
        return (!to || start <= to) && (!from || (end > start ? end : start) >= from);
      });
    }
  } else if (filter && isObject(out[filter.field])) {
    const from = filter.from ? input[filter.from] as string | undefined : undefined;
    const to = filter.to ? input[filter.to] as string | undefined : undefined;
    if (from || to) {
      const map = out[filter.field] as Record<string, unknown>;
      for (const key of Object.keys(map)) {
        const date = keyDate(key);
        if (!date || (from && date < from) || (to && date > to)) delete map[key];
      }
    }
  }
  return out;
}

/** Applies a write operation to doc (mutates it) and returns the undo patches. */
export function runWrite(doc: Record<string, any>, operation: Exclude<Operation, { op: 'read' }>, input: Record<string, unknown>, now: number, randomId: () => string): { patches: UndoPatch[]; result: Record<string, unknown> } {
  const ctx: TemplateContext = { input, now, today: localDate(now) };
  checkRefs(doc, operation.require, input);
  switch (operation.op) {
    case 'set-entry': case 'remove-entry': {
      const key = renderTemplate(operation.key, ctx);
      if (typeof key !== 'string' || !key || key.length > 200 || key === '__proto__' || key === 'constructor' || key === 'prototype') return fail('TOOL_INPUT_INVALID', 'The entry key is invalid');
      if (doc[operation.field] === undefined) doc[operation.field] = {};
      const map = doc[operation.field];
      if (!isObject(map)) return fail('STORAGE_SHAPE', `${operation.field} is not an object in the stored data`);
      const before = clone(map[key]);
      if (operation.op === 'remove-entry') {
        if (before === undefined) return fail('TOOL_NOT_FOUND', `No entry ${key}`);
        delete map[key];
        return { patches: [{ kind: 'entry', field: operation.field, key, before }], result: { removed: key } };
      }
      let value = renderTemplate(operation.value, ctx);
      // Keep fields the app stored that the template does not set (e.g. a creation timestamp).
      if (isObject(before) && isObject(value)) value = { ...before, ...value };
      map[key] = value;
      return { patches: [{ kind: 'entry', field: operation.field, key, before, after: clone(value) }], result: { key, value } };
    }
    case 'append': {
      if (doc[operation.field] === undefined) doc[operation.field] = [];
      const list = doc[operation.field];
      if (!Array.isArray(list)) return fail('STORAGE_SHAPE', `${operation.field} is not a list in the stored data`);
      const withDefaults: Record<string, unknown> = { ...(operation.defaults ?? {}), ...input };
      const item = renderTemplate(operation.item, { ...ctx, input: withDefaults }) as Record<string, unknown>;
      if (operation.id?.style === 'number') {
        // Pages that key items by a number (Calendar): one more than the largest id, at least now.
        const largest = list.reduce((max: number, entry) => isObject(entry) && typeof entry.id === 'number' && entry.id > max ? entry.id : max, 0);
        item.id = Math.max(largest + 1, now);
      } else if (operation.id) {
        const taken = new Set(list.map((entry) => isObject(entry) ? entry.id : undefined));
        let n = now;
        let id = operation.id.style === 'timestamp' ? `${operation.id.prefix}${n}` : `${operation.id.prefix}${randomId()}`;
        while (taken.has(id)) id = operation.id.style === 'timestamp' ? `${operation.id.prefix}${++n}` : `${operation.id.prefix}${randomId()}`;
        item.id = id;
      }
      const numericId = operation.id?.style === 'number';
      if (numericId ? !Number.isSafeInteger(item.id) : (typeof item.id !== 'string' || !item.id)) return fail('TOOL_INPUT_INVALID', 'The new item needs an id');
      if (list.some((entry) => isObject(entry) && entry.id === item.id)) return fail('TOOL_CONFLICT', `An item with id ${item.id} already exists`);
      list.push(item);
      return { patches: [{ kind: 'item', field: operation.field, idKey: 'id', id: String(item.id), index: list.length - 1, after: clone(item) }], result: { item } };
    }
    case 'update-item': {
      const list = doc[operation.field];
      if (!Array.isArray(list)) return fail('STORAGE_SHAPE', `${operation.field} is not a list in the stored data`);
      const wanted = input[operation.match.input];
      const index = list.findIndex((entry) => isObject(entry) && entry[operation.match.key] === wanted);
      if (index < 0) return fail('TOOL_NOT_FOUND', `No ${operation.field} item has ${operation.match.key} ${JSON.stringify(wanted)}`);
      const before = clone(list[index]);
      const changes = renderTemplate(operation.set, ctx) as Record<string, unknown>;
      list[index] = { ...list[index], ...changes };
      return { patches: [{ kind: 'item', field: operation.field, idKey: operation.match.key, id: String(wanted), index, before, after: clone(list[index]) }], result: { item: list[index] } };
    }
    case 'set-fields': {
      const changes = renderTemplate(operation.set, ctx) as Record<string, unknown>;
      const names = Object.keys(changes);
      if (!names.length) return fail('TOOL_INPUT_INVALID', 'Give at least one value to change');
      const patches: UndoPatch[] = names.map((name) => {
        const before = clone(doc[name]);
        doc[name] = clone(changes[name]);
        return { kind: 'field' as const, field: name, before, after: clone(doc[name]) };
      });
      return { patches, result: { set: clone(changes) } };
    }
    case 'remove-item': {
      const list = doc[operation.field];
      if (!Array.isArray(list)) return fail('STORAGE_SHAPE', `${operation.field} is not a list in the stored data`);
      const wanted = input[operation.match.input];
      const index = list.findIndex((entry) => isObject(entry) && entry[operation.match.key] === wanted);
      if (index < 0) return fail('TOOL_NOT_FOUND', `No ${operation.field} item has ${operation.match.key} ${JSON.stringify(wanted)}`);
      const [before] = list.splice(index, 1);
      return { patches: [{ kind: 'item', field: operation.field, idKey: operation.match.key, id: String(wanted), index, before: clone(before) }], result: { removed: clone(before) } };
    }
  }
}

/** Reverts patches on doc (mutates it). Throws UNDO_CONFLICT when the data changed since. */
export function applyUndo(doc: Record<string, any>, patches: UndoPatch[]): void {
  for (const patch of patches) {
    if (patch.kind === 'entry') {
      const map = isObject(doc[patch.field]) ? doc[patch.field] : (doc[patch.field] = {});
      if (!same(map[patch.key], patch.after)) fail('UNDO_CONFLICT', `${patch.field} ${patch.key} changed after this write; not undone`);
    } else if (patch.kind === 'field') {
      if (!same(doc[patch.field], patch.after)) fail('UNDO_CONFLICT', `${patch.field} changed after this write; not undone`);
    } else {
      const list = Array.isArray(doc[patch.field]) ? doc[patch.field] : [];
      const current = list.find((entry: any) => isObject(entry) && String(entry[patch.idKey]) === patch.id);
      if (!same(current, patch.after)) fail('UNDO_CONFLICT', `${patch.field} ${patch.id} changed after this write; not undone`);
    }
  }
  for (const patch of patches.slice().reverse()) {
    if (patch.kind === 'entry') {
      const map = doc[patch.field];
      if (patch.before === undefined) delete map[patch.key]; else map[patch.key] = clone(patch.before);
    } else if (patch.kind === 'field') {
      if (patch.before === undefined) delete doc[patch.field]; else doc[patch.field] = clone(patch.before);
    } else {
      if (!Array.isArray(doc[patch.field])) doc[patch.field] = [];
      const list = doc[patch.field] as any[];
      const index = list.findIndex((entry) => isObject(entry) && String(entry[patch.idKey]) === patch.id);
      if (patch.before === undefined) { if (index >= 0) list.splice(index, 1); }
      else if (index >= 0) list[index] = clone(patch.before);
      else list.splice(Math.min(patch.index, list.length), 0, clone(patch.before));
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Broker

export type InstalledAgentApp = {
  appId: string;
  name: string;
  enabled: boolean;
  manifest: AgentManifest;
  skill: string;
  /** "builtin": a main app page from the built-in registry; default "miniapp" (App Browser). */
  source?: 'miniapp' | 'builtin';
  /** Built-in pages: the page that shows this data (e.g. "profit.html"). */
  page?: string;
};
export type SkippedAgentApp = { appId: string; name?: string; reason: string; source?: 'miniapp' | 'builtin' };

/** Synchronous key/value storage holding JSON text (the main app's window.localStorage). */
export type LocalJsonStorage = { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void };

/**
 * A store over one JSON document in a LocalJsonStorage key, with the ShardedStore contract the
 * broker uses. A write re-reads the key first; when the page wrote it meanwhile, the change is
 * three-way merged (ours wins on a conflicting field). The text format is kept: JSON.stringify,
 * the same as the pages write.
 */
export function createLocalJsonStore(storage: LocalJsonStorage, key: string, merge3?: ShardedStoreApi['merge3']): ShardedStore {
  let baseText: string | null = null;
  let baseDoc: unknown;
  const readText = () => { try { return storage.getItem(key); } catch (error: any) { throw new Error(`localStorage is not readable: ${error?.message ?? error}`); } };
  return {
    load: async () => {
      const text = readText();
      baseText = text;
      if (text === null || text === undefined) return { status: 'empty' as const };
      try {
        const data = JSON.parse(text);
        if (!isObject(data)) return { status: 'corrupt' as const, problems: [`${key} does not hold a JSON object`] };
        baseDoc = data;
        return { status: 'ok' as const, data: clone(data) };
      } catch {
        return { status: 'corrupt' as const, problems: [`${key} is not valid JSON`] };
      }
    },
    commit: async (doc: unknown) => {
      let next = doc;
      let merged = false;
      const current = readText();
      if (current !== baseText && current !== null && baseText !== null) {
        let theirs: unknown;
        try { theirs = JSON.parse(current); } catch { throw new Error(`${key} changed and is no longer valid JSON`); }
        if (!isObject(theirs)) throw new Error(`${key} changed and is no longer a JSON object`);
        next = merge3 ? merge3(baseDoc, doc, theirs) : doc;
        merged = true;
      }
      const text = JSON.stringify(next);
      try { storage.setItem(key, text); } catch (error: any) { throw new Error(/quota/i.test(String(error?.name ?? error)) ? 'storage is full' : String(error?.message ?? error)); }
      baseText = text;
      baseDoc = JSON.parse(text);
      return { merged, data: clone(baseDoc) };
    },
  } as unknown as ShardedStore;
}
export type PermissionChoice = 'allow_always' | 'allow_session' | 'allow_once' | 'deny';
export type PermissionAsk = {
  appId: string;
  appName: string;
  tool: string;
  description: string;
  access: 'read' | 'write' | 'undo';
  /** Short, human-readable summary of what will be read or changed. */
  summary: string;
  choices: PermissionChoice[];
  /** Optional heading that replaces the default one (the Store's publish approval sets it). */
  title?: string;
};
export type AuditEntry = {
  id: string;
  at: string;
  appId: string;
  tool: string;
  access: 'read' | 'write' | 'undo';
  decision: 'stored_allow' | 'session_allow' | 'allow_once' | 'allow_always' | 'allow_session' | 'deny' | 'none';
  outcome: 'success' | 'denied' | 'error';
  error?: string;
  input?: string;
  undoId?: string;
};
export type UndoEntry = {
  id: string;
  at: string;
  appId: string;
  tool: string;
  storage: string;
  patches: UndoPatch[] | null;
  undoneAt?: string;
};
export type KeyValueStore = { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown) => Promise<void> };
export type HiddenSession = { target: MessageTarget; close: () => Promise<void> | void };

export type AgentToolBrokerDeps = {
  listApps: () => Promise<InstalledAgentApp[]>;
  /**
   * Installed apps that offer the agent nothing, with the reason (no nativekit.agent.json,
   * invalid manifest, disabled). Only used to explain an empty miniapp_tools result.
   */
  listSkipped?: () => Promise<SkippedAgentApp[]>;
  /** Direct access to the app's own sandbox (directory Data), without opening the app. */
  sandboxFs: (appId: string) => ShardedFs;
  /** Built-in pages: the main app's localStorage, for "local-storage-json" storages of appId. */
  localJson?: (appId: string) => LocalJsonStorage;
  /** Runs before every storage tool call and undo of appId (e.g. ProFit takes in its old mini-app copy). */
  prepare?: (appId: string) => Promise<void>;
  ask: (request: PermissionAsk) => Promise<PermissionChoice>;
  kv: KeyValueStore;
  hostSend: (appId: string, topic: string, payload: unknown) => Promise<unknown>;
  hostRequest: (target: MessageTarget, topic: string, payload: unknown, options: { timeoutMs: number }) => Promise<MessageReply>;
  resolveTarget: (appId: string) => Promise<MessageTarget | undefined> | MessageTarget | undefined;
  launchHidden: (appId: string) => Promise<HiddenSession>;
  now?: () => number;
  randomId?: () => string;
  store?: ShardedStoreApi;
  limits?: Partial<typeof AGENT_LIMITS>;
};

export type ToolCallResult = { ok: true; result: unknown; auditId: string; undoId?: string } | { ok: false; code: string; error: string; auditId: string };

const KV = { grants: 'agentTools.grants.v1', audit: 'agentTools.audit.v1', undo: 'agentTools.undo.v1' };

function summarize(value: unknown, max = 300): string {
  let text = '';
  try { text = JSON.stringify(value) ?? ''; } catch { text = String(value); }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function withTimeout<T>(promise: Promise<T>, ms: number, code: string, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new AgentToolError(code, message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function createAgentToolBroker(deps: AgentToolBrokerDeps) {
  const limits = { ...AGENT_LIMITS, ...(deps.limits ?? {}) };
  const now = deps.now ?? (() => Date.now());
  const randomId = deps.randomId ?? (() => crypto.randomUUID());
  const storeApi = () => deps.store ?? shardedStoreApi();
  const sessionAllows = new Map<string, Set<string>>();
  const appLocks = new Map<string, Promise<unknown>>();
  let kvChain: Promise<unknown> = Promise.resolve();

  /** Serialized read-modify-write of one persisted list / map. */
  function updateKv<T>(key: string, fallback: T, change: (value: T) => T): Promise<T> {
    const run = kvChain.then(async () => {
      let current: T = fallback;
      try { const stored = await deps.kv.get(key); if (stored !== undefined && stored !== null) current = stored as T; } catch { /* start fresh */ }
      const next = change(clone(current));
      await deps.kv.set(key, next);
      return next;
    });
    kvChain = run.catch(() => undefined);
    return run;
  }
  async function readKv<T>(key: string, fallback: T): Promise<T> {
    await kvChain;
    try { const stored = await deps.kv.get(key); return (stored ?? fallback) as T; } catch { return fallback; }
  }

  function withAppLock<T>(appId: string, work: () => Promise<T>): Promise<T> {
    const previous = appLocks.get(appId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(work);
    const tail = run.catch(() => undefined);
    appLocks.set(appId, tail);
    tail.then(() => { if (appLocks.get(appId) === tail) appLocks.delete(appId); });
    return run;
  }

  async function findApp(appId: string): Promise<InstalledAgentApp> {
    const apps = await deps.listApps();
    const app = apps.find((entry) => entry.appId === appId);
    if (!app) return fail('TOOL_UNAVAILABLE', `${appId} has no agent tools installed`);
    if (!app.enabled) return fail('TOOL_UNAVAILABLE', `${app.name} is disabled; the user has to enable it first`);
    return app;
  }

  async function audit(entry: Omit<AuditEntry, 'id' | 'at'>): Promise<string> {
    const full: AuditEntry = { id: randomId(), at: new Date(now()).toISOString(), ...entry };
    try {
      await updateKv<AuditEntry[]>(KV.audit, [], (list) => [...(Array.isArray(list) ? list : []), full].slice(-limits.maxAuditEntries));
    } catch { /* an audit store failure must not hide the result; it is reported via console */ console.warn('[agent-tools] audit log write failed'); }
    return full.id;
  }

  async function recordUndo(entry: UndoEntry): Promise<void> {
    let stored = entry;
    const bytes = new TextEncoder().encode(JSON.stringify(entry)).byteLength;
    if (bytes > limits.maxUndoBytes / 2) stored = { ...entry, patches: null };
    await updateKv<UndoEntry[]>(KV.undo, [], (list) => {
      const next = [...(Array.isArray(list) ? list : []), stored].slice(-limits.maxUndoEntries);
      while (next.length > 1 && new TextEncoder().encode(JSON.stringify(next)).byteLength > limits.maxUndoBytes) next.shift();
      return next;
    });
  }

  function grantKey(app: InstalledAgentApp, tool: string) { return `${app.appId}/${tool}@${app.manifest.digest}`; }

  async function authorize(app: InstalledAgentApp, tool: string, description: string, access: 'read' | 'write' | 'undo', summary: string, sessionKey: string): Promise<AuditEntry['decision']> {
    const key = grantKey(app, tool);
    if (access === 'read') {
      const grants = await readKv<Record<string, unknown>>(KV.grants, {});
      if (isObject(grants) && grants[key]) return 'stored_allow';
    } else if (sessionAllows.get(sessionKey)?.has(`${access}:${key}`)) {
      return 'session_allow';
    }
    const choices: PermissionChoice[] = access === 'read' ? ['allow_always', 'allow_once', 'deny'] : ['allow_once', 'allow_session', 'deny'];
    let choice: PermissionChoice;
    try { choice = await deps.ask({ appId: app.appId, appName: app.name, tool, description, access, summary, choices }); }
    catch { choice = 'deny'; }
    if (!choices.includes(choice)) choice = 'deny';
    if (choice === 'allow_always') await updateKv<Record<string, unknown>>(KV.grants, {}, (grants) => ({ ...(isObject(grants) ? grants : {}), [key]: { at: new Date(now()).toISOString() } }));
    if (choice === 'allow_session') {
      const set = sessionAllows.get(sessionKey) ?? new Set<string>();
      set.add(`${access}:${key}`);
      sessionAllows.set(sessionKey, set);
    }
    return choice;
  }

  function openStore(app: InstalledAgentApp, storageName: string) {
    const decl = app.manifest.storage[storageName];
    if (!decl) return fail('TOOL_UNAVAILABLE', `Storage ${storageName} is not declared`);
    if (decl.backend === 'local-storage-json') {
      if (app.source !== 'builtin' || !deps.localJson) return fail('TOOL_UNAVAILABLE', `Storage ${storageName} is only available to built-in pages`);
      let merge3: ShardedStoreApi['merge3'] | undefined;
      try { merge3 = storeApi().merge3; } catch { merge3 = undefined; }
      return { decl, store: createLocalJsonStore(deps.localJson(app.appId), decl.key, merge3) };
    }
    return { decl, store: storeApi().createStore({ fs: deps.sandboxFs(app.appId), dir: decl.path, shardBy: decl.shardBy, now }) };
  }

  async function prepare(app: InstalledAgentApp): Promise<void> {
    if (!deps.prepare) return;
    try { await deps.prepare(app.appId); }
    catch (error: any) { fail('STORAGE_PREPARE_FAILED', `${app.name}: ${error?.message ?? String(error)}`); }
  }

  async function loadForTool(store: ShardedStore, forWrite: boolean): Promise<Record<string, any>> {
    const loaded = await store.load();
    if (loaded.status === 'corrupt') fail('STORAGE_CORRUPT', 'The app\'s saved data cannot be read; open the app to repair it');
    if (loaded.status === 'empty') {
      if (forWrite) fail('STORAGE_EMPTY', 'The app has no saved data yet; ask the user to open it once first');
      return {};
    }
    return loaded.data ?? {};
  }

  async function notify(app: InstalledAgentApp, topic: string | undefined, payload: unknown): Promise<boolean> {
    if (!topic) return false;
    try { await deps.hostSend(app.appId, topic, payload); return true; } catch { return false; }
  }

  async function runStorageTool(app: InstalledAgentApp, tool: AgentTool, input: Record<string, unknown>): Promise<{ result: unknown; undoId?: string }> {
    const { store } = openStore(app, tool.storage!);
    const operation = tool.operation!;
    if (operation.op === 'read') {
      await withAppLock(app.appId, () => prepare(app));
      const doc = await loadForTool(store, false);
      const result = runRead(doc, operation, input);
      if (new TextEncoder().encode(JSON.stringify(result)).byteLength > limits.maxResultBytes) fail('RESULT_TOO_LARGE', 'The result is too large; narrow it (for example a shorter date range)');
      return { result };
    }
    return withAppLock(app.appId, async () => {
      await prepare(app);
      const doc = await loadForTool(store, true);
      const { patches, result } = runWrite(doc, operation, input, now(), randomId);
      await store.commit(doc).catch((error: any) => fail('STORAGE_WRITE_FAILED', `Could not save: ${error?.message ?? String(error)}`));
      const undoId = randomId();
      let undoRecorded = true;
      try { await recordUndo({ id: undoId, at: new Date(now()).toISOString(), appId: app.appId, tool: tool.name, storage: tool.storage!, patches }); }
      catch { undoRecorded = false; }
      const notified = await notify(app, tool.notify?.topic, { tool: tool.name, undoId });
      return { result: { ...result, notified, undoable: undoRecorded }, undoId: undoRecorded ? undoId : undefined };
    });
  }

  async function runHiddenTool(app: InstalledAgentApp, tool: AgentTool, input: Record<string, unknown>): Promise<{ result: unknown }> {
    let target = await deps.resolveTarget(app.appId);
    let hidden: HiddenSession | undefined;
    if (!target) {
      hidden = await withTimeout(deps.launchHidden(app.appId), limits.hiddenLaunchTimeoutMs, 'TOOL_TIMEOUT', `${app.name} did not start in time`);
      target = hidden.target;
    }
    try {
      const reply = await deps.hostRequest(target, tool.topic!, { tool: tool.name, input }, { timeoutMs: tool.timeoutMs ?? limits.defaultToolTimeoutMs })
        .catch((error: any) => fail(error?.code === 'MESSAGE_TIMEOUT' ? 'TOOL_TIMEOUT' : error?.code === 'MESSAGE_REJECTED' ? 'TOOL_REJECTED' : 'TOOL_UNAVAILABLE', error?.message ?? String(error)));
      if (new TextEncoder().encode(JSON.stringify(reply.payload ?? null)).byteLength > limits.maxResultBytes) fail('RESULT_TOO_LARGE', 'The app returned too much data');
      return { result: reply.payload };
    } finally {
      if (hidden) { try { await hidden.close(); } catch { /* already closed */ } }
    }
  }

  async function listTools() {
    const apps = await deps.listApps();
    return apps.filter((app) => app.enabled).flatMap((app) => app.manifest.tools.map((tool) => ({
      appId: app.appId,
      appName: app.name,
      tool: tool.name,
      description: tool.description,
      access: tool.access,
      input: tool.input,
      hasSkill: !!app.skill,
      source: app.source ?? 'miniapp',
      ...(app.page ? { page: app.page } : {}),
    })));
  }

  /** Why listTools() is empty: so the agent can tell the user what to fix instead of guessing. */
  async function explainEmpty(): Promise<{ installedApps: number; builtinPages: number; skipped: SkippedAgentApp[]; hint: string }> {
    const apps = await deps.listApps().catch(() => [] as InstalledAgentApp[]);
    const skipped: SkippedAgentApp[] = [
      ...apps.filter((app) => !app.enabled).map((app): SkippedAgentApp => app.source === 'builtin'
        ? { appId: app.appId, name: app.name, source: 'builtin', reason: 'the built-in page provider is turned off' }
        : { appId: app.appId, name: app.name, source: 'miniapp', reason: 'disabled in App Browser (a changed package is disabled until the user enables it again)' }),
      ...(await (deps.listSkipped?.() ?? Promise.resolve([])).catch(() => [] as SkippedAgentApp[])).map((entry) => ({ ...entry, source: entry.source ?? 'miniapp' as const })),
    ];
    const isBuiltin = (entry: { source?: string }) => entry.source === 'builtin';
    const installedApps = new Set([...apps.filter((app) => !isBuiltin(app)).map((app) => app.appId), ...skipped.filter((entry) => !isBuiltin(entry)).map((entry) => entry.appId)]).size;
    const builtinPages = new Set([...apps.filter(isBuiltin).map((app) => app.appId), ...skipped.filter(isBuiltin).map((entry) => entry.appId)]).size;
    let hint: string;
    if (installedApps === 0 && builtinPages === 0) hint = 'No built-in page offers agent tools and no mini-app package is installed in App Browser. A built-in page adds tools through the registry in bridge/builtin-page-tools.ts (see docs/BUILTIN-PAGE-TOOLS.md); a mini app needs nativekit.agent.json + SKILL.md in its package.';
    else if (builtinPages > 0 && installedApps === 0) hint = 'The built-in pages could not offer their tools; see skipped[].reason. No mini app is installed in App Browser.';
    else hint = 'Built-in pages and/or mini apps exist but none offers usable agent tools right now; see skipped[].reason.';
    return { installedApps, builtinPages, skipped, hint };
  }

  async function getSkill(appId: string): Promise<string> {
    const app = await findApp(appId);
    return app.skill || app.manifest.tools.map((tool) => `- ${tool.name} (${tool.access}): ${tool.description}`).join('\n');
  }

  /** Runs one tool for the agent. Never throws; errors come back as { ok: false, code, error }. */
  async function call(appId: string, toolName: string, rawInput: unknown, options: { sessionKey?: string } = {}): Promise<ToolCallResult> {
    const sessionKey = options.sessionKey ?? 'default';
    let access: AuditEntry['access'] = 'read';
    let decision: AuditEntry['decision'] = 'none';
    let inputText: string | undefined;
    try {
      const app = await findApp(appId);
      const tool = app.manifest.tools.find((entry) => entry.name === toolName);
      if (!tool) return fail('TOOL_UNKNOWN', `${app.name} has no tool ${toolName}`);
      access = tool.access;
      const input = validateInput(rawInput, tool.input);
      inputText = summarize(input);
      decision = await authorize(app, tool.name, tool.description, tool.access, `${tool.description} ${inputText === '{}' ? '' : inputText}`.trim(), sessionKey);
      if (decision === 'deny') {
        const auditId = await audit({ appId, tool: toolName, access, decision, outcome: 'denied', input: inputText });
        return { ok: false, code: 'PERMISSION_DENIED', error: 'The user did not allow this. Do not retry it.', auditId };
      }
      const run = tool.execution === 'storage' ? await runStorageTool(app, tool, input) : await runHiddenTool(app, tool, input);
      const undoId = (run as { undoId?: string }).undoId;
      const auditId = await audit({ appId, tool: toolName, access, decision, outcome: 'success', input: inputText, undoId });
      return { ok: true, result: run.result, auditId, undoId };
    } catch (error: any) {
      const code = error instanceof AgentToolError ? error.code : 'TOOL_FAILED';
      const message = error?.message ?? String(error);
      const auditId = await audit({ appId, tool: toolName, access, decision, outcome: 'error', error: `${code}: ${message}`.slice(0, 300), input: inputText });
      return { ok: false, code, error: message, auditId };
    }
  }

  /** Reverts one recorded write, if the data was not changed since. Asks the user first. */
  async function undo(undoId: string, options: { sessionKey?: string } = {}): Promise<ToolCallResult> {
    let appId = '';
    let toolName = 'undo';
    let decision: AuditEntry['decision'] = 'none';
    try {
      const list = await readKv<UndoEntry[]>(KV.undo, []);
      const entry = (Array.isArray(list) ? list : []).find((item) => item.id === undoId);
      if (!entry) return fail('UNDO_UNKNOWN', 'No recorded write has that id');
      appId = entry.appId; toolName = `undo:${entry.tool}`;
      if (entry.undoneAt) return fail('UNDO_DONE', 'That write was already undone');
      if (!entry.patches) return fail('UNDO_UNAVAILABLE', 'That write was too large to keep an undo record');
      const app = await findApp(entry.appId);
      decision = await authorize(app, entry.tool, `Undo ${entry.tool}`, 'undo', `Undo ${entry.tool} from ${entry.at}`, options.sessionKey ?? 'default');
      if (decision === 'deny') {
        const auditId = await audit({ appId, tool: toolName, access: 'undo', decision, outcome: 'denied' });
        return { ok: false, code: 'PERMISSION_DENIED', error: 'The user did not allow this. Do not retry it.', auditId };
      }
      await withAppLock(app.appId, async () => {
        const { store } = openStore(app, entry.storage);
        await prepare(app);
        const doc = await loadForTool(store, true);
        applyUndo(doc, entry.patches!);
        await store.commit(doc).catch((error: any) => fail('STORAGE_WRITE_FAILED', `Could not save: ${error?.message ?? String(error)}`));
        await updateKv<UndoEntry[]>(KV.undo, [], (items) => (Array.isArray(items) ? items : []).map((item) => item.id === undoId ? { ...item, undoneAt: new Date(now()).toISOString() } : item));
      });
      const tool = app.manifest.tools.find((item) => item.name === entry.tool);
      await notify(app, tool?.notify?.topic, { tool: entry.tool, undone: undoId });
      const auditId = await audit({ appId, tool: toolName, access: 'undo', decision, outcome: 'success', undoId });
      return { ok: true, result: { undone: undoId }, auditId };
    } catch (error: any) {
      const code = error instanceof AgentToolError ? error.code : 'TOOL_FAILED';
      const auditId = await audit({ appId, tool: toolName, access: 'undo', decision, outcome: 'error', error: `${code}: ${error?.message ?? String(error)}`.slice(0, 300) });
      return { ok: false, code, error: error?.message ?? String(error), auditId };
    }
  }

  return {
    listTools,
    explainEmpty,
    getSkill,
    call,
    undo,
    auditLog: async (limit = 50) => (await readKv<AuditEntry[]>(KV.audit, [])).slice(-Math.max(1, limit)),
    undoLog: async (limit = 20) => (await readKv<UndoEntry[]>(KV.undo, [])).slice(-Math.max(1, limit)),
    grants: async () => Object.keys(await readKv<Record<string, unknown>>(KV.grants, {})),
    /** Forgets every stored read grant of an app (or one tool of it). */
    revoke: (appId: string, tool?: string) => updateKv<Record<string, unknown>>(KV.grants, {}, (grants) => Object.fromEntries(Object.entries(isObject(grants) ? grants : {}).filter(([key]) => !(key.startsWith(`${appId}/`) && (!tool || key.startsWith(`${appId}/${tool}@`)))))),
    /** The agent session ended: "Allow for this chat" choices are forgotten. */
    endSession: (sessionKey: string) => { sessionAllows.delete(sessionKey); },
  };
}

export type AgentToolBroker = ReturnType<typeof createAgentToolBroker>;

// ---------------------------------------------------------------------------------------------
// Agent registration: three ui__ tools (names are limited to 48 chars, app tools are dynamic)

export type UiToolRegistrar = {
  register: (tool: { name: string; description: string; inputSchema?: Record<string, unknown>; approvalPolicy?: 'always_allow' | 'always_ask' | 'always_ask_biometric'; execute: (args: Record<string, unknown>, context: { sessionKey?: string }) => unknown }) => Promise<{ unregister: () => Promise<void> }>;
};

export async function registerAgentTools(registry: UiToolRegistrar, broker: AgentToolBroker): Promise<() => Promise<void>> {
  const settled = await Promise.allSettled([
    registry.register({
      name: 'miniapp_tools',
      description: 'List the tools that the app\'s built-in pages (source "builtin": ProFit habits, Calendar, Academic) and installed mini apps (source "miniapp") offer. Built-in page tools (e.g. calendar_read, calendar_addEvent) are also registered directly; call those for calendar questions. Call miniapp_skill for an app before you use its tools.',
      inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        const tools = await broker.listTools();
        // An empty list used to come back with no explanation, so the agent could only guess.
        if (!tools.length) return { tools, ...(await broker.explainEmpty()) };
        // Apps that offer nothing (e.g. a mini app hidden behind the built-in page with its
        // appId) are named too, so the agent can answer why one is missing.
        const { skipped } = await broker.explainEmpty().catch(() => ({ skipped: [] as SkippedAgentApp[] }));
        return skipped.length ? { tools, skipped } : { tools };
      },
    }),
    registry.register({
      name: 'miniapp_skill',
      description: 'Read the instructions (SKILL.md) for one built-in page\'s or mini app\'s tools.',
      inputSchema: { type: 'object', required: ['appId'], properties: { appId: { type: 'string' } } },
      execute: async (args) => ({ skill: await broker.getSkill(String(args.appId ?? '')) }),
    }),
    registry.register({
      name: 'miniapp_call',
      description: 'Run one tool of a built-in page or mini app. The host asks the user for permission (reads once, writes every time). A write result carries undoId; pass it as {"undo": undoId} with no app/tool to revert it.',
      inputSchema: { type: 'object', properties: { appId: { type: 'string' }, tool: { type: 'string' }, input: { type: 'object' }, undo: { type: 'string' } } },
      execute: async (args, context) => {
        const sessionKey = context?.sessionKey;
        const result = typeof args.undo === 'string' && args.undo
          ? await broker.undo(args.undo, { sessionKey })
          : await broker.call(String(args.appId ?? ''), String(args.tool ?? ''), args.input, { sessionKey });
        if (!result.ok) return { content: [{ type: 'text', text: `${result.code}: ${result.error}` }], structuredContent: result, isError: true };
        return result;
      },
    }),
  ]);
  const handles = settled.filter((r): r is PromiseFulfilledResult<{ unregister: () => Promise<void> }> => r.status === 'fulfilled').map((r) => r.value);
  const unregisterAll = async () => { await Promise.all(handles.map((handle) => handle.unregister().catch(() => undefined))); };
  const failed = settled.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) {
    // All three or none: a half-registered set would let the agent list tools it cannot call.
    await unregisterAll();
    throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  }
  // Built-in pages (Calendar, ProFit, Academic) also get one direct tool per page tool
  // ("calendar.read" -> ui__calendar_read). Weak/free models never did the miniapp_tools ->
  // miniapp_skill -> miniapp_call discovery and told the user they had no calendar access;
  // names with "." are also rejected by OpenAI-style routers (^[a-zA-Z0-9_-]+$). Best effort:
  // the three generic tools stay registered even when these fail.
  const direct = await registerBuiltinDirectTools(registry, broker).catch(() => [] as Array<{ unregister: () => Promise<void> }>);
  handles.push(...direct);
  return unregisterAll;
}

/** "calendar.addEvent" -> "calendar_addEvent" (valid function name, <= 44 chars so ui__ fits in 48). */
export function directToolName(tool: string): string {
  return tool.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 44);
}

async function registerBuiltinDirectTools(registry: UiToolRegistrar, broker: AgentToolBroker): Promise<Array<{ unregister: () => Promise<void> }>> {
  const tools = (await broker.listTools()).filter((tool) => tool.source === 'builtin');
  const seen = new Set<string>(['miniapp_tools', 'miniapp_skill', 'miniapp_call']);
  const out: Array<{ unregister: () => Promise<void> }> = [];
  for (const tool of tools) {
    const name = directToolName(tool.tool);
    if (seen.has(name)) continue;
    seen.add(name);
    const write = tool.access !== 'read';
    const schema = isObject(tool.input) ? tool.input as Record<string, unknown> : { type: 'object', properties: {} };
    try {
      out.push(await registry.register({
        name,
        description: `${tool.appName} (built into this app): ${tool.description}${write ? ' Changes data; the app asks the user first.' : ''} Use it directly when the user asks about their ${tool.appName.toLowerCase()} (e.g. today's events, add a class).`.slice(0, 1000),
        inputSchema: schema,
        execute: async (args, context) => {
          const result = await broker.call(tool.appId, tool.tool, args ?? {}, { sessionKey: context?.sessionKey });
          if (!result.ok) return { content: [{ type: 'text', text: `${result.code}: ${result.error}` }], structuredContent: result, isError: true };
          return result;
        },
      }));
    } catch { /* one refused tool must not hide the others */ }
  }
  return out;
}
