import { Capacitor, CapacitorHttp, buildRequestInit } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Camera } from '@capacitor/camera';
import { Geolocation } from '@capacitor/geolocation';
import { Haptics } from '@capacitor/haptics';
import { LocalNotifications } from '@capacitor/local-notifications';
import { PushNotifications } from '@capacitor/push-notifications';
import { Preferences } from '@capacitor/preferences';
import { Filesystem, Directory, Encoding } from '@capacitor/filesystem';
import { FileTransfer } from '@capacitor/file-transfer';
import { Share } from '@capacitor/share';
import { Network } from '@capacitor/network';
import { BackgroundRunner } from '@capacitor/background-runner';
import { CapacitorSQLite, SQLiteConnection, SQLiteDBConnection } from '@capacitor-community/sqlite';
import { NearbyConnections } from '@capacitor-trancee/nearby-connections';
import { NativeKitCustom } from '@nativekit/custom-native';
import { Widget } from '@nativekit/widget';
import { NativeAgent } from 'capacitor-native-agent';
import { InAppBrowser } from '@capgo/capacitor-inappbrowser';
import { createAppBrowser } from './app-browser';
import { cancelMcpToolCall, connectMcpServers, runningMcpToolCalls, type McpConnection, type McpServerConfig, type McpToolDefinition } from './mcp-client';
import { createUiToolRegistry, type UiToolDefinition } from './ui-tools';
import { createWorkspaceFiles } from './workspace-files';
import {
  createDeviceToolsTransport,
  defaultDeviceToolDeps,
  deviceServerConfig,
  DEVICE_SERVER_NAME,
} from './device-tools';
import { isStaleHostPwaWorker } from './web-api/web-runtime';

interface NativeKitBuildConfig {
  app: { name: string; id: string; versionName: string; versionCode: number; buildNumber: string };
  features: Record<string, boolean>;
  network: {
    nativeHttp: boolean;
    patchFetch: boolean;
    patchXMLHttpRequest: boolean;
    allowCleartext: boolean;
    allowedHostnames: string[];
    connectTimeoutMs: number;
    readTimeoutMs: number;
  };
  security: { trustedLocalContentOnly: boolean };
  appBrowser: {
    enabled: boolean;
    maxApps: number;
    maxPackageBytes: number;
    maxFiles: number;
    auditLogLimit: number;
    /** Deprecated: fallback only when rateLimits is absent. */
    maxRequestsPerMinute?: number;
    rateLimits?: {
      defaultTier?: 'light' | 'medium' | 'userVisible' | 'subscription';
      tiers?: Partial<Record<'light' | 'medium' | 'userVisible' | 'subscription', { perMinute?: number; burst?: number }>>;
    };
    defaultCapabilities: Array<'permissions' | 'http' | 'camera' | 'location' | 'backgroundLocation' | 'haptics' | 'notifications' | 'alarms' | 'background' | 'preferences' | 'secureStorage' | 'sqlite' | 'filesystem' | 'fileTransfer' | 'sharing' | 'networkStatus' | 'appInfo' | 'pushNotifications' | 'browser'>;
    permissionPrompts: { enabled: boolean; requestTimeoutMs: number; requestedCapabilityDefault: 'ask' | 'allow' | 'block'; unrequestedCapabilityDefault: 'ask' | 'allow' | 'block' };
    allowDirectWebNetwork: boolean;
    urlMode: { enabled: boolean; allowedHosts: string[] };
    renderer: 'iframe' | 'isolated';
    isolated: {
      enabled: boolean; stageChunkBytes: number; androidMinApi: number; hangTerminationDelayMs: number;
      resourceWatchdog?: {
        enabled?: boolean; sampleIntervalMs?: number;
        foregroundMemoryBudgetMb?: number; backgroundMemoryBudgetMb?: number;
        foregroundCpuBudgetPercent?: number; backgroundCpuBudgetPercent?: number;
        warnAfterSamples?: number; killAfterSamples?: number;
      };
    };
  };
  backgroundRunner: { label: string; event: string; defaultSyncUrl: string };
  agent: {
    wakeIntervalMinutes: number;
    minWakeIntervalMinutes: number;
    surfacedLimit: number;
    markSurfacedRead: boolean;
  };
  widget: {
    enabled: boolean;
    homeScreen: {
      enabled: boolean;
      updatePeriodMinutes: number;
      resizeEnabled: boolean;
      kinds: Array<{ id: string; label: string; layout: 'small' | 'medium' | 'large'; minWidthDp: number; minHeightDp: number; targetCellWidth: number; targetCellHeight: number }>;
    };
    floating: { enabled: boolean; title: string; page: string; width: number; height: number; startOnLaunch: boolean };
  };
}

declare const __NATIVEKIT_CONFIG__: NativeKitBuildConfig;

type JsonObject = Record<string, unknown>;
type AgentMcpToolDefinition = McpToolDefinition & {
  approvalPolicy?: 'always_allow' | 'always_ask' | 'always_ask_biometric';
  webviewOnly?: boolean;
};
type Remove = { remove: () => Promise<void> | void };
type StreamHandlers = {
  onMessage?: (message: { data: string; event?: string; id?: string; format: string }) => void;
  onError?: (error: Error & { status?: number }) => void;
  onEnd?: (details: { status?: number }) => void;
};
type StreamSession = {
  id: string;
  close: () => Promise<void>;
  done: Promise<{ status?: number }>;
};

const config = Object.freeze(__NATIVEKIT_CONFIG__);
const isNative = Capacitor.isNativePlatform();

/** Android keeps the agent workspace under filesDir (Directory.Data), iOS under Library. */
const workspaceDirectory = () => (Capacitor.getPlatform() === 'ios' ? Directory.Library : Directory.Data);
const agentWorkspaceFiles = createWorkspaceFiles({
  getUri: async (path) => (await Filesystem.getUri({ path, directory: workspaceDirectory() })).uri,
  stat: async (path) => {
    const s: any = await Filesystem.stat({ path, directory: workspaceDirectory() });
    return { size: Number(s.size) || 0, mtime: Number(s.mtime) || 0, type: s.type === 'directory' ? 'directory' : 'file' };
  },
  toWebUrl: (uri) => Capacitor.convertFileSrc(uri),
  fetch: (input, init) => globalThis.fetch(input, init),
  readFileBase64: async (path) => String((await Filesystem.readFile({ path, directory: workspaceDirectory() })).data),
  shareFile: async (uri, name) => Share.share({ title: name, files: [uri] }),
});
const platform = Capacitor.getPlatform();
const streamEntries = new Map<string, {
  handlers: StreamHandlers;
  resolve: (value: { status?: number }) => void;
  reject: (reason: unknown) => void;
}>();
let streamListenersReady: Promise<void> | undefined;
let sqlite: SQLiteConnection | undefined;
const databases = new Map<string, any>();

function feature(name: string): void {
  if (!config.features[name]) throw new Error(`NativeKit feature disabled in app.config.json: ${name}`);
}

function requireNative(): void {
  if (!isNative) throw new Error('This operation requires a native Android/iOS build');
}

function randomId(prefix = 'nk'): string {
  const value = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${value}`;
}

/** `message` of an unknown throw, for the envelopes that never reject. */
function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Clamps a requested wake interval into the range an OS scheduler can honour.
 * Both platforms count in minutes and Android floors periodic work at 15; the
 * native side reports the interval it actually got, so this is a request, not a
 * promise.
 */
function agentInterval(requested?: number): number {
  const floor = Math.max(config.agent.minWakeIntervalMinutes, 15);
  const value = requested ?? config.agent.wakeIntervalMinutes;
  return Math.min(Math.max(Math.round(value), floor), 1440);
}

/** The documented way to run agent work when the OS scheduler is unavailable. */
const WAKE_ALTERNATIVE =
  'addCronJob({...}) + handleWake() driven by a wake source your app owns (@capacitor/background-runner, or a JobService/BGTask of your own).';

/** Attachments sent with a prompt (see PromptAttachment in the plugin). */
type AgentAttachment =
  | { type: 'image'; mediaType: string; data: string; name?: string }
  | { type: 'text'; name?: string; text: string };

function serializeAttachments(attachments: unknown, label: string): string | undefined {
  if (attachments === undefined || attachments === null) return undefined;
  if (typeof attachments === 'string') return attachments;
  if (!Array.isArray(attachments)) throw new Error(`${label}: attachments must be an array`);
  return attachments.length ? JSON.stringify(attachments) : undefined;
}

/**
 * Engine features, cached per page once the engine answered; older native builds report none.
 * A failed read is NOT cached: before initialize() the plugin rejects ("NativeAgent not
 * initialized"), and a page loaded early (the persistent shell preloads the agent frame and
 * keeps it alive) would otherwise keep an empty list for good and report every gated API,
 * sub-agents included, as "engine too old". The next call asks the engine again.
 */
type EngineFeatures = { engineVersion: string; features: string[]; limits?: Record<string, unknown> };
let engineFeaturesPromise: Promise<EngineFeatures> | null = null;
/** Why the last read failed, while no read has succeeded: "not initialized" is not "too old". */
let engineFeaturesError = '';
function loadEngineFeatures(): Promise<EngineFeatures> {
  if (!engineFeaturesPromise) {
    engineFeaturesPromise = (async (): Promise<EngineFeatures> => {
      const native = (await NativeAgent.getEngineFeatures()) as any;
      const features = Array.isArray(native?.features) ? native.features.filter((f: unknown) => typeof f === 'string') : [];
      return { engineVersion: String(native?.engineVersion ?? 'unknown'), features, ...(native?.limits ? { limits: native.limits } : {}) };
    })().then(
      (info) => { engineFeaturesError = ''; return info; },
      (error) => {
        // Not initialized yet, or a build without the method: answer "none" for now, ask again next time.
        engineFeaturesError = failureMessage(error);
        engineFeaturesPromise = null;
        return { engineVersion: '0.5.2-public', features: [] as string[] };
      },
    );
  }
  return engineFeaturesPromise;
}
async function requireEngineFeature(name: string, method: string): Promise<void> {
  const { features } = await loadEngineFeatures();
  if (!features.includes(name)) {
    if (/not initiali[sz]ed/i.test(engineFeaturesError)) {
      throw new Error(`${method}: the native agent engine is still starting. Try again in a moment.`);
    }
    throw new Error(`${method}: this app's native agent engine is too old (missing '${name}'). Update the app to use it.`);
  }
}

const uiTools = createUiToolRegistry({
  startMcp: (toolsJson) => NativeAgent.startMcp({ toolsJson }),
  removeMcpTools: async (namesJson) => {
    const { features } = await loadEngineFeatures();
    if (!features.includes('removeMcpTools')) return undefined;
    return NativeAgent.removeMcpTools({ namesJson });
  },
  respondToMcpTool: (toolCallId, resultJson, isError) => NativeAgent.respondToMcpTool({ toolCallId, resultJson, isError }),
  addListener: (event, handler) => (NativeAgent as any).addListener(event, handler),
});

/**
 * Every action the engine's `subagents` entry point answers. This list must
 * stay in step with the Rust dispatchers: `SubagentManager::handle_app_request`
 * (subagents.rs) and its team / channels / comms / advanced handlers, plus the
 * `ask` and `memory.*` requests that `NativeAgentHandle::subagents` (lib.rs)
 * routes itself. The page gates each feature with `getEngineFeatures()`; an
 * action missing here used to fail in the bridge with 'subagents: unknown
 * action' although the engine supports it (chat memory, the Context tab's
 * compaction history, the Swarm tab, Interrupt, Pause/Resume and more).
 * tests/agent-subagents.test.ts checks this list against the Rust sources.
 */
const SUBAGENT_CORE_ACTIONS = [
  'list', 'get', 'spawn', 'stop', 'interrupt', 'message', 'continue', 'reuse', 'retry', 'delete', 'deleteData',
  'memory', 'settings', 'regenerate', 'edit', 'fork', 'rerun', 'priority', 'queue', 'log', 'find',
  'branches', 'restoreBranch', 'graph', 'allowTool', 'revokeTool', 'chatAllows',
] as const;
/** Cross-session actions (engine feature 'crossSession'). */
const SESSION_ACTIONS = ['chats', 'titles', 'ask', 'asks', 'cancelAsk'];
/** Actions added with engine feature 'subagentQueue'. */
const SUBAGENT_QUEUE_ACTIONS = ['regenerate', 'edit', 'fork', 'rerun', 'priority', 'queue'];
/** Templates, per-agent configuration and lineage (team.rs, engine feature 'subagentTeam'). */
const SUBAGENT_TEAM_ACTIONS = ['templates', 'saveTemplate', 'deleteTemplate', 'configure', 'lineage'] as const;
/** Swarm channels: comms config, presets, blackboard and topics (channels.rs, engine feature 'subagentSwarm'). */
const SUBAGENT_SWARM_ACTIONS = [
  'commsConfig', 'setCommsConfig', 'commsPresets', 'saveCommsPreset', 'deleteCommsPreset', 'applyCommsPreset',
  'swarmState', 'blackboardWrite', 'blackboardDelete', 'topicCreate', 'topicDelete', 'topicSubscribe', 'topicPublish',
  'commsStopAll', 'setCommsRole',
] as const;
/** Messages between agents, pause/resume, stop a tree, re-parent (comms.rs). */
const SUBAGENT_COMMS_ACTIONS = ['comms', 'pause', 'resume', 'stopTree', 'reparent', 'broadcast'] as const;
/** Batches, groups, move to another chat, bulk control (advanced.rs, engine feature 'subagentAdvanced'). */
const SUBAGENT_ADVANCED_ACTIONS = ['spawnBatch', 'groups', 'moveToChat', 'bulk'] as const;
/**
 * Chat memory screen (lib.rs memory_action, engine feature 'turnMemory'), for the chat in sessionKey.
 * `memory.raw` is the Sum / Raw / Both switch of a summarized range (send the summary, the original
 * turns, or both); without it here the bridge rejected the switch before it reached the engine.
 */
