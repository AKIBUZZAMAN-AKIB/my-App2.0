/**
 * Capacitor Native Agent — plugin definitions.
 *
 * Mirrors the UniFFI-exported API from Rust (NativeAgentHandle).
 * The WebView engine.ts delegates ALL logic here — no agent logic in JS.
 */

// ── Diagnostics ─────────────────────────────────────────────────────────────

/**
 * Result of the availability probe. Never rejects: on a device whose ABI has no
 * packaged `.so` it resolves `{ available: false }` with a human-readable reason
 * instead of throwing (and without crashing the app).
 */
export interface AgentAvailabilityResult {
  /** Primary ABI reported by the platform, e.g. "armeabi-v7a". */
  abi: string
  /** Whether the device advertises any 64-bit ABI. */
  is64Bit: boolean
  available: boolean
  /** Empty when available; otherwise why the native library could not load. */
  reason: string
  /** Which upstream plugin generation this build is pinned to, e.g. "0.5.2-public". */
  engineGeneration?: string
}

// ── Config & params ─────────────────────────────────────────────────────────

export interface InitConfig {
  /**
   * Path to the SQLite database. Must be a `files://agent/...` path: the
   * native bridges canonicalise it and refuse anything outside the app's
   * own agent directory (absolute paths, `..` escapes, symlinks out).
   * Re-initializing with different paths is refused; the same paths are a
   * no-op.
   */
  dbPath: string
  /** Path to the workspace root (`files://agent/...`, see dbPath) */
  workspacePath: string
  /** Path to auth-profiles.json (`files://agent/...`, see dbPath) */
  authProfilesPath: string
}

export type AgentProvider =
  | 'anthropic' | 'openai' | 'gemini' | 'openrouter' | 'ovhcloud' | 'aihorde'
  | 'llm7' | 'opencode_zen' | 'kilo' | 'pollinations' | 'custom' | 'webllm' | 'deepseek-web'
  | 'claude-web' | 'kimi-web' | 'huggingchat' | 'perplexity-web' | 'venice-web'
  | 'notion-web' | 'gemini-web' | 'blackbox-web' | 't3-web'
/**
 * `auto` is the Free Router. Routing groups and account+model pins are
 * selected with the string forms `group:<groupId>` and
 * `pin:<provider>[@<accountId>]/<model>` (see AgentRoutingGroup).
 */
export type AgentProviderChoice = AgentProvider | 'auto' | `group:${string}` | `pin:${string}`
export type AgentProviderProtocol =
  | 'anthropic_messages'
  | 'openai_chat_completions'
  | 'openai_responses'
  | 'gemini_generate_content'
  | 'webllm_chat_completions'
export interface AgentAutoRoutingConfig {
  providerOrder: AgentProvider[]
  failoverOnTransient: boolean
  maxFallbacks: number
}

/**
 * Persisted, app-owned runtime tuning. Ranges are validated by both native
 * bridges and Rust. Resource/security boundaries (sandbox, approvals, SSRF,
 * output caps, wake budget) are deliberately not exposed as tunables.
 */
export interface AgentRuntimeConfig {
  temperature: number
  maxTokens: number
  defaultMaxTurns: number
  /**
   * Legacy character budget. Only used, at ~4 characters per token, when the
   * model's context window is unknown and `contextTokenBudget` is 0.
   */
  contextCharBudget: number
  /**
   * Whole-request budget in the active model's tokens. 0 (default) = the
   * model's real context window from provider metadata; a non-zero value
   * (4096–10000000) caps it. Requires engine feature `'tokenBudget'`.
   */
  contextTokenBudget?: number
  mcpToolTimeoutMs: number
  maxRetries: number
  baseRetryDelayMs: number
  maxRetryDelayMs: number
  defaultCronMaxTurns: number
  defaultHeartbeatMaxTurns: number
  defaultCronTimeoutMs: number
  defaultHeartbeatTimeoutMs: number
  defaultProvider: AgentProviderChoice
  defaultModels: Partial<Record<AgentProvider, string>>
  providerBaseUrls: Partial<Record<AgentProvider, string>>
  /** Model-specific protocol overrides, used for gateways such as OpenCode Zen. */
  providerModelProtocols: Partial<Record<AgentProvider, Record<string, AgentProviderProtocol>>>
  /** Model-specific tool-call capability evidence; absent means unknown. */
  providerToolCapabilities: Partial<Record<AgentProvider, Record<string, boolean>>>
  /** Live model access requirements; unknown models fall back to provider defaults. */
  providerModelAuthRequirements: Partial<Record<AgentProvider, Record<string, boolean>>>
  /** Live per-model streaming support; absent means use the provider/API default. */
  providerModelStreamingCapabilities: Partial<Record<AgentProvider, Record<string, boolean>>>
  /**
   * Explicit user-supplied context window (tokens) per provider/model, for
   * custom OpenAI-compatible endpoints whose catalog reports no context
   * length. Absent = catalog/unknown; never inferred by the engine.
   */
  providerModelContextWindows?: Partial<Record<AgentProvider, Record<string, number>>>
  autoRouting: AgentAutoRoutingConfig
}

/** Partial updates merge into persisted settings; null clears provider-model or endpoint overrides. */
export type AgentRuntimeConfigPatch = Partial<Omit<AgentRuntimeConfig, 'providerBaseUrls' | 'defaultModels' | 'providerModelProtocols' | 'providerToolCapabilities' | 'providerModelAuthRequirements' | 'providerModelStreamingCapabilities' | 'providerModelContextWindows'>> & {
  defaultModels?: Partial<Record<AgentProvider, string | null>> | null
  providerBaseUrls?: Partial<Record<AgentProvider, string | null>> | null
  providerModelProtocols?: Partial<Record<AgentProvider, Record<string, AgentProviderProtocol | null> | null>> | null
  providerToolCapabilities?: Partial<Record<AgentProvider, Record<string, boolean | null> | null>> | null
  providerModelAuthRequirements?: Partial<Record<AgentProvider, Record<string, boolean | null> | null>> | null
  providerModelStreamingCapabilities?: Partial<Record<AgentProvider, Record<string, boolean | null> | null>> | null
  providerModelContextWindows?: Partial<Record<AgentProvider, Record<string, number | null> | null>> | null
}

/**
 * Tool approval policy understood by the engine.
 *
 * These exact strings matter: the engine compares against `always_allow`, so a
 * looser spelling such as `'allow'` silently meant "keep asking". The union
 * makes a typo a compile error instead of a runtime surprise.
 */
export type ToolPermissionPolicy = 'always_allow' | 'always_ask' | 'always_ask_biometric'

export interface SendMessageParams {
  prompt: string
  sessionKey: string
  model?: string
  provider?: string
  systemPrompt: string
  maxTurns?: number
  /**
   * JSON-encoded list of allowed tool names. Omitted/null = unrestricted;
   * `[]` = no tools. The two cases are intentionally different.
   */
  allowedToolsJson?: string
  /**
   * JSON-encoded prior conversation messages for multi-turn skill sessions.
   *
   * NOTE: there is deliberately no `extraToolsJson` here. It used to be
   * declared but the native `SendMessageParams` (Rust and Kotlin alike) has no
   * such field, so anything passed was silently dropped. Register extra tools
   * with `startMcp` / `restartMcp` instead (the `setMcpTools` compatibility
   * alias exists only on the higher-level `NativeKit.agent` bridge).
   */
  priorMessagesJson?: string
  /**
   * JSON-encoded attachments for this prompt (multimodal input). See
   * {@link PromptAttachment}. Older engines ignore unknown fields, so check
   * `getEngineFeatures()` for `'attachments'` before relying on it.
   */
  attachmentsJson?: string
}

/**
 * One attachment sent with a prompt. Images go to the model as native image
 * input (PNG, JPEG, GIF or WebP, base64 without the `data:` prefix — a data
 * URL is accepted too). Text files are inlined as
 * `<attached_file name="…">…</attached_file>`.
 *
 * Limits (from `getEngineFeatures().limits`): 8 attachments, ~6 MB per image,
 * 256 KB per text file. Invalid attachments are rejected before any request.
 */
export type PromptAttachment =
  | { type: 'image'; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string; name?: string }
  | { type: 'text'; name?: string; text: string }

/** What this native engine build supports. */
export interface EngineFeatures {
  engineVersion: string
  /**
   * Feature flags: `attachments`, `imageInput`, `approvalWithArgs`,
   * `rewindSession`, `forkSession`, `uiTools`, `removeMcpTools`,
   * `countTokens`, `tokenBudget`, `toolRules`, `purgeAttachment`, `subagents`,
   * `subagentChatAllow`, `subagentTeam`, `subagentAdvanced`, `subagentData`,
   * `subagentGraph`, `subagentQueue`, `subagentReuse`, `subagentSwarm`,
   * `subagentWorkflows`, `crossSession`, `contextTree`, `contextPolicy`,
   * `turnMemory`. (The flags the UI checks; older engines omit the newer ones.)
   */
  features: string[]
  limits?: {
    maxAttachments?: number
    maxImageBase64Chars?: number
    maxTextAttachmentChars?: number
    /** Tool-name prefix for WebView-registered (frontend) tools. */
    uiToolPrefix?: string
    /** Frontend tools wait at least this long for the UI to answer. */
    uiToolMinTimeoutMs?: number
  }
}