const SUBAGENT_MEMORY_ACTIONS = [
  'memory.get', 'memory.goal', 'memory.jobs', 'memory.storage', 'memory.prune', 'memory.raw', 'memory.reset', 'memory.result',
  'memory.results', 'memory.retry', 'memory.revert', 'memory.settings', 'memory.turns', 'memory.version', 'memory.versions',
] as const;
/**
 * The context tree (lib.rs memory_action, engine feature 'contextTree'): the
 * Context panel's on/off switch and settings (`ctx.settings`), its item list
 * (`ctx.tree`), its checklist (`ctx.set`: take an item out / bring it back) and "start again" (`ctx.reset`). These were missing here, so the
 * panel's "Turn it on" failed in the bridge with 'subagents: unknown action
 * "ctx.settings"' before the request ever reached the engine, and the feature
 * could never be switched on from the app.
 * `ctx.requests` (the per-turn request ledger, b0929e4) and `ctx.checklist`
 * (the user's own checklists `ucl/…` and the on/off switch on the model's, 3f9cd75)
 * were added to the engine without being added here, so the panel's ledger and
 * "My checklists" were rejected with 'subagents: unknown action'.
 */
const SUBAGENT_CTX_ACTIONS = ['ctx.settings', 'ctx.tree', 'ctx.set', 'ctx.reset', 'ctx.requests', 'ctx.checklist'] as const;
/** Analysis / Usage (lib.rs memory_action -> request_log::analysis_query): aggregated request-ledger query, all chats or one chat. */
const SUBAGENT_ANALYSIS_ACTIONS = ['analysis.query'] as const;
/** Agent-to-agent inbox and the social feed (lib.rs memory_action), routed by the same entry point. */
const SUBAGENT_AGENTS_ACTIONS = [
  'agents.deliver', 'agents.expire', 'agents.inbox', 'agents.message', 'agents.parity',
  'social.feed', 'social.like', 'social.post',
] as const;
/**
 * Context Policies (TCPE, lib.rs memory_action -> context_policy::bridge, engine
 * feature 'contextPolicy'): the Policy tab and the Context Policies workspace.
 * They were missing here, so the Policy tab failed in the bridge with
 * 'subagents: unknown action "policy.get"' before the request reached the engine.
 */
const SUBAGENT_POLICY_ACTIONS = [
  'policy.get', 'policy.validate', 'policy.save', 'policy.pin', 'policy.unpin', 'policy.preview',
  'policy.metrics', 'policy.proposals', 'policy.approve', 'policy.reject',
] as const;
/**
 * Workflows (subagents/workflows.rs workflow_app_request, engine feature
 * 'subagentWorkflows'): the Explorer's Workflow view lists, edits, validates,
 * saves, deletes, runs and stops workflows, and reads their runs. The engine
 * gained them in 0669ef7 and the page in 5c2769b / 524db89, but they were never
 * added here, so opening the view failed in the bridge with 'subagents: unknown
 * action "workflows"' before the request reached the engine.
 * `workflowList` is the engine's other name for `workflows`.
 */
const SUBAGENT_WORKFLOW_ACTIONS = [
  'workflows', 'workflowList', 'workflowGet', 'workflowValidate', 'workflowSave', 'workflowDelete',
  'workflowRun', 'workflowRuns', 'workflowRunGet', 'workflowStop',
] as const;
/** Workflow actions that act on one workflow and need its id. */
const WORKFLOW_ID_ACTIONS = ['workflowGet', 'workflowDelete', 'workflowRun'];
/** Workflow actions that act on one run and need its runId. */
const WORKFLOW_RUN_ID_ACTIONS = ['workflowRunGet', 'workflowStop'];
/** Workflow actions that carry the workflow itself. */
const WORKFLOW_BODY_ACTIONS = ['workflowSave', 'workflowValidate'];

/** One steer as the UI sends it (see native steer::SteerEnvelope). */
export interface SteerInput {
  text: string;
  id?: string;
  attachments?: unknown[];
  /** A sub-agent id or name; omit (or 'main') for the running main agent. */
  target?: string;
  mode?: 'steer' | 'update';
}

/** The steer envelope wire form (key steer_v), or plain text unchanged. */
export function encodeSteer(input: string | SteerInput): string {
  if (typeof input === 'string') {
    if (!input.trim()) throw new Error('steer: text is required');
    return input;
  }
  if (!input || typeof input !== 'object' || typeof input.text !== 'string') {
    throw new Error('steer: a text is required');
  }
  if (!input.text.trim() && !(Array.isArray(input.attachments) && input.attachments.length)) {
    throw new Error('steer: text is required');
  }
  if (input.mode !== undefined && input.mode !== 'steer' && input.mode !== 'update') {
    throw new Error(`steer: unknown mode "${String(input.mode)}"`);
  }
  const id = input.id && String(input.id).trim()
    ? String(input.id).trim()
    : `st-${Math.random().toString(16).slice(2, 14).padEnd(12, '0')}`;
  return JSON.stringify({
    steer_v: 1,
    id,
    text: input.text,
    at: Date.now(),
    ...(Array.isArray(input.attachments) && input.attachments.length ? { attachments: input.attachments } : {}),
    ...(input.target && input.target !== 'main' ? { target: String(input.target) } : {}),
    ...(input.mode ? { mode: input.mode } : {}),
  });
}

function steerIdOf(text: string): string | null {
  if (!text.trimStart().startsWith('{')) return null;
  try {
    const v = JSON.parse(text);
    return v && v.steer_v ? String(v.id) : null;
  } catch {
    return null;
  }
}

/**
 * The steer panel's engine actions (native lib.rs steer_action), sent through
 * subagents(). Missing here they would fail in the bridge with 'subagents:
 * unknown action'.
 */
export const STEER_ACTIONS = [
  'steer.inbox',
  'steer.dismiss',
  'steer.checklists',
  'steer.checklist',
  'steer.permission',
] as const;

/** Actions that act on one chat's context tree and need its sessionKey. */
const SUBAGENT_SESSION_KEY_ACTIONS = ['ctx.tree', 'ctx.set', 'ctx.reset', 'ctx.requests', 'ctx.checklist'];
export const SUBAGENT_ACTIONS: readonly string[] = [
  ...SUBAGENT_CORE_ACTIONS,
  ...SESSION_ACTIONS,
  ...SUBAGENT_TEAM_ACTIONS,
  ...SUBAGENT_SWARM_ACTIONS,
  ...SUBAGENT_COMMS_ACTIONS,
  ...SUBAGENT_ADVANCED_ACTIONS,
  ...SUBAGENT_MEMORY_ACTIONS,
  ...SUBAGENT_CTX_ACTIONS,
  ...SUBAGENT_ANALYSIS_ACTIONS,
  ...SUBAGENT_AGENTS_ACTIONS,
  ...SUBAGENT_POLICY_ACTIONS,
  ...SUBAGENT_WORKFLOW_ACTIONS,
  ...STEER_ACTIONS,
];
/** Actions that act on one agent and need its id. */
const SUBAGENT_ID_ACTIONS = [
  'get', 'message', 'continue', 'reuse', 'retry', 'delete', 'regenerate', 'edit', 'fork', 'rerun', 'priority',
  'interrupt', 'log', 'branches', 'restoreBranch',
];
type SubagentAction =
  | (typeof SUBAGENT_CORE_ACTIONS)[number]
  | 'chats' | 'titles' | 'ask' | 'asks' | 'cancelAsk'
  | (typeof SUBAGENT_TEAM_ACTIONS)[number]
  | (typeof SUBAGENT_SWARM_ACTIONS)[number]
  | (typeof SUBAGENT_COMMS_ACTIONS)[number]
  | (typeof SUBAGENT_ADVANCED_ACTIONS)[number]
  | (typeof SUBAGENT_MEMORY_ACTIONS)[number]
  | (typeof SUBAGENT_CTX_ACTIONS)[number]
  | (typeof SUBAGENT_ANALYSIS_ACTIONS)[number]
  | (typeof SUBAGENT_POLICY_ACTIONS)[number]
  | (typeof SUBAGENT_WORKFLOW_ACTIONS)[number]
  | (typeof SUBAGENT_AGENTS_ACTIONS)[number]
  | (typeof STEER_ACTIONS)[number];
export type SubagentRequest = {
  action?: SubagentAction;
  /** memory.*: the chat whose memory is read or changed. swarmState: the chat whose swarm is shown. */
  sessionKey?: string;
  /** message / edit: images and files, as the chat's attachments JSON. */
  attachmentsJson?: string;
  /** ask / cancelAsk: the chat to send to. */
  targetSessionKey?: string;
  /** ask: the chat the user sends from (shown in the target's note). */
  callerSessionKey?: string;
  /** titles: { [sessionKey]: title } as shown in the app. */
  titles?: Record<string, string>;
  /** regenerate/edit: 0-based index of the user's message (default: the last). */
  turn?: number;
  /** spawn/priority: queue priority -10..10. */
  priority?: number;
  /** fork: copy the conversation instead of starting fresh. */
  keepHistory?: boolean;
  id?: string;
  all?: boolean;
  /** list: run state. analysis.query: ledger status filter (ok / error / overflow). */
  status?: 'running' | 'finished' | 'all' | 'ok' | 'error' | 'overflow';
  parentSessionKey?: string;
  task?: string;
  name?: string;
  role?: string;
  systemPrompt?: string;
  model?: string;
  provider?: string;
  tools?: string[];
  /** Total tokens (input + output, all steps) before the run is stopped; 0 = no cap. */
  tokenBudget?: number;
  maxSteps?: number;
  memory?: 'private' | 'read_parent' | 'shared';
  message?: string;
  /** queue: list / clear / delete / promote. ctx.checklist: create, rename, cap, delete, include, exclude, add, remove. */
  op?: 'list' | 'clear' | 'delete' | 'promote' | 'create' | 'rename' | 'cap' | 'include' | 'exclude' | 'add' | 'remove';
  /** ctx.checklist: the list's title (create / rename). */
  title?: string;
  /** ctx.checklist: the most items the list may hold (create / cap). */
  cap?: number;
  /** ctx.checklist: the item ids to put on the list or take off it (create / add / remove). */
  items?: string[];
  key?: string;
  /** workflowSave / workflowValidate: the workflow (id, name, nodes, edges, ...). */
  workflow?: Record<string, unknown>;
  /** workflowRuns: only the runs of this workflow. */
  workflowId?: string;
  /** workflowRunGet / workflowStop: the run. */
  runId?: string;
  /** workflowRun: the input handed to the first step. */
  input?: string;
  /** workflowRuns: the most runs to return (default 20). */
  limit?: number;
  /** analysis.query: 'all' chats or 'chat' (sessionKey), time window, dimension filters, row/top bounds. */
  scope?: 'all' | 'chat';
  fromMs?: number;
  toMs?: number;
  nowMs?: number;
  tzOffsetMinutes?: number;
  top?: number;
  accountId?: string;
  group?: string;
  algorithm?: string;
  kind?: string;
  policy?: string;
  /** Sub-agent settings for 'settings', or a context-tree patch for 'ctx.settings' (enabled, threshold_percent, ...). */
  settings?: Record<string, unknown> & Partial<{ enabled: boolean; maxDepth: number; maxParallel: number; maxQueue: number; parallelReadTools: boolean; maxParallelTools: number; lockTimeoutSeconds: number; defaultTokenBudget: number; defaultMaxSteps: number; timeoutSeconds: number; defaultMemory: string; maxKept: number }>;
  [key: string]: unknown;
};

function serializeAgentJson(value: unknown, label: string): string {
  if (typeof value === 'string') return value; // legacy JSON-string API remains supported
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error('value is not JSON-serializable');
    return encoded;
  } catch (error) {
    throw new Error(`${label}: ${failureMessage(error)}`);
  }
}

function parseAgentJson<T>(raw: string, label: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`${label}: native agent returned invalid JSON: ${failureMessage(error)}`);
  }
}

async function invokeAgentMemoryTool<T>(toolName: string, args: Record<string, unknown>): Promise<T> {
  feature('agent');
  requireNative();
  const { resultJson } = await NativeAgent.invokeTool({ toolName, argsJson: JSON.stringify(args) });
  return parseAgentJson<T>(resultJson, `memory.${toolName}`);
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(binary);
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function assertNetworkUrl(input: string): URL {
  let url: URL;
  try {
    url = new URL(input, globalThis.location?.href ?? 'https://localhost/');
  } catch {
    throw new Error(`Invalid URL: ${input}`);
  }
  if (url.protocol === 'http:' && !config.network.allowCleartext) {
    throw new Error('Cleartext HTTP is disabled; use HTTPS or explicitly enable it in app.config.json');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error(`Unsupported network scheme: ${url.protocol}`);
  const allowed = config.network.allowedHostnames;
  if (allowed.length && url.origin !== globalThis.location?.origin) {
    const match = allowed.some((pattern) => pattern.startsWith('*.')
      ? url.hostname.endsWith(pattern.slice(1)) && url.hostname !== pattern.slice(2)
      : url.hostname === pattern);
    if (!match) throw new Error(`Hostname is not in network.allowedHostnames: ${url.hostname}`);
  }
  return url;
}

export function withHttpParams(url: URL, params: unknown, shouldEncode = true): URL {
  if (params == null) return url;
  if (typeof params !== 'object' || Array.isArray(params)) throw new Error('HTTP params must be an object');
  const parts: string[] = [];
  for (const [key, rawValue] of Object.entries(params as Record<string, unknown>)) {
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      if (value == null) continue;
      const text = String(value);
      parts.push(`${key}=${shouldEncode ? encodeURIComponent(text) : text}`);
    }
  }
  if (!parts.length) return url;
  const output = new URL(url.toString());
  const hash = output.hash;
  output.hash = '';
  const separator = output.search ? '&' : '?';
  return new URL(`${output.toString()}${separator}${parts.join('&')}${hash}`);
}

async function blobAsBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

export function usesCapacitorHttpAdapter(nativePlatform: boolean, nativeHttpEnabled: boolean): boolean {
  return !nativePlatform || nativeHttpEnabled;
}

export async function fetchHttpRequest(url: URL, options: Record<string, any>): Promise<Record<string, unknown>> {
  const requestUrl = withHttpParams(url, options.params, options.shouldEncodeUrlParams !== false);
  const requestInit = buildRequestInit(options as any, options.webFetchExtra);
  if (options.disableRedirects) requestInit.redirect = 'manual';
  const response = await fetch(requestUrl, requestInit);
  const contentType = response.headers.get('content-type') ?? '';
  let responseType = response.ok ? (options.responseType ?? 'text') : 'text';
  if (contentType.includes('application/json')) responseType = 'json';
  let data: unknown;
  if (responseType === 'json') data = await response.json();
  else if (responseType === 'arraybuffer' || responseType === 'blob') data = await blobAsBase64(await response.blob());
  else data = await response.text();
  return { status: response.status, data, headers: Object.fromEntries(response.headers.entries()), url: response.url };
}

async function ensureStreamListeners(): Promise<void> {
  if (!streamListenersReady) {
    streamListenersReady = (async () => {
      await NativeKitCustom.addListener('nativeSSEData', (event) => {
        streamEntries.get(event.streamId)?.handlers.onMessage?.({
          data: event.data,
          event: event.event,
          id: event.id,
          format: event.format,
        });
      });
      await NativeKitCustom.addListener('nativeSSEEnd', (event) => {
        const entry = streamEntries.get(event.streamId);
        if (!entry) return;
        entry.handlers.onEnd?.({ status: event.status });
        entry.resolve({ status: event.status });
        streamEntries.delete(event.streamId);
      });
      await NativeKitCustom.addListener('nativeSSEError', (event) => {
        const entry = streamEntries.get(event.streamId);
        if (!entry) return;
        const error = Object.assign(new Error(event.message), { status: event.status });
        entry.handlers.onError?.(error);
        entry.reject(error);
        streamEntries.delete(event.streamId);
      });
    })();
  }
  return streamListenersReady;
}

function parseSseBlock(block: string): { data: string; event?: string; id?: string; format: string } | null {
  const lines = block.replaceAll('\r\n', '\n').split('\n');
  const data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'data') data.push(value);
    else if (field === 'event') event = value;
    else if (field === 'id') id = value;
  }
  return data.length || event || id ? { data: data.join('\n'), event, id, format: 'sse' } : null;
}