/** Result of `countTokens`. */
export interface TokenCountResult {
  tokens: number
  texts: number[]
  system: number
  messages: number
  tools: number
  /** `exact` (model's own BPE), `calibrated`, `estimate`, or `provider` (count endpoint). */
  method: 'exact' | 'calibrated' | 'estimate' | 'provider'
  tokenizer: { encoding: string; exact: boolean; factor: number; calibrated: boolean; method: string }
  offlineTokens?: number
  onlineError?: string
}

/** Per-tool argument rules: `deny` blocks, `allow` skips the approval prompt. */
export interface ToolRulesResult {
  rules: Record<string, { allow: string[]; deny: string[] }>
  /** Which argument each tool's rules match: `command`, `path` or `url`. */
  subjects: Record<string, 'command' | 'path' | 'url'>
}

/** Result of `rewindSession`. */
export interface RewindSessionResult {
  sessionKey: string
  keptMessages: number
  removedMessages: number
  keptUserTurns: number
}

/** Result of `forkSession`. */
export interface ForkSessionResult {
  sessionKey: string
  sourceSessionKey: string
  keptMessages: number
  keptUserTurns: number
}

// ── Auth ─────────────────────────────────────────────────────────────────────

// There is deliberately no result type carrying a raw key/token to JS:
// getAuthStatus (masked) and the status-only refresh/exchange below are the
// whole auth surface. The engine reads keys internally.

export interface AuthStatusResult {
  hasKey: boolean
  masked: string
  provider: string
}

// ── Sessions ─────────────────────────────────────────────────────────────────

export interface SessionInfo {
  sessionKey: string
  agentId: string
  updatedAt: number
  provider?: AgentProvider | string
  model?: string
  totalTokens?: number
}

export interface SessionHistoryResult {
  sessionKey: string
  /** JSON-encoded messages array */
  messagesJson: string
}

// ── Scheduler / heartbeat / cron ─────────────────────────────────────────────

/** Supported active-hours timezone: device-local (omitted) or a fixed UTC offset, e.g. +06:00. */
export interface ActiveHours {
  start: string
  end: string
  tz?: string
}

export type CronSchedule =
  | { kind: 'at'; atMs: number; everyMs?: never; anchorMs?: never }
  | { kind: 'every'; everyMs: number; anchorMs?: number | null; atMs?: never }

export interface SchedulerConfig {
  enabled: boolean
  schedulingMode: string
  runOnCharging: boolean
  globalActiveHours?: ActiveHours | null
  /** Legacy JSON-string input alias; prefer the object form. */
  globalActiveHoursJson?: string
}

export interface HeartbeatConfig {
  enabled: boolean
  everyMs: number
  prompt?: string
  skillId?: string
  activeHours?: ActiveHours | null
  /** Legacy JSON-string input alias; prefer the object form. */
  activeHoursJson?: string
  nextRunAt?: number
  lastHash?: string
  lastSentAt?: number
}

export interface CronJobInputBase {
  name: string
  enabled?: boolean
  sessionTarget?: 'isolated' | 'shared' | 'main'
  wakeMode?: string
  skillId?: string
  prompt: string
  deliveryMode?: 'notification' | 'webhook' | 'silent' | 'none'
  deliveryWebhookUrl?: string
  deliveryNotificationTitle?: string
}

/** Canonical object form plus a deprecated JSON-string compatibility form. */
export type CronJobInput = CronJobInputBase & (
  | { schedule: CronSchedule; activeHours?: ActiveHours | null; scheduleJson?: string; activeHoursJson?: string }
  | { scheduleJson: string; activeHoursJson?: string }
)

export interface CronJobRecord {
  id: string
  name: string
  enabled: boolean
  sessionTarget: string
  wakeMode: string
  schedule: CronSchedule
  /** Encoded compatibility alias returned by the engine. */
  scheduleJson: string
  /** Present when the job invokes a stored skill instead of a prompt. */
  skillId?: string | null
  prompt: string
  deliveryMode: string
  deliveryWebhookUrl?: string
  deliveryNotificationTitle?: string
  activeHours?: ActiveHours | null
  activeHoursJson?: string
  lastRunAt?: number
  nextRunAt?: number
  lastRunStatus?: string
  lastError?: string
  lastDurationMs?: number
  consecutiveErrors: number
  createdAt: number
  updatedAt: number
}

export interface CronRunRecord {
  id: number
  jobId: string
  startedAt: number
  endedAt?: number
  status: string
  durationMs?: number
  error?: string
  responseText?: string
  wakeSource?: string
}

export interface CronSkillInput {
  name: string
  /** Explicit tool allow-list; [] intentionally means no tools. */
  allowedTools?: string[]
  systemPrompt?: string
  model?: string
  maxTurns?: number
  timeoutMs?: number
}

export interface ScheduleBackgroundWakesOptions {
  /**
   * Interval to ask the OS for, in minutes. Android's WorkManager floors periodic
   * work at 15 minutes; iOS treats the value as a floor (`earliestBeginDate`),
   * not a promise. The answer states what was actually granted.
   */
  intervalMinutes?: number
}

/** `loadSurfacedMessages()` page options. */
export interface LoadSurfacedMessagesOptions {
  /** Newest-first page size (default 50, max 500). */
  limit?: number
  /** Mark the returned page as read (default false). */
  markRead?: boolean
}

/**
 * One record produced while the user was not looking: a cron run a wake
 * finished, or a notification the engine posted during it.
 */
export interface SurfacedMessage {
  id: string
  /** ISO-8601 timestamp. */
  at: string
  /** `background` | `notification`. */
  source: string
  read: boolean
  title?: string
  body?: string
  text?: string
  /** Cron job / run the record came from (engine `cron_runs` row). */
  jobId?: string
  taskId?: string
  runId?: number
  status?: string
  delivered?: boolean
}

export interface SurfacedMessagesResult {
  /** JSON array of {@link SurfacedMessage}. */
  messagesJson: string
  count: number
  unread: number
  limit?: number
  markRead?: boolean
  lastWakeAt?: string | null
  lastWakeSource?: string | null
  lastWakeSummary?: string | null
  engineGeneration?: string
  platform?: string
}

/** Result of a foreground catch-up wake (`handleWake`). */
export interface HandleWakeResult {
  /** Cron jobs that ran to completion. */
  ran: number
  /** Cron jobs that ended in an error. */
  failed: number
  /** Surfaced records this wake appended. */
  surfaced: number
  summary: string
}

/** What `scheduleBackgroundWakes()` / `cancelBackgroundWakes()` report. */
export interface BackgroundWakeResult {
  jobScheduled: boolean
  /** Interval the OS actually granted (may differ from the request). */
  intervalMinutes: number
  /** Interval the caller asked for, before platform floors. */
  requestedIntervalMinutes?: number
  requiresCharging?: boolean
  minIntervalMinutes?: number
  /** Epoch millis; only present when the scheduler knows it (Android ENQUEUED). */
  nextRunApproxMs?: number | null
  jobCancelled?: boolean
  engineGeneration?: string
  platform?: string
  /** `WorkManager PeriodicWorkRequest` (Android) or `BGTaskScheduler BGProcessingTask` (iOS). */
  mechanism?: string
  workName?: string
  workState?: string | null
  runAttemptCount?: number
  taskIdentifier?: string
  /** iOS: the system, not the app, picks the moment. */
  opportunistic?: boolean
  schedulerEnabled?: boolean
  heartbeatIntervalMinutes?: number
  reason?: string
}

/** Live scheduler state plus the last wake's outcome. */
export interface BackgroundWakeStatus extends BackgroundWakeResult {
  lastWakeAt?: string | null
  lastWakeSource?: string | null
  lastWakeSummary?: string | null
  lastWakeRan?: number
  lastWakeOk?: boolean
  unreadSurfaced?: number
  engineInitialized?: boolean
  /** Cron jobs still waiting to run. */
  pendingTasks?: number | null
  enabledCronJobs?: number | null
  dueCronJobs?: number | null
  /** iOS: the identifier is whitelisted in Info.plist. */
  permitted?: boolean
}

export interface CronSkillRecord {
  id: string
  name: string
  /** Raw JSON string returned by the pinned engine's DB record. */
  allowedTools?: string | null
  systemPrompt?: string
  model?: string
  maxTurns?: number
  timeoutMs?: number
  createdAt: number
  updatedAt: number
}

// ── Models ───────────────────────────────────────────────────────────────────

export interface ModelInfo {
  id: string
  name: string
  description: string
  isDefault: boolean
  /** Tri-state capability evidence; absent = catalog does not say. */
  toolCalling?: boolean
  toolCallingSource?: string
  authRequired?: boolean
  streamingSupported?: boolean
  isFree?: boolean
  contextLength?: number
  maxOutputTokens?: number
  /** Server-reported USD per 1M tokens; absent = price unknown, never guessed. */
  inputPricePerMillionUsd?: number
  outputPricePerMillionUsd?: number
  /** `server` | `catalog` | `fallback` price provenance. */
  priceSource?: string
  vision?: boolean
  reasoning?: boolean
  /** `server` (live /models) | `catalog` | `fallback` (predefined list). */
  metadataSource?: string
}

// ── Auto-routing groups ──────────────────────────────────────────────────────
//
// Engine-owned, persisted next to the runtime config. The UI talks to it
// through the existing JSON bridge channel, exactly like account actions:
//   exchangeOAuthCode({ tokenUrl: 'https://routing.local/action',
//     bodyJson: JSON.stringify({ __routing_action: { action, ... } }),
//     contentType: 'application/json' })
// Actions: list-groups | create-group {group} | update-group {group} |
// delete-group {id} | reset-group {id} |
// list-models {provider?, forceRefresh?} |
// preview-route {groupId | target, toolsRequired?, forceRefresh?} |
// select-route (preview + advances round-robin, returns `selected`).
// Sending uses provider `group:<id>` or `pin:<provider>@<accountId>/<model>`.