export async function webStream(
  options: { url: string; method?: string; headers?: Record<string, string>; body?: string; format?: 'sse' | 'text' | 'ndjson'; disableRedirects?: boolean },
  handlers: StreamHandlers,
): Promise<StreamSession> {
  const id = randomId('stream');
  const controller = new AbortController();
  let resolveDone!: (value: { status?: number }) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<{ status?: number }>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const format = options.format ?? 'sse';
  const request = (async () => {
    try {
      const response = await fetch(assertNetworkUrl(options.url), {
        method: options.method ?? 'GET',
        headers: options.headers,
        body: options.body,
        signal: controller.signal,
        redirect: options.disableRedirects ? 'manual' : 'follow',
      });
      if (!response.ok || !response.body) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      while (true) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        const chunk = decoder.decode(value, { stream: true });
        if (format === 'text') {
          handlers.onMessage?.({ data: chunk, format });
          continue;
        }
        pending += chunk.replaceAll('\r\n', '\n');
        const separator = format === 'sse' ? '\n\n' : '\n';
        let index;
        while ((index = pending.indexOf(separator)) >= 0) {
          const record = pending.slice(0, index);
          pending = pending.slice(index + separator.length);
          if (format === 'sse') {
            const parsed = parseSseBlock(record);
            if (parsed) handlers.onMessage?.(parsed);
          } else if (record.trim()) {
            handlers.onMessage?.({ data: record, format });
          }
        }
      }
      if (pending.trim()) handlers.onMessage?.({ data: pending, format });
      handlers.onEnd?.({ status: response.status });
      resolveDone({ status: response.status });
    } catch (cause) {
      if (controller.signal.aborted) {
        resolveDone({});
        return;
      }
      const error = cause instanceof Error ? cause : new Error(String(cause));
      handlers.onError?.(error);
      rejectDone(error);
    }
  })();
  void request;
  return { id, close: async () => controller.abort(), done };
}

export async function nativeStream(
  options: { url: string; method?: string; headers?: Record<string, string>; body?: string; format?: 'sse' | 'text' | 'ndjson'; disableRedirects?: boolean },
  handlers: StreamHandlers,
): Promise<StreamSession> {
  feature('nativeSSE');
  await ensureStreamListeners();
  const id = randomId('stream');
  let resolveDone!: (value: { status?: number }) => void;
  let rejectDone!: (reason: unknown) => void;
  const done = new Promise<{ status?: number }>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  streamEntries.set(id, { handlers, resolve: resolveDone, reject: rejectDone });
  try {
    await NativeKitCustom.startSSE({ ...options, url: assertNetworkUrl(options.url).toString(), streamId: id });
  } catch (error) {
    streamEntries.delete(id);
    rejectDone(error);
    throw error;
  }
  return {
    id,
    close: async () => {
      try {
        await NativeKitCustom.stopSSE({ streamId: id });
      } finally {
        // A caller-initiated cancellation always settles local completion and
        // releases the handler entry, even if the native stop acknowledgement fails.
        streamEntries.get(id)?.resolve({});
        streamEntries.delete(id);
      }
    },
    done,
  };
}

function directory(name?: string): Directory | undefined {
  if (!name) return undefined;
  const table: Record<string, Directory> = {
    Documents: Directory.Documents,
    Data: Directory.Data,
    Library: Directory.Library,
    Cache: Directory.Cache,
    External: Directory.External,
    ExternalStorage: Directory.ExternalStorage,
  };
  const value = table[name];
  if (!value) throw new Error(`Unknown Filesystem directory: ${name}`);
  return value;
}

async function ensureDirectory(pathValue: string, directoryName = 'Data'): Promise<void> {
  const parts = pathValue.split('/').filter(Boolean);
  parts.pop();
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    await Filesystem.mkdir({ path: current, directory: directory(directoryName), recursive: false }).catch((error) => {
      if (!/exist/i.test(String(error?.message ?? error))) throw error;
    });
  }
}

const openingDatabases = new Map<string, Promise<any>>();

function isAlreadyExists(error: unknown): boolean {
  return /already exists/i.test(String((error as any)?.message ?? error));
}

/**
 * Opens (or reuses) a native SQLite connection. Idempotent and safe to call
 * concurrently. The native plugin keeps its connections alive across WebView
 * reloads and page re-entry, while this JS bridge starts empty on every page
 * load, so a blind createConnection() fails with "Connection <name> already
 * exists" the second time a page opens its database. The surviving native
 * connection is adopted instead (only this database is touched; connections
 * other pages hold stay open), opened if needed, and recreated only when it
 * cannot be used.
 */
async function openDatabase(name: string, options: { version?: number; encrypted?: boolean; mode?: string } = {}): Promise<any> {
  feature('sqlite');
  if (!isNative) throw new Error('SQLite web adapter is not bundled. Use preferences on web or add jeep-sqlite for a separately hosted PWA.');
  const known = databases.get(name);
  if (known) return known;
  const pending = openingDatabases.get(name);
  if (pending) return pending;
  const opening = (async () => {
    sqlite ??= new SQLiteConnection(CapacitorSQLite);
    const conn = sqlite;
    const encrypted = !!options.encrypted;
    const mode = options.mode ?? 'no-encryption';
    const version = options.version ?? 1;
    const create = () => conn.createConnection(name, encrypted, mode, version, false);
    const ensureOpen = async (db: any) => {
      const isOpen = (await db.isDBOpen().catch(() => ({ result: false })))?.result === true;
      if (!isOpen) await db.open();
      return db;
    };
    let db: any;
    if ((await conn.isConnection(name, false).catch(() => ({ result: false })))?.result === true) {
      db = await conn.retrieveConnection(name, false);
    } else {
      try {
        db = await create();
      } catch (error) {
        if (!isAlreadyExists(error)) throw error;
        // Left over from an earlier page load: adopt it in this JS instance.
        db = new SQLiteDBConnection(name, false, CapacitorSQLite);
        (conn as any)._connectionDict?.set?.(`RW_${name}`, db);
      }
    }
    try {
      await ensureOpen(db);
    } catch (error) {
      // The adopted connection is unusable: close it natively and start fresh.
      await CapacitorSQLite.closeConnection({ database: name, readonly: false }).catch(() => undefined);
      (conn as any)._connectionDict?.delete?.(`RW_${name}`);
      db = await ensureOpen(await create());
    }
    databases.set(name, db);
    return db;
  })();
  openingDatabases.set(name, opening);
  try {
    return await opening;
  } finally {
    openingDatabases.delete(name);
  }
}

async function closeDatabase(name: string): Promise<void> {
  const pending = openingDatabases.get(name);
  if (pending) await pending.catch(() => undefined);
  if (databases.has(name)) await sqlite?.closeConnection(name, false).catch(() => undefined);
  databases.delete(name);
}

/**
 * A fetch-compatible adapter backed by CapacitorHttp so remote calls leave the
 * WebView's origin rules (hosted MCP servers, web search) instead of dying to
 * CORS on capacitor://localhost. Shared by connectMcp and the device tools.
 */