export type AgentRoutingAlgorithm =
  | 'cheapest' | 'fastest' | 'round-robin' | 'least-used' | 'fill-first' | 'priority'

export interface AgentCapabilityRequirements {
  tools?: boolean
  vision?: boolean
  reasoning?: boolean
  /** Minimum catalog-reported context; unknown context never satisfies it. */
  minContextTokens?: number
}

export interface AgentRouteTarget {
  provider: AgentProvider
  /** Specific stored account id; absent = every enabled account. */
  accountId?: string
  /** Specific model id; absent = the provider's dynamic catalog. */
  model?: string
  /** Lower wins under priority/fill-first; member order breaks ties. */
  priority?: number
}

export interface AgentRoutingGroup {
  id: string
  name: string
  builtin: boolean
  algorithm: AgentRoutingAlgorithm
  /** Empty = dynamic pool of every connected/anonymous provider. */
  members: AgentRouteTarget[]
  requirements: AgentCapabilityRequirements
  enabled: boolean
}

export interface AgentRouteCandidate {
  provider: string
  accountId: string | null
  accountLabel: string | null
  model: string
  name: string
  contextLength: number | null
  maxOutputTokens: number | null
  inputPricePerMillionUsd: number | null
  outputPricePerMillionUsd: number | null
  priceSource: string | null
  metadataSource: string
  toolCalling: boolean | null
  vision: boolean | null
  reasoning: boolean | null
  isFree: boolean | null
  authRequired: boolean | null
  coolingDown: boolean
  cooldownUntil: number
  attempts: number
  successRate: number | null
  avgLatencyMs: number | null
  /** Ready-to-send `pin:...` provider string for this exact route. */
  pin: string
}

// ── Token usage ──────────────────────────────────────────────────────────────

export interface TokenUsage {
  inputTokens: number
  outputTokens: number
  totalTokens: number
  /** Prompt tokens served from / written to the provider cache, when reported. */
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

// ── Events ───────────────────────────────────────────────────────────────────

/**
 * Every event type the Rust engine emits, verified against the emit sites in
 * the crate. `heartbeat.skipped` and `scheduler.status` were listed here but
 * are never emitted; the cron/wake/heartbeat events below were emitted but
 * missing from the union.
 */
export type NativeAgentEventType =
  // ── Provider routing ──
  | 'provider.route'
  | 'provider.selected'
  | 'provider.fallback'
  | 'provider.account_fallback'
  | 'provider.routing_group'
  | 'provider.route_pinned'
  | 'provider.request'
  | 'provider.bridge.delta'
  // ── Streaming / turn lifecycle ──
  | 'text_delta'
  | 'thinking'
  /** A UI tool call (ui__*) has started; its JSON arguments stream next. */
  | 'tool_call_start'
  /** A piece of a UI tool call's JSON arguments, in order ({ toolCallId, toolName, delta }). */
  | 'tool_call_delta'
  | 'tool_use'
  | 'tool_result'
  /** A file read (read_file, device__folder_read) was cut to its token share
   *  ({ tool, toolCallId, limitTokens, chunkTokens, returnedTokens, start, nextOffset, total, unit }). */
  | 'tool_result.read_budget'
  | 'tools_parallel'
  | 'tool_queued'
  | 'tool_dequeued'
  | 'mcp_tool_call'
  | 'user_message'
  | 'approval_request'
  /** An approved tool call ran with user-edited arguments (`respondToApprovalWithArgs`). */
  | 'tool_args_edited'
  | 'retry'
  | 'web_search_start'
  | 'web_search_complete'
  | 'max_turns_reached'
  | 'context.compacted'
  | 'context.trimmed'
  | 'context.assembly'
  | 'context.checklist'
  | 'context.overflow'
  | 'context.policy'
  | 'context.request'
  | 'context.tree'
  | 'context.usage'
  // ── Steer / sub-agents ──
  | 'steer.accepted'
  | 'steer.answer'
  | 'steer.applied'
  | 'steer.routed'
  | 'steer.unapplied'
  | 'subagent.broadcast'
  | 'subagent.cancelled'
  | 'subagent.compaction'
  | 'subagent.error'
  | 'subagent.finished'
  | 'subagent.message'
  | 'subagent.paused'
  | 'subagent.progress'
  | 'subagent.queued'
  | 'subagent.reparented'
  | 'subagent.resumed'
  | 'subagent.started'
  | 'subagent.step'
  | 'subagent.update'
  | 'transcript.repaired'
  | 'agent.background_timeout'
  | 'agent.completed'
  | 'agent.error'
  // ── Wake / scheduler ──
  | 'wake.no_jobs'
  | 'wake.jobs_found'
  | 'wake.skipped'
  /**
   * The wake ran out of its total time budget and stopped between jobs.
   * `deferred` jobs were left untouched and stay due, so the next wake picks
   * them up. Emitted instead of letting the OS kill the background task.
   */
  | 'wake.budget_exhausted'
  // ── Cron ──
  | 'cron.job.started'
  | 'cron.job.completed'
  | 'cron.job.error'
  | 'cron.job.skipped'
  | 'cron.notification'
  | 'cron.deduped'
  | 'cron.delivery_skipped'
  // ── Heartbeat ──
  | 'heartbeat.started'
  | 'heartbeat.completed'
  | 'heartbeat.error'

export interface NativeAgentEvent {
  /** A known event type, or a newer engine's type this build does not know yet. */
  eventType: NativeAgentEventType | (string & {})
  payloadJson: string
}

// ── Plugin interface ─────────────────────────────────────────────────────────

export interface NativeAgentPlugin {
  // ── Diagnostics ──

  checkAvailability(): Promise<AgentAvailabilityResult>
  /**
   * Feature flags of the loaded native engine. Missing on older native
   * builds (the call rejects with "not implemented"), so treat a rejection
   * as "no new features".
   */
  getEngineFeatures(): Promise<EngineFeatures>

  // ── Lifecycle ──

  initWorkspace(config: InitConfig): Promise<void>
  initialize(config: InitConfig): Promise<void>

  /** Runtime config is persisted beside the native init config, outside the workspace. */
  getRuntimeConfig(): Promise<{ configJson: string }>
  setRuntimeConfig(options: { configJson: string }): Promise<{ configJson: string }>

  // ── Agent ──

  sendMessage(params: SendMessageParams): Promise<{ runId: string }>
  followUp(options: { prompt: string }): Promise<void>
  /**
   * Follow up on the current session with attachments (images / text files).
   * The prompt may be empty when at least one attachment is given.
   * Requires engine feature `'attachments'`.
   */
  followUpWithAttachments(options: { prompt: string; attachmentsJson: string }): Promise<void>
  abort(): Promise<void>
  /**
   * Steer the running turn. `id` correlates the steer.* events; `mode`
   * 'update' means the user wants the task changed, not just nudged.
   */
  steer(options: { text: string; id?: string; mode?: 'steer' | 'update' }): Promise<void>

  // ── Approval gate ──

  /**
   * Answer a pending approval. `delivered` is false when no waiter
   * received it (already answered, cancelled, or a stale card).
   */
  respondToApproval(options: {
    toolCallId: string
    approved: boolean
    reason?: string
    /** Unique id from the approval_request event; resolves that exact card when toolCallIds repeat. */
    requestId?: string
  }): Promise<{ delivered: boolean }>
  /**
   * Answer a pending approval with arguments the user edited. When approved
   * and `modifiedArgsJson` is a JSON object, the tool runs with those
   * arguments and the stored tool call is rewritten to match (a
   * `tool_args_edited` event is emitted). `delivered` is false when the
   * approval was no longer pending. Requires engine feature `'approvalWithArgs'`.
   */
  respondToApprovalWithArgs(options: {
    toolCallId: string
    approved: boolean
    reason?: string
    modifiedArgsJson?: string
    /** Unique id from the approval_request event; resolves that exact card when toolCallIds repeat. */
    requestId?: string
  }): Promise<{ delivered: boolean }>
  /**
   * Answer a pending `mcp_tool_call`.
   *
   * `resultJson` SHOULD be an MCP `CallToolResult`, which you can forward from
   * your server verbatim:
   *
   * ```json
   * { "content": [{ "type": "text", "text": "16C" }], "isError": false }
   * ```
   *
   * The engine flattens `content` into the text the model reads (image, audio
   * and resource blocks are described rather than inlined as base64) and keeps
   * `structuredContent` — including on the error path, where servers put error
   * codes and retry hints.
   *
   * The `isError` INSIDE the result is honoured and OR-ed with the `isError`
   * argument, so forwarding a failed `CallToolResult` verbatim correctly tells
   * the model the call failed. Per the MCP spec that is the whole point of the
   * field: the model has to see the failure to be able to self-correct.
   *
   * Anything that is not shaped like a `CallToolResult` — plain text, or your
   * own JSON — is passed through to the model unchanged.
   */
  respondToMcpTool(options: { toolCallId: string; resultJson: string; isError?: boolean }): Promise<void>
  /** Reply to one WebLLM browser-runtime event. `responseJson` is an OpenAI-shaped final response or a typed stream delta. */
  respondToProviderRequest(options: { requestId: string; responseJson: string; isFinal?: boolean; isError?: boolean }): Promise<void>