function buildNativeFetch(): typeof fetch {
  return (async (input: any, init: any = {}) => {
    const response: any = await CapacitorHttp.request({
      url: String(input),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      data: init.body,
      connectTimeout: config.network.connectTimeoutMs,
      readTimeout: config.network.readTimeoutMs,
      // MCP replies are JSON or SSE text; never let the plugin guess.
      responseType: 'text',
    });
    const headers = new Map<string, string>(
      Object.entries(response.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const body = typeof response.data === 'string'
      ? response.data
      : JSON.stringify(response.data ?? '');
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
      text: async () => body,
    };
  }) as unknown as typeof fetch;
}

/**
 * Alarm honesty: what the UI may claim about an alarm.
 *
 * Android 14+ denies "Alarms & reminders" to new installs, so an alarm can be
 * stored yet armed inexactly and ring late. The native layer reports that per
 * alarm (`exact`, `platformMode`) and per device (`exact`,
 * `exactPermissionGranted`, `mode`, `batteryOptimized`). These pure helpers
 * are the single reading of those fields; the pages mirror the same rules.
 *
 * There is no exemption from the permission: `setAlarmClock` requires
 * SCHEDULE_EXACT_ALARM just like the other exact APIs (it throws
 * SecurityException without it, and Android 14+ denies it by default), so
 * `mode: 'alarm-clock'` with `exact: false` still means the permission is
 * missing. Revoking the permission also deletes exact alarms Android has
 * already armed, so a record that was exact when stored is at risk again
 * once the permission is gone.
 *
 * One deliberate exception: an iOS `kind: 'reminder'` record reports
 * `exact: false` with `platformMode: 'local-notification'` because a
 * reminder is a notification by design, never an AlarmKit alarm — there is
 * nothing to fix, so it must not carry a permanent "may ring late" warning.
 * The exemption keys on that platformMode alone, NOT on `kind`: an Android
 * reminder goes through the same exact AlarmManager path as an alarm
 * (AlarmScheduler), so an Android reminder armed inexactly for lack of the
 * permission (`platformMode: 'inexact-fallback'`) can genuinely arrive late
 * and keeps its warning. `local-notification-fallback` (an iOS alarm that
 * wanted AlarmKit) likewise still warns.
 */
export interface AlarmCapabilities {
  platform?: string;
  /** Whether a newly scheduled alarm will be armed exactly. */
  exact: boolean;
  fullScreen: boolean;
  alarmKit: boolean;
  /** Android "Alarms & reminders" grant; undefined when not reported (iOS, older native). */
  exactPermissionGranted?: boolean;
  /** Android battery optimisation may stop the app; undefined when not reported. */
  batteryOptimized?: boolean;
  /** e.g. 'alarm-clock' | 'exact-and-allow-while-idle' | 'inexact-fallback'. */
  mode?: string;
  fallback?: string;
  [key: string]: unknown;
}

export interface ScheduledAlarm {
  id?: string;
  title?: string;
  /** First occurrence; for a recurring alarm this stays in the past. Use {@link nextAlarmOccurrence}. */
  scheduledAt?: number;
  /** Next occurrence, when the native layer reports it (iOS). */
  nextAt?: number;
  repeatIntervalMinutes?: number;
  /** iOS: 'none' | 'daily' | 'weekly' (true recurrence) | 'series' (bounded pre-scheduled run). */
  repeatMode?: string;
  /** iOS 'series' only: total occurrences armed, first one included (capped, 16 max). */
  repeatScheduledCount?: number;
  /** iOS 'series' only: epoch ms of the last armed occurrence; the repeat stops after it. */
  repeatUntil?: number;
  exact?: boolean;
  platformMode?: string;
  exactPermissionGranted?: boolean;
  /** 'reminder' = notification-only by design; anything else rings. */
  kind?: string;
  [key: string]: unknown;
}

const INEXACT_MODES = new Set(['inexact-fallback', 'local-notification-fallback']);

/**
 * True for the deliberate iOS reminder path: a notification, not an alarm,
 * so `exact: false` there is the design, not a degraded fallback. Keyed on
 * platformMode only — an Android reminder (kind 'reminder', AlarmManager
 * path) armed inexactly still warns; see the header note.
 */
export function isDeliberateNotificationReminder(alarm: ScheduledAlarm | null | undefined): boolean {
  return !!alarm && typeof alarm === 'object' && alarm.platformMode === 'local-notification';
}

/** True when this alarm itself was armed inexactly and may ring late. */
export function isInexactAlarm(alarm: ScheduledAlarm | null | undefined): boolean {
  if (!alarm || typeof alarm !== 'object') return false;
  if (isDeliberateNotificationReminder(alarm)) return false;
  return alarm.exact === false || (typeof alarm.platformMode === 'string' && INEXACT_MODES.has(alarm.platformMode));
}

/**
 * True when Android has not granted "Alarms & reminders" (older native
 * builds: inferred from `exact`). No mode is exempt — alarm-clock mode
 * needs the permission too, so `exact: false` on Android means it is
 * missing whatever `mode` says.
 */
export function exactPermissionMissing(caps: AlarmCapabilities | null | undefined): boolean {
  if (!caps || typeof caps !== 'object') return false;
  if (typeof caps.exactPermissionGranted === 'boolean') return !caps.exactPermissionGranted;
  return caps.platform === 'android' && caps.exact === false;
}

/**
 * True when the next alarm must be shown as "may ring late": it was armed
 * inexactly, or the exact permission is currently missing. The second half
 * covers a record stored as exact before the permission was revoked —
 * revoking deletes the exact alarms Android had armed, so it must not keep
 * reading as guaranteed.
 */
export function alarmMayRingLate(
  alarm: ScheduledAlarm | null | undefined,
  caps?: AlarmCapabilities | null,
): boolean {
  // A deliberate iOS reminder notification has no exact-alarm permission to
  // fix; never label it late, whatever the device capabilities say.
  if (isDeliberateNotificationReminder(alarm)) return false;
  if (isInexactAlarm(alarm)) return true;
  return exactPermissionMissing(caps);
}

/**
 * When this alarm next fires (epoch ms), or null when nothing is left.
 * `scheduledAt` is the first occurrence and stays in the past for a
 * recurring alarm (iOS keeps the record that way), so filtering or
 * displaying by it makes recurring alarms vanish or read as overdue.
 * Prefers the native `nextAt`; otherwise steps the repeat interval from
 * `scheduledAt`, honouring the iOS series cap (`repeatScheduledCount` /
 * `repeatUntil`). Daily/weekly modes step by calendar day so the clock
 * time survives DST; a 'series' steps by fixed interval, as armed.
 */
export function nextAlarmOccurrence(
  alarm: ScheduledAlarm | null | undefined,
  now: number = Date.now(),
): number | null {
  if (!alarm || typeof alarm !== 'object') return null;
  if (typeof alarm.nextAt === 'number' && Number.isFinite(alarm.nextAt) && alarm.nextAt > now) {
    return alarm.nextAt;
  }
  const start = typeof alarm.scheduledAt === 'number' && Number.isFinite(alarm.scheduledAt) ? alarm.scheduledAt : null;
  if (start === null) return null;
  if (start > now) return start;
  const minutes = typeof alarm.repeatIntervalMinutes === 'number' ? alarm.repeatIntervalMinutes : 0;
  if (!(minutes > 0) || alarm.repeatMode === 'none') return null;
  const count = typeof alarm.repeatScheduledCount === 'number' && alarm.repeatScheduledCount > 0
    ? Math.floor(alarm.repeatScheduledCount)
    : null;
  const until = typeof alarm.repeatUntil === 'number' && Number.isFinite(alarm.repeatUntil) ? alarm.repeatUntil : null;
  const stepDays = alarm.repeatMode === 'daily' ? 1 : alarm.repeatMode === 'weekly' ? 7 : 0;
  let candidate: number;
  let index: number; // 0-based occurrence number of `candidate`
  if (stepDays > 0) {
    index = Math.max(1, Math.floor((now - start) / (stepDays * 86_400_000)));
    const at = (k: number) => {
      const d = new Date(start);
      d.setDate(d.getDate() + k * stepDays);
      return d.getTime();
    };
    while (at(index) <= now) index += 1;
    while (index > 1 && at(index - 1) > now) index -= 1;
    candidate = at(index);
  } else {
    const step = minutes * 60_000;
    index = Math.floor((now - start) / step) + 1;
    candidate = start + index * step;
  }
  if (count !== null && index > count - 1) return null;
  if (until !== null && candidate > until + 1000) return null;
  return candidate > now ? candidate : null;
}

/**
 * The iOS series cap to disclose, or null when the repeat is not capped
 * (one-shot, daily/weekly recurrence, Android). A capped repeat must never
 * be presented as endless: it stops after `count` occurrences, the last
 * at `until`.
 */
export function alarmRepeatCap(
  alarm: ScheduledAlarm | null | undefined,
): { count: number | null; until: number | null } | null {
  if (!alarm || typeof alarm !== 'object') return null;
  if (alarm.repeatMode === 'daily' || alarm.repeatMode === 'weekly' || alarm.repeatMode === 'none') return null;
  const count = typeof alarm.repeatScheduledCount === 'number' && alarm.repeatScheduledCount > 0
    ? Math.floor(alarm.repeatScheduledCount)
    : null;
  const until = typeof alarm.repeatUntil === 'number' && Number.isFinite(alarm.repeatUntil) ? alarm.repeatUntil : null;
  if (alarm.repeatMode !== 'series' && count === null && until === null) return null;
  return { count, until };
}

/** Battery-exemption notice: only while optimised, alarms exist, and not dismissed this visit. */
export function shouldShowBatteryNotice(state: {
  optimized?: boolean | null;
  alarmCount: number;
  dismissed?: boolean;
}): boolean {
  return state.optimized === true && state.alarmCount > 0 && !state.dismissed;
}

/** Fill defaults without inventing facts: unreported fields stay undefined, never false. */
export function normalizeAlarmCapabilities(raw: unknown): AlarmCapabilities {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out: AlarmCapabilities = {
    ...a,
    exact: a.exact === true,
    fullScreen: a.fullScreen === true,
    alarmKit: a.alarmKit === true,
  };
  if (typeof a.platform === 'string') out.platform = a.platform; else delete out.platform;
  if (typeof a.exactPermissionGranted === 'boolean') out.exactPermissionGranted = a.exactPermissionGranted;
  else delete out.exactPermissionGranted;
  if (typeof a.batteryOptimized === 'boolean') out.batteryOptimized = a.batteryOptimized;
  else delete out.batteryOptimized;
  if (typeof a.mode === 'string') out.mode = a.mode; else delete out.mode;
  if (typeof a.fallback === 'string') out.fallback = a.fallback; else delete out.fallback;
  return out;
}

/**
 * Every reminder and alarm remembers who set it and when, so the Reminders page can show it:
 *   nkSetAt      epoch ms when it was first scheduled (kept when an app edits it later)
 *   nkSourcePage the main-app page that scheduled it ("calendar.html"), unless an app already
 *                named itself (nkSourceApp / nkSourceName) or the App Browser stamped a mini app
 */
function stampReminderSource(extra: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = extra && typeof extra === 'object' && !Array.isArray(extra) ? { ...(extra as Record<string, unknown>) } : {};
  if (typeof out.nkSetAt !== 'number' || !Number.isFinite(out.nkSetAt)) out.nkSetAt = Date.now();
  if (typeof out.nkSourceApp !== 'string' && typeof out.nativeKitAppBrowserId !== 'string' && typeof out.nkSourcePage !== 'string') {
    let page = 'index.html';
    try { page = decodeURIComponent((globalThis.location?.pathname || '').split('/').filter(Boolean).pop() || 'index.html'); } catch { /* keep index.html */ }
    out.nkSourcePage = page;
  }
  return out;
}

const NativeKit: any = {
  version: '1.0.0',
  config,
  platform,
  isNative,
  ready: async (): Promise<any> => {
    if (document.readyState === 'loading') await new Promise<void>((resolve) => document.addEventListener('DOMContentLoaded', () => resolve(), { once: true }));
    return NativeKit;
  },
  capabilities: (): JsonObject => ({
    platform,
    native: isNative,
    ...config.features,
    serviceWorker: !isNative && 'serviceWorker' in navigator,
    caveats: {
      cors: isNative ? 'Explicit native HTTP/SSE avoids browser CORS, but upstream TLS/auth/policy still applies.' : 'Third-party server CORS policy applies.',
      background: 'Execution time and frequency are controlled by Android/iOS.',
      alarms: 'Exact/full-screen behavior requires platform access and store-policy eligibility.',
    },
  }),
  // Gate for "always_ask_biometric" tool approvals. Fails closed: when the
  // platform (or this build) cannot verify the owner, verify() rejects and the
  // caller must deny the approval instead of approving without proof.
  // Composer voice input. Android WebView's webkitSpeechRecognition always
  // fails ("not-allowed"), so on Android dictation runs on the platform
  // recogniser through the custom plugin; elsewhere supported() is false and
  // the page uses the Web Speech API.
  dictation: {
    supported: (): boolean => isNative && platform === 'android',
    start: (language?: string): Promise<void> => NativeKitCustom.startDictation({ language: language || 'bn-BD' }),
    stop: (): Promise<void> => NativeKitCustom.stopDictation(),
    on: (eventName: 'dictationPartial' | 'dictationResult' | 'dictationEnd', callback: (event: any) => void): Promise<Remove> =>
      (NativeKitCustom as any).addListener(eventName, callback),
  },
  biometric: {
    verify: async (reason?: string): Promise<{ verified: boolean }> => {
      const { NativeKitCustom } = await import('@nativekit/custom-native');
      return NativeKitCustom.verifyBiometric({ reason: reason ?? 'Confirm to continue' });
    },
  },
  permissions: {
    check: async (): Promise<JsonObject> => ({
      camera: config.features.camera ? await Camera.checkPermissions() : { camera: 'disabled' },
      location: config.features.location ? await Geolocation.checkPermissions() : { location: 'disabled' },
      notifications: config.features.localNotifications ? await LocalNotifications.checkPermissions() : { display: 'disabled' },
      push: config.features.pushNotificationsReady ? await PushNotifications.checkPermissions() : { receive: 'disabled' },
      alarms: config.features.advancedAlarms ? normalizeAlarmCapabilities(await NativeKitCustom.checkAlarmCapabilities()) : { exact: false, fullScreen: false, alarmKit: false },
      backgroundLocation: config.features.backgroundLocation ? await NativeKitCustom.getBackgroundLocationStatus() : { running: false, permission: 'disabled' },
    }),
    requestCamera: async () => { feature('camera'); return Camera.requestPermissions(); },
    requestLocation: async (coarseOnly = false) => { feature('location'); return Geolocation.requestPermissions({ permissions: coarseOnly ? ['coarseLocation'] : ['location'] }); },
    requestNotifications: async () => { feature('localNotifications'); return LocalNotifications.requestPermissions(); },
    requestPush: async () => { feature('pushNotificationsReady'); return PushNotifications.requestPermissions(); },
    openAppSettings: () => NativeKitCustom.openAppSettings(),
  },
  http: {
    request: async (options: Record<string, any>) => {
      const url = assertNetworkUrl(String(options.url));
      const finalOptions: Record<string, any> = {
        connectTimeout: config.network.connectTimeoutMs,
        readTimeout: config.network.readTimeoutMs,
        ...options,
        url: url.toString(),
      };
      // Browser builds use Capacitor's web adapter. Native builds use the plugin only
      // when nativeHttp is enabled; otherwise they deliberately stay on window.fetch.
      if (usesCapacitorHttpAdapter(isNative, config.network.nativeHttp)) return CapacitorHttp.request(finalOptions as any);
      return fetchHttpRequest(url, finalOptions);
    },
    get: (url: string, options: Record<string, any> = {}) => NativeKit.http.request({ ...options, method: 'GET', url }),
    post: (url: string, data?: unknown, options: Record<string, any> = {}) => NativeKit.http.request({ ...options, method: 'POST', url, data }),
    stream: (options: { url: string; method?: string; headers?: Record<string, string>; body?: string; format?: 'sse' | 'text' | 'ndjson'; disableRedirects?: boolean }, handlers: StreamHandlers = {}) => {
      feature('nativeSSE');
      return isNative ? nativeStream(options, handlers) : webStream(options, handlers);
    },
  },
  camera: {
    getPhoto: async (options: Record<string, any> = {}) => { feature('camera'); return Camera.getPhoto({ quality: 85, resultType: 'uri', source: 'PROMPT', ...options } as any); },
    pickImages: async (options: Record<string, any> = {}) => { feature('camera'); return Camera.pickImages(options as any); },
  },
  location: {
    current: async (options: Record<string, any> = {}) => { feature('location'); return Geolocation.getCurrentPosition({ enableHighAccuracy: true, timeout: 15000, ...options }); },
    watch: async (callback: (position: any, error?: any) => void, options: Record<string, any> = {}) => {
      feature('location');
      const id = await Geolocation.watchPosition({ enableHighAccuracy: true, ...options }, (position, error) => callback(position, error));
      return { id, remove: () => Geolocation.clearWatch({ id }) };
    },
  },
  backgroundLocation: {

    start: async (options: Record<string, any> = {}) => { feature('backgroundLocation'); return NativeKitCustom.startBackgroundLocation(options); },
    stop: () => { feature('backgroundLocation'); return NativeKitCustom.stopBackgroundLocation(); },
    status: () => { feature('backgroundLocation'); return NativeKitCustom.getBackgroundLocationStatus(); },
    buffered: () => { feature('backgroundLocation'); return NativeKitCustom.getBufferedLocations(); },
    clearBuffered: () => { feature('backgroundLocation'); return NativeKitCustom.clearBufferedLocations(); },
    onLocation: (callback: (location: any) => void): Promise<Remove> => { feature('backgroundLocation'); return NativeKitCustom.addListener('nativeLocation', callback); },
  },
  haptics: {
    impact: async (style: 'LIGHT' | 'MEDIUM' | 'HEAVY' = 'MEDIUM') => { feature('haptics'); return Haptics.impact({ style: style as any }); },
    notification: async (type: 'SUCCESS' | 'WARNING' | 'ERROR' = 'SUCCESS') => { feature('haptics'); return Haptics.notification({ type: type as any }); },
    vibrate: async (duration = 300) => { feature('haptics'); return Haptics.vibrate({ duration }); },
  },
  notifications: {
    check: () => { feature('localNotifications'); return LocalNotifications.checkPermissions(); },
    request: () => { feature('localNotifications'); return LocalNotifications.requestPermissions(); },
    schedule: async (notifications: any[]) => { feature('localNotifications'); return LocalNotifications.schedule({ notifications: notifications.map((item) => (item && typeof item === 'object' ? { ...item, extra: stampReminderSource(item.extra) } : item)) }); },
    cancel: (ids: number[]) => { feature('localNotifications'); return LocalNotifications.cancel({ notifications: ids.map((id) => ({ id })) }); },
    pending: () => { feature('localNotifications'); return LocalNotifications.getPending(); },
    delivered: () => { feature('localNotifications'); return LocalNotifications.getDeliveredNotifications(); },
    removeDelivered: async (ids: number[]) => {
      feature('localNotifications');
      const delivered = await LocalNotifications.getDeliveredNotifications();
      return LocalNotifications.removeDeliveredNotifications({ notifications: delivered.notifications.filter((item) => ids.includes(item.id)) });
    },
    createChannel: (channel: any) => { feature('localNotifications'); return LocalNotifications.createChannel(channel); },
    onReceived: (callback: (notification: any) => void): Promise<Remove> => { feature('localNotifications'); return LocalNotifications.addListener('localNotificationReceived', callback); },
    onAction: (callback: (action: any) => void): Promise<Remove> => { feature('localNotifications'); return LocalNotifications.addListener('localNotificationActionPerformed', callback); },
  },
  alarms: {
    /** Exact/full-screen/alarmKit plus exactPermissionGranted, batteryOptimized and mode when reported. */
    capabilities: async (): Promise<AlarmCapabilities> => {
      feature('advancedAlarms');
      return normalizeAlarmCapabilities(await NativeKitCustom.checkAlarmCapabilities());
    },
    /**
     * Ask for exact-alarm access, then resolve the capabilities as they now
     * stand. Android's native call resolves void (it only opens Settings),
     * iOS resolves capabilities; re-checking makes both answer the same
     * shape the types promise. On Android the grant usually lands after
     * the user returns from Settings, so this is the state at ask time.
     */
    requestExactAccess: async (): Promise<AlarmCapabilities> => {
      feature('advancedAlarms');
      await NativeKitCustom.requestExactAlarmAccess();
      return normalizeAlarmCapabilities(await NativeKitCustom.checkAlarmCapabilities());
    },
    requestFullScreenAccess: async (): Promise<AlarmCapabilities> => {
      feature('advancedAlarms');
      await NativeKitCustom.requestFullScreenIntentAccess();
      return normalizeAlarmCapabilities(await NativeKitCustom.checkAlarmCapabilities());
    },
    /** Resolves the stored alarm; check `exact`/`platformMode` before claiming it rings on time. */
    schedule: async (options: any): Promise<ScheduledAlarm> => {
      feature('advancedAlarms');
      const at = typeof options.at === 'number' ? options.at : new Date(options.at).getTime();
      if (!Number.isFinite(at)) throw new Error('Alarm at must be a valid ISO date or epoch milliseconds');
      return NativeKitCustom.scheduleAlarm({ ...options, at, extra: stampReminderSource(options.extra) });
    },
    cancel: (id: string) => { feature('advancedAlarms'); return NativeKitCustom.cancelAlarm({ id }); },
    /** Android: reminder state (permissions, channel, battery, scheduled native reminders, last fire result). */
    reminderStatus: async () => { feature('advancedAlarms'); if (Capacitor.getPlatform() !== 'android') return null; return NativeKitCustom.getReminderStatus(); },
    /** Android 13+: the system "allow notifications" prompt (settings page when it can no longer be shown). */
    requestNotificationAccess: async (options: { settingsFallback?: boolean } = {}) => { feature('advancedAlarms'); if (Capacitor.getPlatform() !== 'android') return; return NativeKitCustom.requestNotificationAccess({ settingsFallback: !!options.settingsFallback }); },
    /** Android: the app's notification settings (or the Event reminders channel page). */
    openNotificationSettings: async (options: { channel?: boolean } = {}) => { feature('advancedAlarms'); if (Capacitor.getPlatform() !== 'android') return; return NativeKitCustom.openNotificationSettings({ channel: !!options.channel }); },
    list: (): Promise<{ alarms: ScheduledAlarm[] }> => { feature('advancedAlarms'); return NativeKitCustom.listAlarms(); },
    stop: (id?: string) => { feature('advancedAlarms'); return NativeKitCustom.stopRinging({ id }); },
    /** Android: { optimized } — true while Doze / the OEM battery saver may stop the app (and drop its alarms). */
    batteryStatus: async (): Promise<{ optimized: boolean; manufacturer?: string }> => {
      feature('advancedAlarms');
      if (Capacitor.getPlatform() !== 'android') return { optimized: false };
      return NativeKitCustom.checkBatteryOptimization();
    },
    /** Android: shows the "let the app run in the background" prompt (no-op elsewhere). */
    requestBatteryExemption: async (): Promise<void> => {
      feature('advancedAlarms');
      if (Capacitor.getPlatform() !== 'android') return;
      return NativeKitCustom.requestIgnoreBatteryOptimizations();
    },
    /**
     * Android: adds an alarm to the phone's own Clock app (AlarmClock.ACTION_SET_ALARM). Hour and
     * minute only (the Clock app rings at the next such time), optional weekdays 1=Sun..7=Sat.
     * The Clock app owns it afterwards; it cannot be changed or removed from here.
     */
    setSystemAlarm: async (options: { hour: number; minute: number; message?: string; days?: number[]; skipUi?: boolean; vibrate?: boolean }) => {
      feature('advancedAlarms');
      if (Capacitor.getPlatform() !== 'android') throw new Error('Setting an alarm in the Clock app is only available on Android');
      return NativeKitCustom.setSystemAlarm(options);
    },
    onFired: (callback: (event: { id: string }) => void): Promise<Remove> => { feature('advancedAlarms'); return NativeKitCustom.addListener('nativeAlarmFired', callback); },
  },
  background: {
    dispatch: (details: JsonObject = {}) => {
      feature('backgroundRunner');
      return BackgroundRunner.dispatchEvent({ label: config.backgroundRunner.label, event: config.backgroundRunner.event, details } as any);
    },
    // Background Runner KV is isolated from Preferences; pass syncUrl in dispatch details for on-demand runs.
    runSyncNow: (details: JsonObject = {}) => NativeKit.background.dispatch({ syncUrl: config.backgroundRunner.defaultSyncUrl, ...details }),
    checkPermissions: () => { feature('backgroundRunner'); return BackgroundRunner.checkPermissions(); },
    requestPermissions: (apis: Array<'geolocation' | 'notifications'>) => { feature('backgroundRunner'); return BackgroundRunner.requestPermissions({ apis }); },
  },
  preferences: {
    set: (key: string, value: string) => { feature('preferences'); return Preferences.set({ key, value }); },
    get: async (key: string) => { feature('preferences'); return (await Preferences.get({ key })).value; },
    remove: (key: string) => { feature('preferences'); return Preferences.remove({ key }); },
    clear: () => { feature('preferences'); return Preferences.clear(); },
    keys: () => { feature('preferences'); return Preferences.keys(); },
    setJSON: (key: string, value: unknown) => { feature('preferences'); return Preferences.set({ key, value: JSON.stringify(value) }); },
    getJSON: async <T = unknown>(key: string): Promise<T | null> => {
      feature('preferences');
      const value = (await Preferences.get({ key })).value;
      return value == null ? null : JSON.parse(value) as T;
    },
  },
  secureStorage: {
    set: async (key: string, value: string) => { feature('secureStorage'); return NativeKitCustom.secureSet({ key, value }); },
    get: async (key: string) => { feature('secureStorage'); return (await NativeKitCustom.secureGet({ key })).value; },
    remove: (key: string) => { feature('secureStorage'); return NativeKitCustom.secureRemove({ key }); },
    clear: () => { feature('secureStorage'); return NativeKitCustom.secureClear(); },
  },
  // Local crash diagnostics: the native side keeps a capped, redacted
  // crash log inside the app sandbox. Export is user-initiated only
  // (Settings → General); nothing is sent anywhere from here.
  diagnostics: {
    getCrashLog: (): Promise<{ exists: boolean; text: string; bytes: number }> =>
      NativeKitCustom.getCrashLog(),
    clearCrashLog: (): Promise<void> => NativeKitCustom.clearCrashLog(),
  },
  sqlite: {
    open: openDatabase,
    execute: async (name: string, statements: string, transaction = true) => (await openDatabase(name)).execute(statements, transaction),
    run: async (name: string, statement: string, values: any[] = [], transaction = true) => (await openDatabase(name)).run(statement, values, transaction),
    query: async (name: string, statement: string, values: any[] = []) => (await openDatabase(name)).query(statement, values),
    close: async (name: string) => {
      feature('sqlite');
      await closeDatabase(name);
    },
    delete: async (name: string) => {
      feature('sqlite');
      await closeDatabase(name);
      await CapacitorSQLite.deleteDatabase({ database: name });
    },
  },
  filesystem: {
    directories: Object.freeze({ Documents: 'Documents', Data: 'Data', Library: 'Library', Cache: 'Cache', External: 'External', ExternalStorage: 'ExternalStorage' }),
    readFile: (options: any) => { feature('filesystem'); return Filesystem.readFile({ ...options, directory: directory(options.directory), encoding: options.encoding as Encoding | undefined }); },
    writeFile: async (options: any) => { feature('filesystem'); if (options.recursive) await ensureDirectory(options.path, options.directory); return Filesystem.writeFile({ ...options, directory: directory(options.directory), encoding: options.encoding as Encoding | undefined }); },
    appendFile: (options: any) => { feature('filesystem'); return Filesystem.appendFile({ ...options, directory: directory(options.directory), encoding: options.encoding as Encoding | undefined }); },
    deleteFile: (options: any) => { feature('filesystem'); return Filesystem.deleteFile({ ...options, directory: directory(options.directory) }); },
    mkdir: (options: any) => { feature('filesystem'); return Filesystem.mkdir({ ...options, directory: directory(options.directory) }); },
    rmdir: (options: any) => { feature('filesystem'); return Filesystem.rmdir({ ...options, directory: directory(options.directory) }); },
    readdir: (options: any) => { feature('filesystem'); return Filesystem.readdir({ ...options, directory: directory(options.directory) }); },
    stat: (options: any) => { feature('filesystem'); return Filesystem.stat({ ...options, directory: directory(options.directory) }); },
    getUri: (options: any) => { feature('filesystem'); return Filesystem.getUri({ ...options, directory: directory(options.directory) }); },
  },
  transfer: {
    download: async (options: { url: string; path: string; directory?: string; headers?: Record<string, string>; disableRedirects?: boolean; onProgress?: (progress: any) => void }) => {
      feature('fileTransfer');
      assertNetworkUrl(options.url);
      await ensureDirectory(options.path, options.directory);
      const target = await Filesystem.getUri({ path: options.path, directory: directory(options.directory ?? 'Data') as Directory });
      const handle = options.onProgress ? await FileTransfer.addListener('progress', options.onProgress) : undefined;
      try { return await FileTransfer.downloadFile({ url: options.url, path: target.uri, headers: options.headers, progress: !!options.onProgress, disableRedirects: options.disableRedirects }); }
      finally { await handle?.remove(); }
    },
    upload: async (options: { url: string; path: string; directory?: string; headers?: Record<string, string>; method?: string; mimeType?: string; disableRedirects?: boolean; onProgress?: (progress: any) => void }) => {
      feature('fileTransfer');
      assertNetworkUrl(options.url);
      const source = await Filesystem.getUri({ path: options.path, directory: directory(options.directory ?? 'Data') as Directory });
      const handle = options.onProgress ? await FileTransfer.addListener('progress', options.onProgress) : undefined;
      try { return await FileTransfer.uploadFile({ url: options.url, path: source.uri, headers: options.headers, method: options.method, mimeType: options.mimeType, progress: !!options.onProgress, disableRedirects: options.disableRedirects }); }
      finally { await handle?.remove(); }
    },
  },
  browser: {
    // System browser (Android ACTION_VIEW / iOS UIApplication.open) via the
    // custom plugin. OAuth sign-in must use this, not window.open: the
    // Capacitor WebView silently swallows window.open popups, and Google
    // blocks sign-in inside embedded webviews anyway.
    openExternal: async (input: string | { url: string }) => {
      const url = assertNetworkUrl(typeof input === 'string' ? input : input?.url).toString();
      if (isNative) return NativeKitCustom.openUrl({ url });
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (!opened) throw new Error('Browser popup was blocked');
      return { opened: true };
    },
    // Loopback OAuth callback capture: bind localhost:<port> before opening
    // the system browser so desktop-client redirects (Antigravity, Gemini,
    // Codex, xAI, Devin) land in the app instead of a refused page.
    startOAuthCallback: async (options: { port: number; path?: string; state?: string; timeoutMs?: number }) => {
      if (!isNative) throw new Error('OAuth callback listener is only available in the app');
      return NativeKitCustom.startOAuthCallback(options);
    },
    waitOAuthCallback: async (options: { sessionId: string }) => {
      if (!isNative) throw new Error('OAuth callback listener is only available in the app');
      return NativeKitCustom.waitOAuthCallback(options);
    },
    getOAuthCallbackStatus: async (options: { sessionId: string }) => {
      if (!isNative) return { running: false, lastEvent: 'not in app' };
      return NativeKitCustom.getOAuthCallbackStatus(options);
    },
    cancelOAuthCallback: async (options: { sessionId: string }) => {
      if (!isNative) return { cancelled: false };
      return NativeKitCustom.cancelOAuthCallback(options);
    },
    open: async (input: string | { url: string }) => {
      feature('inAppBrowser');
      const url = assertNetworkUrl(typeof input === 'string' ? input : input?.url).toString();
      if (isNative) return InAppBrowser.open({ url });
      const opened = window.open(url, '_blank', 'noopener,noreferrer');
      if (!opened) throw new Error('Browser popup was blocked');
      return { opened: true };
    },
  },
  share: {
    canShare: () => { feature('sharing'); return Share.canShare(); },
    show: async (options: any) => { feature('sharing'); return Share.share(options); },
  },
  network: {
    status: () => { feature('networkStatus'); return Network.getStatus(); },
    onChange: (callback: (status: any) => void): Promise<Remove> => { feature('networkStatus'); return Network.addListener('networkStatusChange', callback); },
  },
  app: {
    info: () => App.getInfo(),
    state: () => App.getState(),
    onStateChange: (callback: (state: any) => void): Promise<Remove> => App.addListener('appStateChange', callback),
    onUrlOpen: (callback: (event: any) => void): Promise<Remove> => App.addListener('appUrlOpen', callback),
    // Android hardware/gesture back. Exposed so the shared shell runtime can
    // return a mini app to Home instead of killing the process mid-task.
    onBackButton: (callback: (event?: any) => void): Promise<Remove> => App.addListener('backButton', callback),
    exit: () => App.exitApp(),
  },
  push: {
    register: async () => { feature('pushNotificationsReady'); const permission = await PushNotifications.checkPermissions(); if (permission.receive === 'prompt') await PushNotifications.requestPermissions(); return PushNotifications.register(); },
    unregister: () => { feature('pushNotificationsReady'); return PushNotifications.unregister(); },
    delivered: () => { feature('pushNotificationsReady'); return PushNotifications.getDeliveredNotifications(); },
    removeAllDelivered: () => { feature('pushNotificationsReady'); return PushNotifications.removeAllDeliveredNotifications(); },
    onRegistration: (callback: (token: any) => void): Promise<Remove> => { feature('pushNotificationsReady'); return PushNotifications.addListener('registration', callback); },
    onRegistrationError: (callback: (error: any) => void): Promise<Remove> => { feature('pushNotificationsReady'); return PushNotifications.addListener('registrationError', callback); },
    onReceived: (callback: (notification: any) => void): Promise<Remove> => { feature('pushNotificationsReady'); return PushNotifications.addListener('pushNotificationReceived', callback); },
    onAction: (callback: (action: any) => void): Promise<Remove> => { feature('pushNotificationsReady'); return PushNotifications.addListener('pushNotificationActionPerformed', callback); },
  },
  nearby: {
    // Largest BYTES payload Google accepts: ConnectionsClient.MAX_BYTES_DATA_SIZE (1,047,552).
    MAX_PAYLOAD_BYTES: 1047552,
    // Send/download the payload as a base64 string across the bridge (plugin contract);
    // these helpers keep that invisible to callers (send plain text/JSON, receive the same).
    encodeBase64Utf8,
    decodeBase64Utf8,
    // Lifecycle
    initialize: (options: Record<string, any> = {}) => { feature('nearby'); return NearbyConnections.initialize(options); },
    reset: () => { feature('nearby'); return NearbyConnections.reset(); },
    startAdvertising: (options: Record<string, any> = {}) => { feature('nearby'); return NearbyConnections.startAdvertising(options); },
    stopAdvertising: () => { feature('nearby'); return NearbyConnections.stopAdvertising(); },
    startDiscovery: (options: Record<string, any> = {}) => { feature('nearby'); return NearbyConnections.startDiscovery(options); },
    stopDiscovery: () => { feature('nearby'); return NearbyConnections.stopDiscovery(); },
    // Connection management
    requestConnection: (options: { endpointID: string; endpointName?: string }) => { feature('nearby'); return NearbyConnections.requestConnection(options); },
    acceptConnection: (options: { endpointID: string }) => { feature('nearby'); return NearbyConnections.acceptConnection(options); },
    rejectConnection: (options: { endpointID: string }) => { feature('nearby'); return NearbyConnections.rejectConnection(options); },
    disconnect: (options: { endpointID: string }) => { feature('nearby'); return NearbyConnections.disconnect(options); },
    // Payloads (BYTES only upstream; payload must be base64 -> encode unless caller opted out)
    sendPayload: (options: { endpointID?: string; endpointIDs?: string[]; payload: string; alreadyBase64?: boolean }) => {
      feature('nearby');
      const { alreadyBase64, ...rest } = options;
      return NearbyConnections.sendPayload({ ...rest, payload: alreadyBase64 ? options.payload : encodeBase64Utf8(options.payload) });
    },
    cancelPayload: (options: { payloadID: number }) => { feature('nearby'); return NearbyConnections.cancelPayload(options); },
    status: () => { feature('nearby'); return NearbyConnections.status(); },
    // Permissions (all groups when not narrowed)
    checkPermissions: () => { feature('nearby'); return NearbyConnections.checkPermissions(); },
    requestPermissions: (groups?: Array<'wifiNearby' | 'wifiState' | 'bluetoothNearby' | 'bluetoothLegacy' | 'location' | 'locationCoarse'>) => {
      feature('nearby');
      const all: Array<'wifiNearby' | 'wifiState' | 'bluetoothNearby' | 'bluetoothLegacy' | 'location' | 'locationCoarse'> = ['wifiNearby', 'wifiState', 'bluetoothNearby', 'bluetoothLegacy', 'location', 'locationCoarse'];
      return NearbyConnections.requestPermissions({ permissions: groups && groups.length ? groups : all });
    },
    // All 12 listeners wired through one generic registration
    addListener: (eventName: string, callback: (event: any) => void): Promise<Remove> => {
      feature('nearby');
      return (NearbyConnections as any).addListener(eventName, callback);
    },
  },
  serviceWorker: {
    supported: !isNative && 'serviceWorker' in navigator,
    unregisterAll: async () => {
      if (!('serviceWorker' in navigator)) return [];
      const registrations = await navigator.serviceWorker.getRegistrations();
      return Promise.all(registrations.map((registration) => registration.unregister()));
    },
  },
  widget: {
    supported: (): boolean => config.features.widget && isNative,
    listConfigs: async () => { feature('widget'); requireNative(); return Widget.listConfigs(); },
    getConfig: async (kind: string) => { feature('widget'); requireNative(); return Widget.getConfig({ kind }); },
    setConfig: async (kind: string, widgetConfig: Record<string, unknown>) => {
      feature('widget'); requireNative();
      return Widget.setConfig({ kind, config: widgetConfig });
    },
    update: async (kind: string, widgetConfig: Record<string, unknown>) => {
      feature('widget'); requireNative();
      const saved = await Widget.setConfig({ kind, config: widgetConfig });
      await Widget.reload({ kind });
      return saved;
    },
    reload: async (kind?: string) => { feature('widget'); requireNative(); return Widget.reload(kind ? { kind } : {}); },
    getWidgetIds: async (kind: string) => { feature('widget'); requireNative(); return Widget.getWidgetIds({ kind }); },
    requestPin: async (kind: string) => { feature('widget'); requireNative(); return Widget.requestPin({ kind }); },
    checkFloatingPermission: async () => { feature('widget'); requireNative(); return Widget.checkOverlayPermission(); },
    requestFloatingPermission: async () => { feature('widget'); requireNative(); return Widget.requestOverlayPermission(); },
    showFloating: async (options: Record<string, unknown> = {}) => { feature('widget'); requireNative(); return Widget.showFloating(options); },
    hideFloating: async () => { feature('widget'); requireNative(); return Widget.hideFloating(); },
    isFloatingVisible: async () => { feature('widget'); requireNative(); return Widget.isFloatingVisible(); },
    updateFloating: async (options: Record<string, unknown> = {}) => { feature('widget'); requireNative(); return Widget.updateFloating(options); },
    runFloatingJavascript: async (script: string) => { feature('widget'); requireNative(); return Widget.runFloatingJavascript({ script }); },
    sendToFloating: async (data: unknown) => { feature('widget'); requireNative(); return Widget.sendToFloating({ data }); },
    onWidgetTap: (callback: (event: any) => void): Promise<Remove> => { feature('widget'); requireNative(); return Widget.addListener('nativeWidgetTap', callback); },
    onFloatingMessage: (callback: (event: any) => void): Promise<Remove> => { feature('widget'); requireNative(); return Widget.addListener('nativeFloatingMessage', callback); },
  },
  // ── Shared folders ──
  // Folders the user grants to the agent through the system folder picker
  // (Android Storage Access Framework tree grants kept with
  // takePersistableUriPermission; iOS folder bookmarks). No broad storage
  // permission is involved. The agent reaches them through the device tools
  // (bridge/device-tools.ts folder_*); this is the user's control surface.
  folders: {
    supported: (): boolean => isNative,
    add: (options: { mode?: 'read' | 'readwrite' } = {}) => { requireNative(); return NativeKitCustom.folderAdd({ mode: options.mode === 'readwrite' ? 'readwrite' : 'read' }); },
    list: () => { requireNative(); return NativeKitCustom.folderList(); },
    setMode: (id: string, mode: 'read' | 'readwrite') => { requireNative(); return NativeKitCustom.folderSetMode({ id: String(id), mode: mode === 'readwrite' ? 'readwrite' : 'read' }); },
    remove: (id: string) => { requireNative(); return NativeKitCustom.folderRemove({ id: String(id) }); },
  },

  // On-device Rust AI agent. Every call below runs entirely inside the app
  // process (LLM client, tool loop, SQLite store, cron scheduler) — the only
  // network traffic is the agent talking to its configured LLM provider.
  //
  // The plugin is pinned to the PUBLIC upstream generation "0.5.2" (see
  // docs/AGENT-ENGINE-0.5.2-BACKPORT.bn.md), whose Rust crate source is public
  // and therefore buildable for every Android ABI. This is the ONLY agent engine
  // in the app: every capability below is answered by this plugin.
  //
  // Three groups of methods are not raw pass-throughs, so no caller ever sees a
  // missing-method error:
  //   * real shims — checkAvailability (native probe added) and setMcpTools
  //     (restartMcp with the new tool list, which has the same effect here);
  //   * the wake layer — scheduleBackgroundWakes, cancelBackgroundWakes,
  //     getWakeStatus, loadSurfacedMessages, clearSurfacedMessages. The engine
  //     can *run* a wake (`handle_wake()` evaluates due cron jobs, writes
  //     `cron_runs` and notifies through NativeNotifier) but it cannot ask
  //     Android/iOS for background runtime. That half lives in the plugin
  //     (WorkManager on Android, BGTaskScheduler on iOS) and it answers with what
  //     the OS actually holds — including the platform floors, which are
  //     reported rather than smoothed over. A build where the native side cannot
  //     schedule resolves `supported: false` plus the reason and the alternative;
  //     it never pretends to have scheduled something.
  //   * never-rejecting wrappers — the same five calls turn a native rejection
  //     into data instead of an exception.
  agent: {
    supported: (): boolean => config.features.agent && isNative,

    /**
     * The user's own access to workspace files (persona editor, canvas, file
     * previews): streamed whole from the WebView's local file server, any
     * type, never through the model's 50 KB read_file tool.
     */
    workspace: agentWorkspaceFiles,

    /** Which engine generation the pinned plugin builds against. */
    engineGeneration: '0.5.2-public',

    // ── Diagnostics ──
    // Never rejects: an unsupported device ABI resolves { available: false }.
    checkAvailability: async () => { feature('agent'); requireNative(); return NativeAgent.checkAvailability(); },

    // ── Lifecycle ──
    initWorkspace: async (options: Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.initWorkspace(options as any); },
    initialize: async (options: Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.initialize(options as any); },

    // Runtime settings are stored atomically outside the agent workspace, so
    // the foreground handle and cold-start background runner use the same values.
    getRuntimeConfig: async () => {
      feature('agent'); requireNative();
      const native = await NativeAgent.getRuntimeConfig();
      return parseAgentJson(native.configJson, 'getRuntimeConfig');
    },
    setRuntimeConfig: async (patch: Record<string, unknown>) => {
      feature('agent'); requireNative();
      const native = await NativeAgent.setRuntimeConfig({ configJson: serializeAgentJson(patch, 'setRuntimeConfig') });
      return parseAgentJson(native.configJson, 'setRuntimeConfig');
    },

    // ── Background wakes (real OS scheduling) ───────────────────────────────
    // Android: a periodic WorkManager job. iOS: a BGProcessingTask registered by
    // the app at launch. Both rebuild the engine from its persisted config in a
    // process that may have no WebView, run every due cron job, and surface the
    // results. The answers below are the native side's, so `intervalMinutes` is
    // the interval the OS granted (never silently the one that was asked for),
    // and `nextRunApproxMs` is what the scheduler really holds.
    scheduleBackgroundWakes: async (intervalMinutes?: number) => {
      feature('agent'); requireNative();
      const requested = agentInterval(intervalMinutes);
      try {
        const native = await NativeAgent.scheduleBackgroundWakes({ intervalMinutes: requested });
        return { supported: true, engineGeneration: '0.5.2-public', requestedIntervalMinutes: requested, ...(native ?? {}) };
      } catch (error) {
        return {
          supported: false,
          engineGeneration: '0.5.2-public',
          jobScheduled: false,
          requestedIntervalMinutes: requested,
          reason: `the native wake scheduler could not be reached: ${failureMessage(error)}`,
          alternative: WAKE_ALTERNATIVE,
        } as unknown as { supported: boolean };
      }
    },
    cancelBackgroundWakes: async () => {
      feature('agent'); requireNative();
      try {
        const native = await NativeAgent.cancelBackgroundWakes();
        return { supported: true, engineGeneration: '0.5.2-public', ...(native ?? {}) };
      } catch (error) {
        return {
          supported: false,
          engineGeneration: '0.5.2-public',
          jobScheduled: false,
          reason: `the native wake scheduler could not be reached: ${failureMessage(error)}`,
          alternative: 'To stop scheduled work with the engine itself, use removeCronJob() or updateCronJob({id, patchJson: JSON.stringify({enabled:false})}).',
        } as unknown as { supported: boolean };
      }
    },
    // Wake telemetry: the OS scheduler's own state (WorkManager `WorkInfo` /
    // `BGTaskScheduler.getPendingTaskRequests`), the last wake's timestamp,
    // source, summary and outcome, and — when the agent is initialised — how many
    // cron jobs are armed and how many are already due. Nothing here is a stored
    // wish about whether a job exists.
    getWakeStatus: async () => {
      feature('agent'); requireNative();
      try {
        const native = await NativeAgent.getWakeStatus();
        return { supported: true, engineGeneration: '0.5.2-public', ...(native ?? {}) };
      } catch (error) {
        return {
          supported: false,
          engineGeneration: '0.5.2-public',
          jobScheduled: false,
          lastWakeAt: null,
          pendingTasks: null,
          reason: `the native wake scheduler could not be reached: ${failureMessage(error)}`,
          alternative: 'listCronJobs() + listCronRuns() for schedule/run history, handleWake() to run due work in the foreground.',
        } as unknown as { supported: boolean };
      }
    },

    // ── Agent turns ──
    sendMessage: async (options: Record<string, any>) => {
      feature('agent'); requireNative();
      const { allowedTools, priorMessages, ...params } = options;
      if (allowedTools !== undefined && params.allowedToolsJson !== undefined) {
        throw new Error('sendMessage: pass allowedTools or allowedToolsJson, not both');
      }
      if (priorMessages !== undefined && params.priorMessagesJson !== undefined) {
        throw new Error('sendMessage: pass priorMessages or priorMessagesJson, not both');
      }
      if (allowedTools !== undefined && !Array.isArray(allowedTools)) {
        throw new Error('sendMessage: allowedTools must be an array of tool names');
      }
      if (params.maxTurns !== undefined && (!Number.isInteger(params.maxTurns) || params.maxTurns < 1 || params.maxTurns > 100)) {
        throw new Error('sendMessage: maxTurns must be an integer between 1 and 100');
      }
      const { attachments, ...rest } = params;
      const attachmentsJson = serializeAttachments(attachments, 'sendMessage');
      if (attachmentsJson !== undefined) await requireEngineFeature('attachments', 'sendMessage(attachments)');
      return NativeAgent.sendMessage({
        ...rest,
        ...(attachmentsJson === undefined ? {} : { attachmentsJson }),
        systemPrompt: params.systemPrompt ?? '',
        ...(allowedTools === undefined ? {} : { allowedToolsJson: JSON.stringify(allowedTools) }),
        ...(priorMessages === undefined ? {} : { priorMessagesJson: serializeAgentJson(priorMessages, 'sendMessage.priorMessages') }),
      } as any);
    },
    followUp: async (prompt: string, options: { attachments?: AgentAttachment[] | string } = {}) => {
      feature('agent'); requireNative();
      const attachmentsJson = serializeAttachments(options?.attachments, 'followUp');
      if (attachmentsJson === undefined) return NativeAgent.followUp({ prompt });
      await requireEngineFeature('attachments', 'followUp(attachments)');
      return NativeAgent.followUpWithAttachments({ prompt, attachmentsJson });
    },
    abort: async () => { feature('agent'); requireNative(); return NativeAgent.abort(); },
    /**
     * Stops one running WebView-side tool call (a device tool such as a long
     * folder_copy, or a remote MCP tool) without stopping the reply: the tool
     * answers the model with a "cancelled" result and the turn goes on. Stop
     * (abort) also stops these calls, through the engine's mcp_tool_cancel event.
     * Returns false when no call with that id is running.
     */
    cancelToolCall: (toolCallId: string): boolean => cancelMcpToolCall(String(toolCallId), 'cancelled'),
    /** Ids of the WebView-side tool calls running now. */
    runningToolCalls: (): string[] => runningMcpToolCalls(),
    /**
     * Steer the running turn (docs/steer/PLAN.bn.md). A plain string is sent as
     * is; an object becomes a steer envelope ({ id, text, attachments, target,
     * mode: 'steer' | 'update' }) in its wire form, so the native signature stays
     * steer({ text }). The engine answers with steer.accepted, then
     * steer.applied at the safe point where the words reached the model (or
     * steer.unapplied when no turn could take them). Returns the steer id.
     */
    steer: async (input: string | SteerInput) => {
      feature('agent'); requireNative();
      const text = encodeSteer(input);
      await NativeAgent.steer({ text });
      return steerIdOf(text);
    },

    // ── Approval gate (human-in-the-loop tool calls) ──
    respondToApproval: async (toolCallId: string, approved: boolean, reason?: string, requestId?: string) => {
      feature('agent'); requireNative();
      return NativeAgent.respondToApproval({ toolCallId, approved, reason, requestId });
    },
    // Approve with arguments the user edited (or deny). Resolves { delivered }.
    respondToApprovalWithArgs: async (
      toolCallId: string,
      approved: boolean,
      reason?: string,
      modifiedArgs?: Record<string, unknown> | string,
      requestId?: string,
    ): Promise<{ delivered: boolean }> => {
      feature('agent'); requireNative();
      await requireEngineFeature('approvalWithArgs', 'respondToApprovalWithArgs');
      let modifiedArgsJson: string | undefined;
      if (modifiedArgs !== undefined && modifiedArgs !== null) {
        modifiedArgsJson = typeof modifiedArgs === 'string' ? modifiedArgs : JSON.stringify(modifiedArgs);
        const parsed = JSON.parse(modifiedArgsJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('respondToApprovalWithArgs: modifiedArgs must be a JSON object');
      }
      return NativeAgent.respondToApprovalWithArgs({ toolCallId, approved, reason, modifiedArgsJson, requestId });
    },
    respondToMcpTool: async (toolCallId: string, resultJson: string, isError = false) => {
      feature('agent'); requireNative();
      return NativeAgent.respondToMcpTool({ toolCallId, resultJson, isError });
    },
    respondToProviderRequest: async (requestId: string, responseJson: string, isFinal = false, isError = false) => {
      feature('agent'); requireNative();
      return NativeAgent.respondToProviderRequest({ requestId, responseJson, isFinal, isError });
    },
    respondToCronApproval: async (requestId: string, approved: boolean) => {
      feature('agent'); requireNative();
      return NativeAgent.respondToCronApproval({ requestId, approved });
    },

    // ── Auth (stored in the engine's auth-profiles.json) ──
    // No method returns a raw key/token to JS: status is masked, refresh and
    // OAuth exchange report success only. The engine reads keys internally.
    setAuthKey: async (key: string, provider = 'anthropic', authType = 'api_key', refresh?: string, expiresAt?: number) => {
      feature('agent'); requireNative();
      // The pinned 0.5.2 API stores key/provider/authType only. Never silently
      // discard newer refresh-token fields; use exchangeOAuthCode for OAuth.
      if (refresh !== undefined || expiresAt !== undefined) {
        throw new Error('setAuthKey: refresh/expiresAt are not supported by engine 0.5.2; use exchangeOAuthCode() for OAuth tokens.');
      }
      return NativeAgent.setAuthKey({ key, provider, authType });
    },
    deleteAuth: async (provider = 'anthropic') => { feature('agent'); requireNative(); return NativeAgent.deleteAuth({ provider }); },
    refreshToken: async (provider = 'anthropic') => { feature('agent'); requireNative(); return NativeAgent.refreshToken({ provider }); },
    getAuthStatus: async (provider = 'anthropic') => { feature('agent'); requireNative(); return NativeAgent.getAuthStatus({ provider }); },
    exchangeOAuthCode: async (tokenUrl: string, bodyJson: string, contentType?: string) => {
      feature('agent'); requireNative();
      return NativeAgent.exchangeOAuthCode({ tokenUrl, bodyJson, contentType });
    },

    // ── Sessions ──
    listSessions: async (agentId = 'main') => { feature('agent'); requireNative(); return NativeAgent.listSessions({ agentId }); },
    loadSession: async (sessionKey: string, agentId?: string) => { feature('agent'); requireNative(); return NativeAgent.loadSession({ sessionKey, agentId: agentId ?? 'main' }); },
    resumeSession: async (options: Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.resumeSession(options as any); },
    clearSession: async () => { feature('agent'); requireNative(); return NativeAgent.clearSession(); },
    // Edit / regenerate: keep the first `keepUserTurns` prompts, then followUp().
    rewindSession: async (sessionKey: string, keepUserTurns: number, options: { expectedPrompt?: string } = {}) => {
      feature('agent'); requireNative();
      if (!Number.isInteger(keepUserTurns) || keepUserTurns < 0) throw new Error('rewindSession: keepUserTurns must be a whole number >= 0');
      await requireEngineFeature('rewindSession', 'rewindSession');
      return NativeAgent.rewindSession({ sessionKey, keepUserTurns, expectedPrompt: options.expectedPrompt });
    },
    // Branch a stored session into a new one; resumeSession() it to continue there.
    forkSession: async (sourceSessionKey: string, options: { newSessionKey?: string; keepUserTurns?: number; expectedPrompt?: string } = {}) => {
      feature('agent'); requireNative();
      if (options.keepUserTurns !== undefined && (!Number.isInteger(options.keepUserTurns) || options.keepUserTurns < 0)) {
        throw new Error('forkSession: keepUserTurns must be a whole number >= 0');
      }
      await requireEngineFeature('forkSession', 'forkSession');
      return NativeAgent.forkSession({ sourceSessionKey, ...options });
    },
    // What the loaded native engine supports. Never rejects: an older build reports no features.
    getEngineFeatures: async () => { feature('agent'); requireNative(); return loadEngineFeatures(); },

    // ── Tokens: exact BPE for OpenAI-family models, count endpoints online ──
    countTokens: async (provider: string, model: string, input: string | { texts?: string[]; system?: string; messages?: unknown[]; tools?: unknown[] }, options: { online?: boolean } = {}) => {
      feature('agent'); requireNative();
      await requireEngineFeature('countTokens', 'countTokens');
      const inputJson = typeof input === 'string' ? JSON.stringify({ texts: [input] }) : serializeAgentJson(input as Record<string, unknown>, 'countTokens');
      return NativeAgent.countTokens({ provider, model, inputJson, online: options.online === true });
    },
    // ── Per-tool argument rules (deny blocks, allow skips the prompt) ──
    listToolRules: async () => { feature('agent'); requireNative(); await requireEngineFeature('toolRules', 'listToolRules'); return NativeAgent.listToolRules(); },
    setToolRules: async (toolName: string, rule: { allow?: string[]; deny?: string[] }) => {
      feature('agent'); requireNative();
      await requireEngineFeature('toolRules', 'setToolRules');
      return NativeAgent.setToolRules({ toolName, ruleJson: JSON.stringify({ allow: rule.allow ?? [], deny: rule.deny ?? [] }) });
    },
    // ── Remove a deleted file from every stored chat that holds it ──
    purgeAttachment: async (spec: { name?: string; imageSha256?: string; sessionKeys?: string[] }) => {
      feature('agent'); requireNative();
      await requireEngineFeature('purgeAttachment', 'purgeAttachment');
      if (!spec?.name && !spec?.imageSha256) throw new Error('purgeAttachment: name or imageSha256 is required');
      return NativeAgent.purgeAttachment({ specJson: JSON.stringify(spec) });
    },

    // ── Sub-agents: delegated runs with their own context, tools and memory ──
    subagents: async (request: SubagentRequest) => {
      feature('agent'); requireNative();
      await requireEngineFeature('subagents', 'subagents');
      if (!request || typeof request !== 'object') throw new Error('subagents: a request object is required');
      const action = request.action ?? 'list';
      if (!SUBAGENT_ACTIONS.includes(action)) throw new Error(`subagents: unknown action "${action}"`);
      if (action === 'spawn' && !(typeof request.task === 'string' && request.task.trim())) throw new Error('subagents: spawn needs a task');
      if (SUBAGENT_QUEUE_ACTIONS.includes(action)) await requireEngineFeature('subagentQueue', `subagents.${action}`);
      if (SESSION_ACTIONS.includes(action)) await requireEngineFeature('crossSession', `subagents.${action}`);
      if (action.startsWith('ctx.')) await requireEngineFeature('contextTree', `subagents.${action}`);
      if (action === 'analysis.query') await requireEngineFeature('contextTree', `subagents.${action}`);
      if (action.startsWith('policy.')) await requireEngineFeature('contextPolicy', `subagents.${action}`);
      if ((SUBAGENT_WORKFLOW_ACTIONS as readonly string[]).includes(action)) {
        await requireEngineFeature('subagentWorkflows', `subagents.${action}`);
        if (WORKFLOW_ID_ACTIONS.includes(action) && !(typeof request.id === 'string' && request.id.trim())) throw new Error(`subagents: ${action} needs a workflow id`);
        if (WORKFLOW_RUN_ID_ACTIONS.includes(action) && !(typeof request.runId === 'string' && request.runId.trim())) throw new Error(`subagents: ${action} needs a runId`);
        if (WORKFLOW_BODY_ACTIONS.includes(action) && !(request.workflow && typeof request.workflow === 'object')) throw new Error(`subagents: ${action} needs a workflow`);
      }
      if (SUBAGENT_SESSION_KEY_ACTIONS.includes(action) && !(typeof request.sessionKey === 'string' && request.sessionKey.trim())) throw new Error(`subagents: ${action} needs a sessionKey`);
      if (action === 'analysis.query' && request.scope === 'chat' && !(typeof request.sessionKey === 'string' && request.sessionKey.trim())) throw new Error('subagents: analysis.query scope chat needs a sessionKey');
      if (action === 'ask' && !(request.targetSessionKey && typeof request.message === 'string' && request.message.trim())) throw new Error('subagents: ask needs targetSessionKey and message');
      if (SUBAGENT_ID_ACTIONS.includes(action) && !request.id) throw new Error(`subagents: ${action} needs an id`);
      if (action === 'edit' && !(typeof request.message === 'string' && request.message.trim())) throw new Error('subagents: edit needs the new message text');
      if (action === 'stop' && !request.id && request.all !== true) throw new Error('subagents: stop needs an id or all: true');
      // The engine takes a message that is only images (attachmentsJson): text is not required then.
      const hasText = typeof request.message === 'string' && request.message.trim() !== '';
      const attachments = typeof request.attachmentsJson === 'string' ? request.attachmentsJson.trim() : '';
      const hasAttachments = attachments !== '' && attachments !== '[]';
      if (['message', 'continue', 'reuse'].includes(action) && !hasText && !hasAttachments) throw new Error(`subagents: ${action} needs text or an attachment`);
      return NativeAgent.subagents({ requestJson: JSON.stringify({ ...request, action }) });
    },
    // Only the `subagent.*` progress events, payload parsed.
    onSubagentEvent: (callback: (event: { type: string; payload: any }) => void): Promise<Remove> => {
      feature('agent'); requireNative();
      return NativeAgent.addListener('nativeAgentEvent', (event: any) => {
        const type = String(event?.eventType ?? '');
        if (!type.startsWith('subagent.')) return;
        let payload: any = null;
        try { payload = JSON.parse(event?.payloadJson ?? 'null'); } catch { payload = null; }
        callback({ type, payload });
      });
    },

    // ── Frontend (UI) tools: the model calls them, the page answers ──
    registerUiTool: async (tool: UiToolDefinition) => { feature('agent'); requireNative(); return uiTools.register(tool); },
    unregisterUiTool: async (name: string) => { feature('agent'); requireNative(); return uiTools.unregister(name); },
    listUiTools: () => uiTools.list(),

    // ── Cron / heartbeat ──
    addCronJob: async (input: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.addCronJob({ inputJson: serializeAgentJson(input, 'addCronJob') }); },
    updateCronJob: async (id: string, patch: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.updateCronJob({ id, patchJson: serializeAgentJson(patch, 'updateCronJob') }); },
    removeCronJob: async (id: string) => { feature('agent'); requireNative(); return NativeAgent.removeCronJob({ id }); },
    listCronJobs: async () => { feature('agent'); requireNative(); return NativeAgent.listCronJobs(); },
    runCronJob: async (jobId: string) => { feature('agent'); requireNative(); return NativeAgent.runCronJob({ jobId }); },
    listCronRuns: async (jobId?: string, limit?: number) => { feature('agent'); requireNative(); return NativeAgent.listCronRuns({ jobId, limit }); },
    // Messages produced while the user was not looking: one record per cron run a
    // wake completed (status, response text, job id — read back from the engine's
    // own `cron_runs` rows) plus one per notification the engine posted during it.
    // The plugin owns the store, so this is a real inbox and not a re-read of the
    // session log.
    loadSurfacedMessages: async (limit?: number) => {
      feature('agent'); requireNative();
      const cap = Math.min(Math.max(Math.round(limit ?? config.agent.surfacedLimit), 1), 500);
      try {
        const native = await NativeAgent.loadSurfacedMessages({ limit: cap, markRead: config.agent.markSurfacedRead });
        return { supported: true, engineGeneration: '0.5.2-public', ...(native ?? {}) };
      } catch (error) {
        return {
          supported: false,
          engineGeneration: '0.5.2-public',
          limit: cap,
          messagesJson: '[]',
          count: 0,
          unread: 0,
          reason: `the native surfaced-message store could not be reached: ${failureMessage(error)}`,
          alternative: 'listSessions() + loadSession() read the persisted conversation (SQLite) the agent already writes.',
        } as unknown as { supported: boolean };
      }
    },
    clearSurfacedMessages: async () => {
      feature('agent'); requireNative();
      try {
        const native = await NativeAgent.clearSurfacedMessages();
        return { supported: true, engineGeneration: '0.5.2-public', ...(native ?? {}) };
      } catch (error) {
        return {
          supported: false,
          engineGeneration: '0.5.2-public',
          cleared: 0,
          reason: `the native surfaced-message store could not be reached: ${failureMessage(error)}`,
          alternative: 'clearSession() drops the stored conversation if that is what you meant.',
        } as unknown as { supported: boolean };
      }
    },

    handleWake: async (source?: string) => { feature('agent'); requireNative(); return NativeAgent.handleWake({ source: source ?? 'manual' }); },
    getSchedulerConfig: async () => {
      feature('agent'); requireNative();
      const native = await NativeAgent.getSchedulerConfig();
      return {
        ...native,
        scheduler: parseAgentJson(native.schedulerJson, 'getSchedulerConfig.scheduler'),
        heartbeat: parseAgentJson(native.heartbeatJson, 'getSchedulerConfig.heartbeat'),
      };
    },
    setSchedulerConfig: async (config: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.setSchedulerConfig({ configJson: serializeAgentJson(config, 'setSchedulerConfig') }); },
    setHeartbeatConfig: async (config: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.setHeartbeatConfig({ configJson: serializeAgentJson(config, 'setHeartbeatConfig') }); },

    // ── Skills ──
    addSkill: async (input: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.addSkill({ inputJson: serializeAgentJson(input, 'addSkill') }); },
    updateSkill: async (id: string, patch: string | Record<string, unknown>) => { feature('agent'); requireNative(); return NativeAgent.updateSkill({ id, patchJson: serializeAgentJson(patch, 'updateSkill') }); },
    removeSkill: async (skillId: string) => { feature('agent'); requireNative(); return NativeAgent.removeSkill({ id: skillId }); },
    listSkills: async () => { feature('agent'); requireNative(); return NativeAgent.listSkills(); },
    startSkill: async (skillId: string, config: string | Record<string, unknown> = {}, provider?: string) => {
      feature('agent'); requireNative();
      return NativeAgent.startSkill({
        skillId,
        configJson: serializeAgentJson(config, 'startSkill'),
        ...(provider === undefined ? {} : { provider }),
      });
    },
    endSkill: async (skillId: string) => { feature('agent'); requireNative(); return NativeAgent.endSkill({ skillId }); },

    // ── Tool permissions ──
    seedToolPermissions: async (defaults: string | unknown[]) => { feature('agent'); requireNative(); return NativeAgent.seedToolPermissions({ defaultsJson: serializeAgentJson(defaults, 'seedToolPermissions') }); },
    setToolPermission: async (toolName: string, permission: string, enabled?: boolean) => {
      feature('agent'); requireNative();
      // The engine only recognises these three spellings and treats anything
      // else as "keep asking". A caller passing 'allow' therefore got the exact
      // opposite of what it asked for, silently. Fail loudly instead.
      const POLICIES = ['always_allow', 'always_ask', 'always_ask_biometric'] as const;
      type Policy = (typeof POLICIES)[number];
      if (!(POLICIES as readonly string[]).includes(permission)) {
        throw new Error(
          `setToolPermission: unknown permission '${permission}'. Use one of: ${POLICIES.join(', ')}.`,
        );
      }
      return NativeAgent.setToolPermission({
        toolName,
        permission: permission as Policy,
        enabled: enabled ?? true,
      });
    },
    listToolPermissions: async () => { feature('agent'); requireNative(); return NativeAgent.listToolPermissions(); },
    resetToolPermissions: async () => { feature('agent'); requireNative(); return NativeAgent.resetToolPermissions(); },

    // ── MCP ──
    //
    // `startMcp`/`setMcpTools`/`respondToMcpTool` are the raw engine hooks: they
    // register a tool catalogue and answer the calls the model makes. They do
    // NOT speak to an MCP server — the plugin has no MCP client.
    //
    // `connectMcp` is that client. It performs the JSON-RPC handshake against
    // each server, publishes every server's `tools/list` as one namespaced
    // catalogue, and answers each `mcp_tool_call` by forwarding it as
    // `tools/call`. Use it unless you need the raw hooks.
    //
    //   const mcp = await NativeKit.agent.connectMcp([
    //     { name: 'github', url: 'https://mcp.example/github' },
    //   ]);
    //   // ... later
    //   await mcp.dispose();
    connectMcp: async (servers: McpServerConfig[], options: { withDeviceTools?: boolean } = {}): Promise<McpConnection> => {
      feature('agent'); requireNative();
      // Remote MCP providers (Composio, Zapier, any hosted endpoint) are built
      // for server and desktop clients, so they generally do NOT send
      // `Access-Control-Allow-Origin` for a WebView origin like
      // `capacitor://localhost`. A plain `fetch` from here is therefore blocked
      // by CORS before the request ever leaves the device, and the failure
      // looks like a network or auth error rather than a browser policy.
      //
      // CapacitorHttp performs the request natively, outside the WebView's
      // origin rules, which is the same reason `NativeKit.http` uses it. The
      // response is adapted back to the small slice of `fetch` the MCP
      // transport needs.
      const nativeFetch = buildNativeFetch();

      // The built-in device tools are injected as an in-process MCP "server"
      // through the same makeTransport seam unit tests use. A user-named
      // 'device' server always wins over the built-in one, and the injection
      // never weakens HTTPS validation for the remote configs (mcp-client
      // waives URL checks per config, only where a transport was injected).
      const deviceTransport =
        options.withDeviceTools && !servers.some((server) => server.name === DEVICE_SERVER_NAME)
          ? createDeviceToolsTransport(
              {
                // Web search and file transfers must leave the WebView: swap
                // the plain fetch default for the CapacitorHttp adapter.
                ...defaultDeviceToolDeps(),
                // Only declared kinds have an Android widget provider.
                homeWidgetKinds:
                  config.widget?.enabled !== false && config.widget?.homeScreen?.enabled !== false
                    ? (config.widget?.homeScreen?.kinds ?? []).map((kind) => kind.id)
                    : [],
                // open_url mode "agent" opens the in-app agent browser. Referenced
                // lazily like the facades below so wiring order never matters; on
                // non-native platforms createAppBrowser falls back to a popup
                // window, and urlMode config/allowed-hosts still gate the open.
                openAgentUrl: (url: string, options?: { title?: string; pageAgent?: boolean; pageAgentLanguage?: string }) =>
                  NativeKit.appBrowser.openUrl(url, options ?? {}),
                // The UI-artifact store: the agent's floating overlay is published
                // here first so it also appears in More → Store → Floating UI.
                artifacts: {
                  publish: (kind: 'floating-ui', input: any) => NativeKit.appBrowser.artifacts.publish(kind, input),
                  // publish() stores the overlay under the HOST owner, so show/hide must
                  // name that owner too. Without sourceType the app-browser defaults to
                  // 'mini-app' and looks up a third-party app with an empty id, which
                  // failed every show_floating_ui with "Third-party app not found: ".
                  showFloatingUI: (input: { artifactId: string }) =>
                    NativeKit.appBrowser.artifacts.showFloatingUI({ ...input, sourceType: 'host' }),
                  hideFloatingUI: (input?: { artifactId?: string }) =>
                    NativeKit.appBrowser.artifacts.hideFloatingUI(input?.artifactId ? { ...input, sourceType: 'host' } : undefined),
                },
                // sql_query and stage_miniapp reach the facades assembled on
                // NativeKit below — referenced lazily so wiring order never matters.
                sqlite: {
                  query: (name: string, statement: string, values?: any[]) => NativeKit.sqlite.query(name, statement, values),
                  run: (name: string, statement: string, values?: any[]) => NativeKit.sqlite.run(name, statement, values),
                },
                miniapp: {
                  install: (pkg: Parameters<typeof NativeKit.appBrowser.install>[0]) => NativeKit.appBrowser.install(pkg),
                  launch: (appId: string, target: HTMLElement) => NativeKit.appBrowser.launch(appId, target),
                  list: () => NativeKit.appBrowser.list(),
                  sessions: () => NativeKit.appBrowser.sessions(),
                  stopAll: () => NativeKit.appBrowser.stopAll(),
                },
                ...(isNative ? { fetchImpl: buildNativeFetch() } : {}),
              },
              {
                features: {
                  camera: config.features.camera !== false,
                  location: config.features.location !== false,
                  localNotifications: config.features.localNotifications !== false,
                  haptics: config.features.haptics !== false,
                  sharing: config.features.sharing !== false,
                  networkStatus: config.features.networkStatus !== false,
                  advancedAlarms: config.features.advancedAlarms !== false,
                  fileTransfer: config.features.fileTransfer !== false,
                  filesystem: config.features.filesystem !== false,
                  sqlite: config.features.sqlite !== false,
                  nearby: config.features.nearby !== false,
                  appBrowser: config.features.appBrowser !== false,
                  widget: config.features.widget !== false,
                },
                // Android-only native backing (TTS, speech, QR, torch, clipboard,
                // floating overlays...) must not be offered as iOS tools.
                platform,
              },
            )
          : null;
      const allServers = deviceTransport ? [deviceServerConfig(), ...servers] : servers;

      return connectMcpServers(
        {
          startMcp: (toolsJson: string) => NativeAgent.startMcp({ toolsJson }),
          respondToMcpTool: (toolCallId: string, resultJson: string, isError?: boolean) =>
            NativeAgent.respondToMcpTool({ toolCallId, resultJson, isError: Boolean(isError) }),
          addListener: (event: string, handler: (payload: any) => void) =>
            (NativeAgent as any).addListener(event, handler),
        },
        allServers,
        {
          fetchImpl: isNative ? nativeFetch : undefined,
          ...(deviceTransport
            ? { makeTransport: (serverConfig: McpServerConfig) => (serverConfig.name === DEVICE_SERVER_NAME ? deviceTransport : undefined) }
            : {}),
        },
      );
    },
    startMcp: async (tools: string | AgentMcpToolDefinition[]) => { feature('agent'); requireNative(); return NativeAgent.startMcp({ toolsJson: serializeAgentJson(tools, 'startMcp') }); },
    restartMcp: async (tools: string | AgentMcpToolDefinition[]) => {
      feature('agent'); requireNative();
      const result = await NativeAgent.restartMcp({ toolsJson: serializeAgentJson(tools, 'restartMcp') });
      // restartMcp replaces the whole catalogue; keep the page's UI tools in it.
      await uiTools.republish();
      return result;
    },
    removeMcpTools: async (names: string[]) => {
      feature('agent'); requireNative();
      await requireEngineFeature('removeMcpTools', 'removeMcpTools');
      return NativeAgent.removeMcpTools({ namesJson: JSON.stringify(names ?? []) });
    },
    setMcpTools: async (tools: string | AgentMcpToolDefinition[]) => {
      feature('agent'); requireNative();
      // `restartMcp` is the replace-the-catalogue operation (`startMcp` is
      // additive and will not clear it), so it is the correct primitive here.
      const result = await NativeAgent.restartMcp({ toolsJson: serializeAgentJson(tools, 'setMcpTools') });
      await uiTools.republish();
      return { ...(result as Record<string, unknown>), engineGeneration: '0.5.2-public', viaCompat: 'setMcpTools→restartMcp' };
    },

    // ── Models & tools ──
    getModels: async (provider = 'anthropic') => { feature('agent'); requireNative(); return NativeAgent.getModels({ provider }); },
    invokeTool: async (toolName: string, args: string | Record<string, unknown> = {}) => {
      feature('agent'); requireNative();
      return NativeAgent.invokeTool({ toolName, argsJson: serializeAgentJson(args, 'invokeTool') });
    },

    // First-class long-term-memory operations. These are deliberately wrappers
    // over invokeTool, so the persisted enabled/approval policy is still enforced.
    // memory.store and memory.forget ask for approval by default.
    memory: {
      store: (options: Record<string, unknown>) => invokeAgentMemoryTool('memory_store', options),
      recall: (options: Record<string, unknown>) => invokeAgentMemoryTool('memory_recall', options),
      search: (options: Record<string, unknown>) => invokeAgentMemoryTool('memory_search', options),
      forget: (options: Record<string, unknown>) => invokeAgentMemoryTool('memory_forget', options),
      list: (options: Record<string, unknown> = {}) => invokeAgentMemoryTool('memory_list', options),
    },

    // ── Events (streaming text, tool calls, approvals, cron results) ──
    onEvent: (callback: (event: any) => void): Promise<Remove> => {
      feature('agent'); requireNative();
      return NativeAgent.addListener('nativeAgentEvent', callback);
    },
  },
};

// App Browser is a host-only management API. Uploaded apps receive a separate,
// token-bound RPC façade inside an opaque-origin sandbox and never this object.
NativeKit.appBrowser = createAppBrowser(NativeKit, { maxActiveHomeWidgets: 8, ...config.appBrowser });
Object.freeze(NativeKit);

declare global {
  interface Window { NativeKit: typeof NativeKit; }
}

if (window.NativeKit) console.warn('window.NativeKit already existed and has been replaced by the bundled trusted bridge.');
Object.defineProperty(window, 'NativeKit', { value: NativeKit, enumerable: true, configurable: false, writable: false });

// A native build already bundles its UI, so only the host's own generated PWA worker
// (nativekit-sw.js on the host origin) is retired. Nothing else is unregistered any more: a mini
// app registers a real service worker on its own origin (https://<app>.nativekit.app), routed
// from its bundle by the native host (WEB_API_TODO.md item 20).
if (isNative && 'serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations()
    .then((items) => Promise.all(items.filter((item) => isStaleHostPwaWorker(item)).map((item) => item.unregister())))
    .catch(() => undefined);
}

window.dispatchEvent(new CustomEvent('nativekitready', { detail: { platform, version: NativeKit.version } }));