  // ── Auth ──

  setAuthKey(options: { key: string; provider: string; authType: string }): Promise<void>
  deleteAuth(options: { provider: string }): Promise<void>
  /** Refresh the stored OAuth token in the engine; returns status only, never the token. */
  refreshToken(options: { provider: string }): Promise<{ hasKey: boolean; isOAuth: boolean }>
  getAuthStatus(options: { provider: string }): Promise<AuthStatusResult>
  /** Exchange an OAuth code at an https token URL; tokens are stored in the engine, only status returns. */
  exchangeOAuthCode(options: { tokenUrl: string; bodyJson: string; contentType?: string }): Promise<{ success: boolean; status?: number }>

  // ── Sessions ──

  listSessions(options: { agentId: string }): Promise<{ sessionsJson: string }>
  loadSession(options: { sessionKey: string; agentId: string }): Promise<SessionHistoryResult>
  resumeSession(options: { sessionKey: string; agentId: string; messagesJson?: string; provider?: string; model?: string }): Promise<void>
  clearSession(): Promise<void>
  /**
   * Edit / regenerate: truncate a stored session so it keeps only its first
   * `keepUserTurns` prompts, then send the edited (or same) prompt with
   * `followUp`. Pass `expectedPrompt` (the text being replaced) so the cut
   * stays correct after compaction; nothing changes if it is not found.
   * Refused while a turn runs. Requires engine feature `'rewindSession'`.
   */
  rewindSession(options: { sessionKey: string; keepUserTurns: number; expectedPrompt?: string }): Promise<RewindSessionResult>
  /**
   * Branch: copy a stored session to a new key (optionally cut after
   * `keepUserTurns` prompts). The source is untouched; call `resumeSession`
   * with the returned key to continue in the branch.
   * Requires engine feature `'forkSession'`.
   */
  forkSession(options: {
    sourceSessionKey: string
    newSessionKey?: string
    keepUserTurns?: number
    expectedPrompt?: string
  }): Promise<ForkSessionResult>

  // ── Tokens, tool rules, attachment purge ──

  /**
   * Count tokens for a provider/model. `inputJson` is
   * `{texts?: string[], system?: string, messages?: Message[], tools?: ToolDefinition[]}`.
   * OpenAI-family models are exact (tiktoken BPE). With `online`, Anthropic
   * and Gemini use their free count-tokens endpoints with the stored key.
   * Requires engine feature `'countTokens'`.
   */
  countTokens(options: { provider: string; model: string; inputJson: string; online?: boolean }): Promise<TokenCountResult>
  /** Per-tool allow/deny argument patterns. Requires engine feature `'toolRules'`. */
  listToolRules(): Promise<ToolRulesResult>
  /** Replace one tool's patterns; empty lists remove them. Requires `'toolRules'`. */
  setToolRules(options: { toolName: string; ruleJson: string }): Promise<ToolRulesResult>
  /**
   * Replace every stored copy of a deleted file in chat sessions with a
   * "deleted by the user" marker. `specJson` is
   * `{name?: string, imageSha256?: string, sessionKeys?: string[]}`.
   * Requires engine feature `'purgeAttachment'`.
   */
  purgeAttachment(options: { specJson: string }): Promise<{ sessions: string[]; messages: number }>

  /**
   * Sub-agents: one entry point. `requestJson` is
   * `{action: 'list'|'get'|'spawn'|'stop'|'message'|'continue'|'retry'|'regenerate'|'edit'|'fork'|'rerun'|'priority'|'queue'|'delete'|'deleteData'|'log'|'find'|'memory'|'settings', ...}`.
   * Resolves with the engine's JSON object for that action. Progress arrives on
   * `nativeAgentEvent` as `subagent.queued|started|step|tool_call|tool_result|approval_needed|usage|finished|error|cancelled`.
   * Queue/regenerate/edit/fork require engine feature `'subagentQueue'`;
   * chats/titles/ask/asks/cancelAsk require `'crossSession'` (events `session.asked|step|answered`).
   * `deleteData` (`{id|ids|scope:'selected'|'finished'|'all', parts:['chat'|'memory'|'files'|'logs'|'all'], dryRun?}`)
   * and `log` require `'subagentData'` (event `subagent.deleted` when a running one was deleted after it stopped).
   * `find` (`{key}`), `continue` and `spawn` with `reuse` (id, name or true) require `'subagentReuse'`.
   * Requires engine feature `'subagents'`.
   */
  subagents(options: { requestJson: string }): Promise<Record<string, any>>

  // ── Cron / heartbeat ──

  addCronJob(options: { inputJson: string }): Promise<{ recordJson: string }>
  updateCronJob(options: { id: string; patchJson: string }): Promise<void>
  removeCronJob(options: { id: string }): Promise<void>
  listCronJobs(): Promise<{ jobsJson: string }>
  runCronJob(options: { jobId: string }): Promise<void>
  listCronRuns(options: { jobId?: string; limit?: number }): Promise<{ runsJson: string }>
  /** Foreground catch-up: runs every due cron job and surfaces the results. */
  handleWake(options: { source: string }): Promise<HandleWakeResult>

  getSchedulerConfig(): Promise<{ schedulerJson: string; heartbeatJson: string }>
  setSchedulerConfig(options: { configJson: string }): Promise<void>
  setHeartbeatConfig(options: { configJson: string }): Promise<void>

  // ── Background wakes (OS scheduling owned by the plugin) ──────────────────
  //
  // The engine runs wakes but cannot ask Android/iOS for background runtime; the
  // plugin does that (WorkManager periodic work / BGProcessingTask) and reports
  // what the OS actually granted. See docs/API-REFERENCE.bn.md.
  scheduleBackgroundWakes(options?: ScheduleBackgroundWakesOptions): Promise<BackgroundWakeResult>
  cancelBackgroundWakes(): Promise<BackgroundWakeResult>
  getWakeStatus(): Promise<BackgroundWakeStatus>

  /** What the agent produced while the user was not looking. */
  loadSurfacedMessages(options?: LoadSurfacedMessagesOptions): Promise<SurfacedMessagesResult>
  clearSurfacedMessages(): Promise<{ cleared: number; unread?: number; engineGeneration?: string; platform?: string }>

  respondToCronApproval(options: { requestId: string; approved: boolean }): Promise<void>

  // ── Skills ──

  addSkill(options: { inputJson: string }): Promise<{ recordJson: string }>
  updateSkill(options: { id: string; patchJson: string }): Promise<void>
  removeSkill(options: { id: string }): Promise<void>
  listSkills(): Promise<{ skillsJson: string }>

  startSkill(options: { skillId: string; configJson: string; provider?: string }): Promise<{ sessionKey: string }>
  endSkill(options: { skillId: string }): Promise<void>

  // ── Tool Permissions ──

  seedToolPermissions(options: { defaultsJson: string }): Promise<{ seeded: number }>
  setToolPermission(options: {
    toolName: string
    permission: ToolPermissionPolicy
    enabled: boolean
  }): Promise<void>
  listToolPermissions(): Promise<{ permissionsJson: string }>
  resetToolPermissions(): Promise<void>

  // ── MCP ──
  //
  // IMPORTANT — what this plugin does and does not do.
  //
  // It is NOT an MCP client. There is no JSON-RPC layer, no stdio or
  // Streamable-HTTP transport, and nothing that speaks `tools/list` or
  // `tools/call` to an MCP server. The engine only keeps a CATALOGUE of tool
  // definitions and dispatches calls back to your WebView code.
  //
  // You own the MCP client. The wiring is:
  //
  //   1. Your JS connects to the MCP server and calls `tools/list`.
  //   2. Pass those tools to `startMcp` (additive) or `restartMcp` (replace the
  //      catalogue) so the model can see them. `setMcpTools` is a compatibility
  //      alias on `NativeKit.agent`, not a method on this low-level plugin API.
  //      The JSON is an array of
  //      `{ name, description?, inputSchema?, approvalPolicy? }`.
  //   3. When the model calls one, the plugin emits a `mcp_tool_call` event
  //      with `{ toolCallId, toolName, args }` and BLOCKS the turn.
  //   4. Your code forwards it to the server as `tools/call` and returns the
  //      reply with `respondToMcpTool`.
  //
  // The turn is blocked for at most 30 seconds; after that the model is told
  // the tool timed out. A tool name that is in neither the built-in set nor
  // this catalogue fails immediately rather than waiting out that timeout.

  startMcp(options: { toolsJson: string }): Promise<{ toolCount: number }>
  restartMcp(options: { toolsJson: string }): Promise<{ toolCount: number }>
  /**
   * Remove tools from the MCP / frontend-tool catalogue by name (JSON array),
   * leaving every other registered tool in place. Tools named with the
   * `ui__` prefix are frontend tools: they wait up to 10 minutes for the UI.
   * Requires engine feature `'removeMcpTools'`.
   */
  removeMcpTools(options: { namesJson: string }): Promise<{ toolCount: number }>

  // ── Models ──

  getModels(options: { provider: string }): Promise<{ modelsJson: string }>

  // ── Tools ──

  invokeTool(options: { toolName: string; argsJson: string }): Promise<{ resultJson: string }>

  // ── Events ──

  addListener(
    eventName: 'nativeAgentEvent',
    handler: (event: NativeAgentEvent) => void,
  ): Promise<{ remove: () => Promise<void> }>
}
