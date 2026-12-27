//! Native Agent FFI — Rust agent loop for Capacitor mobile apps.
//!
//! Provides the core agent loop, LLM drivers, tool execution, auth management,
//! workspace initialization, and SQLite persistence. Exposed to Kotlin/Swift
//! via UniFFI.

pub mod agent_hub;
pub mod agent_loop;
pub mod attachment_purge;
pub mod auth;
pub mod config_store;
pub mod context_limits;
pub mod context_policy;
pub mod context_tree;
pub mod deepseek_web;
pub mod db;
pub mod doc_index;
pub mod error_taxonomy;
pub mod event_bus;
pub mod json_store;
pub mod llm_driver;
pub mod oauth_chat;
pub mod oauth_providers;
pub mod protocol_drivers;
pub mod provider_catalog;
pub mod read_budget;
pub mod routing;
pub mod runtime_config;
pub mod subagents;
pub mod tokens;
pub mod tool_rules;
pub mod tool_runner;
pub mod tool_scheduler;
pub mod steer;
pub mod turn_memory;
pub mod types;
pub mod web_cookie_exec;
pub mod web_cookie_providers;
pub mod workspace;

use std::collections::HashMap;
use std::sync::Arc;
use tokio::sync::{mpsc, Mutex};

/// Top-level error type exposed via UniFFI.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum NativeAgentError {
    #[error("Agent error: {msg}")]
    Agent { msg: String },
    #[error("Auth error: {msg}")]
    Auth { msg: String },
    #[error("Database error: {msg}")]
    Database { msg: String },
    #[error("LLM error: {msg}")]
    Llm { msg: String },
    #[error("Tool error: {msg}")]
    Tool { msg: String },
    #[error("IO error: {msg}")]
    Io { msg: String },
    #[error("Cancelled")]
    Cancelled,
}

impl From<std::io::Error> for NativeAgentError {
    fn from(e: std::io::Error) -> Self {
        NativeAgentError::Io { msg: e.to_string() }
    }
}

impl From<rusqlite::Error> for NativeAgentError {
    fn from(e: rusqlite::Error) -> Self {
        NativeAgentError::Database { msg: e.to_string() }
    }
}

impl From<serde_json::Error> for NativeAgentError {
    fn from(e: serde_json::Error) -> Self {
        NativeAgentError::Agent { msg: e.to_string() }
    }
}

/// Callback interface for events from the native agent.
#[uniffi::export(callback_interface)]
pub trait NativeEventCallback: Send + Sync {
    /// Called when the agent emits an event.
    /// `event_type`: text_delta, tool_use, tool_result, agent.completed, agent.error, etc.
    /// `payload_json`: JSON-encoded event data.
    fn on_event(&self, event_type: String, payload_json: String);
}

/// Callback interface for platform-native notification delivery.
#[uniffi::export(callback_interface)]
pub trait NativeNotifier: Send + Sync {
    fn send_notification(&self, title: String, body: String, data_json: String) -> String;
}

/// Callback interface for long-term memory operations.
/// Implemented by the platform host, which owns durable storage and returns
/// each result as a JSON string; Rust validates and bounds it before the model
/// sees the data. The built-in Android/iOS providers use local lexical storage,
/// not embeddings, while other hosts may supply a different backend.
#[uniffi::export(callback_interface)]
pub trait MemoryProvider: Send + Sync {
    fn store(&self, key: String, text: String, metadata_json: Option<String>) -> String;
    fn recall(&self, query: String, limit: u32) -> String;
    fn forget(&self, key: String) -> String;
    fn search(&self, query: String, max_results: u32) -> String;
    fn list(&self, prefix: Option<String>, limit: Option<u32>) -> String;
}

/// Standalone workspace initialization for cold-start paths.
#[uniffi::export]
pub fn init_workspace(config: types::InitConfig) -> Result<(), NativeAgentError> {
    workspace::init_default_files(&config)
}

#[uniffi::export]
pub fn create_handle_from_persisted_config(
    config_path: String,
) -> Result<Arc<NativeAgentHandle>, NativeAgentError> {
    let config = config_store::load_persisted_config(&config_path)?;
    NativeAgentHandle::from_config(config, false)
}

/// Normalise an `allowedTools` value into the JSON-array string the engine
/// expects.
///
/// Callers legitimately provide either a JSON array (`["read_file"]`) or an
/// already-encoded string (`"[\"read_file\"]"`). Only the string form used to
/// be recognised, so the array form silently disabled the whole restriction.
/// Returns `None` only when there is genuinely no restriction to apply.
fn normalize_allowed_tools(value: &serde_json::Value) -> Option<String> {
    match value {
        serde_json::Value::Array(items) => {
            if items.iter().any(|item| !item.is_string()) {
                return Some("[]".to_string());
            }
            let names: Vec<&str> = items.iter().filter_map(|item| item.as_str()).collect();
            serde_json::to_string(&names)
                .ok()
                .or_else(|| Some("[]".to_string()))
        }
        serde_json::Value::String(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return None;
            }
            // Validate already-encoded arrays; malformed strings fail closed.
            if trimmed.starts_with('[') {
                return Some(match serde_json::from_str::<Vec<String>>(trimmed) {
                    Ok(names) => serde_json::to_string(&names).unwrap_or_else(|_| "[]".into()),
                    Err(_) => "[]".into(),
                });
            }
            // Comma-separated shorthand ("read_file, grep_files").
            let names: Vec<&str> = trimmed
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .collect();
            Some(serde_json::to_string(&names).unwrap_or_else(|_| "[]".into()))
        }
        serde_json::Value::Null => None,
        // A supplied value of the wrong shape is an explicit malformed
        // restriction, not permission to expose every tool.
        _ => Some("[]".to_string()),
    }
}

/// A steer receiver that is deliberately never fed.
///
/// Background runs (cron wakes, skills) need *a* receiver to satisfy the
/// agent-loop context, but must not compete with the foreground turn for the
/// user's steer messages. The matching sender is dropped immediately, so
/// `try_recv` simply reports the channel as empty/closed and the loop proceeds
/// without injecting anything.
fn detached_steer_rx() -> Arc<Mutex<Option<mpsc::UnboundedReceiver<String>>>> {
    let (_tx, rx) = mpsc::unbounded_channel();
    Arc::new(Mutex::new(Some(rx)))
}

/// Normalise a JS-supplied MCP tool result into what the model should read.
///
/// The MCP spec's `CallToolResult` is
/// `{ content: ContentBlock[], isError?: bool, structuredContent?: object }`,
/// and the spec is explicit that a tool's own failures are reported *inside*
/// the result with `isError: true` — not as a protocol error — precisely so the
/// model can see the failure and self-correct.
///
/// Two problems this fixes:
///
///  * `respond_to_mcp_tool` takes `is_error` as a SEPARATE argument, so a
///    caller that forwards a real `CallToolResult` verbatim (the obvious thing
///    to do) had its `isError` silently ignored. A failed MCP tool was handed
///    to the model as a success, defeating the one guarantee the field exists
///    to provide.
///  * The whole JSON blob was passed through as the tool-result text, so the
///    model saw `{"content":[{"type":"text","text":"16C"}]}` instead of `16C` —
///    noisier, more tokens, and meaningless for image/resource blocks.
///
/// Anything that is not shaped like a `CallToolResult` is passed through
/// unchanged, so existing callers that already send plain text or their own
/// JSON keep working.
fn normalize_mcp_result(result_json: &str, is_error_arg: bool) -> (String, bool) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(result_json) else {
        // Not JSON at all — plain text is a perfectly good tool result.
        return (result_json.to_string(), is_error_arg);
    };

    let Some(content) = value.get("content").and_then(|c| c.as_array()) else {
        return (result_json.to_string(), is_error_arg);
    };

    // `isError` is OR-ed, never overridden: an explicit `true` from the caller
    // must not be downgraded by a result that omits the field.
    let is_error = is_error_arg
        || value
            .get("isError")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

    let mut parts: Vec<String> = Vec::new();
    for block in content {
        match block.get("type").and_then(|t| t.as_str()) {
            Some("text") => {
                if let Some(text) = block.get("text").and_then(|t| t.as_str()) {
                    parts.push(text.to_string());
                }
            }
            // The model cannot consume raw base64 here, but it must still learn
            // that the tool produced something and what kind.
            Some("image") => {
                let mime = block
                    .get("mimeType")
                    .and_then(|m| m.as_str())
                    .unwrap_or("image");
                parts.push(format!("[image content returned ({mime})]"));
            }
            Some("audio") => {
                let mime = block
                    .get("mimeType")
                    .and_then(|m| m.as_str())
                    .unwrap_or("audio");
                parts.push(format!("[audio content returned ({mime})]"));
            }
            Some("resource") | Some("resource_link") => {
                // An embedded resource carries its text inline when it is textual.
                let res = block.get("resource").unwrap_or(block);
                if let Some(text) = res.get("text").and_then(|t| t.as_str()) {
                    parts.push(text.to_string());
                } else {
                    let uri = res.get("uri").and_then(|u| u.as_str()).unwrap_or("unknown");
                    parts.push(format!("[resource: {uri}]"));
                }
            }
            // Unknown/future block types: keep the raw JSON rather than drop it.
            _ => parts.push(block.to_string()),
        }
    }

    // `structuredContent` is the machine-readable half and must survive even on
    // the error path — it is where servers put error codes and retry hints.
    if let Some(structured) = value.get("structuredContent") {
        if !structured.is_null() {
            parts.push(structured.to_string());
        }
    }

    if parts.is_empty() {
        // A CallToolResult with an empty content array is legal. Say so plainly
        // instead of handing the model "".
        let fallback = if is_error {
            "The MCP tool reported an error with no content.".to_string()
        } else {
            "The MCP tool returned no content.".to_string()
        };
        return (fallback, is_error);
    }

    (parts.join("\n"), is_error)
}

/// Clears the `turn_in_flight` flag on drop.
///
/// A plain "set it back to false at the end" would leak the flag whenever the
/// task returned early or panicked, permanently wedging the agent into
/// "a turn is already running". Drop runs on every exit path, including unwind.
struct TurnGuard(Arc<std::sync::atomic::AtomicBool>);

impl Drop for TurnGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Long-lived handle — one per app lifecycle.
#[derive(uniffi::Object)]
pub struct NativeAgentHandle {
    runtime: tokio::runtime::Runtime,
    config: types::InitConfig,
    event_callback: Arc<Mutex<Option<Arc<dyn NativeEventCallback>>>>,
    notifier: Arc<Mutex<Option<Arc<dyn NativeNotifier>>>>,
    memory_provider: Arc<Mutex<Option<Arc<dyn MemoryProvider>>>>,
    /// Abort token of the CURRENT main turn. Each accepted turn installs a
    /// fresh token (in `spawn_main_turn`, under this lock, together with the
    /// turn-in-flight CAS); `abort()` sets the installed one. A rejected
    /// send therefore cannot clear a running turn's Stop, and a stale Stop
    /// cannot kill the next turn (R-41). Cron wakes get their own token.
    abort_flag: Arc<std::sync::Mutex<Arc<Mutex<bool>>>>,
    current_session: Arc<Mutex<Option<types::SessionState>>>,
    /// Bumped whenever the user explicitly switches/clears the current
    /// session or rewinds any session (R-43). A main turn captures it
    /// with its session snapshot (before spawn): `spawn_main_turn`
    /// rejects the send if it moved on during prepare (stale snapshot),
    /// and on completion the turn only reinstalls `current_session` if
    /// nobody switched away mid-turn (or the current session is still
    /// its own).
    session_generation: Arc<std::sync::atomic::AtomicU64>,
    /// Pending tool approvals keyed by `tool_call_id` (see agent_loop).
    approval_senders: agent_loop::PendingMap<types::ApprovalResponse>,
    steer_tx: mpsc::UnboundedSender<String>,
    steer_rx: Arc<Mutex<Option<mpsc::UnboundedReceiver<String>>>>,
    /// The steer process, patches and snapshot of the main agent.
    steer_hub: Arc<steer::SteerHub>,
    mcp_tools: Arc<Mutex<Vec<types::ToolDefinition>>>,
    mcp_pending: agent_loop::PendingMap<types::McpToolResult>,
    webllm_pending: protocol_drivers::WebLlmPending,
    active_skills: Arc<Mutex<types::SkillSessions>>,
    /// Set while a foreground turn is in flight.
    ///
    /// `spawn_main_turn` snapshots `current_session` when it starts and
    /// overwrites it when it finishes. Two overlapping sendMessage() calls
    /// therefore both branch from the SAME history and the slower one wins,
    /// silently discarding the other turn's messages — and both write the same
    /// session row. A private guard (not part of the FFI surface) makes the
    /// second call fail loudly instead of corrupting the transcript.
    turn_in_flight: Arc<std::sync::atomic::AtomicBool>,
    /// Sub-agent runs, settings and per-name memory.
    subagents: Arc<subagents::SubagentManager>,
}

/// R-43: may a finishing main turn reinstall `current_session`? Only when
/// nobody switched sessions while it ran, or the current session is still
/// the turn's own (a same-session resume mid-turn loaded stale history;
/// the turn's result is newer).
fn may_install_current(
    generation_at_snapshot: u64,
    generation_now: u64,
    current_key: Option<&str>,
    next_key: &str,
) -> bool {
    generation_at_snapshot == generation_now || current_key == Some(next_key)
}

/// R-43: may a finishing skill run become the current session? Only when
/// there is none, or it already is this skill session — a skill must not
/// steal the chat the user is in.
fn skill_may_install_current(current_key: Option<&str>, next_key: &str) -> bool {
    current_key.is_none() || current_key == Some(next_key)
}

/// Most concurrent runs of one skill (double-tap protection with headroom).
const MAX_RUNS_PER_SKILL: usize = 4;

/// Register a skill run (R-43): rejects a second run on the same session
/// key (transcript overwrite) and runs beyond the per-skill cap.
fn register_skill_run(
    skills: &mut types::SkillSessions,
    skill_id: &str,
    run: types::SkillSession,
) -> Result<(), NativeAgentError> {
    if let Some(existing) = skills
        .values()
        .flatten()
        .find(|r| r.session_key == run.session_key)
    {
        return Err(NativeAgentError::Agent {
            msg: if existing.aborting {
                format!(
                    "a skill run on session '{}' is still stopping — wait for it to finish before restarting",
                    run.session_key
                )
            } else {
                format!(
                    "a skill run is already active on session '{}'",
                    run.session_key
                )
            },
        });
    }
    let runs = skills.entry(skill_id.to_string()).or_default();
    if runs.len() >= MAX_RUNS_PER_SKILL {
        return Err(NativeAgentError::Agent {
            msg: format!(
                "skill '{skill_id}' already has {MAX_RUNS_PER_SKILL} runs in flight — stop one first"
            ),
        });
    }
    runs.push(run);
    Ok(())
}

/// Mark every run of the skill aborting and hand out their abort flags.
/// The entries stay registered — only `finish_skill_run` removes one —
/// so a same-session restart cannot race the stopping run's final
/// transcript write.
fn abort_skill_runs(skills: &mut types::SkillSessions, skill_id: &str) -> Vec<Arc<Mutex<bool>>> {
    match skills.get_mut(skill_id) {
        Some(runs) => runs
            .iter_mut()
            .map(|run| {
                run.aborting = true;
                run.abort_flag.clone()
            })
            .collect(),
        None => Vec::new(),
    }
}

/// Remove only the run that finished; other runs of the skill stay live.
fn finish_skill_run(skills: &mut types::SkillSessions, skill_id: &str, run_id: &str) {
    if let Some(runs) = skills.get_mut(skill_id) {
        runs.retain(|r| r.run_id != run_id);
        if runs.is_empty() {
            skills.remove(skill_id);
        }
    }
}

/// Stored transcript for `session_key`; empty for a chat that has no turns yet.
/// Kept outside the exported impl block: UniFFI would otherwise try to export it.
fn stored_history(
    db_path: &str,
    session_key: &str,
) -> Result<Vec<types::Message>, NativeAgentError> {
    let conn = db::open_db(db_path)?;
    db::load_session_messages_raw(&conn, session_key)
}

#[uniffi::export]
impl NativeAgentHandle {
    /// Create a new native agent handle.
    #[uniffi::constructor]
    pub fn new(config: types::InitConfig) -> Result<Arc<Self>, NativeAgentError> {
        Self::from_config(config, true)
    }

    /// Set the event callback for receiving agent events.
    pub fn set_event_callback(
        &self,
        callback: Box<dyn NativeEventCallback>,
    ) -> Result<(), NativeAgentError> {
        let callback: Arc<dyn NativeEventCallback> = Arc::from(callback);
        // R-48: install first, so live events are not lost in the gap;
        // replay pending, then delete only what was delivered.
        self.runtime.block_on(async {
            let mut cb = self.event_callback.lock().await;
            *cb = Some(callback.clone());
        });
        let pending = {
            let conn = db::open_db(&self.config.db_path)?;
            db::peek_pending_events(&conn)?
        };
        let mut delivered = Vec::new();
        for event in pending {
            callback.on_event(event.event_type, event.payload_json);
            delivered.push(event.id);
        }
        if !delivered.is_empty() {
            let conn = db::open_db(&self.config.db_path)?;
            db::delete_pending_events(&conn, &delivered)?;
        }
        // A damaged state file was quarantined during startup (R-13): tell
        // the user instead of silently starting that part fresh.
        for notice in json_store::take_notices() {
            callback.on_event(
                "state.corrupt_quarantined".into(),
                serde_json::json!({ "message": notice }).to_string(),
            );
        }
        Ok(())
    }

    pub fn set_notifier(&self, notifier: Box<dyn NativeNotifier>) -> Result<(), NativeAgentError> {
        self.runtime.block_on(async {
            let mut current = self.notifier.lock().await;
            *current = Some(Arc::from(notifier));
        });
        Ok(())
    }

    pub fn set_memory_provider(
        &self,
        provider: Box<dyn MemoryProvider>,
    ) -> Result<(), NativeAgentError> {
        self.runtime.block_on(async {
            let mut current = self.memory_provider.lock().await;
            *current = Some(Arc::from(provider));
        });
        Ok(())
    }

    pub fn persist_config(&self) -> Result<(), NativeAgentError> {
        let path = config_store::default_config_path(&self.config.workspace_path);
        config_store::persist_config(&self.config, &path.display().to_string())?;
        Ok(())
    }

    // ── Agent ──────────────────────────────────────────────────────────────

    /// Send a message to the agent and start an agent loop turn.
    pub fn send_message(
        &self,
        params: types::SendMessageParams,
    ) -> Result<String, NativeAgentError> {
        // No abort reset here (R-41): validation may reject this send, and a
        // rejected send must not un-abort the running turn. The fresh abort
        // token is installed only when the turn is accepted.
        // An explicit transcript (skill follow-ups) is authoritative. Without one,
        // a session key that already has stored turns must CONTINUE that
        // transcript: the turn's snapshot is written back over the same key, so
        // starting from an empty history would silently delete the conversation
        // and the model would not see any earlier message.
        // Generation captured as the snapshot is taken, not at spawn: a
        // switch/clear/rewind during prepare makes `spawn_main_turn`
        // reject this send as stale instead of running old history.
        let generation_at_snapshot = self
            .session_generation
            .load(std::sync::atomic::Ordering::SeqCst);
        let prior_messages: Option<Vec<types::Message>> =
            match params.prior_messages_json.as_deref() {
                Some(json) => Some(serde_json::from_str(json)?),
                None => Some(stored_history(&self.config.db_path, &params.session_key)?),
            };
        // Validate attachments before anything is spawned or persisted.
        types::parse_attachments(params.attachments_json.as_deref())?;
        let params = self.prepare_params(params)?;
        let session_state =
            self.session_state_from_params(&params, prior_messages.clone().unwrap_or_default());
        self.spawn_main_turn(
            params,
            prior_messages,
            session_state,
            generation_at_snapshot,
        )
    }

    /// Follow up on the current conversation with attachments (images or
    /// text files). Same session rules as `follow_up`; the prompt may be empty
    /// when at least one attachment is given.
    pub fn follow_up_with_attachments(
        &self,
        prompt: String,
        attachments_json: Option<String>,
    ) -> Result<(), NativeAgentError> {
        let attachments = types::parse_attachments(attachments_json.as_deref())?;
        if attachments.is_empty() {
            return self.follow_up(prompt);
        }
        let Some((session, generation_at_snapshot)) = self.snapshot_current_session() else {
            return Err(NativeAgentError::Agent {
                msg: "No current session to follow up".to_string(),
            });
        };
        let mut params = session.to_params(prompt);
        params.attachments_json = attachments_json;
        let params = self.prepare_params(params)?;
        let session_state = self.session_state_from_params(&params, session.messages.clone());
        self.spawn_main_turn(
            params,
            Some(session.messages),
            session_state,
            generation_at_snapshot,
        )?;
        Ok(())
    }

    /// Follow up on the current conversation.
    pub fn follow_up(&self, prompt: String) -> Result<(), NativeAgentError> {
        // An empty follow-up would run a model turn with no new user message,
        // so the model simply repeats its previous answer. Reject it up front.
        if prompt.trim().is_empty() {
            return Err(NativeAgentError::Agent {
                msg: "follow-up prompt is empty".to_string(),
            });
        }

        let Some((session, generation_at_snapshot)) = self.snapshot_current_session() else {
            return Err(NativeAgentError::Agent {
                msg: "No current session to follow up".to_string(),
            });
        };

        let params = self.prepare_params(session.to_params(prompt))?;
        let session_state = self.session_state_from_params(&params, session.messages.clone());
        self.spawn_main_turn(
            params,
            Some(session.messages),
            session_state,
            generation_at_snapshot,
        )?;
        Ok(())
    }

    /// Abort the current agent turn.
    pub fn abort(&self) -> Result<(), NativeAgentError> {
        let flag = self.abort_flag.lock().unwrap().clone();
        self.runtime.block_on(async {
            *flag.lock().await = true;
        });
        // Stop also ends the sub-agents the chat started, including ones it
        // left running in the background. Sub-agents started from the app's
        // Agents screen keep running until stopped there.
        self.subagents.stop_where(|r| r.parent_session_key != "app");
        Ok(())
    }

    /// Steer the running agent with additional context.
    //
    // Applies to the FOREGROUND turn only. The text is queued and injected as a
    // user message at the top of the next iteration of the main agent loop.
    // It deliberately does not reach background work: cron jobs (`handle_wake`)
    // and skill runs used to share this very receiver, so whichever of them
    // happened to poll first would consume the user's steer text and the
    // foreground turn would never see it — a race decided by timing alone.
    // Background runs now get their own (never-fed) channel.
    //
    // `text` is either plain text or a steer envelope in its wire form
    // (`steer::SteerEnvelope::encode`: id, text, attachments, at, target, mode).
    // The steer is recorded in `steer_inbox`, acknowledged with
    // `steer.accepted`, handed to the steer interpreter, and delivered verbatim
    // at the running turn's next safe point (`steer.applied`). With no turn
    // running it is handed back at once as `steer.unapplied` (reason "idle"),
    // so it never slips into a later, unrelated turn.
    pub fn steer(&self, text: String) -> Result<(), NativeAgentError> {
        let mut env = steer::SteerEnvelope::decode(&text);
        if env.text.trim().is_empty() && env.attachments.is_empty() {
            return Ok(());
        }
        let callback = self.callback_clone();
        // Stamp the turn this steer is accepted for, atomically, before
        // anything else (residual B4): if this call is preempted after
        // the running check and the envelope is only drained in a later
        // turn/session, the hub recognises the stale stamp and hands it
        // back unapplied instead of delivering the old words there.
        let (session_key, turn_open) = self.steer_hub.stamp(&mut env);
        let running = self
            .turn_in_flight
            .load(std::sync::atomic::Ordering::SeqCst);
        if let Ok(conn) = db::open_db(&self.config.db_path) {
            let _ = steer::inbox_insert(&conn, &session_key, &env, "accepted");
        }
        event_bus::emit(
            callback.as_deref(),
            "steer.accepted",
            &serde_json::json!({
                "id": env.id,
                "at": env.at,
                "target": env.target,
                "mode": env.mode,
                "running": running,
                "sessionKey": session_key,
            }),
        );
        // A steer aimed at a sub-agent goes straight to it (subagents.message).
        if let Some(target) = env.target.as_deref() {
            let routed = self.subagents.route_steer(&session_key, target, &env.text);
            event_bus::emit(
                callback.as_deref(),
                "steer.routed",
                &serde_json::json!({
                    "ids": [env.id],
                    "target": target,
                    "ok": routed.is_ok(),
                    "error": routed.as_ref().err(),
                    "sessionKey": session_key,
                }),
            );
            if routed.is_ok() {
                if let Ok(conn) = db::open_db(&self.config.db_path) {
                    let _ = steer::inbox_set_status(&conn, &env.id, "applied");
                }
                event_bus::emit(
                    callback.as_deref(),
                    "steer.applied",
                    &serde_json::json!({"id": env.id, "point": "routed", "sessionKey": session_key}),
                );
                return Ok(());
            }
        }
        if !running || !turn_open {
            if let Ok(conn) = db::open_db(&self.config.db_path) {
                let _ = steer::inbox_set_status(&conn, &env.id, "unapplied");
            }
            event_bus::emit(
                callback.as_deref(),
                "steer.unapplied",
                &serde_json::json!({
                    "id": env.id,
                    "text": env.text,
                    "reason": "idle",
                    "sessionKey": session_key,
                }),
            );
            return Ok(());
        }
        self.steer_tx
            .send(env.encode())
            .map_err(|e| NativeAgentError::Agent { msg: e.to_string() })?;
        let _rt = self.runtime.enter();
        self.steer_hub.submit(env);
        Ok(())
    }

    // ── Approval gate ──────────────────────────────────────────────────────

    /// Respond to a tool approval request. Kept for older UIs that only
    /// know the tool_call_id: resolves the oldest waiter on that id.
    pub fn respond_to_approval(
        &self,
        tool_call_id: String,
        approved: bool,
        reason: Option<String>,
    ) -> Result<(), NativeAgentError> {
        let delivered =
            self.respond_to_approval_request(None, tool_call_id.clone(), approved, reason, None)?;
        if !delivered {
            tracing::warn!(
                tool_call_id = %tool_call_id,
                "respond_to_approval: no pending approval with this id (already answered, cancelled, or stale)"
            );
        }
        Ok(())
    }

    /// Approve (or deny) a pending tool call, optionally with arguments the
    /// user edited. `modified_args_json` must be a JSON object; the tool then
    /// runs with it, and the stored tool_use block is rewritten to match.
    /// Returns false when no approval with this id is pending.
    pub fn respond_to_approval_with_args(
        &self,
        tool_call_id: String,
        approved: bool,
        reason: Option<String>,
        modified_args_json: Option<String>,
    ) -> Result<bool, NativeAgentError> {
        self.respond_to_approval_request(None, tool_call_id, approved, reason, modified_args_json)
    }

    /// Respond to the exact approval card the user answered, named by the
    /// unique `request_id` from its `approval_request` event. With
    /// duplicate tool_call_ids in flight this resolves that card's waiter
    /// and no other; a stale request id resolves nobody. `None` keeps the
    /// old behaviour (oldest waiter on the tool_call_id) for older UIs.
    pub fn respond_to_approval_request(
        &self,
        request_id: Option<String>,
        tool_call_id: String,
        approved: bool,
        reason: Option<String>,
        modified_args_json: Option<String>,
    ) -> Result<bool, NativeAgentError> {
        let modified_args = match modified_args_json.as_deref().map(str::trim) {
            None | Some("") | Some("null") => None,
            Some(json) => {
                let value: serde_json::Value = serde_json::from_str(json)?;
                if !value.is_object() {
                    return Err(NativeAgentError::Agent {
                        msg: "modifiedArgs must be a JSON object".to_string(),
                    });
                }
                Some(value)
            }
        };
        Ok(self.runtime.block_on(async {
            let tx = match request_id.as_deref().map(str::trim).filter(|id| !id.is_empty()) {
                Some(request_id) => {
                    agent_loop::take_pending_by_request(
                        &self.approval_senders,
                        &tool_call_id,
                        request_id,
                    )
                    .await
                }
                None => agent_loop::take_pending(&self.approval_senders, &tool_call_id).await,
            };
            match tx {
                Some(tx) => tx
                    .send(types::ApprovalResponse {
                        tool_call_id,
                        approved,
                        reason,
                        modified_args: if approved { modified_args } else { None },
                    })
                    .is_ok(),
                None => false,
            }
        }))
    }

    /// Deliver one WebLLM browser-runtime stream event or final OpenAI-shaped
    /// completion. Prompt/model execution remains in the WebView because the
    /// WebGPU runtime cannot be called from native Rust.
    pub fn respond_to_provider_request(
        &self,
        request_id: String,
        response_json: String,
        is_final: bool,
        is_error: bool,
    ) -> Result<(), NativeAgentError> {
        if request_id.trim().is_empty() || request_id.len() > 128 {
            return Err(NativeAgentError::Agent {
                msg: "provider request id is invalid".into(),
            });
        }
        if response_json.len() > 2 * 1024 * 1024 {
            return Err(NativeAgentError::Agent {
                msg: "provider response exceeds the 2 MiB limit".into(),
            });
        }
        let sender = {
            let mut pending = self
                .webllm_pending
                .lock()
                .map_err(|_| NativeAgentError::Agent {
                    msg: "WebLLM bridge registry is unavailable".into(),
                })?;
            if is_final || is_error {
                pending.remove(&request_id)
            } else {
                pending.get(&request_id).cloned()
            }
        };
        let sender = sender.ok_or_else(|| NativeAgentError::Agent {
            msg: "No active provider request matches this id (already finished, cancelled, or timed out)".into(),
        })?;
        sender
            .send(protocol_drivers::WebLlmBridgeMessage {
                response_json,
                is_final,
                is_error,
            })
            .map_err(|_| NativeAgentError::Agent {
                msg: "The native provider request is no longer listening".into(),
            })
    }

    /// Respond to a pending MCP tool call.
    pub fn respond_to_mcp_tool(
        &self,
        tool_call_id: String,
        result_json: String,
        is_error: bool,
    ) -> Result<(), NativeAgentError> {
        self.runtime.block_on(async {
            if let Some(tx) = agent_loop::take_pending(&self.mcp_pending, &tool_call_id).await {
                // Honour the MCP `isError` carried inside the result and flatten
                // its content blocks into text the model can actually read.
                let (result_json, is_error) = normalize_mcp_result(&result_json, is_error);
                let _ = tx.send(types::McpToolResult {
                    result_json,
                    is_error,
                });
            }
        });
        Ok(())
    }

    /// Remove tools from the MCP/UI-tool catalogue by name. Returns how many
    /// tools remain. Unknown names are ignored. Used by the WebView to
    /// unregister frontend tools without wiping MCP server tools.
    pub fn remove_mcp_tools(&self, names_json: String) -> Result<u32, NativeAgentError> {
        let names: Vec<String> = serde_json::from_str(&names_json)?;
        Ok(self.runtime.block_on(async {
            let mut tools = self.mcp_tools.lock().await;
            tools.retain(|tool| !names.iter().any(|name| name == &tool.name));
            tools.len() as u32
        }))
    }

    // ── Auth ──────────────────────────────────────────────────────────────

    /// Auth presence for a provider, masked. The FFI signature is kept for
    /// ABI compatibility, but the raw key never crosses it: callers get the
    /// same masked form as `get_auth_status`. The engine reads the real key
    /// internally (`auth::get_auth_token`).
    pub fn get_auth_token(
        &self,
        provider: String,
    ) -> Result<types::AuthTokenResult, NativeAgentError> {
        let mut result = auth::get_auth_token(&self.config.auth_profiles_path, &provider)?;
        result.api_key = result.api_key.as_deref().map(auth::mask_key);
        Ok(result)
    }

    /// Set an auth key for a provider.
    pub fn set_auth_key(
        &self,
        key: String,
        provider: String,
        auth_type: String,
    ) -> Result<(), NativeAgentError> {
        auth::set_auth_key(&self.config.auth_profiles_path, &key, &provider, &auth_type)
    }

    /// Delete auth for a provider.
    pub fn delete_auth(&self, provider: String) -> Result<(), NativeAgentError> {
        auth::delete_auth(&self.config.auth_profiles_path, &provider)
    }

    /// Refresh an OAuth token. Status only: the refreshed token stays in
    /// the engine, masked in the result like `get_auth_token`.
    pub fn refresh_token(
        &self,
        provider: String,
    ) -> Result<types::AuthTokenResult, NativeAgentError> {
        let mut result = self.runtime.block_on(async {
            auth::refresh_oauth_token(&self.config.auth_profiles_path, &provider).await
        })?;
        result.api_key = result.api_key.as_deref().map(auth::mask_key);
        Ok(result)
    }

    /// Exchange an OAuth authorization code for tokens.
    pub fn exchange_oauth_code(
        &self,
        token_url: String,
        body_json: String,
        content_type: Option<String>,
    ) -> Result<String, NativeAgentError> {
        let auth_path = self.config.auth_profiles_path.clone();
        let workspace_path = self.config.workspace_path.clone();
        let db_path = self.config.db_path.clone();
        self.runtime.block_on(async move {
            // The connect UI tags the exact provider id (endpoint inference
            // merged Gemini/Antigravity, Kiro/Amazon Q, Grok/xAI and stored
            // Cline under anthropic). Strip the tag before sending.
            let mut body: serde_json::Value = serde_json::from_str(&body_json).unwrap_or(serde_json::json!({}));
            let tagged_provider = body.get("__provider").and_then(|v| v.as_str()).map(str::to_string);
            let persist_only = body.get("__persist").cloned();
            // Multiple-account management rides this existing JSON channel
            // (no FFI/ABI change): {__account_action:{action,provider,...}}
            if let Some(cmd) = body.get("__account_action").cloned() {
                let out = auth::account_action(&auth_path, &cmd)?;
                return Ok(out.to_string());
            }
            // Routing groups / dynamic catalog / route preview ride the same
            // JSON channel: {__routing_action:{action,...}} (see routing.rs).
            if let Some(cmd) = body.get("__routing_action").cloned() {
                let out = routing::routing_action(&workspace_path, &auth_path, &db_path, &cmd).await?;
                return Ok(out.to_string());
            }
            let add_account = body.get("__add_account").cloned();
            let account_label = body.get("__account_label").cloned();
            let account_id_tag = body.get("__account_id").cloned();
            let ghe_host = body.get("__ghe_host").and_then(|v| v.as_str()).map(str::to_string);
            if let Some(obj) = body.as_object_mut() {
                obj.remove("__provider"); obj.remove("__persist");
                obj.remove("__add_account"); obj.remove("__account_label"); obj.remove("__account_id"); obj.remove("__ghe_host");
            }
            let client_id = body.get("client_id").and_then(|v| v.as_str())
                .or_else(|| body.get("clientId").and_then(|v| v.as_str())).map(str::to_string);
            let client_secret = body.get("client_secret").and_then(|v| v.as_str())
                .or_else(|| body.get("clientSecret").and_then(|v| v.as_str())).map(str::to_string);
            if let Some(tokens) = persist_only {
                // Cursor poll returns tokens to JS; store them (incl. refresh)
                // in the engine instead of dropping the refresh token.
                let provider = tagged_provider.clone().unwrap_or_else(|| "cursor".into());
                let mut tokens = tokens;
                if let Some(v) = &add_account { tokens["__add_account"] = v.clone(); }
                if let Some(v) = &account_label { tokens["__account_label"] = v.clone(); }
                auth::persist_oauth_tokens(&auth_path, &provider, &tokens)?;
                return Ok(serde_json::json!({"success": true, "status": 200}).to_string());
            }
            let clean_body = body.to_string();
            let raw =
                auth::exchange_oauth_code(&token_url, &clean_body, content_type.as_deref()).await?;
            if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) {
                if parsed.get("success").and_then(|v| v.as_bool()).unwrap_or(false) {
                    if let Some(data) = parsed.get("data") {
                        let provider = tagged_provider.clone().or_else(|| {
                            if token_url.contains("anthropic") { Some("claude-code".into()) }
                            else if token_url.contains("openai") { Some("codex".into()) }
                            else if token_url.contains("googleapis") { Some("gemini-cli".into()) }
                            else if token_url.contains("github") { Some("github-copilot".into()) }
                            else if token_url.contains("x.ai") { Some("xai-oauth".into()) }
                            else if token_url.contains("amazonaws") { Some("amazon-q".into()) }
                            else if token_url.contains("kimi.com") { Some("kimi-coding".into()) }
                            else if token_url.contains("meta.com") { Some("muse-code".into()) }
                            else if token_url.contains("workos.com") { Some("cline".into()) }
                            else { None }
                        });
                        if let Some(provider) = provider {
                            let inner = data.get("data").filter(|d| d.is_object()).unwrap_or(data);
                            let mut to_store = auth::post_exchange_tokens_host(&provider, inner, ghe_host.as_deref()).await;
                            if let Some(obj) = to_store.as_object_mut() {
                                if let Some(cid) = &client_id { obj.insert("oauth_client_id".into(), serde_json::json!(cid)); }
                                if let Some(csec) = &client_secret { obj.insert("oauth_client_secret".into(), serde_json::json!(csec)); }
                                if let Some(v) = &add_account { obj.insert("__add_account".into(), v.clone()); }
                                if let Some(v) = &account_label { obj.insert("__account_label".into(), v.clone()); }
                                if let Some(v) = &account_id_tag { obj.insert("__account_id".into(), v.clone()); }
                                if let Some(host) = &ghe_host { obj.insert("__ghe_host".into(), serde_json::json!(host)); }
                            }
                            if let Err(e) = auth::persist_oauth_tokens(&auth_path, &provider, &to_store) {
                                tracing::warn!(error = %e, "could not persist exchanged OAuth tokens");
                            }
                        }
                    }
                }
            }
            Ok(auth::sanitize_exchange_result(&raw))
        })
    }

    /// Get auth status (masked key).
    pub fn get_auth_status(
        &self,
        provider: String,
    ) -> Result<types::AuthStatusResult, NativeAgentError> {
        auth::get_auth_status(&self.config.auth_profiles_path, &provider)
    }

    // ── Sessions ──────────────────────────────────────────────────────────

    /// List sessions for an agent.
    pub fn list_sessions(&self, agent_id: String) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::list_sessions(&conn, &agent_id)
    }

    /// Load session message history.
    pub fn load_session(&self, session_key: String) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::load_session_messages(&conn, &session_key)
    }

    /// Resume a session (load messages into agent context).
    pub fn resume_session(
        &self,
        session_key: String,
        agent_id: String,
        messages_json: Option<String>,
        provider: Option<String>,
        model: Option<String>,
    ) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        let messages: Vec<types::Message> = if let Some(json) = messages_json {
            serde_json::from_str(&json)?
        } else {
            db::load_session_messages_raw(&conn, &session_key)?
        };
        let (stored_provider, stored_model) = db::load_session_route(&conn, &session_key)?;
        let effective_provider = provider.clone().or(stored_provider);
        // An explicit provider (the UI passes the current selection on every
        // submit) means the model is exactly what was passed: None/empty
        // clears the stored model instead of resurrecting a stale one (the
        // old auto -> Kilo free route). The stored model is only restored
        // when no provider was given (simply opening a chat).
        let effective_model = if provider.is_some() {
            model.clone().filter(|m| !m.trim().is_empty())
        } else {
            stored_model
        };
        let system_prompt = workspace::load_system_prompt(
            &self.config.workspace_path,
            &self.merged_tools_for_prompt(),
        )?;

        // Restore the constraints the session actually ran under. These were
        // hardcoded to `max_turns: 25` / `allowed_tools_json: None`, so
        // resuming a tool-restricted session (e.g. one started by a skill
        // limited to three read-only tools) silently unlocked every tool —
        // a sandbox escape reachable from the UI's own "resume" button.
        let (stored_max_turns, stored_allowed_tools) = {
            let conn = db::open_db(&self.config.db_path)?;
            db::load_session_constraints(&conn, &session_key)?
        };

        // Switching chats mid-turn: the running turn must not reinstall
        // its session over the one the user just opened (R-43). Resuming
        // the SAME session does not bump — its completion is newer.
        // Bump and install under one lock hold, the same lock
        // snapshot_current_session captures under: a snapshot can never
        // pair the old session with the new generation.
        self.runtime.block_on(async {
            let mut current = self.current_session.lock().await;
            let switching = current
                .as_ref()
                .map(|c| c.session_key != session_key)
                .unwrap_or(true);
            if switching {
                self.session_generation
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }
            *current = Some(types::SessionState {
                session_key,
                agent_id,
                provider: effective_provider,
                model: effective_model,
                system_prompt,
                max_turns: stored_max_turns.or(Some(25)),
                allowed_tools_json: stored_allowed_tools,
                messages,
            });
        });
        Ok(())
    }

    // ── Edit / regenerate / branch ────────────────────────────────────────

    /// Truncate a stored session so it keeps only its first `keep_user_turns`
    /// user prompts (and everything the agent did in reply to them). The next
    /// prompt — an edited message or a regenerate — then continues from there.
    ///
    /// `expected_prompt`, when given, is the text of the prompt being replaced:
    /// the cut is placed at the user prompt with that text (closest to the
    /// requested ordinal), which stays correct after context compaction has
    /// folded early turns away. If it cannot be found, nothing is changed and
    /// an error is returned, so the UI can fall back instead of cutting blind.
    ///
    /// Refuses while a turn is running (abort first). If the session is the
    /// current one, the in-memory context is rewound too. Returns JSON
    /// `{ sessionKey, keptMessages, removedMessages, keptUserTurns }`.
    pub fn rewind_session(
        &self,
        session_key: String,
        keep_user_turns: u32,
        expected_prompt: Option<String>,
    ) -> Result<String, NativeAgentError> {
        // Hold the turn slot for the whole rewind (R-43): the old
        // check-then-act let a send start after the check and save its
        // pre-rewind snapshot over the cut transcript.
        if self
            .turn_in_flight
            .compare_exchange(
                false,
                true,
                std::sync::atomic::Ordering::SeqCst,
                std::sync::atomic::Ordering::SeqCst,
            )
            .is_err()
        {
            return Err(NativeAgentError::Agent {
                msg: "Cannot rewind while a turn is running — call abort() first.".to_string(),
            });
        }
        let _turn_guard = TurnGuard(self.turn_in_flight.clone());
        let conn = db::open_db(&self.config.db_path)?;
        let messages = db::load_session_messages_raw(&conn, &session_key)?;
        let cut = Self::locate_cut(&messages, keep_user_turns, expected_prompt.as_deref())?;
        let removed = messages.len() - cut;
        // Turns kept whole. A cut at a message that joined an open turn (a
        // steer) goes through that turn: its memory goes with the rest.
        let kept_turns = turn_memory::whole_turns_before(&messages, cut);
        let kept: Vec<types::Message> = messages.into_iter().take(cut).collect();
        if removed > 0 {
            let agent_id = db::load_session_agent_id(&conn, &session_key)?
                .unwrap_or_else(|| "main".to_string());
            let (provider, model) = db::load_session_route(&conn, &session_key)?;
            let now = chrono::Utc::now().timestamp_millis();
            // The cut transcript and the memory that forgets the removed
            // turns are one transaction (W-2, ADR-6).
            turn_memory::write_tx(&conn, |tx| {
                db::save_session(
                    tx,
                    &session_key,
                    &agent_id,
                    &serde_json::to_string(&kept)?,
                    model.as_deref(),
                    provider.as_deref(),
                    now,
                    None,
                )?;
                turn_memory::forget_after(tx, &session_key, kept_turns, now).map_err(|e| {
                    NativeAgentError::Database {
                        msg: format!("memory: {}", e),
                    }
                })?;
                Ok::<(), NativeAgentError>(())
            })?;
            // The rewind cancelled the chat's background job in the same
            // transaction; stop its model call too.
            agent_loop::memory_worker::cancel(&session_key);
            // Results of the removed turns are unreferenced now: retention
            // (Phase 6) prunes them under its normal policy. Its own
            // transaction; a failure is recorded and changes nothing.
            // Only when the user turned automatic pruning on (off by default).
            let settings = turn_memory::load_settings(&self.config.workspace_path);
            if settings.auto_prune_results {
                let policy = turn_memory::retention::Policy::from_settings(&settings);
                if let Err(e) =
                    turn_memory::retention::prune_results(&conn, &session_key, policy, now, false)
                {
                    eprintln!("retention after rewind failed: {}", e);
                }
            }
        }
        let kept_user_turns = kept.iter().filter(|m| m.is_user_prompt()).count();
        let kept_len = kept.len();
        self.runtime.block_on(async {
            let mut current = self.current_session.lock().await;
            if let Some(state) = current.as_mut() {
                if state.session_key == session_key {
                    state.messages = kept;
                }
            }
            // Bump unconditionally, not only when the rewound chat is
            // current: a `send_message` snapshot of this same session may
            // be sitting in `prepare_params` while another chat (or none)
            // is current, and its spawn must reject the pre-rewind
            // history instead of saving it back over the cut. A turn
            // already accepted is unaffected — rewind holds the turn
            // slot, so none is running, and the same-key install
            // override still covers a later accepted turn (R-43).
            self.session_generation
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        Ok(serde_json::json!({
            "sessionKey": session_key,
            "keptMessages": kept_len,
            "removedMessages": removed,
            "keptUserTurns": kept_user_turns,
        })
        .to_string())
    }

    /// Copy a stored session into a new one (a branch), optionally cut after
    /// its first `keep_user_turns` prompts (same rules as `rewind_session`).
    /// The source is never modified. The fork keeps the source's agent,
    /// provider/model route and tool constraints. It does not become the
    /// current session: call `resume_session` with the returned key.
    /// Returns JSON `{ sessionKey, sourceSessionKey, keptMessages, keptUserTurns }`.
    pub fn fork_session(
        &self,
        source_session_key: String,
        new_session_key: Option<String>,
        keep_user_turns: Option<u32>,
        expected_prompt: Option<String>,
    ) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        let messages = db::load_session_messages_raw(&conn, &source_session_key)?;
        if messages.is_empty() && !db::session_exists(&conn, &source_session_key)? {
            return Err(NativeAgentError::Agent {
                msg: format!("Session '{source_session_key}' does not exist"),
            });
        }
        let cut = match keep_user_turns {
            Some(turns) => Self::locate_cut(&messages, turns, expected_prompt.as_deref())?,
            None => messages.len(),
        };
        let kept: Vec<types::Message> = messages.into_iter().take(cut).collect();
        let new_key = new_session_key
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .unwrap_or_else(|| format!("fork-{}", uuid::Uuid::new_v4()));
        if new_key == source_session_key || db::session_exists(&conn, &new_key)? {
            return Err(NativeAgentError::Agent {
                msg: format!("Session '{new_key}' already exists; pick a new key for the fork"),
            });
        }
        let agent_id = db::load_session_agent_id(&conn, &source_session_key)?
            .unwrap_or_else(|| "main".to_string());
        let (provider, model) = db::load_session_route(&conn, &source_session_key)?;
        let (max_turns, allowed_tools) = db::load_session_constraints(&conn, &source_session_key)?;
        db::save_session(
            &conn,
            &new_key,
            &agent_id,
            &serde_json::to_string(&kept)?,
            model.as_deref(),
            provider.as_deref(),
            chrono::Utc::now().timestamp_millis(),
            None,
        )?;
        db::save_session_constraints(&conn, &new_key, max_turns, allowed_tools.as_deref())?;
        Ok(serde_json::json!({
            "sessionKey": new_key,
            "sourceSessionKey": source_session_key,
            "keptMessages": kept.len(),
            "keptUserTurns": kept.iter().filter(|m| m.is_user_prompt()).count(),
        })
        .to_string())
    }

    /// Capabilities of this native engine build, so the WebView can
    /// feature-detect APIs that an older .so/xcframework does not have.
    pub fn get_engine_features(&self) -> String {
        serde_json::json!({
            "engineVersion": env!("CARGO_PKG_VERSION"),
            "features": [
                "attachments",
                "imageInput",
                "approvalWithArgs",
                "approvalRequestId",
                "rewindSession",
                "forkSession",
                "uiTools",
                "removeMcpTools",
                "countTokens",
                "tokenBudget",
                "toolRules",
                "purgeAttachment",
                "subagents",
                "subagentQueue",
                "toolScheduler",
                "crossSession",
                "subagentData",
                "subagentReuse",
                "turnMemory",
                "contextTree",
                "subagentGraph",
                "subagentWorkflows",
                "subagentChatAllow",
                "subagentTeam",
                "subagentAdvanced",
                "subagentSwarm",
                "contextPolicy",
                "steer"
            ],
            "limits": {
                "maxAttachments": types::MAX_ATTACHMENTS,
                "maxImageBase64Chars": types::MAX_IMAGE_BASE64_CHARS,
                "maxTextAttachmentChars": types::MAX_TEXT_ATTACHMENT_CHARS,
                "uiToolPrefix": agent_loop::UI_TOOL_PREFIX,
                "uiToolMinTimeoutMs": agent_loop::UI_TOOL_MIN_TIMEOUT_MS
            }
        })
        .to_string()
    }

    /// Count tokens for a provider/model. `input_json` is
    /// `{texts?: string[], system?: string, messages?: Message[], tools?: ToolDefinition[]}`.
    /// OpenAI-family models are exact (tiktoken BPE). With `online`, Anthropic
    /// and Gemini are asked through their free count-tokens endpoints using the
    /// stored key; the answer also calibrates the offline estimate. Any
    /// failure falls back to the offline count and says why in `onlineError`.
    pub fn count_tokens(
        &self,
        provider: String,
        model: String,
        input_json: String,
        online: bool,
    ) -> Result<String, NativeAgentError> {
        let input: tokens::CountInput = serde_json::from_str(&input_json)?;
        let mut out = tokens::count_offline(&provider, &model, &input);
        let provider_id = provider.trim().to_ascii_lowercase();
        if online && matches!(provider_id.as_str(), "anthropic" | "gemini" | "google") {
            let runtime = runtime_config::load_agent_runtime_config(&self.config.workspace_path);
            let key = auth::get_auth_token(&self.config.auth_profiles_path, &provider_id)
                .ok()
                .and_then(|r| r.api_key);
            let base = provider_catalog::resolved_base_url(
                &provider_id,
                &runtime,
                &self.config.workspace_path,
            );
            match (key, base) {
                (Some(key), Some(base)) => {
                    let result = self.runtime.block_on(tokens::count_with_provider(
                        &provider_id,
                        &model,
                        &base,
                        &key,
                        &input,
                    ));
                    match result {
                        Ok(Some(actual)) => {
                            let estimated = out["tokens"].as_u64().unwrap_or(0) as usize;
                            tokens::TokenMeter::for_model(&provider_id, &model)
                                .record_usage(estimated, actual);
                            out["offlineTokens"] = out["tokens"].clone();
                            out["tokens"] = serde_json::json!(actual);
                            out["method"] = serde_json::json!("provider");
                        }
                        Ok(None) => {}
                        Err(e) => out["onlineError"] = serde_json::json!(e),
                    }
                }
                _ => {
                    out["onlineError"] =
                        serde_json::json!("no stored key or endpoint for this provider")
                }
            }
        }
        Ok(out.to_string())
    }

    /// All per-tool argument rules as `{ rules: {tool: {allow, deny}}, subjects: {tool: argName} }`.
    pub fn list_tool_rules(&self) -> Result<String, NativeAgentError> {
        let rules = tool_rules::load(&self.config.workspace_path);
        let subjects: serde_json::Map<String, serde_json::Value> = tool_runner::BUILTIN_TOOL_NAMES
            .iter()
            .filter_map(|t| {
                tool_rules::subject_key(t).map(|k| (t.to_string(), serde_json::json!(k)))
            })
            .collect();
        Ok(serde_json::json!({ "rules": rules, "subjects": subjects }).to_string())
    }

    /// Replace one tool's rules. `rule_json` is `{allow: string[], deny: string[]}`;
    /// empty lists remove the tool's entry. Returns the same shape as `list_tool_rules`.
    pub fn set_tool_rules(
        &self,
        tool_name: String,
        rule_json: String,
    ) -> Result<String, NativeAgentError> {
        let rule: tool_rules::ToolRule = serde_json::from_str(&rule_json)?;
        tool_rules::set(&self.config.workspace_path, &tool_name, rule)
            .map_err(|e| NativeAgentError::Tool { msg: e })?;
        self.list_tool_rules()
    }

    /// Replace every stored copy of a deleted file in chat sessions with a
    /// "deleted by the user" marker. `spec_json` is
    /// `{name?: string, imageSha256?: string, sessionKeys?: string[]}`.
    /// Returns `{sessions: string[], messages: number}`.
    pub fn purge_attachment(&self, spec_json: String) -> Result<String, NativeAgentError> {
        let spec: attachment_purge::PurgeSpec = serde_json::from_str(&spec_json)?;
        let conn = db::open_db(&self.config.db_path)?;
        let mut out = attachment_purge::purge(&conn, &spec)?;
        // A session-scoped purge stays inside those sessions (B2): the
        // sub-agent files and the document index are global copies that
        // cannot be attributed to one chat, so they are only purged by an
        // unscoped purge, and the live snapshot only when it is in scope.
        let scoped = spec.session_keys.is_some();
        // The live session snapshot: the next save must not write the
        // deleted file back (R-29).
        let snapshot_changed = self.runtime.block_on(async {
            let mut current = self.current_session.lock().await;
            match current.as_mut() {
                Some(session)
                    if spec
                        .session_keys
                        .as_ref()
                        .map(|keys| keys.iter().any(|k| k == &session.session_key))
                        .unwrap_or(true) =>
                {
                    attachment_purge::purge_messages(&mut session.messages, &spec)
                        .unwrap_or(0)
                }
                _ => 0,
            }
        });
        // Sub-agent copies outside the database (records, branches, logs,
        // memory files), the document index, and the .context mirrors of
        // the affected sessions (rebuilt from the purged database).
        let files_changed = if scoped {
            // Queued follow-ups/next attachments for the scoped chats are
            // attributable, so they purge even when the global files don't.
            self.subagents
                .purge_queued_attachments(&spec, spec.session_keys.as_deref());
            0
        } else {
            self.subagents.purge_attachment(&spec)
        };
        let documents_removed = if scoped {
            0
        } else {
            spec.name
                .as_deref()
                .map(|name| doc_index::purge_documents_named(&self.config.db_path, name))
                .unwrap_or(0)
        };
        if let Some(sessions) = out.get("sessions").and_then(|v| v.as_array()) {
            for key in sessions.iter().filter_map(|v| v.as_str()) {
                let _ = context_tree::mirror::sync_session(
                    &conn,
                    &self.config.workspace_path,
                    key,
                );
            }
        }
        out["snapshotMessages"] = serde_json::json!(snapshot_changed);
        out["files"] = serde_json::json!(files_changed);
        out["documents"] = serde_json::json!(documents_removed);
        Ok(out.to_string())
    }

    /// Sub-agents, one entry point for the app. `request_json` is
    /// `{action: "list"|"get"|"spawn"|"stop"|"message"|"retry"|"delete"|"memory"|"settings", ...}`.
    /// - list `{status?, parentSessionKey?}` -> `{subagents, running, settings}`
    /// - get `{id}` -> `{subagent, transcript, memory}`
    /// - spawn `{task, name?, role?, systemPrompt?, model?, provider?, tools?, tokenBudget?, maxSteps?, memory?, parentSessionKey?}` -> `{subagent}` (always background)
    /// - stop `{id}` or `{all: true}` -> `{stopped}`
    /// - message `{id, message}` -> `{subagent, resumed}`; retry `{id}` -> `{subagent}`; delete `{id}` -> `{deleted}`
    /// - memory `{name | id, op: "list"|"clear"|"delete"|"promote", key?}`
    /// - settings `{settings?: {...partial}}` -> `{settings}`
    /// Progress arrives as `subagent.*` events (started, step, tool_call,
    /// tool_result, approval_needed, usage, finished, error, cancelled).
    pub fn subagents(&self, request_json: String) -> Result<String, NativeAgentError> {
        let req: serde_json::Value = serde_json::from_str(&request_json)?;
        // Requests that change the memory wait for the turn to end, like a
        // rewind (W-5): a turn running now would save on top of them.
        if let Some(action @ ("memory.reset" | "memory.revert" | "memory.prune")) =
            req.get("action").and_then(|v| v.as_str())
        {
            self.ensure_no_turn_in_flight(&action.replace("memory.", "change the memory: "))?;
        }
        // A sub-agent's panel shows its own long-term memory as it stands
        // now (entries saved or cleared from its Memory tab included).
        if let (Some("ctx.tree" | "ctx.memory"), Some(key)) = (
            req.get("action").and_then(|v| v.as_str()),
            req.get("sessionKey").and_then(|v| v.as_str()),
        ) {
            if key.starts_with(context_tree::memory_checklist::SUBAGENT_KEY_PREFIX) {
                if let Ok(conn) = db::open_db(&self.config.db_path) {
                    agent_loop::sync_own_memory(&conn, key, &self.subagents);
                }
            }
        }
        if let Some(out) = steer_action(&self.config, &self.steer_hub, &req) {
            return out.map(|v| v.to_string());
        }
        if let Some(out) = memory_request(&self.config, &req) {
            let key = req.get("sessionKey").and_then(|v| v.as_str()).unwrap_or("");
            return out.map(|mut v| {
                match req.get("action").and_then(|a| a.as_str()) {
                    // The database cancelled the chat's job with the change;
                    // its worker stops its model call now.
                    Some("memory.reset" | "memory.revert") => {
                        agent_loop::memory_worker::cancel(key)
                    }
                    // New lifetimes apply to the next sweep at once.
                    Some("ctx.settings")
                        if v.get("saved").and_then(|b| b.as_bool()) == Some(true) =>
                    {
                        if let Ok(s) = db::open_db(&self.config.db_path).and_then(|c| {
                            context_tree::settings::Settings::load(&c)
                                .map_err(|e| NativeAgentError::Database { msg: e.to_string() })
                        }) {
                            self.subagents.set_lifetime_policy(
                                subagents::LifetimePolicy::from_tree_settings(&s),
                            );
                        }
                    }
                    Some("memory.retry")
                        if v.get("jobKey").map(|k| !k.is_null()).unwrap_or(false) =>
                    {
                        v["startedNow"] = serde_json::json!(agent_loop::memory_worker::kick_known(
                            key,
                            self.runtime.handle()
                        ));
                    }
                    _ => {}
                }
                v.to_string()
            });
        }
        let (mcp_names, callback, memory) = self.runtime.block_on(async {
            let names: Vec<String> = self
                .mcp_tools
                .lock()
                .await
                .iter()
                .map(|t| t.name.clone())
                .collect();
            (
                names,
                self.event_callback.lock().await.clone(),
                self.memory_provider.lock().await.clone(),
            )
        });
        let permissions = db::open_db(&self.config.db_path)
            .and_then(|conn| db::load_tool_permissions_map(&conn))
            .unwrap_or_default();
        let mut tool_names: Vec<String> =
            tool_runner::get_tool_definitions(&self.config.workspace_path, None)
                .into_iter()
                .map(|t| t.name)
                .collect();
        for name in mcp_names {
            if !tool_names.contains(&name) {
                tool_names.push(name);
            }
        }
        tool_names.retain(|name| permissions.get(name).map_or(true, |(_, enabled)| *enabled));
        let str_field = |key: &str| req.get(key).and_then(|v| v.as_str()).map(str::to_string);
        let env = subagents::ParentEnv {
            task_context: None,
            session_key: str_field("parentSessionKey").unwrap_or_else(|| "app".to_string()),
            provider: None,
            model: None,
            system_prompt: str_field("baseSystemPrompt").unwrap_or_else(|| {
                "You are a helpful assistant running on the user's device.".to_string()
            }),
            tool_names,
            callback,
            memory: memory.clone(),
            abort: None,
        };
        if req.get("action").and_then(|v| v.as_str()) == Some("ask") {
            // A user-sent message to another chat: runs that chat's turn and
            // resolves with its reply only.
            let env = subagents::ParentEnv {
                task_context: None,
                session_key: str_field("callerSessionKey")
                    .or_else(|| str_field("parentSessionKey"))
                    .unwrap_or_else(|| "app".into()),
                provider: str_field("provider"),
                model: str_field("model"),
                ..env
            };
            return self
                .runtime
                .block_on(self.subagents.user_ask(&req, env))
                .map(|v| v.to_string())
                .map_err(|msg| NativeAgentError::Agent { msg });
        }
        let _enter = self.runtime.enter();
        self.subagents
            .handle_app_request(&req, &env, memory)
            .map(|v| v.to_string())
            .map_err(|msg| NativeAgentError::Agent { msg })
    }

    /// Clear the current in-memory session state so the next sendMessage
    /// starts a fresh conversation.  The session row in SQLite is preserved
    /// so it remains in the session index for later resume/switch.
    pub fn clear_session(&self) -> Result<(), NativeAgentError> {
        // Bump and clear under one lock hold (see resume_session).
        self.runtime.block_on(async {
            let mut current = self.current_session.lock().await;
            self.session_generation
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            current.take();
        });
        Ok(())
    }

    // ── Cron / heartbeat ──────────────────────────────────────────────────

    /// Add a cron job.
    pub fn add_cron_job(&self, input_json: String) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::add_cron_job(&conn, &input_json)
    }

    /// Update a cron job.
    pub fn update_cron_job(&self, id: String, patch_json: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::update_cron_job(&conn, &id, &patch_json)
    }

    /// Remove a cron job.
    pub fn remove_cron_job(&self, id: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::remove_cron_job(&conn, &id)
    }

    /// List all cron jobs.
    pub fn list_cron_jobs(&self) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::list_cron_jobs(&conn)
    }

    /// Force-trigger a cron job.
    pub fn run_cron_job(&self, job_id: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::run_cron_job(&conn, &job_id)
    }

    /// List cron run history.
    pub fn list_cron_runs(
        &self,
        job_id: Option<String>,
        limit: i64,
    ) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::list_cron_runs(&conn, job_id.as_deref(), limit)
    }

    /// Handle a wake event (evaluate due cron jobs).
    pub fn handle_wake(&self, source: String) -> Result<(), NativeAgentError> {
        let config = self.config.clone();
        let callback = self.callback_clone();
        let notifier = self.notifier_clone();
        let memory_provider = self.memory_provider_clone();
        let abort_flag = self.cron_abort_flag();
        let approval_senders = self.approval_senders.clone();
        // Background wakes must NOT drain the foreground steer channel — see
        // the note on `steer()`. Hand them a private receiver that nobody feeds.
        let steer_rx = detached_steer_rx();
        let mcp_tools = self.mcp_tools.clone();
        let mcp_pending = self.mcp_pending.clone();

        self.runtime.block_on(async {
            db::handle_wake(
                &config,
                &source,
                callback,
                notifier,
                memory_provider,
                abort_flag,
                approval_senders,
                steer_rx,
                mcp_tools,
                mcp_pending,
            )
            .await
        })
    }

    /// Get scheduler config.
    pub fn get_scheduler_config(&self) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::get_scheduler_config(&conn)
    }

    /// Set scheduler config.
    pub fn set_scheduler_config(&self, config_json: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::set_scheduler_config(&conn, &config_json)
    }

    /// Get heartbeat config.
    pub fn get_heartbeat_config(&self) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::get_heartbeat_config(&conn)
    }

    /// Set heartbeat config.
    pub fn set_heartbeat_config(&self, config_json: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::set_heartbeat_config(&conn, &config_json)
    }

    /// Respond to a cron approval request. Cron/heartbeat turns that need
    /// approval wait on the same pending map as every other run, keyed by
    /// tool_call_id, so `request_id` is that id. (This used to write to a
    /// sender slot nothing ever filled: a silent no-op that still returned
    /// Ok — R-42.) No pending waiter is an error, not a silent success.
    ///
    /// Session-filtered: only `cron-*` / `cron-shared` / `heartbeat`
    /// waiters may be resolved here, so a cron card can never approve a
    /// main-chat tool that happens to share the tool_call_id. A
    /// main-target cron runs in session `main` and is answered through
    /// the normal approval path instead.
    pub fn respond_to_cron_approval(
        &self,
        request_id: String,
        approved: bool,
    ) -> Result<(), NativeAgentError> {
        let sent = self.runtime.block_on(async {
            match agent_loop::take_pending_filtered(
                &self.approval_senders,
                &request_id,
                agent_loop::is_cron_approval_session,
            )
            .await
            {
                Some(tx) => tx
                    .send(types::ApprovalResponse {
                        tool_call_id: request_id.clone(),
                        approved,
                        reason: None,
                        modified_args: None,
                    })
                    .is_ok(),
                None => false,
            }
        });
        if sent {
            Ok(())
        } else {
            Err(NativeAgentError::Agent {
                msg: format!(
                    "no pending cron approval with id '{request_id}' (already answered, cancelled, or stale)"
                ),
            })
        }
    }

    // ── Skills ─────────────────────────────────────────────────────────────

    /// Add a cron skill.
    pub fn add_skill(&self, input_json: String) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::add_skill(&conn, &input_json)
    }

    /// Update a cron skill.
    pub fn update_skill(&self, id: String, patch_json: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::update_skill(&conn, &id, &patch_json)
    }

    /// Remove a cron skill.
    pub fn remove_skill(&self, id: String) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::remove_skill(&conn, &id)
    }

    /// List all cron skills.
    pub fn list_skills(&self) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::list_skills(&conn)
    }

    // ── Tool Permissions ──────────────────────────────────────────────

    /// Seed tool permissions from defaults. INSERT OR IGNORE preserves user overrides.
    pub fn seed_tool_permissions(&self, defaults_json: String) -> Result<u32, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::seed_tool_permissions(&conn, &defaults_json)
    }

    /// Set a single tool's permission (upsert).
    pub fn set_tool_permission(
        &self,
        tool_name: String,
        permission: String,
        enabled: bool,
    ) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::set_tool_permission(&conn, &tool_name, &permission, enabled)
    }

    /// List all tool permissions as JSON array.
    pub fn list_tool_permissions(&self) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::list_tool_permissions(&conn)
    }

    /// Delete all tool permissions (reset to defaults on next seed).
    pub fn reset_tool_permissions(&self) -> Result<(), NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        db::reset_tool_permissions(&conn)
    }

    /// Start a skill session.
    pub fn start_skill(
        &self,
        skill_id: String,
        config_json: String,
        provider: Option<String>,
    ) -> Result<String, NativeAgentError> {
        let conn = db::open_db(&self.config.db_path)?;
        let skill_json = db::load_skill(&conn, &skill_id)?;
        let skill: serde_json::Value = serde_json::from_str(&skill_json)?;
        let launch: serde_json::Value = if config_json.trim().is_empty() {
            serde_json::json!({})
        } else {
            serde_json::from_str(&config_json)?
        };

        let prompt = launch
            .get("prompt")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("Run skill {}", skill_id));
        let session_key = launch
            .get("sessionKey")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("skill-{}", uuid::Uuid::new_v4()));

        // Skills bypass prepare_params entirely — no workspace system prompt,
        // no IDENTITY.md, no MEMORY.md. This matches the old JS agent behavior
        // where skills ran in a completely isolated Agent instance.
        let params = types::SendMessageParams {
            prompt,
            session_key: session_key.clone(),
            model: launch
                .get("model")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    skill
                        .get("model")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                }),
            provider,
            system_prompt: launch
                .get("systemPrompt")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .or_else(|| {
                    skill
                        .get("systemPrompt")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                })
                .unwrap_or_default(),
            max_turns: launch
                .get("maxTurns")
                .and_then(|v| v.as_u64())
                .map(|v| v as u32)
                .or_else(|| {
                    skill
                        .get("maxTurns")
                        .and_then(|v| v.as_u64())
                        .map(|v| v as u32)
                }),
            // `allowedTools` is naturally a JSON *array* (["read_file", ...]),
            // but this only ever called `.as_str()`. An array yielded `None`,
            // which the engine reads as "no restrictions" — so a skill that was
            // meant to be limited to three read-only tools silently ran with
            // full access. Accept both shapes and fail closed.
            allowed_tools_json: launch
                .get("allowedToolsJson")
                .and_then(normalize_allowed_tools)
                .or_else(|| launch.get("allowedTools").and_then(normalize_allowed_tools))
                .or_else(|| skill.get("allowedTools").and_then(normalize_allowed_tools)),
            prior_messages_json: None,
            attachments_json: None,
        };

        let run_id = uuid::Uuid::new_v4().to_string();
        let run_id_for_task = run_id.clone();
        let skill_abort_flag = Arc::new(Mutex::new(false));
        // Guarded start (R-43): every run is registered under its own
        // run_id so a double-start stays cancellable; same-session and
        // over-cap starts are refused before anything spawns.
        self.runtime.block_on(async {
            let mut skills = self.active_skills.lock().await;
            register_skill_run(
                &mut skills,
                &skill_id,
                types::SkillSession {
                    run_id: run_id.clone(),
                    session_key: session_key.clone(),
                    abort_flag: skill_abort_flag.clone(),
                    aborting: false,
                },
            )
        })?;

        let config = self.config.clone();
        let callback = self.callback_clone();
        let approval_senders = self.approval_senders.clone();
        // A skill runs alongside the main chat; it must not swallow the user's
        // steer text meant for the foreground turn.
        let steer_rx = detached_steer_rx();
        let mcp_tools = self.mcp_tools.clone();
        let mcp_pending = self.mcp_pending.clone();
        let webllm_pending = self.webllm_pending.clone();
        let memory_provider = self.memory_provider_clone();
        let active_skills = self.active_skills.clone();
        let current_session = self.current_session.clone();
        let skill_id_for_task = skill_id.clone();
        let params_for_task = params.clone();
        // R-30: revision at turn start for the CAS end-of-turn save.
        let base_revision = db::open_db(&self.config.db_path)
            .and_then(|conn| db::session_revision(&conn, &params.session_key))
            .unwrap_or(0);

        self.runtime.spawn(async move {
            let start_time = chrono::Utc::now().timestamp_millis();
            let result = agent_loop::run_agent_turn(agent_loop::AgentLoopContext {
                config: &config,
                params: &params_for_task,
                callback: callback.clone(),
                abort_flag: skill_abort_flag.clone(),
                is_background: false,
                wall_clock_timeout_ms: None,
                prior_messages: None,
                approval_senders,
                steer_rx,
                mcp_tools,
                mcp_pending,
                webllm_pending,
                memory_provider: memory_provider.clone(),
                skip_user_echo: true, // Skill kickoff — hide internal instruction from chat
                session_key: params_for_task.session_key.clone(),
                subagents: None,
                steer_hub: None,
            })
            .await;

            match result {
                Ok(turn_result) => {
                    // A Free Router turn persists the router identity, not the
                    // concrete model it happened to resolve: a dynamically
                    // selected free model has no static tool-capability
                    // evidence, so pinning it would make the next skill
                    // follow-up fail the strict tool gate. The router
                    // re-selects per turn; per-turn pinning (which vouches for
                    // the resolved model) keeps tool-loop continuity.
                    let (session_provider, session_model) = if turn_result.free_router {
                        (Some("auto".to_string()), None)
                    } else if let Some(route) = &turn_result.session_route {
                        // group:<id> / pin:... re-runs the same routing
                        // policy next turn instead of freezing the concrete
                        // model that happened to answer.
                        (Some(route.clone()), None)
                    } else {
                        (
                            Some(turn_result.provider.clone()),
                            Some(turn_result.model.clone()),
                        )
                    };
                    if let Ok(conn) = db::open_db(&config.db_path) {
                        let saved = matches!(
                            db::save_session_cas_with_retry(
                                &conn,
                                &params_for_task.session_key,
                                &skill_id_for_task,
                                &turn_result.messages_json,
                                session_model.as_deref(),
                                session_provider.as_deref(),
                                start_time,
                                Some(&turn_result.usage),
                                base_revision,
                            ),
                            Ok(db::SessionSaveOutcome::Saved)
                        );
                        // Skills are the main source of tool-restricted
                        // sessions; persist the restriction so a resume cannot
                        // widen it — only when this turn's save committed:
                        // a refused stale save must not overwrite the newer
                        // session's constraints.
                        if let Err(e) = db::save_session_constraints_after_turn(
                            &conn,
                            &params_for_task.session_key,
                            params_for_task.max_turns,
                            params_for_task.allowed_tools_json.as_deref(),
                            saved,
                        ) {
                            eprintln!("failed to persist session tool constraints (resume may widen tools): {e}");
                        }
                    }

                    // Store into current_session so followUp() works for skill follow-ups.
                    // Mirrors pi-agent-core where Agent.state.messages persisted across prompt() calls.
                    let next_session = types::SessionState {
                        session_key: params_for_task.session_key.clone(),
                        agent_id: skill_id_for_task.clone(),
                        // Persist the actual selected route so a skill follow-up
                        // continues on the same provider/model rather than losing
                        // the auto-router's first successful choice — except for
                        // Free Router turns, which persist `auto` so the router
                        // re-selects instead of dying on a stale concrete id.
                        provider: session_provider,
                        model: session_model,
                        system_prompt: params_for_task.system_prompt.clone(),
                        max_turns: params_for_task.max_turns,
                        allowed_tools_json: params_for_task.allowed_tools_json.clone(),
                        messages: turn_result.messages,
                    };

                    // Build display JSON before moving messages into session state
                    let display = types::DisplayMessage::from_messages(
                        &next_session.messages,
                        Some(&turn_result.model),
                        Some(&turn_result.usage),
                        chrono::Utc::now().timestamp_millis(),
                    );
                    let display_json =
                        serde_json::to_string(&display).unwrap_or_else(|_| "[]".into());

                    {
                        let mut current = current_session.lock().await;
                        if skill_may_install_current(
                            current.as_ref().map(|c| c.session_key.as_str()),
                            &next_session.session_key,
                        ) {
                            *current = Some(next_session);
                        }
                    }

                    if let Some(cb) = &callback {
                        // Was hardcoded to "" so the UI could not tell which run
                        // had finished.
                        let payload = serde_json::json!({
                            "runId": run_id_for_task,
                            "skillId": skill_id_for_task,
                            "sessionKey": params_for_task.session_key,
                            "provider": turn_result.provider,
                            "model": turn_result.model,
                            "usage": turn_result.usage,
                            "messagesJson": turn_result.messages_json,
                            "displayMessagesJson": display_json,
                        });
                        cb.on_event("agent.completed".into(), payload.to_string());
                    }
                }
                Err(failure) => {
                    let e = &failure.error;
                    // Only create the row when there is nothing to lose — see
                    // the matching note in spawn_main_turn. Writing "[]" over an
                    // existing session destroyed its history. The failed
                    // turn's billed usage still counts toward the totals.
                    if let Ok(conn) = db::open_db(&config.db_path) {
                        let _ = db::add_session_usage(
                            &conn,
                            &params_for_task.session_key,
                            &skill_id_for_task,
                            &failure.usage,
                            &format!(
                                "failed-turn:{}:{}",
                                params_for_task.session_key, start_time
                            ),
                        );
                        let _ = db::ensure_failed_turn_session_row(
                            &conn,
                            &params_for_task.session_key,
                            &skill_id_for_task,
                            params_for_task.provider.as_deref(),
                            start_time,
                        );
                    }

                    if let Some(cb) = &callback {
                        let report = error_taxonomy::report(&e);
                        let payload = serde_json::json!({
                            "runId": run_id_for_task,
                            "skillId": skill_id_for_task,
                            "sessionKey": params_for_task.session_key,
                            "error": report.message,
                            "errorCategory": report.category.code(),
                            "errorMessage": report.message,
                            "usage": failure.usage,
                        });
                        cb.on_event("agent.error".into(), payload.to_string());
                    }
                }
            }

            finish_skill_run(
                &mut *active_skills.lock().await,
                &skill_id_for_task,
                &run_id_for_task,
            );
        });

        Ok(session_key)
    }

    /// End a skill session: abort every run of the skill (R-43 — a
    /// double-started skill has two, and both must stop). The entries
    /// stay registered, marked aborting, until each run actually
    /// finishes (`finish_skill_run`): unregistering here would let a
    /// same-session restart race the stopping run's final write.
    pub fn end_skill(&self, skill_id: String) -> Result<(), NativeAgentError> {
        let flags = self.runtime.block_on(async {
            abort_skill_runs(&mut *self.active_skills.lock().await, &skill_id)
        });
        for flag in flags {
            self.runtime.block_on(async {
                *flag.lock().await = true;
            });
        }
        Ok(())
    }

    // ── MCP ────────────────────────────────────────────────────────────────

    /// Start MCP server with given tools.
    //
    // Architecture note: MCP servers are hosted by the WebView, not by Rust.
    // The engine only keeps the tool catalogue and dispatches calls back to JS
    // through `mcp_pending`, so "start" means "publish the tools you have
    // connected", not "spawn a process".
    //
    // `start` and `restart` used to be byte-identical aliases of
    // `set_mcp_tools`, which made `startMcp("[]")` silently erase every
    // registered tool — exactly what the demo lab did on page load. `start` is
    // now additive and refuses to clear the catalogue; use `restart` (or
    // `setMcpTools`) to replace it.
    pub fn start_mcp(&self, tools_json: String) -> Result<u32, NativeAgentError> {
        let incoming = Self::parse_mcp_tools(&tools_json)?;
        if incoming.is_empty() {
            // Nothing to add — report the current count rather than wiping.
            return Ok(self
                .runtime
                .block_on(async { self.mcp_tools.lock().await.len() })
                as u32);
        }
        self.runtime.block_on(async {
            let mut tools = self.mcp_tools.lock().await;
            for tool in incoming {
                // Replace a same-named entry instead of duplicating it.
                if let Some(slot) = tools.iter_mut().find(|t| t.name == tool.name) {
                    *slot = tool;
                } else {
                    tools.push(tool);
                }
            }
            Ok(tools.len() as u32)
        })
    }

    /// Restart MCP server with new tools.
    //
    // Unlike `start_mcp` this REPLACES the catalogue, dropping anything
    // previously registered.
    pub fn restart_mcp(&self, tools_json: String) -> Result<u32, NativeAgentError> {
        self.set_mcp_tools(tools_json)
    }

    // ── Models ─────────────────────────────────────────────────────────────

    /// Fetch the provider's live text-model catalog, including model-specific
    /// protocol/tool metadata. WebLLM is returned from its local model catalog.
    pub fn get_models(&self, provider: String) -> Result<String, NativeAgentError> {
        let auth = auth::get_auth_token(&self.config.auth_profiles_path, &provider)?;
        // Account metadata (Zed user/org, GHE host, profile ARN...) so
        // account-scoped catalogs resolve for the connected account.
        let metadata =
            auth::account_metadata(&self.config.auth_profiles_path, &provider, None);
        let runtime = runtime_config::load_agent_runtime_config(&self.config.workspace_path);
        let workspace = self.config.workspace_path.clone();
        let models = self.runtime.block_on(async {
            if oauth_chat::is_oauth_provider(&provider) {
                // A connected OAuth account must never surface as
                // "Unsupported provider" or a bare catalog error in the
                // model picker: live catalog when reachable, otherwise the
                // labelled fallback list.
                let (models, _error) = provider_catalog::list_models_or_fallback_with_metadata(
                    &provider,
                    auth.api_key.as_deref(),
                    &metadata,
                    &runtime,
                    &workspace,
                    true,
                )
                .await;
                Ok(models)
            } else {
                provider_catalog::list_models(
                    &provider,
                    auth.api_key.as_deref(),
                    &runtime,
                    &workspace,
                )
                .await
            }
        })?;
        Ok(provider_catalog::list_models_json(&models))
    }

    // ── Tools ──────────────────────────────────────────────────────────────

    /// Invoke a built-in tool directly, still respecting the persisted
    /// enabled/approval policy. A direct FFI call must not become an alternate
    /// route around the agent loop's authorization gate.
    pub fn invoke_tool(
        &self,
        tool_name: String,
        args_json: String,
    ) -> Result<String, NativeAgentError> {
        let args: serde_json::Value = serde_json::from_str(&args_json)?;
        if !tool_runner::is_builtin_tool(&tool_name) {
            return Err(NativeAgentError::Tool {
                msg: format!("Unknown built-in tool: {}", tool_name),
            });
        }
        let workspace = self.config.workspace_path.clone();
        let db_path = self.config.db_path.clone();
        let memory_provider = self.memory_provider_clone();
        let permissions = db::open_db(&db_path)
            .and_then(|conn| db::load_tool_permissions_map(&conn))
            .unwrap_or_default();
        if let Some((_, false)) = permissions.get(&tool_name) {
            return Err(NativeAgentError::Tool {
                msg: format!("Tool '{}' is disabled in tool settings", tool_name),
            });
        }

        if agent_loop::requires_approval(&tool_name, &permissions, None) {
            let callback = self
                .callback_clone()
                .ok_or_else(|| NativeAgentError::Tool {
                    msg: format!(
                        "Tool '{}' requires approval, but no event callback is attached",
                        tool_name
                    ),
                })?;
            let approval_id = format!("direct-tool-{}", uuid::Uuid::new_v4());
            let session_key = approval_id.clone();
            let abort_flag = Arc::new(Mutex::new(false));
            let require_biometric = permissions
                .get(&tool_name)
                .map(|(policy, _)| {
                    agent_loop::canonical_permission(policy) == "always_ask_biometric"
                })
                .unwrap_or(false);
            let approval = self.runtime.block_on(agent_loop::wait_for_approval(
                Some(callback.as_ref()),
                &tool_name,
                &approval_id,
                &args,
                &self.approval_senders,
                &abort_flag,
                require_biometric,
                &session_key,
            ))?;
            if !approval.approved {
                return Err(NativeAgentError::Tool {
                    msg: approval
                        .reason
                        .unwrap_or_else(|| "Tool execution denied by user".into()),
                });
            }
        }

        self.runtime.block_on(async {
            // R-45: direct invocation takes the same per-resource locks
            // and deadline as the agent loop.
            let needs = tool_scheduler::classify(&tool_name, &args);
            let abort_flag = Arc::new(Mutex::new(false));
            let _guard = tool_scheduler::global()
                .acquire(
                    "direct-tool",
                    &needs.resources,
                    Some(&abort_flag),
                    tool_scheduler::lock_timeout(),
                    |_, _| {},
                )
                .await
                .map_err(|e| NativeAgentError::Tool {
                    msg: e.message(&tool_name),
                })?;
            let result = tokio::time::timeout(
                std::time::Duration::from_secs(15 * 60),
                tool_runner::execute_tool(
                    &tool_name,
                    &args,
                    &workspace,
                    &db_path,
                    memory_provider.as_ref(),
                ),
            )
            .await
            .map_err(|_| NativeAgentError::Tool {
                msg: format!(
                    "Tool '{}' timed out after 15 minutes and was abandoned",
                    tool_name
                ),
            })??;
            Ok(serde_json::to_string(&result)?)
        })
    }
}

impl NativeAgentHandle {
    fn from_config(
        config: types::InitConfig,
        persist_config: bool,
    ) -> Result<Arc<Self>, NativeAgentError> {
        workspace::init_default_files(&config)?;

        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .map_err(|e| NativeAgentError::Agent { msg: e.to_string() })?;

        let conn = db::open_db(&config.db_path)?;
        db::ensure_schema(&conn)?;
        // Background summary jobs an earlier process left running (it was
        // killed) are runnable again (Phase 4 startup recovery).
        let recovered = agent_loop::memory_worker::recover_orphans(&conn);
        if recovered > 0 {
            tracing::info!(recovered, "re-queued interrupted background summary jobs");
        }

        if persist_config {
            let path = config_store::default_config_path(&config.workspace_path);
            config_store::persist_config(&config, &path.display().to_string())?;
        }

        let (steer_tx, steer_rx) = mpsc::unbounded_channel();
        let approval_senders = Arc::new(Mutex::new(HashMap::new()));
        let mcp_tools = Arc::new(Mutex::new(vec![]));
        let mcp_pending = Arc::new(Mutex::new(HashMap::new()));
        let webllm_pending = protocol_drivers::new_webllm_pending();
        let current_session: Arc<Mutex<Option<types::SessionState>>> = Arc::new(Mutex::new(None));
        let subagent_manager = subagents::SubagentManager::new(
            subagents::SubagentManager::state_dir_for_workspace(&config.workspace_path),
            Arc::new(subagents::EngineRunner {
                current_session: current_session.clone(),
                config: config.clone(),
                approval_senders: approval_senders.clone(),
                mcp_tools: mcp_tools.clone(),
                mcp_pending: mcp_pending.clone(),
                webllm_pending: webllm_pending.clone(),
            }),
        );
        subagent_manager.set_workspace(&config.workspace_path);
        // Context tree stage 7 and §6.5: sub-agent lifetimes follow the tree's
        // settings, and `.context/` mirrors are rebuilt from the database (a
        // mirror edited or deleted while the app was closed is put back).
        subagent_manager.set_tree_db(&config.db_path);
        if let Ok(conn) = db::open_db(&config.db_path) {
            if let Ok(s) = context_tree::settings::Settings::load(&conn) {
                subagent_manager
                    .set_lifetime_policy(subagents::LifetimePolicy::from_tree_settings(&s));
            }
        }
        context_tree::wiring::rebuild_mirrors(&config.db_path, &config.workspace_path);
        let steer_hub = Arc::new(steer::SteerHub::new());
        steer_hub.set_db_path(&config.db_path);
        if let Ok(conn) = db::open_db(&config.db_path) {
            let _ = steer::ensure_schema(&conn);
        }

        Ok(Arc::new(Self {
            runtime,
            config,
            event_callback: Arc::new(Mutex::new(None)),
            notifier: Arc::new(Mutex::new(None)),
            memory_provider: Arc::new(Mutex::new(None)),
            abort_flag: Arc::new(std::sync::Mutex::new(Arc::new(Mutex::new(false)))),
            current_session,
            session_generation: Arc::new(std::sync::atomic::AtomicU64::new(0)),
            approval_senders,
            steer_tx,
            steer_rx: Arc::new(Mutex::new(Some(steer_rx))),
            mcp_tools,
            mcp_pending,
            webllm_pending,
            active_skills: Arc::new(Mutex::new(HashMap::new())),
            turn_in_flight: Arc::new(std::sync::atomic::AtomicBool::new(false)),
            subagents: subagent_manager,
            steer_hub,
        }))
    }

    fn callback_clone(&self) -> Option<Arc<dyn NativeEventCallback>> {
        self.runtime
            .block_on(async { self.event_callback.lock().await.clone() })
    }

    fn notifier_clone(&self) -> Option<Arc<dyn NativeNotifier>> {
        self.runtime
            .block_on(async { self.notifier.lock().await.clone() })
    }

    fn memory_provider_clone(&self) -> Option<Arc<dyn MemoryProvider>> {
        self.runtime
            .block_on(async { self.memory_provider.lock().await.clone() })
    }

    /// Whether Stop was pressed for the current main turn. Test-only:
    /// production reads the flag through the turn's own handle.
    #[cfg(test)]
    fn abort_requested(&self) -> bool {
        let flag = self.abort_flag.lock().unwrap().clone();
        self.runtime.block_on(async { *flag.lock().await })
    }

    /// The abort flag a cron wake runs with: a fresh token per wake, never
    /// the main turn's (R-41). A stale main Stop cannot kill a scheduled job,
    /// and a main send/Stop cannot cancel (or un-cancel) cron work.
    fn cron_abort_flag(&self) -> Arc<Mutex<bool>> {
        Arc::new(Mutex::new(false))
    }

    /// Build the currently usable tool list (builtin + MCP, deduplicated) for
    /// system prompt generation. Disabled/unavailable tools and MCP tools
    /// without their event callback should not be described to the model; the
    /// agent loop repeats these checks at dispatch time as the real gate.
    fn merged_tools_for_prompt(&self) -> Vec<types::ToolDefinition> {
        let mcp = self
            .runtime
            .block_on(async { self.mcp_tools.lock().await.clone() });
        let permissions = db::open_db(&self.config.db_path)
            .and_then(|conn| db::load_tool_permissions_map(&conn))
            .unwrap_or_default();
        let memory_available = self.memory_provider_clone().is_some();
        let callback_attached = self.callback_clone().is_some();

        let mut builtins = tool_runner::get_tool_definitions(&self.config.workspace_path, None);
        let builtin_names: std::collections::HashSet<String> =
            builtins.iter().map(|tool| tool.name.clone()).collect();
        builtins.retain(|tool| {
            let enabled = permissions
                .get(&tool.name)
                .map(|(_, enabled)| *enabled)
                .unwrap_or(true);
            let memory_ready = memory_available || !tool.name.starts_with("memory_");
            let approval_ready =
                callback_attached || !agent_loop::requires_approval(&tool.name, &permissions, None);
            enabled && memory_ready && approval_ready
        });

        let mut tools = builtins;
        tools.extend(mcp.into_iter().filter(|tool| {
            let enabled = permissions
                .get(&tool.name)
                .map(|(_, enabled)| *enabled)
                .unwrap_or(true);
            // Every registered MCP tool is executed through the event bridge,
            // even when its catalog flag is not explicitly `webview_only`.
            !builtin_names.contains(&tool.name) && enabled && callback_attached
        }));
        tools
    }

    fn prepare_params(
        &self,
        mut params: types::SendMessageParams,
    ) -> Result<types::SendMessageParams, NativeAgentError> {
        // Skills provide their own system prompt — never fall back to workspace
        // default (IDENTITY.md, MEMORY.md, etc.). When allowed_tools_json is set,
        // we're in skill mode and the system prompt is already correct.
        if params.allowed_tools_json.is_none() && params.system_prompt.trim().is_empty() {
            params.system_prompt = workspace::load_system_prompt(
                &self.config.workspace_path,
                &self.merged_tools_for_prompt(),
            )?;
        }
        Ok(params)
    }

    fn session_state_from_params(
        &self,
        params: &types::SendMessageParams,
        messages: Vec<types::Message>,
    ) -> types::SessionState {
        types::SessionState {
            session_key: params.session_key.clone(),
            agent_id: "main".to_string(),
            provider: params.provider.clone(),
            model: params.model.clone(),
            system_prompt: params.system_prompt.clone(),
            max_turns: params.max_turns,
            allowed_tools_json: params.allowed_tools_json.clone(),
            messages,
        }
    }

    /// Clone the current session together with the session generation,
    /// under the same lock resume/clear bump-and-install under. Capturing
    /// the generation later (at spawn) left a race: follow_up snapshotted
    /// chat A, the user switched to chat B, and the spawn-time capture
    /// read B's generation — so the A turn could reinstall A over B.
    fn snapshot_current_session(&self) -> Option<(types::SessionState, u64)> {
        self.runtime.block_on(async {
            let current = self.current_session.lock().await;
            current.clone().map(|session| {
                (
                    session,
                    self.session_generation
                        .load(std::sync::atomic::Ordering::SeqCst),
                )
            })
        })
    }

    fn spawn_main_turn(
        &self,
        params: types::SendMessageParams,
        prior_messages: Option<Vec<types::Message>>,
        session_state: types::SessionState,
        generation_at_snapshot: u64,
    ) -> Result<String, NativeAgentError> {
        // The snapshot this turn would run from was taken before
        // `prepare_params`. If the user switched/cleared/rewound in that
        // window the generation moved on and the snapshot is stale:
        // running it would resurrect the pre-rewind transcript over the
        // cut one (`save_session` + the same-key install override).
        // Reject before claiming the turn slot so the user can simply
        // send again against the current transcript (R-43).
        let stale_snapshot = || {
            (generation_at_snapshot
                != self
                    .session_generation
                    .load(std::sync::atomic::Ordering::SeqCst))
            .then(|| NativeAgentError::Agent {
                msg: "The conversation changed while this message was being \
                      prepared (it was switched, cleared, or rewound) — \
                      please send it again."
                    .to_string(),
            })
        };
        if let Some(err) = stale_snapshot() {
            return Err(err);
        }
        // Reject a second concurrent turn rather than letting it race.
        // `compare_exchange` is the atomic test-and-set: only the first caller
        // sees `false` and proceeds.
        // The fresh abort token is installed under the same lock `abort()`
        // takes, together with the CAS: Stop either lands on the old turn's
        // token (before acceptance) or the new one — never in between, and a
        // rejected send leaves the running turn's Stop untouched (R-41).
        let abort_flag = {
            let mut slot = self.abort_flag.lock().unwrap();
            if self
                .turn_in_flight
                .compare_exchange(
                    false,
                    true,
                    std::sync::atomic::Ordering::SeqCst,
                    std::sync::atomic::Ordering::SeqCst,
                )
                .is_err()
            {
                return Err(NativeAgentError::Agent {
                    msg: "A turn is already running — call abort() first, or wait for \
                          agent.completed before sending another message."
                        .to_string(),
                });
            }
            // Re-check under the turn slot: a rewind holds the slot for
            // its whole cut-and-bump, so one that slipped between the
            // check above and this CAS has already bumped the generation
            // by the time the CAS succeeds — and no rewind can start
            // while we hold the slot. Release the slot (the abort token
            // is not installed yet, so Stop state is untouched) and
            // reject the stale snapshot.
            if let Some(err) = stale_snapshot() {
                self.turn_in_flight
                    .store(false, std::sync::atomic::Ordering::SeqCst);
                return Err(err);
            }
            let fresh = Arc::new(Mutex::new(false));
            *slot = fresh.clone();
            fresh
        };

        let run_id = uuid::Uuid::new_v4().to_string();
        let config = self.config.clone();
        let callback = self.callback_clone();
        let approval_senders = self.approval_senders.clone();
        let steer_rx = self.steer_rx.clone();
        let mcp_tools = self.mcp_tools.clone();
        let mcp_pending = self.mcp_pending.clone();
        let webllm_pending = self.webllm_pending.clone();
        let memory_provider = self.memory_provider_clone();
        let current_session = self.current_session.clone();
        let session_generation = self.session_generation.clone();
        let params_for_task = params.clone();
        let run_id_for_task = run_id.clone();
        let turn_in_flight = self.turn_in_flight.clone();
        let subagent_manager = self.subagents.clone();
        let steer_hub = self.steer_hub.clone();
        let steer_rx_end = self.steer_rx.clone();
        // R-30: revision at turn start for the CAS end-of-turn save.
        let base_revision = db::open_db(&self.config.db_path)
            .and_then(|conn| db::session_revision(&conn, &params.session_key))
            .unwrap_or(0);
        steer_hub.begin_turn(&params.session_key);
        steer_hub.set_callback(callback.clone());

        self.runtime.spawn(async move {
            // Released when this task ends, however it ends.
            let _turn_guard = TurnGuard(turn_in_flight);
            let start_time = chrono::Utc::now().timestamp_millis();
            let result = agent_loop::run_agent_turn(agent_loop::AgentLoopContext {
                config: &config,
                params: &params_for_task,
                callback: callback.clone(),
                abort_flag: abort_flag.clone(),
                is_background: false,
                wall_clock_timeout_ms: None,
                prior_messages,
                approval_senders,
                steer_rx,
                mcp_tools,
                mcp_pending,
                webllm_pending,
                memory_provider: memory_provider.clone(),
                skip_user_echo: false,
                session_key: params_for_task.session_key.clone(),
                subagents: Some(subagents::SubagentCtx {
                    manager: subagent_manager.clone(),
                    depth: 0,
                }),
                steer_hub: Some(steer_hub.clone()),
            })
            .await;
            steer_hub.end_turn();
            // Steers that reached no safe point (the turn ended first) never go
            // into the next turn: they are handed back to the user as
            // unapplied, and the UI sends them as the next message.
            {
                let mut leftovers = steer_hub.take_leftovers();
                if let Some(rx) = steer_rx_end.lock().await.as_mut() {
                    while let Ok(raw) = rx.try_recv() {
                        let env = steer::SteerEnvelope::decode(&raw);
                        if !env.text.trim().is_empty() || !env.attachments.is_empty() {
                            leftovers.push(env);
                        }
                    }
                }
                for env in leftovers {
                    if let Ok(conn) = db::open_db(&config.db_path) {
                        let _ = steer::inbox_set_status(&conn, &env.id, "unapplied");
                    }
                    event_bus::emit(
                        callback.as_deref(),
                        "steer.unapplied",
                        &serde_json::json!({
                            "id": env.id,
                            "text": env.text,
                            "reason": "turn_ended",
                            // The steer's own session, not necessarily this
                            // turn's (a stale envelope can surface here).
                            "sessionKey": if env.session_key.is_empty() {
                                params_for_task.session_key.clone()
                            } else {
                                env.session_key.clone()
                            },
                        }),
                    );
                }
            }

            match result {
                Ok(turn_result) => {
                    // Free Router turns persist `auto` (no concrete model) as
                    // the session route: the router-resolved model carries no
                    // static tool-capability evidence, so persisting it would
                    // make the next follow-up — in-process or after a resume —
                    // fail the strict tool gate with "tool calling is unknown".
                    // The router re-selects per turn; per-turn pinning (which
                    // vouches for the resolved model) keeps tool-loop
                    // continuity inside a single turn.
                    let (session_provider, session_model) = if turn_result.free_router {
                        (Some("auto".to_string()), None)
                    } else if let Some(route) = &turn_result.session_route {
                        // group:<id> / pin:... re-runs the same routing
                        // policy next turn instead of freezing the concrete
                        // model that happened to answer.
                        (Some(route.clone()), None)
                    } else {
                        (
                            Some(turn_result.provider.clone()),
                            Some(turn_result.model.clone()),
                        )
                    };
                    if let Ok(conn) = db::open_db(&config.db_path) {
                        let saved = matches!(
                            db::save_session_cas_with_retry(
                                &conn,
                                &params_for_task.session_key,
                                "main",
                                &turn_result.messages_json,
                                session_model.as_deref(),
                                session_provider.as_deref(),
                                start_time,
                                Some(&turn_result.usage),
                                base_revision,
                            ),
                            Ok(db::SessionSaveOutcome::Saved)
                        );
                        // Retention (Phase 6), throttled per chat. Only after
                        // the transcript that references this turn's results
                        // is saved; sub-agent sessions run the same helper.
                        if saved {
                            turn_memory::retention::after_turn_saved(
                                &conn,
                                &config.workspace_path,
                                &params_for_task.session_key,
                            );
                        }
                        // Remember the constraints so resumeSession() restores
                        // them instead of defaulting to "unrestricted" — only
                        // when this turn's save committed (a refused stale
                        // save must not overwrite the newer constraints).
                        if let Err(e) = db::save_session_constraints_after_turn(
                            &conn,
                            &params_for_task.session_key,
                            params_for_task.max_turns,
                            params_for_task.allowed_tools_json.as_deref(),
                            saved,
                        ) {
                            eprintln!("failed to persist session tool constraints (resume may widen tools): {e}");
                        }
                    }

                    let mut next_session = session_state;
                    next_session.provider = session_provider;
                    next_session.model = session_model;
                    next_session.messages = turn_result.messages;

                    // Build display JSON before moving session state
                    let display = types::DisplayMessage::from_messages(
                        &next_session.messages,
                        Some(&turn_result.model),
                        Some(&turn_result.usage),
                        chrono::Utc::now().timestamp_millis(),
                    );
                    let display_json =
                        serde_json::to_string(&display).unwrap_or_else(|_| "[]".into());

                    {
                        let mut current = current_session.lock().await;
                        if may_install_current(
                            generation_at_snapshot,
                            session_generation.load(std::sync::atomic::Ordering::SeqCst),
                            current.as_ref().map(|c| c.session_key.as_str()),
                            &next_session.session_key,
                        ) {
                            *current = Some(next_session);
                        }
                    }

                    if let Some(cb) = &callback {
                        let payload = serde_json::json!({
                            "runId": run_id_for_task,
                            "sessionKey": params_for_task.session_key,
                            "provider": turn_result.provider,
                            "model": turn_result.model,
                            "usage": turn_result.usage,
                            "messagesJson": turn_result.messages_json,
                            "displayMessagesJson": display_json,
                        });
                        cb.on_event("agent.completed".into(), payload.to_string());
                    }
                }
                Err(failure) => {
                    let e = &failure.error;
                    // Persist the session row even on error so it appears in
                    // listSessions — but NEVER with an empty message array.
                    //
                    // The previous version wrote "[]" here, which `save_session`
                    // treats as the new full message list: one transient network
                    // failure wiped the user's entire conversation history with
                    // no backup and no way to recover it. Instead, only create
                    // the row when the session does not exist yet; if it does,
                    // leave the stored messages untouched.
                    if let Ok(conn) = db::open_db(&config.db_path) {
                        // The failed turn's billed usage still counts.
                        let _ = db::add_session_usage(
                            &conn,
                            &params_for_task.session_key,
                            "main",
                            &failure.usage,
                            &format!(
                                "failed-turn:{}:{}",
                                params_for_task.session_key, start_time
                            ),
                        );
                        let _ = db::ensure_failed_turn_session_row(
                            &conn,
                            &params_for_task.session_key,
                            "main",
                            params_for_task.provider.as_deref(),
                            start_time,
                        );
                    }

                    if let Some(cb) = &callback {
                        let report = error_taxonomy::report(&e);
                        let payload = serde_json::json!({
                            "runId": run_id_for_task,
                            "sessionKey": params_for_task.session_key,
                            "error": report.message,
                            "errorCategory": report.category.code(),
                            "errorMessage": report.message,
                            "usage": failure.usage,
                        });
                        cb.on_event("agent.error".into(), payload.to_string());
                    }
                }
            }
        });

        Ok(run_id)
    }

    /// Shared parser for the MCP tool catalogue JSON.
    fn parse_mcp_tools(tools_json: &str) -> Result<Vec<types::ToolDefinition>, NativeAgentError> {
        let tool_values: Vec<serde_json::Value> = serde_json::from_str(tools_json)?;
        let mut parsed = Vec::with_capacity(tool_values.len());
        for tool in tool_values {
            let name = tool.get("name").and_then(|v| v.as_str()).ok_or_else(|| {
                NativeAgentError::Agent {
                    msg: "MCP tool is missing 'name'".to_string(),
                }
            })?;
            let description = tool
                .get("description")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let input_schema = tool
                .get("inputSchema")
                .cloned()
                .or_else(|| tool.get("input_schema").cloned())
                .unwrap_or_else(|| serde_json::json!({"type": "object"}));
            let webview_only = tool
                .get("webviewOnly")
                .or_else(|| tool.get("webview_only"))
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let approval_policy = tool
                .get("approvalPolicy")
                .or_else(|| tool.get("approval_policy"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());

            parsed.push(types::ToolDefinition {
                name: name.to_string(),
                description,
                input_schema,
                webview_only,
                approval_policy,
            });
        }
        Ok(parsed)
    }

    fn ensure_no_turn_in_flight(&self, action: &str) -> Result<(), NativeAgentError> {
        if self
            .turn_in_flight
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(NativeAgentError::Agent {
                msg: format!("Cannot {action} while a turn is running — call abort() first."),
            });
        }
        Ok(())
    }

    /// Where a rewind/fork cuts the transcript. See `rewind_session`.
    fn locate_cut(
        messages: &[types::Message],
        keep_user_turns: u32,
        expected_prompt: Option<&str>,
    ) -> Result<usize, NativeAgentError> {
        let Some(expected) = expected_prompt.map(str::trim).filter(|t| !t.is_empty()) else {
            return Ok(types::user_turn_cut_index(messages, keep_user_turns));
        };
        let prompt_text = |m: &types::Message| -> String {
            match &m.content {
                types::MessageContent::Text(t) => t.trim().to_string(),
                types::MessageContent::Blocks(blocks) => blocks
                    .iter()
                    .filter_map(|b| match b {
                        types::ContentBlock::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("")
                    .trim()
                    .to_string(),
            }
        };
        // (index in messages, ordinal among prompts) of every matching prompt.
        let matches: Vec<(usize, u32)> = messages
            .iter()
            .enumerate()
            .filter(|(_, m)| m.is_user_prompt())
            .enumerate()
            .filter(|(_, (_, m))| prompt_text(m) == expected)
            .map(|(ordinal, (index, _))| (index, ordinal as u32))
            .collect();
        matches
            .iter()
            .min_by_key(|(_, ordinal)| (i64::from(*ordinal) - i64::from(keep_user_turns)).abs())
            .map(|(index, _)| *index)
            .ok_or_else(|| NativeAgentError::Agent {
                msg: "The message to edit is not in the stored transcript (it may have been compacted). Start a new branch instead.".to_string(),
            })
    }

    fn set_mcp_tools(&self, tools_json: String) -> Result<u32, NativeAgentError> {
        let parsed = Self::parse_mcp_tools(&tools_json)?;
        let count = parsed.len() as u32;
        self.runtime.block_on(async {
            let mut tools = self.mcp_tools.lock().await;
            *tools = parsed;
        });
        Ok(count)
    }
}

uniffi::setup_scaffolding!();

/// Turn-memory requests from the UI (sent through `subagents` so no new
/// bridge method is needed): `memory.get`, `memory.settings`,
/// `memory.reset`, `memory.turns`, `memory.versions`, `memory.version`,
/// `memory.revert`, `memory.result`. The context tree's settings screen rides the
/// same channel as `ctx.settings`, and the Context Policies workspace as
/// `policy.*` (without this prefix here `policy.get` fell through to the
/// sub-agent manager and failed with `unknown action "policy.get"`).
/// The steer panel's actions (docs/steer/PLAN.bn.md), through the same
/// `subagents` entry point as `memory.*` / `ctx.*`:
/// * `steer.inbox` — steers accepted but never applied (app closed in
///   between, or the turn ended first); marks them `unapplied`.
/// * `steer.dismiss` {id} — the user re-sent or dropped one.
/// * `steer.checklists` — the running turn's per-steer checklists.
/// * `steer.checklist` {id, active} — turn one on or off (default on).
/// * `steer.permission` {mode?: "always_allow"|"ask"} — steer-driven file
///   edits; without `mode` it reads the current one.
fn steer_action(
    config: &types::InitConfig,
    hub: &steer::SteerHub,
    req: &serde_json::Value,
) -> Option<Result<serde_json::Value, NativeAgentError>> {
    let action = req.get("action").and_then(|v| v.as_str())?;
    if !action.starts_with("steer.") {
        return None;
    }
    let conn = match db::open_db(&config.db_path) {
        Ok(c) => c,
        Err(e) => return Some(Err(e)),
    };
    let err = |e: rusqlite::Error| NativeAgentError::Agent { msg: e.to_string() };
    Some(match action {
        "steer.inbox" => steer::inbox_take_unapplied(&conn)
            .map(|rows| serde_json::json!({ "steers": rows }))
            .map_err(err),
        "steer.dismiss" => {
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("");
            steer::inbox_dismiss(&conn, id)
                .map(|_| serde_json::json!({ "ok": true }))
                .map_err(err)
        }
        "steer.checklists" => Ok(serde_json::json!({
            "checklists": hub.checklists().iter().map(|c| serde_json::json!({
                "steerId": c.steer_id,
                "active": c.active,
                "items": c.items.iter().map(|(t, d)| serde_json::json!({"text": t, "done": d})).collect::<Vec<_>>(),
            })).collect::<Vec<_>>()
        })),
        "steer.checklist" => {
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let active = req.get("active").and_then(|v| v.as_bool()).unwrap_or(true);
            Ok(serde_json::json!({ "ok": hub.set_checklist_active(id, active) }))
        }
        "steer.permission" => {
            let mode = req.get("mode").and_then(|v| v.as_str());
            if let Some(m) = mode {
                if !matches!(m, "always_allow" | "ask") {
                    return Some(Err(NativeAgentError::Agent {
                        msg: format!("Unknown steer permission '{m}'."),
                    }));
                }
                if let Err(e) = conn.execute(
                    "INSERT OR REPLACE INTO tool_permissions (tool_name, permission) VALUES (?1, ?2)",
                    rusqlite::params![steer::STEER_EDIT_PERMISSION, m],
                ) {
                    return Some(Err(err(e)));
                }
            }
            let current: String = conn
                .query_row(
                    "SELECT permission FROM tool_permissions WHERE tool_name = ?1",
                    rusqlite::params![steer::STEER_EDIT_PERMISSION],
                    |r| r.get(0),
                )
                .unwrap_or_else(|_| "ask".to_string());
            Ok(serde_json::json!({ "mode": current }))
        }
        other => Err(NativeAgentError::Agent {
            msg: format!("Unknown steer action '{other}'."),
        }),
    })
}

fn memory_request(
    config: &types::InitConfig,
    req: &serde_json::Value,
) -> Option<Result<serde_json::Value, NativeAgentError>> {
    let action = req.get("action").and_then(|v| v.as_str())?;
    if !action.starts_with("memory.")
        && !action.starts_with("ctx.")
        && !action.starts_with("agents.")
        && !action.starts_with("social.")
        && !action.starts_with("policy.")
        && !action.starts_with("analysis.")
    {
        return None;
    }
    let key = req.get("sessionKey").and_then(|v| v.as_str()).unwrap_or("");
    let conn = match db::open_db(&config.db_path) {
        Ok(c) => c,
        Err(e) => return Some(Err(e)),
    };
    Some(memory_action(
        &conn,
        &config.workspace_path,
        key,
        action,
        req,
    ))
}

/// The tool calls of one original turn with their results, for the context
/// card's tree of a summarized range: name, input, result, error.
fn original_calls(messages: &[types::Message]) -> Vec<serde_json::Value> {
    use types::{ContentBlock, MessageContent};
    let mut out: Vec<serde_json::Value> = Vec::new();
    let mut at: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for m in messages {
        let MessageContent::Blocks(blocks) = &m.content else {
            continue;
        };
        for b in blocks {
            match b {
                ContentBlock::ToolUse {
                    id, name, input, ..
                } => {
                    at.insert(id.clone(), out.len());
                    out.push(serde_json::json!({ "toolName": name, "args": input }));
                }
                ContentBlock::ToolResult {
                    tool_use_id,
                    content,
                    is_error,
                } => {
                    if let Some(&i) = at.get(tool_use_id) {
                        let text: String = content.chars().take(4000).collect();
                        out[i]["result"] = serde_json::Value::String(text);
                        out[i]["isError"] = serde_json::Value::Bool(*is_error);
                    }
                }
                _ => {}
            }
        }
    }
    out
}

fn now_millis() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn memory_status_json(conn: &rusqlite::Connection, key: &str) -> serde_json::Value {
    let st = turn_memory::load_status(conn, key);
    serde_json::json!({
        "status": st.status,
        "detail": st.detail,
        "at": st.at,
        "retries": st.retries,
        "message": if st.status == "ok" { serde_json::Value::Null } else { serde_json::json!(turn_memory::commit::PENDING_TEXT) },
    })
}

/// Background summary jobs of a chat for the memory screen: the active one
/// (queued or running) and the most recent ones. Pending work is shown as
/// pending, never as part of the memory.
fn memory_jobs_json(conn: &rusqlite::Connection, key: &str) -> serde_json::Value {
    let recent = turn_memory::jobs::list(conn, key, 8);
    serde_json::json!({
        "active": turn_memory::jobs::active(conn, key),
        "recent": recent,
        "workerRunning": agent_loop::memory_worker::is_running(key),
    })
}

/// One page of a stored result on the memory screen.
const MEMORY_RESULT_PAGE_BYTES: usize = 16_000;

pub(crate) fn memory_action(
    conn: &rusqlite::Connection,
    ws: &str,
    key: &str,
    action: &str,
    req: &serde_json::Value,
) -> Result<serde_json::Value, NativeAgentError> {
    let err = |m: String| NativeAgentError::Database { msg: m };
    Ok(match action {
        "agents.message" => {
            // The swarm's mailbox. A refusal is a value with a reason, so the panel
            // can show why a message did not go instead of an empty row.
            let msg = req
                .get("message")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            agent_hub::send(conn, &msg, now_millis()).map_err(|e| err(e.to_string()))?
        }
        "agents.inbox" => {
            let agent = req.get("agent").and_then(|v| v.as_str()).unwrap_or("");
            agent_hub::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            let now = now_millis();
            let session = req.get("session").and_then(|v| v.as_str());
            let list = agent_hub::inbox_in_session(conn, agent, now, session)
                .map_err(|e| err(e.to_string()))?;
            serde_json::json!({ "messages": list.iter().map(|m| m.to_json(now)).collect::<Vec<_>>() })
        }
        "agents.deliver" => {
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("");
            agent_hub::deliver(conn, id, now_millis()).map_err(|e| err(e.to_string()))?
        }
        "agents.expire" => {
            let n = agent_hub::expire(conn, now_millis()).map_err(|e| err(e.to_string()))?;
            serde_json::json!({ "expired": n })
        }
        "agents.parity" => {
            let main: Vec<String> = req
                .get("tools")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let p = agent_hub::parity(&main);
            serde_json::json!({ "main": p.main, "sub": p.sub, "withheld": p.withheld.iter().map(|(n, why)| serde_json::json!({"tool": n, "why": why})).collect::<Vec<_>>() })
        }
        "social.post" => {
            let post = req.get("post").cloned().unwrap_or(serde_json::Value::Null);
            agent_hub::publish(conn, &post, now_millis()).map_err(|e| err(e.to_string()))?
        }
        "social.feed" => {
            let limit = req.get("limit").and_then(|v| v.as_i64()).unwrap_or(0);
            agent_hub::feed(conn, limit).map_err(|e| err(e.to_string()))?
        }
        "social.like" => {
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("");
            agent_hub::like(conn, id).map_err(|e| err(e.to_string()))?
        }
        a if a.starts_with("policy.") => {
            // TCPE: the Context Policies workspace and the Policy tab.
            context_tree::store::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            context_policy::bridge::action(conn, ws, key, a, req, now_millis()).map_err(err)?
        }
        "ctx.settings" => {
            // The settings screen for the context tree: a read when no patch is
            // sent, a clamped write when one is. `enabled` is the same
            // `ctx_meta` row the engine reads before every request.
            context_tree::store::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            let patch = req
                .get("settings")
                .cloned()
                .unwrap_or(serde_json::Value::Null);
            let empty = patch.is_null() || patch.as_object().map(|o| o.is_empty()).unwrap_or(false);
            if empty {
                let s =
                    context_tree::settings::Settings::load(conn).map_err(|e| err(e.to_string()))?;
                serde_json::json!({ "settings": s.to_json() })
            } else {
                let s = context_tree::settings::Settings::save(conn, &patch)
                    .map_err(|e| err(e.to_string()))?;
                serde_json::json!({ "settings": s.to_json(), "saved": true })
            }
        }
        "ctx.tree" => {
            // The context panel's data: every item of this chat's tree with its
            // state and tokens, the counts, and the policy/model log. The same
            // payload the engine pushes as a `context.tree` event after a request.
            let window = req.get("window").and_then(|v| v.as_u64()).unwrap_or(0);
            context_tree::wiring::snapshot_on(conn, key, None, window, "")
        }
        "ctx.requests" => {
            // The request ledger alone: every model request per turn (how many,
            // tokens full / sent / saved, provider input and output).
            context_tree::request_log::summary(conn, key)
        }
        "analysis.query" => {
            // Analysis / Usage: server-side aggregation over the request
            // ledger, all chats or this chat (scope), with filters. Bounded
            // parts (rows, latency sample, series, facets) are labelled.
            context_tree::request_log::analysis_query(conn, key, req).map_err(err)?
        }
        "ctx.set" => {
            // The checklist in the context panel: the person takes items out of
            // the window or brings them back, through the same batch the model's
            // `ctx set` uses (same refusals for locked items, same log), with
            // `user` as the actor so the "why things left" log says who did it.
            context_tree::store::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            let ops_raw = req.get("ops").cloned().unwrap_or(serde_json::Value::Null);
            // Memory rows (mem/D12, #tags) go to the memory checklist; the rest
            // are the tree's own nodes.
            let (mem_ops, tree_ops): (Vec<serde_json::Value>, Vec<serde_json::Value>) = ops_raw
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .partition(|o| {
                    o.get("id")
                        .and_then(|v| v.as_str())
                        .map(context_tree::memory_checklist::is_memory_id)
                        .unwrap_or(false)
                });
            let mem = if mem_ops.is_empty() {
                None
            } else {
                Some(context_tree::memory_checklist::apply_ops(
                    conn,
                    key,
                    &mem_ops,
                    "user",
                    now_millis(),
                ))
            };
            let ops = context_tree::ops::parse_ops(&serde_json::Value::Array(tree_ops))
                .map_err(|e| err(e))?;
            if ops.is_empty() {
                return match mem {
                    Some(m) => Ok(m),
                    None => Err(err("ctx.set needs at least one op, e.g. [{\"id\":\"turn/t3\",\"action\":\"exclude\"}]".into())),
                };
            }
            let env = context_tree::ops::BatchEnv {
                session_key: key,
                now_ms: now_millis(),
                now_turn: None,
                step: None,
                actor: "user",
                tool: "panel",
            };
            let r = context_tree::ops::apply_batch(conn, &env, &ops, None, false)
                .map_err(|e| err(e.to_string()))?;
            let mut out = r.to_json();
            if let (Some(m), Some(o)) = (mem, out.as_object_mut()) {
                o.insert("memory".into(), m["memory"].clone());
            }
            out
        }
        "ctx.checklist" => {
            // The person's own checklists (store.rs `ucl/…`) and the switch on
            // the model's (`cat/…`, `task/pick`). `op`: create, rename, cap,
            // delete, include, exclude, add, remove. Returns the new lists.
            use context_tree::store as cs;
            cs::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            let now = now_millis();
            let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
            let id = req.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
            let title = req.get("title").and_then(|v| v.as_str());
            let cap = req.get("cap").and_then(|v| v.as_i64());
            let items: Vec<String> = req
                .get("items")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect())
                .unwrap_or_default();
            let mine = id.starts_with(cs::USER_CHECKLIST_PREFIX);
            let res: rusqlite::Result<(bool, String)> = turn_memory::write_tx(conn, |tx| {
                let _ = cs::ensure_session(tx, key, now);
                let out = match op {
                    "create" => {
                        let nid = cs::create_user_checklist(tx, key, title.unwrap_or(""), cap, now)?;
                        if !items.is_empty() {
                            cs::add_checklist_items(tx, key, &nid, &items, now)?;
                        }
                        (true, nid)
                    }
                    "rename" if mine => (cs::update_user_checklist(tx, key, &id, title, None, now)?, id.clone()),
                    "cap" if mine => (cs::update_user_checklist(tx, key, &id, None, Some(cap), now)?, id.clone()),
                    "delete" if mine => (cs::delete_user_checklist(tx, key, &id)?, id.clone()),
                    "include" | "exclude" if !id.is_empty() => {
                        (cs::set_checklist_included(tx, key, &id, op == "include", now)?, id.clone())
                    }
                    "add" if mine => (cs::add_checklist_items(tx, key, &id, &items, now)? > 0, id.clone()),
                    "remove" if mine => (cs::remove_checklist_items(tx, key, &id, &items)? > 0, id.clone()),
                    _ => (false, id.clone()),
                };
                if out.0 {
                    let _ = cs::bump_rev(tx, key, now);
                }
                Ok(out)
            });
            let (ok, nid) = res.map_err(|e: rusqlite::Error| err(e.to_string()))?;
            let nodes = cs::load_nodes(conn, key).unwrap_or_default();
            serde_json::json!({
                "ok": ok,
                "op": op,
                "id": nid,
                "checklists": context_tree::wiring::checklists_json(conn, key, &nodes),
            })
        }
        "ctx.reset" => {
            // Plan §15.4: start this chat's tree again. Every ctx_* row of the
            // session goes (notes, temp summaries, strategy, log); the global
            // settings stay, and the next request re-indexes the transcript.
            context_tree::store::ensure_tables(conn).map_err(|e| err(e.to_string()))?;
            let r = turn_memory::write_tx(conn, |tx| context_tree::store::reset_session(tx, key))
                .map_err(|e: rusqlite::Error| err(e.to_string()))?;
            // Its `.context/` mirror goes with it (only a folder the mirror wrote).
            let mirror_removed = context_tree::mirror::remove_session(ws, key).unwrap_or(false);
            serde_json::json!({
                "reset": true,
                "mirrorRemoved": mirror_removed,
                "removed": {
                    "nodes": r.nodes,
                    "notes": r.notes,
                    "tempSummaries": r.temp_summaries,
                    "strategyVersions": r.strategy_versions,
                    "logRows": r.log_rows,
                }
            })
        }
        "memory.settings" => {
            let s = turn_memory::save_settings(
                ws,
                req.get("settings").unwrap_or(&serde_json::Value::Null),
            );
            serde_json::json!({ "settings": s })
        }
        "memory.reset" => {
            // A reset is a version of its own, so it can be looked at later.
            let v =
                turn_memory::reset_memory(conn, key, "reset from the memory screen", now_millis())
                    .map_err(|e| err(e.to_string()))?;
            // The raw-vs-summary choices named ranges of the old memory.
            let _ = turn_memory::raw_select::clear(conn, key);
            serde_json::json!({ "reset": true, "version": v })
        }
        // Raw-vs-summary selection for summarized turns. Without "range" or
        // "turn" it only reads. {"range":[a,b],"mode":"summary"|"raw"|"both"}
        // sets a range; {"turn":n,"raw":true|false} sends one original turn
        // beside its range summary; {"clear":true} goes back to summaries.
        "memory.raw" => {
            let mem = turn_memory::load_memory(conn, key);
            let mut sel = turn_memory::raw_select::load(conn, key);
            let mut changed = false;
            if req.get("clear").and_then(|v| v.as_bool()).unwrap_or(false) {
                sel = turn_memory::raw_select::RawSelection::default();
                changed = true;
            }
            if let Some(r) = req.get("range").and_then(|v| v.as_array()) {
                let a = r.first().and_then(|v| v.as_u64()).unwrap_or(0) as u32;
                let b = r.get(1).and_then(|v| v.as_u64()).unwrap_or(a as u64) as u32;
                let mode = req
                    .get("mode")
                    .and_then(|v| v.as_str())
                    .unwrap_or(turn_memory::raw_select::SUMMARY);
                if !matches!(mode, "summary" | "raw" | "both") {
                    return Err(err(format!(
                        "mode must be summary, raw or both, not {mode}"
                    )));
                }
                if !mem
                    .segments
                    .iter()
                    .any(|s| s.from_turn == a && s.to_turn == b)
                {
                    return Err(err(format!("no summarized range {a}-{b}")));
                }
                turn_memory::raw_select::set_range(&mut sel, a, b, mode);
                changed = true;
            }
            if let Some(t) = req.get("turn").and_then(|v| v.as_u64()) {
                let t = t as u32;
                let raw = req.get("raw").and_then(|v| v.as_bool()).unwrap_or(true);
                if raw && (t == 0 || t > mem.through_turn) {
                    return Err(err(format!(
                        "turn {t} is not summarized (summaries cover turns 1-{})",
                        mem.through_turn
                    )));
                }
                turn_memory::raw_select::set_turn(&mut sel, t, raw);
                changed = true;
            }
            if changed {
                sel.updated_at = now_millis();
                turn_memory::raw_select::save(conn, key, &sel).map_err(|e| err(e.to_string()))?;
            }
            let plan = turn_memory::raw_select::plan(&mem, &sel);
            serde_json::json!({ "selection": sel, "plan": plan, "changed": changed })
        }
        "memory.turns" => {
            let from = req.get("fromTurn").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
            let to = req
                .get("toTurn")
                .and_then(|v| v.as_u64())
                .unwrap_or(from as u64) as u32;
            // Read from the transcript (source of truth), the archive as a
            // fallback; at most 51 turns per call, the rest reported.
            let end = to.max(from).min(from + 50);
            let src = turn_memory::source::load_source_turns(conn, key, from, end);
            let turns: Vec<serde_json::Value> = src
                .turns
                .iter()
                .map(|(n, m)| serde_json::json!({ "turn": n, "text": turn_memory::render_turn(*n, m), "calls": original_calls(m), "source": src.origins.get(n), "archiveDiffers": src.archive_differs.contains(n) }))
                .collect();
            let unread = if end < to {
                Some(serde_json::json!([end + 1, to]))
            } else {
                None
            };
            serde_json::json!({ "turns": turns, "missing": src.missing, "unread": unread })
        }
        "memory.versions" => {
            serde_json::json!({ "versions": turn_memory::list_versions(conn, key), "status": memory_status_json(conn, key) })
        }
        "memory.version" => {
            let v = req.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
            match turn_memory::load_version(conn, key, v) {
                Some((mem, kind, detail)) => {
                    serde_json::json!({ "version": v, "kind": kind, "detail": detail, "memory": mem, "rendered": turn_memory::render(&mem) })
                }
                None => serde_json::json!({ "version": v, "missing": true }),
            }
        }
        "memory.revert" => {
            // Undo one repair version on top of the live memory.
            let v = req.get("version").and_then(|v| v.as_u64()).unwrap_or(0);
            let Some((_, kind, detail)) = turn_memory::load_version(conn, key, v) else {
                return Ok(
                    serde_json::json!({ "reverted": false, "error": format!("version {} is not in the history (the last {} are kept)", v, turn_memory::KEEP_VERSIONS) }),
                );
            };
            if kind != "repair" {
                return Ok(
                    serde_json::json!({ "reverted": false, "error": format!("version {} is a {}, not a repair; only repairs can be reverted", v, kind) }),
                );
            }
            let cur = turn_memory::load_memory(conn, key);
            let now = now_millis();
            // A background summary built on the memory before the revert must
            // not land on top of it: cancelled (a later turn queues again).
            let _ = turn_memory::jobs::cancel_active(conn, key, "a repair was reverted", now);
            let next = match turn_memory::repair::revert_detail(&cur, &detail, now) {
                Ok(m) => m,
                Err(e) => return Ok(serde_json::json!({ "reverted": false, "error": e })),
            };
            let d2 = detail.clone();
            let rebuild =
                move |latest: &turn_memory::TurnMemory| match turn_memory::repair::revert_detail(
                    latest, &d2, now,
                ) {
                    Ok(m) => turn_memory::commit::Rebuild::Ready(m),
                    Err(e) => turn_memory::commit::Rebuild::Invalid(e),
                };
            let job = turn_memory::commit::CommitJob {
                session_key: key,
                kind: "revert",
                detail: serde_json::json!({ "revertedVersion": v, "change": detail }),
                archive: None,
                now_ms: now,
            };
            match turn_memory::commit::commit(conn, job, cur.version, next, rebuild) {
                turn_memory::commit::CommitOutcome::Saved { version, .. } => {
                    serde_json::json!({ "reverted": true, "version": version })
                }
                turn_memory::commit::CommitOutcome::Pending { reason, .. } => {
                    serde_json::json!({ "reverted": false, "error": format!("the memory changed while reverting; nothing was reverted ({})", reason) })
                }
                turn_memory::commit::CommitOutcome::AlreadyDone { version } => {
                    serde_json::json!({ "reverted": false, "error": format!("the memory is already at version {}; nothing was reverted", version) })
                }
                turn_memory::commit::CommitOutcome::JobLost { reason } => {
                    serde_json::json!({ "reverted": false, "error": reason })
                }
            }
        }
        "memory.retry" => {
            // Run the chat's failed or waiting background summary now.
            let job = turn_memory::jobs::retry_now(conn, key, now_millis())
                .map_err(|e| err(e.to_string()))?;
            serde_json::json!({ "retried": job.is_some(), "jobKey": job, "jobs": memory_jobs_json(conn, key) })
        }
        "memory.jobs" => serde_json::json!({ "jobs": memory_jobs_json(conn, key) }),
        // Retention (Phase 6): a dry run that says what is referenced from
        // where, and a run now. Only unreferenced results are ever pruned.
        "memory.storage" => {
            let policy =
                turn_memory::retention::Policy::from_settings(&turn_memory::load_settings(ws));
            let rep = turn_memory::retention::prune_results(conn, key, policy, now_millis(), true)
                .map_err(err)?;
            serde_json::json!({ "report": rep, "storage": turn_memory::retention::summary(conn, key, policy) })
        }
        "memory.prune" => {
            let policy =
                turn_memory::retention::Policy::from_settings(&turn_memory::load_settings(ws));
            let rep = turn_memory::retention::prune_results(conn, key, policy, now_millis(), false)
                .map_err(err)?;
            serde_json::json!({ "report": rep, "storage": turn_memory::retention::summary(conn, key, policy) })
        }
        "memory.results" => turn_memory::list_results(conn, key),
        "memory.result" => {
            let id = req.get("resultId").and_then(|v| v.as_str()).unwrap_or("");
            match turn_memory::load_result(conn, key, id) {
                Some(r) => {
                    // A page of the raw text from `offset` (bytes, moved back to a
                    // character boundary), so the screen can show all of it.
                    let mut start = (req.get("offset").and_then(|v| v.as_u64()).unwrap_or(0)
                        as usize)
                        .min(r.content.len());
                    while start > 0 && !r.content.is_char_boundary(start) {
                        start -= 1;
                    }
                    let mut end = (start + MEMORY_RESULT_PAGE_BYTES).min(r.content.len());
                    while end < r.content.len() && !r.content.is_char_boundary(end) {
                        end -= 1;
                    }
                    serde_json::json!({
                        "id": r.id, "tool": r.tool_name, "source": r.source, "bytes": r.bytes, "turn": r.turn, "isError": r.is_error,
                        "offset": start, "text": &r.content[start..end], "nextOffset": if end < r.content.len() { serde_json::json!(end) } else { serde_json::Value::Null },
                        "preview": turn_memory::clip(&r.content, 4_000),
                    })
                }
                None => match turn_memory::retention::pruned_info(conn, key, id) {
                    Some((rid, at, reason, bytes)) => {
                        serde_json::json!({ "id": rid, "unavailable": true, "prunedAt": at, "reason": reason, "bytes": bytes })
                    }
                    None => serde_json::json!({ "id": id, "unavailable": true }),
                },
            }
        }
        // A goal changed by the user on the Goals tab: the same validated,
        // replayed path as a goal command typed in the chat, placed at the
        // newest turn so the history stays in order.
        "memory.goal" => {
            let op = req.get("op").and_then(|v| v.as_str()).unwrap_or("");
            if !matches!(op, "create" | "resume" | "complete" | "cancel") {
                return Err(err(format!("unknown goal op {:?}", op)));
            }
            let turn = turn_memory::archive_index(conn, key)
                .iter()
                .filter_map(|t| t.get("turn").and_then(|v| v.as_u64()))
                .max()
                .unwrap_or(0)
                .max(1) as u32;
            let s = |k: &str| {
                req.get(k)
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            let target = s("goalId");
            let proposal = turn_memory::goals::Proposal {
                op: op.to_string(),
                target: if target.is_empty() {
                    None
                } else {
                    Some(target)
                },
                title: s("title"),
                description: s("description"),
                turn,
                origin: turn_memory::goals::ORIGIN_APP.into(),
                evidence: "changed on the Goals tab".into(),
            };
            let (out, _) = turn_memory::goals::apply(conn, key, &[proposal], now_millis())
                .map_err(|e| err(e.to_string()))?;
            let o = out.into_iter().next().unwrap_or_default();
            if !o.applied && o.note != "already recorded" {
                return Err(err(o.note));
            }
            serde_json::json!({ "outcome": o, "goals": goals_json(conn, key) })
        }
        "memory.get" => {
            let mem = turn_memory::load_memory(conn, key);
            serde_json::json!({
                "summarizing": turn_memory::summarizing(key).map(|(f, t)| serde_json::json!({ "fromTurn": f, "toTurn": t })),
                "settings": turn_memory::load_settings(ws),
                "rawSelection": turn_memory::raw_select::load(conn, key),
                "rawPlan": turn_memory::raw_select::plan(&mem, &turn_memory::raw_select::load(conn, key)),
                "memory": mem,
                "version": mem.version,
                "status": memory_status_json(conn, key),
                "versions": turn_memory::list_versions(conn, key),
                "topics": turn_memory::topic_groups(&mem).into_iter().map(|(t, r)| serde_json::json!({ "topic": t, "ranges": r })).collect::<Vec<_>>(),
                "rendered": if mem.through_turn > 0 { turn_memory::render(&mem) } else { String::new() },
                "turns": turn_memory::archive_index(conn, key),
                // Load health (W-11): read from an older version, unreadable, or newer format.
                "recoveredFrom": mem.recovered_from,
                "unreadable": mem.unreadable,
                "fromNewerBuild": mem.from_newer_build(),
                // Background summaries (Phase 4).
                "jobs": memory_jobs_json(conn, key),
                // Deterministic coverage against the transcript (Phase 5).
                "coverage": turn_memory::source::coverage(conn, key, &mem),
                // Context from before turn 1 (an older build's session summary).
                "legacyContext": turn_memory::source::legacy_context(&db::load_session_messages_raw(conn, key).unwrap_or_default()),
                // Stored-result storage and the last cleanup (Phase 6).
                "storage": turn_memory::retention::summary(conn, key, turn_memory::retention::Policy::from_settings(&turn_memory::load_settings(ws))),
                // Goal lifecycle (v6): every goal with its status, the current
                // one, and the newest status changes (voided ones left out).
                "goals": goals_json(conn, key),
                // The newest context assemblies (IDs and numbers only).
                "audit": turn_memory::audit::recent(conn, key, 20).iter().map(turn_memory::audit::event_fields).collect::<Vec<_>>(),
            })
        }
        other => {
            return Err(NativeAgentError::Agent {
                msg: format!("unknown memory action: {}", other),
            })
        }
    })
}

/// `memory.get`'s goals: the replayed state plus the newest 50 events.
fn goals_json(conn: &rusqlite::Connection, key: &str) -> serde_json::Value {
    let st = turn_memory::goals::load_state(conn, key);
    let newest: Vec<_> = st.events.iter().rev().take(50).collect();
    serde_json::json!({
        "currentGoalId": st.current().map(|g| g.goal_id.clone()),
        "goals": st.goals,
        "events": newest,
    })
}

#[cfg(test)]
mod real_provider_smoke_tests;

#[cfg(test)]
mod turn_guard_tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    /// The flag must behave as a strict test-and-set: exactly one of N racing
    /// callers may claim the turn.
    #[test]
    fn only_one_caller_can_claim_a_turn() {
        let flag = Arc::new(AtomicBool::new(false));
        let claim = |f: &Arc<AtomicBool>| {
            f.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
        };
        assert!(claim(&flag), "first caller wins");
        assert!(!claim(&flag), "second caller must be rejected");
        assert!(!claim(&flag), "and stays rejected while in flight");
    }

    /// Drop must release the flag on EVERY exit path, or the agent wedges
    /// permanently into "a turn is already running".
    #[test]
    fn the_guard_releases_the_flag_when_dropped() {
        let flag = Arc::new(AtomicBool::new(true));
        {
            let _g = TurnGuard(flag.clone());
            assert!(flag.load(Ordering::SeqCst));
        }
        assert!(!flag.load(Ordering::SeqCst), "drop must clear the flag");

        // A new turn can be claimed afterwards.
        assert!(flag
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok());
    }

    /// Even an early return / panic-unwind path releases the flag.
    #[test]
    fn a_panicking_task_still_releases_the_flag() {
        let flag = Arc::new(AtomicBool::new(true));
        let f = flag.clone();
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(move || {
            let _g = TurnGuard(f);
            panic!("simulated task failure");
        }));
        assert!(result.is_err(), "the panic must propagate");
        assert!(
            !flag.load(Ordering::SeqCst),
            "the flag must be released during unwind"
        );
    }

    /// Sequential turns must keep working — the guard must not be sticky.
    #[test]
    fn consecutive_turns_are_allowed() {
        let flag = Arc::new(AtomicBool::new(false));
        for i in 0..5 {
            assert!(
                flag.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok(),
                "turn {i} should be claimable"
            );
            drop(TurnGuard(flag.clone()));
        }
    }
}

#[cfg(test)]
mod session_guard_tests {
    use super::*;

    fn run(run_id: &str, session_key: &str) -> types::SkillSession {
        types::SkillSession {
            run_id: run_id.into(),
            session_key: session_key.into(),
            abort_flag: Arc::new(Mutex::new(false)),
            aborting: false,
        }
    }

    /// R-43: double-start keeps both runs registered and cancellable;
    /// finishing one does not unregister the other.
    #[test]
    fn skill_double_start_keeps_both_runs() {
        let mut skills = types::SkillSessions::new();
        register_skill_run(&mut skills, "s1", run("r1", "skill-a")).unwrap();
        register_skill_run(&mut skills, "s1", run("r2", "skill-b")).unwrap();
        assert_eq!(skills["s1"].len(), 2);
        finish_skill_run(&mut skills, "s1", "r1");
        assert_eq!(skills["s1"].len(), 1);
        assert_eq!(skills["s1"][0].run_id, "r2", "second run stays cancellable");
        finish_skill_run(&mut skills, "s1", "r2");
        assert!(!skills.contains_key("s1"));
    }

    #[test]
    fn skill_start_guards_same_session_and_cap() {
        let mut skills = types::SkillSessions::new();
        register_skill_run(&mut skills, "s1", run("r1", "same")).unwrap();
        assert!(
            register_skill_run(&mut skills, "s2", run("r2", "same")).is_err(),
            "two runs on one session key would overwrite each other"
        );
        for i in 0..MAX_RUNS_PER_SKILL {
            register_skill_run(&mut skills, "cap", run(&format!("c{i}"), &format!("k{i}")))
                .unwrap();
        }
        assert!(register_skill_run(&mut skills, "cap", run("cx", "kx")).is_err());
    }

    /// B1 review: end_skill must not unregister the run — it only flags
    /// it aborting. The entry (and the same-session start rejection)
    /// stays until finish_skill_run, so a restart cannot race the old
    /// run's final transcript write on the same session key.
    #[test]
    fn end_skill_keeps_entry_until_finish_and_blocks_same_session_restart() {
        let mut skills = types::SkillSessions::new();
        register_skill_run(&mut skills, "s1", run("r1", "skill-a")).unwrap();

        let flags = abort_skill_runs(&mut skills, "s1");
        assert_eq!(flags.len(), 1, "the run's abort flag is handed out");
        assert_eq!(skills["s1"].len(), 1, "entry stays registered");
        assert!(skills["s1"][0].aborting, "run is marked aborting");
        assert!(
            register_skill_run(&mut skills, "s1", run("r2", "skill-a")).is_err(),
            "same-session restart while aborting must be rejected"
        );
        assert!(
            register_skill_run(&mut skills, "s2", run("r3", "skill-a")).is_err(),
            "…for any skill, the session key is what collides"
        );

        finish_skill_run(&mut skills, "s1", "r1");
        assert!(!skills.contains_key("s1"), "only finish removes the entry");
        register_skill_run(&mut skills, "s1", run("r2", "skill-a"))
            .expect("after finish the session key is free again");
    }

    #[test]
    fn current_install_guards() {
        // No switch mid-turn: install.
        assert!(may_install_current(3, 3, Some("a"), "a"));
        // Switched to another chat mid-turn: do not steal it back.
        assert!(!may_install_current(3, 4, Some("b"), "a"));
        // Cleared mid-turn: do not resurrect.
        assert!(!may_install_current(3, 4, None, "a"));
        // Skill: only into empty/same current.
        assert!(skill_may_install_current(None, "skill-1"));
        assert!(skill_may_install_current(Some("skill-1"), "skill-1"));
        assert!(!skill_may_install_current(Some("chat"), "skill-1"));
    }
}

#[cfg(test)]
mod mcp_result_tests {
    use super::*;

    /// The spec is explicit: a tool's own failure is reported inside the result
    /// with `isError: true`, so the model can see it and self-correct. The
    /// engine took `is_error` as a separate argument and ignored the one in the
    /// payload, turning every forwarded failure into a silent success.
    #[test]
    fn the_is_error_inside_a_call_tool_result_is_honoured() {
        let raw = r#"{"content":[{"type":"text","text":"rate limited"}],"isError":true}"#;
        // Caller forwards the result verbatim and passes false, as is natural.
        let (text, is_error) = normalize_mcp_result(raw, false);
        assert!(is_error, "the inner isError must not be lost");
        assert_eq!(text, "rate limited");
    }

    /// OR, never override: an explicit error from the caller must survive a
    /// result that omits the field.
    #[test]
    fn an_explicit_error_is_never_downgraded() {
        let raw = r#"{"content":[{"type":"text","text":"partial"}]}"#;
        let (_, is_error) = normalize_mcp_result(raw, true);
        assert!(is_error);
        let (_, is_error) = normalize_mcp_result(raw, false);
        assert!(!is_error, "absent isError means success");
    }

    #[test]
    fn text_blocks_are_flattened_instead_of_dumped_as_json() {
        let raw = r#"{"content":[{"type":"text","text":"16C"},{"type":"text","text":"cloudy"}]}"#;
        let (text, is_error) = normalize_mcp_result(raw, false);
        // Previously the model saw the entire JSON blob.
        assert_eq!(text, "16C\ncloudy");
        assert!(
            !text.contains("\"type\""),
            "no raw JSON should leak through"
        );
        assert!(!is_error);
    }

    #[test]
    fn non_text_blocks_are_described_rather_than_dropped() {
        let raw = r#"{"content":[
            {"type":"image","mimeType":"image/png","data":"aGk="},
            {"type":"resource","resource":{"uri":"file:///a.txt","text":"file body"}},
            {"type":"resource","resource":{"uri":"file:///b.bin"}}
        ]}"#;
        let (text, _) = normalize_mcp_result(raw, false);
        assert!(text.contains("[image content returned (image/png)]"));
        assert!(
            text.contains("file body"),
            "textual resources inline their text"
        );
        assert!(text.contains("[resource: file:///b.bin]"));
        // The base64 payload is useless to the model and must not be inlined.
        assert!(!text.contains("aGk="));
    }

    /// structuredContent is where servers put error codes and retry hints, and
    /// the spec does not gate it on isError.
    #[test]
    fn structured_content_survives_even_on_the_error_path() {
        let raw = r#"{"content":[],"isError":true,
                      "structuredContent":{"code":"RATE_LIMITED","retry_after":30}}"#;
        let (text, is_error) = normalize_mcp_result(raw, false);
        assert!(is_error);
        assert!(text.contains("RATE_LIMITED"), "got: {text}");
        assert!(text.contains("retry_after"));
    }

    #[test]
    fn an_empty_content_array_produces_a_readable_message() {
        let (text, is_error) = normalize_mcp_result(r#"{"content":[]}"#, false);
        assert!(!is_error);
        assert_eq!(text, "The MCP tool returned no content.");

        let (text, is_error) = normalize_mcp_result(r#"{"content":[],"isError":true}"#, false);
        assert!(is_error);
        assert!(text.contains("error"), "got: {text}");
        // The model must never be handed an empty string.
        assert!(!text.is_empty());
    }

    /// Backward compatibility: callers already sending plain text or their own
    /// JSON shape must keep working untouched.
    #[test]
    fn non_call_tool_result_payloads_pass_through_unchanged() {
        for raw in [
            "just plain text",
            r#"{"ok":true,"from":"demo lab"}"#,
            r#"[1,2,3]"#,
            "",
        ] {
            let (text, is_error) = normalize_mcp_result(raw, false);
            assert_eq!(text, raw, "payload must be untouched");
            assert!(!is_error);
        }
        // And the explicit flag still applies to them.
        let (_, is_error) = normalize_mcp_result("boom", true);
        assert!(is_error);
    }

    #[test]
    fn unknown_block_types_are_preserved_not_silently_dropped() {
        let raw = r#"{"content":[{"type":"future_kind","payload":{"a":1}}]}"#;
        let (text, _) = normalize_mcp_result(raw, false);
        assert!(text.contains("future_kind"), "got: {text}");
    }
}

/// End-to-end session-continuity tests.
///
/// These drive the real `NativeAgentHandle` (SQLite, workspace, route planning,
/// agent loop, SSE driver) against a local OpenAI-compatible mock provider, and
/// inspect the exact request body each turn sends. That is the only way to prove
/// that "the agent remembers the previous message" holds on the wire.
#[cfg(test)]
mod session_continuity_e2e_tests {
    mod goals;
    mod policy_benchmark;
    mod task_policy;
    use super::*;
    use std::sync::mpsc as std_mpsc;
    use std::time::Duration;

    struct Capture(std_mpsc::Sender<(String, String)>);

    impl NativeEventCallback for Capture {
        fn on_event(&self, event_type: String, payload_json: String) {
            let _ = self.0.send((event_type, payload_json));
        }
    }

    /// Fresh app-sized sandbox: its own DB, workspace and auth file.
    fn sandbox(name: &str) -> types::InitConfig {
        let root = std::env::temp_dir().join(format!("na-e2e-{name}-{}", uuid::Uuid::new_v4()));
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        types::InitConfig {
            db_path: root.join("agent.db").display().to_string(),
            workspace_path: workspace.display().to_string(),
            auth_profiles_path: root.join("auth-profiles.json").display().to_string(),
        }
    }

    /// Scriptable extras the Free Router tests need on top of the default
    /// mock gateway behaviour.
    #[derive(Default)]
    struct MockProviderScript {
        /// Reported in every chat response's `model` field, like a gateway
        /// that names the concrete model the virtual router resolved to.
        response_model: Option<&'static str>,
        /// When set, the FIRST chat response is a tool call to this (unknown)
        /// tool instead of a plain answer, forcing a second loop iteration —
        /// the exact shape that exercises free-router route pinning.
        first_response_tool_call: Option<&'static str>,
        /// Full control: decides each chat reply from the request body.
        /// `Some((tool, args_json))` answers with that tool call, `None`
        /// answers with `text`.
        responder: Option<fn(&serde_json::Value) -> (Option<(String, String)>, String)>,
    }

    /// Mock OpenAI/OpenRouter-compatible provider. Every chat request body is
    /// sent to the returned receiver; streaming requests get an SSE answer,
    /// others JSON. `GET …/models` is answered with an OpenRouter-shaped
    /// catalog whose Free Models Router row is zero-priced and carries real
    /// context/output limits, so the agent's fail-closed context verification
    /// runs against the mock exactly as it would against the live gateway —
    /// the e2e path stays hermetic (no network) without skipping that step.
    fn spawn_mock_provider() -> (String, std_mpsc::Receiver<serde_json::Value>) {
        spawn_mock_provider_with(MockProviderScript::default())
    }

    fn spawn_mock_provider_with(
        script: MockProviderScript,
    ) -> (String, std_mpsc::Receiver<serde_json::Value>) {
        use std::io::{Read, Write};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let (tx, rx) = std_mpsc::channel();
        let chat_count = AtomicUsize::new(0);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut raw: Vec<u8> = Vec::new();
                let mut chunk = [0u8; 4096];
                let request = loop {
                    let count = match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break None,
                        Ok(count) => count,
                    };
                    raw.extend_from_slice(&chunk[..count]);
                    if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&raw[..end]).to_string();
                        let length = headers
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if raw.len() >= end + 4 + length {
                            let request_line =
                                headers.lines().next().unwrap_or_default().to_string();
                            let body = if length > 0 {
                                serde_json::from_slice::<serde_json::Value>(
                                    &raw[end + 4..end + 4 + length],
                                )
                                .ok()
                            } else {
                                None
                            };
                            break Some((request_line, body));
                        }
                    }
                };
                let Some((request_line, body)) = request else {
                    continue;
                };
                let mut parts = request_line.split_whitespace();
                let method = parts.next().unwrap_or_default().to_string();
                let path = parts.next().unwrap_or_default().to_string();

                if method == "GET" && path.trim_end_matches('/').ends_with("/models") {
                    let catalog = serde_json::json!({
                        "data": [
                            {
                                "id": "openrouter/free",
                                "name": "OpenRouter: Free Models Router",
                                "description": "Mocked free virtual router for hermetic e2e tests.",
                                "context_length": 65_536,
                                "top_provider": { "context_length": 65_536, "max_completion_tokens": 4_096 },
                                "architecture": { "input_modalities": ["text"], "output_modalities": ["text"] },
                                "supported_parameters": ["tools"],
                                "isFree": true,
                                "pricing": { "prompt": "0", "completion": "0" }
                            },
                            {
                                "id": "kilo-auto/free",
                                "name": "Kilo Auto Free Router",
                                "description": "Mocked Kilo anonymous free router.",
                                "context_length": 65_536,
                                "top_provider": { "context_length": 65_536, "max_completion_tokens": 4_096 },
                                "architecture": { "input_modalities": ["text"], "output_modalities": ["text"] },
                                "supported_parameters": ["tools"],
                                "isFree": true,
                                "pricing": { "prompt": "0", "completion": "0" }
                            },
                            {
                                "id": "mockrouter/concrete-free",
                                "name": "Concrete model a free router resolved to",
                                "description": "Deliberately has no ':free' suffix and no static tool evidence.",
                                "context_length": 32_768,
                                "top_provider": { "max_completion_tokens": 4_096 },
                                "architecture": { "input_modalities": ["text"], "output_modalities": ["text"] },
                                "supported_parameters": ["tools"],
                                "isFree": true,
                                "pricing": { "prompt": "0", "completion": "0" }
                            },
                            {
                                "id": "chosen/model-x",
                                "name": "Llama 3.3 70B Instruct (free)",
                                "context_length": 131_072,
                                "top_provider": { "max_completion_tokens": 8_192 },
                                "architecture": { "input_modalities": ["text"], "output_modalities": ["text"] },
                                "supported_parameters": ["tools"],
                                "pricing": { "prompt": "0", "completion": "0" }
                            }
                        ]
                    });
                    let payload = catalog.to_string();
                    let wire = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
                        payload.len()
                    );
                    let _ = stream.write_all(wire.as_bytes());
                    continue;
                }

                let Some(body) = body else { continue };
                let streaming = body["stream"] == serde_json::Value::Bool(true);
                let _ = tx.send(body.clone());
                let chat_index = chat_count.fetch_add(1, Ordering::SeqCst);
                let (scripted_tool, reply_text) = match script.responder {
                    Some(responder) => responder(&body),
                    None => (
                        if chat_index == 0 {
                            script
                                .first_response_tool_call
                                .map(|t| (t.to_string(), "{}".to_string()))
                        } else {
                            None
                        },
                        "ok".to_string(),
                    ),
                };
                // "__empty_stream__" = HTTP 200 with only `[DONE]` (what OVHcloud
                // sent on overflow with streaming on); "__empty_finished__" = a
                // stream that finished (finish_reason "stop") with no content.
                if let Some((name, _)) = &scripted_tool {
                    if name == "__empty_stream__" || name == "__empty_finished__" {
                        let mut sse = String::new();
                        if name == "__empty_finished__" {
                            sse.push_str("data: {\"id\":\"e\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
                        }
                        sse.push_str("data: [DONE]\n\n");
                        let wire = if streaming {
                            format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{sse}", sse.len())
                        } else {
                            let json = r#"{"id":"e","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":""},"finish_reason":null}]}"#;
                            format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json}", json.len())
                        };
                        let _ = stream.write_all(wire.as_bytes());
                        continue;
                    }
                }
                // "__http_error__" + "<status>|<json body>" = answer with that HTTP error.
                if let Some((name, args)) = &scripted_tool {
                    if name == "__http_error__" {
                        let (status, body) = args.split_once('|').unwrap_or(("400", "{}"));
                        let wire = format!("HTTP/1.1 {status} Bad Request\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                        let _ = stream.write_all(wire.as_bytes());
                        continue;
                    }
                }
                // "__multi__" + a JSON array of [name, args] = several tool calls in one reply.
                let calls: Vec<(String, String)> = match &scripted_tool {
                    Some((name, args)) if name == "__multi__" => {
                        serde_json::from_str::<Vec<(String, String)>>(args).unwrap_or_default()
                    }
                    Some((name, args)) => vec![(name.clone(), args.clone())],
                    None => vec![],
                };
                let tool_probe = calls.first().map(|(name, _)| name.clone());
                let call_id = format!("call_probe_{}", chat_index + 1);
                let wire_calls: Vec<serde_json::Value> = calls.iter().enumerate().map(|(i, (name, args))| serde_json::json!({
                    "index": i,
                    "id": if i == 0 { call_id.clone() } else { format!("{}_{}", call_id, i) },
                    "type": "function",
                    "function": { "name": name, "arguments": args }
                })).collect();
                let usage = serde_json::json!({ "prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2 });
                // "__length__" + text = the answer was cut off (finish_reason
                // "length"), like a reasoning model that spent its budget.
                let length_cut = matches!(&scripted_tool, Some((name, _)) if name == "__length__");
                let (tool_probe, reply_text) = if length_cut {
                    (
                        None,
                        scripted_tool
                            .as_ref()
                            .map(|(_, t)| t.clone())
                            .unwrap_or_default(),
                    )
                } else {
                    (tool_probe, reply_text)
                };
                let wire_calls = if length_cut { Vec::new() } else { wire_calls };
                let finish_reason = if length_cut {
                    "length"
                } else if tool_probe.is_some() {
                    "tool_calls"
                } else {
                    "stop"
                };
                let (content_type, payload) = if streaming {
                    let first_chunk = if tool_probe.is_some() {
                        serde_json::json!({
                            "model": script.response_model,
                            "choices": [{ "delta": { "tool_calls": wire_calls } }]
                        })
                    } else {
                        serde_json::json!({
                            "model": script.response_model,
                            "choices": [{ "delta": { "content": reply_text } }]
                        })
                    };
                    let final_chunk = serde_json::json!({
                        "model": script.response_model,
                        "choices": [{ "delta": {}, "finish_reason": finish_reason }],
                        "usage": usage
                    });
                    (
                        "text/event-stream",
                        format!("data: {first_chunk}\n\ndata: {final_chunk}\n\ndata: [DONE]\n\n"),
                    )
                } else {
                    let message = if tool_probe.is_some() {
                        let calls: Vec<serde_json::Value> = wire_calls
                            .iter()
                            .map(|c| {
                                let mut c = c.clone();
                                c.as_object_mut().unwrap().remove("index");
                                c
                            })
                            .collect();
                        serde_json::json!({
                            "role": "assistant",
                            "content": null,
                            "tool_calls": calls
                        })
                    } else {
                        serde_json::json!({ "role": "assistant", "content": reply_text })
                    };
                    let response = serde_json::json!({
                        "model": script.response_model,
                        "choices": [{ "message": message, "finish_reason": finish_reason }],
                        "usage": usage
                    });
                    ("application/json", response.to_string())
                };
                let wire = format!("HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nConnection: close\r\n\r\n{payload}");
                let _ = stream.write_all(wire.as_bytes());
            }
        });
        (format!("http://{address}/v1"), rx)
    }

    /// Builds a handle the way the app does on launch, routed to the mock.
    fn launch(
        config: types::InitConfig,
        provider_base: &str,
    ) -> (Arc<NativeAgentHandle>, std_mpsc::Receiver<(String, String)>) {
        let runtime_path = runtime_config::runtime_config_path(&config.workspace_path);
        let handle = NativeAgentHandle::new(config.clone()).unwrap();
        std::fs::write(
            &runtime_path,
            // The Free Router tries Kilo before OpenRouter and its free routes
            // are anonymous, so both gateways must point at the mock or the
            // kilo leg would escape to the real network.
            serde_json::json!({ "providerBaseUrls": { "kilo": provider_base, "openrouter": provider_base } }).to_string(),
        ).unwrap();
        handle
            .set_auth_key(
                "sk-or-test-0000000000".into(),
                "openrouter".into(),
                "api_key".into(),
            )
            .unwrap();
        let (tx, rx) = std_mpsc::channel();
        handle.set_event_callback(Box::new(Capture(tx))).unwrap();
        (handle, rx)
    }

    /// Writes a transcript exactly as an earlier launch would have persisted it.
    fn seed_session(config: &types::InitConfig, session_key: &str, messages: &[types::Message]) {
        let conn = db::open_db(&config.db_path).unwrap();
        db::ensure_schema(&conn).unwrap();
        let now = chrono::Utc::now().timestamp_millis();
        db::save_session(
            &conn,
            session_key,
            "main",
            &serde_json::to_string(messages).unwrap(),
            Some("openrouter/free"),
            Some("openrouter"),
            now,
            None,
        )
        .unwrap();
    }

    fn turn(role: types::Role, text: &str) -> types::Message {
        types::Message {
            role,
            content: types::MessageContent::Text(text.to_string()),
        }
    }

    fn wait_for_turn(rx: &std_mpsc::Receiver<(String, String)>) {
        loop {
            let (event, payload) = rx
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            match event.as_str() {
                "agent.completed" => return,
                "agent.error" => panic!("turn failed: {payload}"),
                _ => {}
            }
        }
    }

    /// The user/assistant text the provider received, in order.
    fn conversation_seen_by_provider(body: &serde_json::Value) -> Vec<(String, String)> {
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "user" || m["role"] == "assistant")
            .map(|m| {
                (
                    m["role"].as_str().unwrap().to_string(),
                    m["content"].as_str().unwrap_or_default().to_string(),
                )
            })
            .collect()
    }

    fn seeded_history() -> Vec<types::Message> {
        vec![
            turn(types::Role::User, "প্রথম প্রশ্ন"),
            turn(types::Role::Assistant, "প্রথম উত্তর"),
            turn(types::Role::User, "দ্বিতীয় প্রশ্ন"),
            turn(types::Role::Assistant, "দ্বিতীয় উত্তর"),
        ]
    }

    fn expected_history_plus(prompt: &str) -> Vec<(String, String)> {
        vec![
            ("user".into(), "প্রথম প্রশ্ন".into()),
            ("assistant".into(), "প্রথম উত্তর".into()),
            ("user".into(), "দ্বিতীয় প্রশ্ন".into()),
            ("assistant".into(), "দ্বিতীয় উত্তর".into()),
            ("user".into(), prompt.into()),
        ]
    }

    /// Restart → resumeSession → followUp (the path the UI takes for a restored
    /// chat). The provider must see the whole stored conversation and the new
    /// prompt, and the saved transcript must grow instead of being replaced.
    #[test]
    fn resumed_chat_sends_full_history_and_saves_it_back() {
        let config = sandbox("resume");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        handle.follow_up("তৃতীয় প্রশ্ন".into()).unwrap();
        wait_for_turn(&events);

        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            expected_history_plus("তৃতীয় প্রশ্ন")
        );

        let conn = db::open_db(&config.db_path).unwrap();
        let stored = db::load_session_messages_raw(&conn, "chat-seed").unwrap();
        assert_eq!(stored.len(), 6, "history must be extended, not replaced");
    }

    /// B1 review (R-43 follow_up race): the generation a turn carries
    /// must be captured WITH the session snapshot, not later at spawn.
    /// Snapshot chat A, switch to chat B, and the snapshot's generation
    /// must already be stale — otherwise the A turn finishing after the
    /// switch would reinstall A over B.
    #[test]
    fn snapshot_generation_goes_stale_on_switch() {
        let config = sandbox("snapshot-generation");
        let (base, _requests) = spawn_mock_provider();
        seed_session(&config, "chat-a", &seeded_history());
        seed_session(&config, "chat-b", &seeded_history());
        let (handle, _events) = launch(config.clone(), &base);

        handle
            .resume_session("chat-a".into(), "main".into(), None, None, None)
            .unwrap();
        let (snapshot, generation_at_snapshot) = handle
            .snapshot_current_session()
            .expect("chat-a is current");
        assert_eq!(snapshot.session_key, "chat-a");

        handle
            .resume_session("chat-b".into(), "main".into(), None, None, None)
            .unwrap();
        let generation_now = handle
            .session_generation
            .load(std::sync::atomic::Ordering::SeqCst);
        assert_ne!(
            generation_at_snapshot, generation_now,
            "switching chats must invalidate the earlier snapshot's generation"
        );
        assert!(
            !may_install_current(
                generation_at_snapshot,
                generation_now,
                Some("chat-b"),
                "chat-a"
            ),
            "the snapshotted turn must not reinstall chat-a over chat-b"
        );
    }

    /// B1 blocking (R-43 rewind race): `follow_up` snapshots the current
    /// session, then `prepare_params` runs before `spawn_main_turn` claims
    /// the turn slot. A rewind landing in that window cuts the stored
    /// transcript and bumps the generation — the stale snapshot must be
    /// REJECTED at spawn, not run: running it would save the pre-rewind
    /// history back over the cut (resurrecting the removed turns) and
    /// reinstall it as current via the same-key override. The user can
    /// simply send again against the rewound transcript.
    #[test]
    fn stale_follow_up_snapshot_after_rewind_is_rejected_not_resurrected() {
        let config = sandbox("rewind-stale-followup");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);
        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();

        // Exactly follow_up's steps, with the rewind interleaved between
        // the snapshot and the spawn (i.e. during prepare_params).
        let (session, generation_at_snapshot) = handle
            .snapshot_current_session()
            .expect("chat-seed is current");
        assert_eq!(session.messages.len(), 4);
        handle
            .rewind_session("chat-seed".into(), 1, Some("দ্বিতীয় প্রশ্ন".into()))
            .unwrap();
        let params = handle
            .prepare_params(session.to_params("তৃতীয় প্রশ্ন".into()))
            .unwrap();
        let session_state =
            handle.session_state_from_params(&params, session.messages.clone());
        let err = handle
            .spawn_main_turn(
                params,
                Some(session.messages),
                session_state,
                generation_at_snapshot,
            )
            .expect_err("a pre-rewind snapshot must not start a turn");
        assert!(
            err.to_string().contains("send it again"),
            "rejection must tell the user they can resend: {err}"
        );
        assert!(
            !handle
                .turn_in_flight
                .load(std::sync::atomic::Ordering::SeqCst),
            "a rejected stale send must not hold the turn slot"
        );
        assert!(
            requests.recv_timeout(Duration::from_millis(800)).is_err(),
            "no provider request may be sent for the stale snapshot"
        );
        // The cut transcript survives in the DB and as current.
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            2,
            "the rewound transcript must not be overwritten by the stale turn"
        );
        let (current, _) = handle.snapshot_current_session().expect("still current");
        assert_eq!(current.messages.len(), 2);

        // Resending the same prompt now works against the rewound history.
        handle.follow_up("তৃতীয় প্রশ্ন".into()).unwrap();
        wait_for_turn(&events);
        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            vec![
                ("user".to_string(), "প্রথম প্রশ্ন".to_string()),
                ("assistant".to_string(), "প্রথম উত্তর".to_string()),
                ("user".to_string(), "তৃতীয় প্রশ্ন".to_string()),
            ]
        );
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            4
        );
    }

    /// Same race through `send_message`'s snapshot path, where the target
    /// chat is not even the current one: the generation is captured, the
    /// stored history is loaded, and a rewind of that same session during
    /// prepare must invalidate the spawn. (Rewinding a non-current session
    /// must therefore bump the generation too.)
    #[test]
    fn stale_send_message_snapshot_after_rewind_is_rejected_not_resurrected() {
        let config = sandbox("rewind-stale-send");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        // Exactly send_message's steps up to the spawn, rewind interleaved.
        let generation_at_snapshot = handle
            .session_generation
            .load(std::sync::atomic::Ordering::SeqCst);
        let prior_messages = stored_history(&config.db_path, "chat-seed").unwrap();
        assert_eq!(prior_messages.len(), 4);
        let params = handle
            .prepare_params(types::SendMessageParams {
                prompt: "নতুন প্রশ্ন".into(),
                session_key: "chat-seed".into(),
                model: Some("openrouter/free".into()),
                provider: Some("openrouter".into()),
                system_prompt: String::new(),
                max_turns: None,
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let session_state =
            handle.session_state_from_params(&params, prior_messages.clone());
        handle
            .rewind_session("chat-seed".into(), 1, Some("দ্বিতীয় প্রশ্ন".into()))
            .unwrap();
        let err = handle
            .spawn_main_turn(
                params,
                Some(prior_messages),
                session_state,
                generation_at_snapshot,
            )
            .expect_err("a pre-rewind snapshot must not start a turn");
        assert!(
            err.to_string().contains("send it again"),
            "rejection must tell the user they can resend: {err}"
        );
        assert!(
            !handle
                .turn_in_flight
                .load(std::sync::atomic::Ordering::SeqCst),
            "a rejected stale send must not hold the turn slot"
        );
        assert!(
            requests.recv_timeout(Duration::from_millis(800)).is_err(),
            "no provider request may be sent for the stale snapshot"
        );
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            2,
            "the rewound transcript must not be overwritten by the stale turn"
        );

        // A fresh send_message for the same chat continues the cut history.
        handle
            .send_message(types::SendMessageParams {
                prompt: "নতুন প্রশ্ন".into(),
                session_key: "chat-seed".into(),
                model: Some("openrouter/free".into()),
                provider: Some("openrouter".into()),
                system_prompt: String::new(),
                max_turns: None,
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        wait_for_turn(&events);
        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            vec![
                ("user".to_string(), "প্রথম প্রশ্ন".to_string()),
                ("assistant".to_string(), "প্রথম উত্তর".to_string()),
                ("user".to_string(), "নতুন প্রশ্ন".to_string()),
            ]
        );
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            4
        );
    }

    /// R-43: a skill runs alongside the main chat; finishing must not steal
    /// `current_session` from the chat the user is in, or the next follow-up
    /// lands in the skill's transcript.
    #[test]
    fn skill_completion_does_not_steal_current_session() {
        let config = sandbox("skill-steal");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);
        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        handle
            .add_skill(
                serde_json::json!({"id":"skill-1","name":"Skill One","model":"openrouter/free"})
                    .to_string(),
            )
            .unwrap();
        handle
            .start_skill(
                "skill-1".into(),
                serde_json::json!({"prompt":"skill কাজ","model":"openrouter/free"}).to_string(),
                Some("openrouter".into()),
            )
            .unwrap();
        // Wait for the skill's completion event specifically.
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("skill must finish");
            if event == "agent.completed" && payload.contains("skill-1") {
                break;
            }
            if event == "agent.error" {
                panic!("skill failed: {payload}");
            }
        }
        // Drain the skill's provider request(s).
        while requests.try_recv().is_ok() {}
        handle.follow_up("তৃতীয় প্রশ্ন".into()).unwrap();
        wait_for_turn(&events);
        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            expected_history_plus("তৃতীয় প্রশ্ন"),
            "follow-up must continue the main chat, not the skill session"
        );
    }

    /// The UI can reach sendMessage() for an existing chat when the restore
    /// state is not ready (e.g. after a failed restore). That must continue the
    /// stored conversation, never replace it with a one-turn transcript.
    #[test]
    fn send_message_on_an_existing_chat_continues_it_instead_of_overwriting() {
        let config = sandbox("send-existing");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        handle
            .send_message(types::SendMessageParams {
                prompt: "নতুন প্রশ্ন".into(),
                session_key: "chat-seed".into(),
                model: Some("openrouter/free".into()),
                provider: Some("openrouter".into()),
                system_prompt: String::new(),
                max_turns: None,
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        wait_for_turn(&events);

        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            expected_history_plus("নতুন প্রশ্ন")
        );
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            6
        );
    }

    /// An empty follow-up must be rejected. Accepting it runs a model turn with
    /// no user message, so the model answers the previous question again.
    #[test]
    fn empty_follow_up_is_rejected_instead_of_running_a_turn_without_a_question() {
        let config = sandbox("empty-followup");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, _events) = launch(config.clone(), &base);

        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        assert!(handle.follow_up("   ".into()).is_err());
        assert!(
            requests.recv_timeout(Duration::from_millis(800)).is_err(),
            "no provider request may be sent"
        );
    }

    /// Like `wait_for_turn`, but returns every non-terminal event payload so
    /// tests can assert on the observability events the loop emits.
    fn wait_for_turn_collecting(
        rx: &std_mpsc::Receiver<(String, String)>,
    ) -> Vec<(String, String)> {
        let mut seen = Vec::new();
        loop {
            let (event, payload) = rx
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            match event.as_str() {
                "agent.completed" => return seen,
                "agent.error" => panic!("turn failed: {payload}"),
                _ => seen.push((event, payload)),
            }
        }
    }

    /// The Free Router resolves `auto` to a concrete free model and pins it for
    /// the rest of the turn's tool loop. That pinned model carries no static
    /// tool-capability evidence (and, on Kilo, may have no `:free` suffix for
    /// the anonymous-auth shortcut), so the strict static gates used to kill
    /// the follow-up iteration with "tool calling is unknown … (not_reported)"
    /// — every tool-bearing question died right after its first model call.
    /// The router's own verified selection must vouch for the model it chose,
    /// keeping the loop on the pinned model instead of erroring.
    #[test]
    fn free_router_tool_loop_pins_the_resolved_model_and_continues() {
        let config = sandbox("free-router-tools");
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: Some("mockrouter/concrete-free"),
            first_response_tool_call: Some("nonexistent_probe"),
            responder: None,
        });
        let (handle, events) = launch(config.clone(), &base);

        handle
            .send_message(types::SendMessageParams {
                prompt: "প্রশ্ন".into(),
                session_key: "chat-free-tools".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(3),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let seen = wait_for_turn_collecting(&events);

        // The router's concrete choice is announced in the event log.
        let pinned = seen
            .iter()
            .find(|(event, _)| event == "provider.route_pinned")
            .map(|(_, payload)| serde_json::from_str::<serde_json::Value>(payload).unwrap())
            .expect("provider.route_pinned event must be emitted");
        assert_eq!(pinned["model"], "mockrouter/concrete-free");
        assert_eq!(pinned["provider"], "kilo");

        // Iteration 1: the anonymous Kilo free router, with tools attached.
        let first = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(first["model"], "kilo-auto/free");
        assert!(
            first["tools"]
                .as_array()
                .map(|tools| !tools.is_empty())
                .unwrap_or(false),
            "the agent's built-in tools must be attached"
        );

        // Iteration 2 (after the tool round-trip): the pinned concrete model.
        let second = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            second["model"], "mockrouter/concrete-free",
            "the follow-up iteration must run on the pinned model, not error out"
        );
        assert!(
            requests.recv_timeout(Duration::from_millis(800)).is_err(),
            "exactly two provider requests expected"
        );

        // A Free Router session persists the router identity, never the
        // concrete model, or the next follow-up would fail the static gates.
        let conn = db::open_db(&config.db_path).unwrap();
        let (stored_provider, stored_model) =
            db::load_session_route(&conn, "chat-free-tools").unwrap();
        assert_eq!(stored_provider.as_deref(), Some("auto"));
        assert_eq!(stored_model, None);
    }

    /// After a restart, a Free Router session must resume through the router
    /// again. Persisting the concrete resolved model made the resumed
    /// follow-up fail the strict tool gate ("tool calling is unknown"),
    /// because the dynamically routed id carries no static evidence.
    #[test]
    fn resumed_free_router_session_routes_through_the_router_again() {
        let config = sandbox("free-router-resume");
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: Some("mockrouter/concrete-free"),
            first_response_tool_call: None,
            responder: None,
        });
        let (handle, events) = launch(config.clone(), &base);

        handle
            .send_message(types::SendMessageParams {
                prompt: "প্রথম প্রশ্ন".into(),
                session_key: "chat-free-resume".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: None,
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        wait_for_turn(&events);
        let first = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(first["model"], "kilo-auto/free");

        // Restart: a fresh handle, then resume the stored session the way the
        // UI does, and ask a follow-up question.
        drop(handle);
        let (handle2, events2) = launch(config.clone(), &base);
        handle2
            .resume_session("chat-free-resume".into(), "main".into(), None, None, None)
            .unwrap();
        handle2.follow_up("দ্বিতীয় প্রশ্ন".into()).unwrap();
        wait_for_turn(&events2);
        let second = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            second["model"], "kilo-auto/free",
            "a resumed Free Router session must re-route via the router, not die on the stale concrete model"
        );
        drop(handle2);
    }

    /// Batch 1 regression: resuming an existing chat with an explicit
    /// selection (what the UI now sends on every submit) must apply that
    /// selection exactly — pin/plain/group/auto — and an empty model must
    /// clear the stale stored model instead of reviving it. Only a resume
    /// with no provider (opening the chat) restores the stored route.
    #[test]
    fn resume_with_explicit_selection_applies_it_and_clears_stale_model() {
        let config = sandbox("resume-explicit-selection");
        let (base, requests) = spawn_mock_provider();
        // Stored route from an earlier auto/Kilo-era turn.
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        let route = |handle: &Arc<NativeAgentHandle>| {
            let (snapshot, _) = handle.snapshot_current_session().expect("session is current");
            (snapshot.provider.clone(), snapshot.model.clone())
        };

        // Pin: provider string carries account+model, model field empty.
        handle
            .resume_session(
                "chat-seed".into(),
                "main".into(),
                None,
                Some("pin:openrouter@acc-1/chosen/model".into()),
                Some(String::new()),
            )
            .unwrap();
        assert_eq!(
            route(&handle),
            (Some("pin:openrouter@acc-1/chosen/model".into()), None),
            "pin must apply exactly and the stale stored model must be cleared"
        );

        // Group: same, empty model clears.
        handle
            .resume_session(
                "chat-seed".into(),
                "main".into(),
                None,
                Some("group:cheapest".into()),
                Some(String::new()),
            )
            .unwrap();
        assert_eq!(route(&handle), (Some("group:cheapest".into()), None));

        // Auto: empty model clears, never the stored concrete model.
        handle
            .resume_session(
                "chat-seed".into(),
                "main".into(),
                None,
                Some("auto".into()),
                Some(String::new()),
            )
            .unwrap();
        assert_eq!(route(&handle), (Some("auto".into()), None));

        // Plain provider with no model passed: also clears (None clears).
        handle
            .resume_session(
                "chat-seed".into(),
                "main".into(),
                None,
                Some("anthropic".into()),
                None,
            )
            .unwrap();
        assert_eq!(route(&handle), (Some("anthropic".into()), None));

        // No provider at all (opening the chat): stored route restored.
        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        assert_eq!(
            route(&handle),
            (Some("openrouter".into()), Some("openrouter/free".into()))
        );

        // Plain selection end to end through the mock provider: the request
        // carries exactly the chosen model, not the stored one or Kilo free.
        handle
            .resume_session(
                "chat-seed".into(),
                "main".into(),
                None,
                Some("openrouter".into()),
                Some("chosen/model-x".into()),
            )
            .unwrap();
        assert_eq!(
            route(&handle),
            (Some("openrouter".into()), Some("chosen/model-x".into()))
        );
        // The mock catalog has no tool evidence for the chosen model; seed
        // it the way a catalog refresh would, so the strict gate passes.
        let runtime_path = runtime_config::runtime_config_path(&config.workspace_path);
        std::fs::write(
            &runtime_path,
            serde_json::json!({
                "providerBaseUrls": { "kilo": base, "openrouter": base },
                "providerToolCapabilities": { "openrouter": { "chosen/model-x": true } }
            })
            .to_string(),
        )
        .unwrap();
        handle.follow_up("next question".into()).unwrap();
        wait_for_turn(&events);
        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(body["model"], "chosen/model-x");
    }

    // ── Edit / regenerate / branch / multimodal (agent-improved) ────────────

    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    /// Editing the second prompt: rewind to one kept turn, then follow up with
    /// the edited text. The provider must see turn one plus the edit — not the
    /// old second exchange — and the stored transcript must match.
    #[test]
    fn rewind_then_follow_up_replaces_the_edited_turn() {
        let config = sandbox("rewind");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        let report: serde_json::Value = serde_json::from_str(
            &handle
                .rewind_session("chat-seed".into(), 1, Some("দ্বিতীয় প্রশ্ন".into()))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(report["removedMessages"], 2);
        assert_eq!(report["keptUserTurns"], 1);

        handle.follow_up("দ্বিতীয় প্রশ্ন (সম্পাদিত)".into()).unwrap();
        wait_for_turn(&events);

        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body),
            vec![
                ("user".to_string(), "প্রথম প্রশ্ন".to_string()),
                ("assistant".to_string(), "প্রথম উত্তর".to_string()),
                ("user".to_string(), "দ্বিতীয় প্রশ্ন (সম্পাদিত)".to_string()),
            ]
        );
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            4
        );
    }

    /// A stale expected prompt must not cut anything.
    #[test]
    fn rewind_with_unknown_prompt_changes_nothing() {
        let config = sandbox("rewind-miss");
        let (base, _requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, _events) = launch(config.clone(), &base);
        assert!(handle
            .rewind_session("chat-seed".into(), 1, Some("never said".into()))
            .is_err());
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            4
        );
    }

    /// Regenerate the last answer = rewind to before the last prompt, then
    /// send that prompt again.
    #[test]
    fn rewind_zero_turns_empties_and_keeps_the_row() {
        let config = sandbox("rewind-zero");
        let (base, _requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, _events) = launch(config.clone(), &base);
        handle.rewind_session("chat-seed".into(), 0, None).unwrap();
        let conn = db::open_db(&config.db_path).unwrap();
        assert!(db::load_session_messages_raw(&conn, "chat-seed")
            .unwrap()
            .is_empty());
        assert!(db::session_exists(&conn, "chat-seed").unwrap());
    }

    /// A fork copies the cut transcript and constraints to a new key and never
    /// touches the source.
    #[test]
    fn fork_session_branches_without_touching_the_source() {
        let config = sandbox("fork");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        {
            let conn = db::open_db(&config.db_path).unwrap();
            db::save_session_constraints(&conn, "chat-seed", Some(7), Some("[\"read_file\"]"))
                .unwrap();
        }
        let (handle, events) = launch(config.clone(), &base);

        let report: serde_json::Value = serde_json::from_str(
            &handle
                .fork_session(
                    "chat-seed".into(),
                    Some("chat-branch".into()),
                    Some(1),
                    None,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(report["sessionKey"], "chat-branch");
        assert_eq!(report["keptMessages"], 2);

        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-seed")
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-branch")
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            db::load_session_constraints(&conn, "chat-branch").unwrap(),
            (Some(7), Some("[\"read_file\"]".to_string()))
        );
        // Forking onto an existing key is refused.
        assert!(handle
            .fork_session("chat-seed".into(), Some("chat-branch".into()), None, None)
            .is_err());

        handle
            .resume_session("chat-branch".into(), "main".into(), None, None, None)
            .unwrap();
        handle.follow_up("শাখার প্রশ্ন".into()).unwrap();
        wait_for_turn(&events);
        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(
            conversation_seen_by_provider(&body).last().unwrap(),
            &("user".to_string(), "শাখার প্রশ্ন".to_string())
        );
        assert_eq!(conversation_seen_by_provider(&body).len(), 3);
    }

    /// An image attachment reaches an OpenAI-compatible provider as an
    /// image_url data URL next to the text, and history shows a marker.
    #[test]
    fn follow_up_with_image_attachment_sends_multimodal_content() {
        let config = sandbox("image");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, events) = launch(config.clone(), &base);

        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        let attachments =
            serde_json::json!([{ "type": "image", "mediaType": "image/png", "data": PNG_1X1 }])
                .to_string();
        handle
            .follow_up_with_attachments("এই ছবিতে কী?".into(), Some(attachments))
            .unwrap();
        wait_for_turn(&events);

        let body = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        let last = body["messages"].as_array().unwrap().last().unwrap().clone();
        assert_eq!(last["role"], "user");
        let parts = last["content"]
            .as_array()
            .expect("multimodal content array");
        assert_eq!(parts[0]["type"], "text");
        assert_eq!(parts[0]["text"], "এই ছবিতে কী?");
        assert_eq!(parts[1]["type"], "image_url");
        assert_eq!(
            parts[1]["image_url"]["url"],
            format!("data:image/png;base64,{PNG_1X1}")
        );

        let history: serde_json::Value =
            serde_json::from_str(&handle.load_session("chat-seed".into()).unwrap()).unwrap();
        let shown = history
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["role"] == "user")
            .last()
            .unwrap()["text"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(
            shown.contains("এই ছবিতে কী?") && shown.contains("[1 image attached]"),
            "{shown}"
        );
    }

    /// Malformed attachments are refused before any request is made.
    #[test]
    fn invalid_attachments_are_rejected_up_front() {
        let config = sandbox("image-bad");
        let (base, requests) = spawn_mock_provider();
        seed_session(&config, "chat-seed", &seeded_history());
        let (handle, _events) = launch(config.clone(), &base);
        handle
            .resume_session("chat-seed".into(), "main".into(), None, None, None)
            .unwrap();
        for bad in [
            r#"[{"type":"image","mediaType":"image/tiff","data":"AAAA"}]"#,
            r#"[{"type":"image","mediaType":"image/png","data":"not base64!"}]"#,
            r#"[{"type":"video","data":"AAAA"}]"#,
            r#"{"type":"image"}"#,
        ] {
            assert!(
                handle
                    .follow_up_with_attachments("x".into(), Some(bad.into()))
                    .is_err(),
                "{bad}"
            );
        }
        assert!(
            requests.recv_timeout(Duration::from_millis(600)).is_err(),
            "no provider request may be sent"
        );
    }

    #[test]
    fn engine_features_advertise_the_new_apis() {
        let config = sandbox("features");
        let (base, _requests) = spawn_mock_provider();
        let (handle, _events) = launch(config, &base);
        let features: serde_json::Value =
            serde_json::from_str(&handle.get_engine_features()).unwrap();
        let list: Vec<&str> = features["features"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        for name in [
            "attachments",
            "approvalWithArgs",
            "rewindSession",
            "forkSession",
            "uiTools",
            "contextTree",
            "contextPolicy",
            "steer",
        ] {
            assert!(list.contains(&name), "{name} missing");
        }
    }

    #[test]
    fn policy_actions_reach_the_policy_handler_through_the_subagents_entry_point() {
        // Regression: the app calls `policy.*` through `NativeAgentHandle::subagents`
        // (the same entry point as `ctx.*` and `memory.*`). `memory_request` did not
        // route the `policy.` prefix, so `policy.get` fell through to the sub-agent
        // manager and the Policy tab showed `unknown action "policy.get"`.
        let config = sandbox("policy-entry");
        let (base, _requests) = spawn_mock_provider();
        let (handle, _events) = launch(config, &base);
        let got: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(r#"{"action":"policy.get","sessionKey":"chat-1"}"#.to_string())
                .expect("policy.get must be answered"),
        )
        .unwrap();
        assert!(got.get("error").is_none(), "policy.get failed: {got}");
        assert!(
            got.get("settings").is_some(),
            "policy.get has no settings: {got}"
        );
        assert!(
            got.get("registry").is_some(),
            "policy.get has no registry: {got}"
        );
        for action in ["policy.metrics", "policy.proposals"] {
            let out = handle
                .subagents(format!(r#"{{"action":"{action}","sessionKey":"chat-1"}}"#))
                .unwrap_or_else(|e| panic!("{action} failed: {e:?}"));
            assert!(!out.contains("unknown action"), "{action}: {out}");
        }
        let v: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(
                    r#"{"action":"policy.validate","sessionKey":"chat-1","rules":{"version":1,"rules":[]}}"#
                        .to_string(),
                )
                .unwrap(),
        )
        .unwrap();
        assert!(v.get("valid").is_some(), "policy.validate: {v}");
    }

    #[test]
    fn policy_actions_are_routed_validate_save_pin_preview_and_proposals() {
        let config = sandbox("policy-actions");
        let conn = db::open_db(&config.db_path).unwrap();
        let ws = config.workspace_path.clone();
        let _ = std::fs::remove_file(context_policy::store::rules_path(&ws));
        let got =
            memory_action(&conn, &ws, "chat-p", "policy.get", &serde_json::json!({})).unwrap();
        assert_eq!(got["registry"].as_array().unwrap().len(), 7);
        assert_eq!(got["rulesOrigin"], "builtin");
        assert_eq!(got["settings"]["policy_mode"], "off");
        assert!(got["pin"].is_null());
        // A wrong rule file is refused with every error and never written.
        let bad = serde_json::json!({"version": 1, "rules": [{"id": "R_A", "priority": 5000, "if": "request.nope == 1", "then": {"policy": "T9"}}]});
        let v = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.validate",
            &serde_json::json!({"rules": bad}),
        )
        .unwrap();
        assert_eq!(v["valid"], false);
        assert_eq!(v["errors"].as_array().unwrap().len(), 3, "{}", v["errors"]);
        let good = serde_json::json!({"version": 1, "rules": [
            {"id": "R_DEVICE_SIMPLE", "priority": 100, "if": {"all": ["request.category == \"device_action\"", "request.has_reference == false"]}, "then": {"policy": "T1"}}
        ]});
        let saved = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.save",
            &serde_json::json!({"rules": good}),
        )
        .unwrap();
        assert_eq!(saved["saved"], true, "{saved}");
        let before = std::fs::read(context_policy::store::rules_path(&ws)).unwrap();
        let refused = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.save",
            &serde_json::json!({"rules": bad}),
        )
        .unwrap();
        assert_eq!(refused["saved"], false);
        assert_eq!(
            std::fs::read(context_policy::store::rules_path(&ws)).unwrap(),
            before,
            "the old file is untouched"
        );
        // Pin and unpin.
        assert!(memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.pin",
            &serde_json::json!({"policy": "T9"})
        )
        .is_err());
        let pin = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.pin",
            &serde_json::json!({"policy": "T5", "params": {"recent_turns": 3}}),
        )
        .unwrap();
        assert_eq!(pin["pin"]["policy"], "T5");
        assert_eq!(
            memory_action(&conn, &ws, "chat-p", "policy.get", &serde_json::json!({})).unwrap()
                ["pin"]["policy"],
            "T5"
        );
        assert_eq!(
            memory_action(&conn, &ws, "chat-p", "policy.unpin", &serde_json::json!({})).unwrap()
                ["unpinned"],
            true
        );
        // Preview: the saved rule matches a torch request in auto mode.
        let p = memory_action(&conn, &ws, "chat-p", "policy.preview", &serde_json::json!({"request": "turn the torch on", "tool": "device__torch_on", "mode": "auto"})).unwrap();
        assert_eq!(p["rule"], "R_DEVICE_SIMPLE", "{p}");
        assert_eq!(p["policy"], "T1");
        assert_eq!(p["source"], "rule");
        assert_eq!(p["facts"]["request.category"], "device_action");
        let off = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.preview",
            &serde_json::json!({"request": "turn the torch on", "tool": "device__torch_on"}),
        )
        .unwrap();
        assert_eq!(off["policy"], "T7", "mode off is always T7");
        // A proposal is never active until approved, and approving validates again.
        let rule = serde_json::json!({"id": "R_HISTORY", "priority": 90, "if": "request.requires_history == true", "then": {"policy": "T5"}});
        let id =
            context_policy::store::add_proposal(&conn, "chat-p", &rule, &serde_json::json!([]), 1)
                .unwrap();
        let list = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.proposals",
            &serde_json::json!({"status": "proposed"}),
        )
        .unwrap();
        assert_eq!(list["proposals"].as_array().unwrap().len(), 1);
        let ok = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.approve",
            &serde_json::json!({"id": id}),
        )
        .unwrap();
        assert_eq!(ok["approved"], true, "{ok}");
        assert_eq!(context_policy::store::load_rules(&ws).set.rules.len(), 2);
        let dup =
            context_policy::store::add_proposal(&conn, "chat-p", &rule, &serde_json::json!([]), 2)
                .unwrap();
        let no = memory_action(
            &conn,
            &ws,
            "chat-p",
            "policy.approve",
            &serde_json::json!({"id": dup}),
        )
        .unwrap();
        assert_eq!(no["approved"], false, "a duplicate rule id is refused");
        assert_eq!(
            memory_action(
                &conn,
                &ws,
                "chat-p",
                "policy.reject",
                &serde_json::json!({"id": dup})
            )
            .unwrap()["rejected"],
            true
        );
        let _ = std::fs::remove_file(context_policy::store::rules_path(&ws));
    }

    #[test]
    fn approval_with_args_rejects_non_object_and_unknown_ids() {
        let config = sandbox("approval-args");
        let (base, _requests) = spawn_mock_provider();
        let (handle, _events) = launch(config, &base);
        assert!(handle
            .respond_to_approval_with_args("x".into(), true, None, Some("[1,2]".into()))
            .is_err());
        assert_eq!(
            handle
                .respond_to_approval_with_args("nope".into(), true, None, Some("{\"a\":1}".into()))
                .unwrap(),
            false
        );
    }

    #[test]
    fn remove_mcp_tools_drops_only_named_tools() {
        let config = sandbox("ui-tools");
        let (base, _requests) = spawn_mock_provider();
        let (handle, _events) = launch(config, &base);
        let tools = serde_json::json!([
            { "name": "ui__ask_user", "description": "Ask", "inputSchema": { "type": "object" } },
            { "name": "mcp__srv__x", "description": "X", "inputSchema": { "type": "object" } }
        ])
        .to_string();
        assert_eq!(handle.start_mcp(tools).unwrap(), 2);
        assert_eq!(
            handle
                .remove_mcp_tools("[\"ui__ask_user\"]".into())
                .unwrap(),
            1
        );
        let ui = serde_json::json!([
            { "name": "ui__ask_user", "description": "Ask v2", "inputSchema": { "type": "object" } }
        ])
        .to_string();
        assert_eq!(handle.start_mcp(ui.clone()).unwrap(), 2);
        assert_eq!(
            handle.start_mcp(ui).unwrap(),
            2,
            "same name replaces, never duplicates"
        );
    }

    // ── Sub-agents through the real agent loop and the mock provider ──

    /// Mock replies: the sub-agent (recognised by its system prompt) answers
    /// with a report; the parent first calls spawn_subagent, then answers
    /// with the tool result it got back.
    fn subagent_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let system = messages
            .iter()
            .find(|m| m["role"] == "system")
            .map(|m| m["content"].to_string())
            .unwrap_or_default();
        if system.contains("a sub-agent. Another agent delegated") {
            return (None, "CHILD-REPORT: found 3 files".into());
        }
        let tool_result = messages
            .iter()
            .rev()
            .find(|m| m["role"] == "tool")
            .map(|m| m["content"].as_str().unwrap_or_default().to_string());
        match tool_result {
            None => (
                Some((
                    "spawn_subagent".into(),
                    serde_json::json!({
                        "task": "List the markdown files and report how many there are.",
                        "name": "Researcher",
                        "tools": ["list_files", "read_file", "ui__show_card"],
                        "memory": "private"
                    })
                    .to_string(),
                )),
                String::new(),
            ),
            Some(result) => (None, format!("PARENT-SAW: {result}")),
        }
    }

    #[test]
    fn subagent_spawned_by_the_main_agent_runs_and_reports_back() {
        let config = sandbox("subagent-e2e");
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(subagent_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        // This test checks the depth-1 case (no nested spawning). The default
        // is 2 now, so it sets depth 1 itself; the assertions are unchanged.
        handle
            .subagents(r#"{"action":"settings","settings":{"maxDepth":1}}"#.into())
            .unwrap();

        handle
            .send_message(types::SendMessageParams {
                prompt: "Delegate the file count.".into(),
                session_key: "chat-sub".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: "MAIN-PROMPT".into(),
                max_turns: Some(5),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let seen = wait_for_turn_collecting(&events);
        let names: Vec<&str> = seen.iter().map(|(e, _)| e.as_str()).collect();
        for expected in [
            "subagent.started",
            "subagent.step",
            "subagent.usage",
            "subagent.finished",
        ] {
            assert!(names.contains(&expected), "missing {expected} in {names:?}");
        }
        let started: serde_json::Value = seen
            .iter()
            .find(|(e, _)| e == "subagent.started")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .unwrap();
        assert_eq!(started["name"], "researcher");
        assert_eq!(started["parentSessionKey"], "chat-sub");
        assert_eq!(started["depth"], 1);
        assert_eq!(
            started["tools"],
            serde_json::json!(["list_files", "read_file"]),
            "ui__ tools are never delegated"
        );

        // Collect every provider request: the parent offered the tools and
        // the delegation guide; the child got neither the tools nor the chat.
        let mut bodies = Vec::new();
        while let Ok(body) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(body);
        }
        let tool_names = |b: &serde_json::Value| -> Vec<String> {
            b["tools"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .filter_map(|t| t["function"]["name"].as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default()
        };
        let system_of = |b: &serde_json::Value| {
            b["messages"][0]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        };
        let parent_first = bodies
            .iter()
            .find(|b| system_of(b).starts_with("MAIN-PROMPT"))
            .expect("parent request");
        assert!(tool_names(parent_first).contains(&"spawn_subagent".to_string()));
        assert!(system_of(parent_first).contains("## Delegating to sub-agents"));
        let child = bodies
            .iter()
            .find(|b| system_of(b).contains("a sub-agent. Another agent delegated"))
            .expect("child request");
        let child_tools = tool_names(child);
        assert!(child_tools.contains(&"list_files".to_string()));
        assert!(
            !child_tools.iter().any(|t| t.contains("subagent")),
            "depth 1: no nested spawning, got {child_tools:?}"
        );
        assert!(
            !child.to_string().contains("Delegate the file count."),
            "child must not see the parent chat"
        );

        // The parent got the child's report as the tool result.
        let last_parent = bodies
            .iter()
            .rev()
            .find(|b| system_of(b).starts_with("MAIN-PROMPT"))
            .unwrap();
        assert!(last_parent
            .to_string()
            .contains("CHILD-REPORT: found 3 files"));

        // The sub-agent's transcript is saved, hidden from the main chat list.
        let list: serde_json::Value =
            serde_json::from_str(&handle.subagents(r#"{"action":"list"}"#.into()).unwrap())
                .unwrap();
        let rec = &list["subagents"][0];
        assert_eq!(rec["status"], "finished");
        assert!(rec["result"].as_str().unwrap().contains("CHILD-REPORT"));
        let detail: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(serde_json::json!({"action": "get", "id": rec["id"]}).to_string())
                .unwrap(),
        )
        .unwrap();
        assert!(detail["transcript"].as_array().unwrap().len() >= 2);
        let conn = db::open_db(&config.db_path).unwrap();
        let main_sessions = db::list_sessions(&conn, "main").unwrap();
        assert!(main_sessions.contains("chat-sub") && !main_sessions.contains("subagent:"));
        assert!(db::list_sessions(&conn, "subagent")
            .unwrap()
            .contains("subagent:"));
        assert!(handle.get_engine_features().contains("subagents"));
    }
    /// The sub-agent reads a file far bigger than its compaction threshold;
    /// the parent only delegates. Anything else (a summary request) gets text.
    fn compaction_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let system = messages
            .iter()
            .find(|m| m["role"] == "system")
            .map(|m| m["content"].to_string())
            .unwrap_or_default();
        let tool_results = messages.iter().filter(|m| m["role"] == "tool").count();
        if system.contains("a sub-agent. Another agent delegated") {
            return match tool_results {
                0 => (
                    Some((
                        "read_file".into(),
                        serde_json::json!({"path": "big.txt"}).to_string(),
                    )),
                    String::new(),
                ),
                1 => (
                    Some((
                        "read_file".into(),
                        serde_json::json!({"path": "big2.txt"}).to_string(),
                    )),
                    String::new(),
                ),
                _ => (None, "CHILD-DONE: read both".into()),
            };
        }
        if system.starts_with("\"MAIN-PROMPT") {
            return match tool_results {
                0 => (Some(("spawn_subagent".into(), serde_json::json!({"task": "Read big.txt and say what it is.", "name": "Reader", "tools": ["read_file"]}).to_string())), String::new()),
                _ => (None, "PARENT-DONE".into()),
            };
        }
        (
            None,
            "Summary: the agent read big.txt, a long list of numbered lines.".into(),
        )
    }

    fn run_compaction_case(
        name: &str,
        settings: serde_json::Value,
    ) -> (
        Vec<(String, String)>,
        Vec<serde_json::Value>,
        serde_json::Value,
    ) {
        let config = sandbox(name);
        let big: String = (0..3000)
            .map(|i| format!("line {i:05} of the big file with some words\n"))
            .collect();
        std::fs::write(
            std::path::Path::new(&config.workspace_path).join("big.txt"),
            &big,
        )
        .unwrap();
        std::fs::write(
            std::path::Path::new(&config.workspace_path).join("big2.txt"),
            &big,
        )
        .unwrap();
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(compaction_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .subagents(serde_json::json!({"action": "settings", "settings": settings}).to_string())
            .unwrap();
        handle
            .send_message(types::SendMessageParams {
                prompt: "Delegate reading big.txt.".into(),
                session_key: "chat-compact".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: "MAIN-PROMPT".into(),
                max_turns: Some(6),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let seen = wait_for_turn_collecting(&events);
        let mut bodies = Vec::new();
        while let Ok(body) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(body);
        }
        let list: serde_json::Value =
            serde_json::from_str(&handle.subagents(r#"{"action":"list"}"#.into()).unwrap())
                .unwrap();
        (seen, bodies, list["subagents"][0].clone())
    }

    fn child_bodies(bodies: &[serde_json::Value]) -> Vec<&serde_json::Value> {
        bodies
            .iter()
            .filter(|b| {
                b["messages"][0]["content"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("a sub-agent. Another agent delegated")
            })
            .collect()
    }

    #[test]
    fn auto_compaction_runs_for_a_sub_agent_past_its_threshold() {
        let (seen, bodies, rec) = run_compaction_case(
            "subagent-compact-on",
            serde_json::json!({"autoCompact": true, "compactThresholdPercent": 10}),
        );
        let names: Vec<&str> = seen.iter().map(|(e, _)| e.as_str()).collect();
        let compaction: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "subagent.compaction")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect();
        assert!(
            compaction
                .iter()
                .any(|c| c["compaction"]["phase"] == "started"
                    && c["compaction"]["thresholdPercent"] == 10),
            "{names:?}"
        );
        let done: Vec<&serde_json::Value> = compaction
            .iter()
            .filter(|c| c["compaction"]["phase"] == "done")
            .collect();
        assert!(!done.is_empty(), "the sub-agent compacted: {compaction:?}");
        assert_eq!(done[0]["name"], "reader");
        assert!(rec["compactions"].as_u64().unwrap() >= 1, "{rec}");
        assert!(rec["lastCompaction"]["kind"].is_string(), "{rec}");
        assert!(rec["contextStatus"]["compactAtTokens"].as_u64().unwrap() > 0);
        // What the model got after the read is smaller than the file.
        let child = child_bodies(&bodies);
        let tools_in = |b: &serde_json::Value| {
            b["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["role"] == "tool")
                .map(|m| m["content"].as_str().unwrap_or_default().len())
                .collect::<Vec<usize>>()
        };
        let after = child
            .iter()
            .find(|b| tools_in(b).len() == 2)
            .expect("the request after both reads");
        let sizes = tools_in(after);
        eprintln!("tool result sizes after both reads: {sizes:?}");
        assert!(
            sizes[0] < sizes[1] / 4,
            "the older read was compacted, the newest kept: {sizes:?}"
        );
        assert_eq!(rec["status"], "finished");
        // The main agent uses the same chat-wide policy.
        let main_usage: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "context.usage")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .filter(|p: &serde_json::Value| p["sessionKey"] == "chat-compact")
            .collect();
        assert!(
            main_usage
                .iter()
                .all(|u| u["thresholdPercent"] == 10 && u["autoCompact"] == true),
            "{main_usage:?}"
        );
    }

    #[test]
    fn a_sub_agent_with_auto_compaction_off_is_not_compacted_early() {
        let (seen, bodies, rec) = run_compaction_case(
            "subagent-compact-off",
            serde_json::json!({"autoCompact": false, "compactThresholdPercent": 10}),
        );
        assert!(
            !seen
                .iter()
                .any(|(e, p)| e == "subagent.compaction" && p.contains("\"done\"")),
            "off: nothing is compacted while it still fits"
        );
        assert_eq!(rec["compactions"], 0);
        let child = child_bodies(&bodies);
        let tools_in = |b: &serde_json::Value| {
            b["messages"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|m| m["role"] == "tool")
                .map(|m| m["content"].as_str().unwrap_or_default().len())
                .collect::<Vec<usize>>()
        };
        let after = child
            .iter()
            .find(|b| tools_in(b).len() == 2)
            .expect("the request after both reads");
        let sizes = tools_in(after);
        assert!(
            sizes[0] > 45_000 && sizes[1] > 45_000,
            "both reads reached the model whole: {sizes:?}"
        );
    }

    /// Summaries for the turn-memory requests (numbered `### Turn N`), a
    /// plain reply for the sub-agent, and spawn-then-answer for the parent.
    fn subagent_turn_memory_responder(
        body: &serde_json::Value,
    ) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            let turns: Vec<u32> = text
                .split("### Turn ")
                .skip(1)
                .filter_map(|t| t.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok())
                .collect();
            let (from, to) = (
                turns.iter().min().copied().unwrap_or(1),
                turns.iter().max().copied().unwrap_or(1),
            );
            return (None, format!("{{\"segments\":[{{\"fromTurn\":{from},\"toTurn\":{to},\"topic\":\"codes\",\"title\":\"codes\",\"summary\":\"SUB-MEMORY turns {from}-{to}\"}}],\"decisions\":{{\"current\":[]}}}}"));
        }
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let system = messages
            .iter()
            .find(|m| m["role"] == "system")
            .map(|m| m["content"].to_string())
            .unwrap_or_default();
        if system.contains("a sub-agent. Another agent delegated") {
            return (None, "SUB-OK".into());
        }
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (Some(("spawn_subagent".into(), serde_json::json!({"task": "TURN-01 note the code word", "name": "Keeper", "tools": ["read_file"]}).to_string())), String::new()),
            Some(_) => (None, "PARENT-DONE".into()),
        }
    }

    /// The main chat's turn memory (keep the newest 7 turns, summarise the
    /// oldest 7 at a time) runs for a sub-agent session too: each message it
    /// is sent is a turn, and at its 15th turn turns 1-7 are summarised, the
    /// model gets the memory block instead of them, the full transcript stays
    /// saved, and the sub-agent's Context tab counts the step.
    #[test]
    fn a_sub_agent_folds_its_older_turns_into_memory_like_the_main_chat() {
        let config = sandbox("subagent-turn-memory");
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(subagent_turn_memory_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: "Delegate the code word.".into(),
                session_key: "chat-sub-memory".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: "MAIN-PROMPT".into(),
                max_turns: Some(5),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let mut seen = wait_for_turn_collecting(&events);
        let list: serde_json::Value =
            serde_json::from_str(&handle.subagents(r#"{"action":"list"}"#.into()).unwrap())
                .unwrap();
        let rec = list["subagents"][0].clone();
        let id = rec["id"].as_str().unwrap().to_string();
        let session_key = rec["sessionKey"].as_str().unwrap().to_string();
        assert_eq!(rec["status"], "finished");
        for turn in 2..=15 {
            handle.subagents(serde_json::json!({"action": "message", "id": id, "message": format!("TURN-{turn:02} next code word"), "parentSessionKey": "chat-sub-memory"}).to_string()).unwrap();
            loop {
                let (event, payload) = events
                    .recv_timeout(Duration::from_secs(30))
                    .expect("the sub-agent run must finish");
                let p: serde_json::Value = serde_json::from_str(&payload).unwrap_or_default();
                let mine = p["id"] == serde_json::json!(id);
                let end = mine
                    && matches!(
                        event.as_str(),
                        "subagent.finished" | "subagent.failed" | "subagent.cancelled"
                    );
                seen.push((event, payload));
                if end {
                    break;
                }
            }
        }
        let mut bodies = Vec::new();
        while let Ok(body) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(body);
        }

        // Turns 1-7 were summarised for the sub-agent's own session.
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            turn_memory::load_memory(&conn, &session_key).through_turn,
            7,
            "keep 7, batch 7: turns 1-7 fold at turn 15"
        );
        assert!(
            bodies
                .iter()
                .any(|b| b.to_string().contains("long-term memory of a chat")),
            "a summary request was made"
        );

        // The last request of the sub-agent carries the memory, not turns 1-7.
        let child: Vec<&serde_json::Value> = bodies
            .iter()
            .filter(|b| {
                b["messages"][0]["content"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("a sub-agent. Another agent delegated")
            })
            .collect();
        let last = child.last().expect("sub-agent requests").to_string();
        assert!(last.contains("SUB-MEMORY turns 1-7"), "memory block sent");
        assert!(
            last.contains("TURN-15") && last.contains("TURN-08"),
            "the window of recent turns is verbatim"
        );
        assert!(
            !last.contains("TURN-03 next code word"),
            "a summarised turn is not resent verbatim"
        );

        // The saved transcript stays complete.
        let detail: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(serde_json::json!({"action": "get", "id": id}).to_string())
                .unwrap(),
        )
        .unwrap();
        assert!(detail["transcript"]
            .to_string()
            .contains("TURN-03 next code word"));

        // The Context tab shows the step like the main chat would.
        let steps: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "subagent.compaction")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect();
        let done = steps
            .iter()
            .find(|s| {
                s["compaction"]["kind"] == "memory_summary" && s["compaction"]["phase"] == "done"
            })
            .unwrap_or_else(|| panic!("memory summary step: {steps:?}"));
        assert_eq!(
            (
                done["compaction"]["fromTurn"].as_u64(),
                done["compaction"]["toTurn"].as_u64()
            ),
            (Some(1), Some(7))
        );
        let list: serde_json::Value =
            serde_json::from_str(&handle.subagents(r#"{"action":"list"}"#.into()).unwrap())
                .unwrap();
        assert!(list["subagents"][0]["compactions"].as_u64().unwrap() >= 1);
    }

    // ── Tool scheduler through the real agent loop ──

    fn parallel_reads_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let results: Vec<String> = messages
            .iter()
            .filter(|m| m["role"] == "tool")
            .map(|m| m["content"].as_str().unwrap_or_default().to_string())
            .collect();
        if results.is_empty() {
            let calls = serde_json::json!([
                ["read_file", "{\"path\":\"a.txt\"}"],
                ["read_file", "{\"path\":\"b.txt\"}"],
                ["list_files", "{}"],
            ]);
            return (Some(("__multi__".into(), calls.to_string())), String::new());
        }
        (None, format!("SAW {}", results.join(" || ")))
    }

    #[test]
    fn read_only_tools_in_one_turn_run_in_parallel_and_keep_their_order() {
        let config = sandbox("parallel-reads");
        std::fs::create_dir_all(&config.workspace_path).unwrap();
        std::fs::write(
            std::path::Path::new(&config.workspace_path).join("a.txt"),
            "ALPHA",
        )
        .unwrap();
        std::fs::write(
            std::path::Path::new(&config.workspace_path).join("b.txt"),
            "BRAVO",
        )
        .unwrap();
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(parallel_reads_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: "read both".into(),
                session_key: "chat-par".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let seen = wait_for_turn_collecting(&events);
        let par: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "tools_parallel")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect();
        assert_eq!(
            par.len(),
            1,
            "one parallel batch: {:?}",
            seen.iter().map(|(e, _)| e).collect::<Vec<_>>()
        );
        assert_eq!(par[0]["toolCallIds"].as_array().unwrap().len(), 3);
        let results: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "tool_result")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect();
        assert_eq!(results.len(), 3);
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        let last = bodies.last().unwrap().to_string();
        let a = last.find("ALPHA").expect("a.txt read");
        let b = last.find("BRAVO").expect("b.txt read");
        assert!(a < b, "results go back in call order");
    }

    fn one_read_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (
                Some(("read_file".into(), "{\"path\":\"locked.txt\"}".into())),
                String::new(),
            ),
            Some(m) => (None, format!("GOT {}", m["content"])),
        }
    }

    /// Tests that assert on the process-wide tool scheduler (who holds or
    /// waits for a lock) must not overlap with tests that run a shell
    /// command, which locks the whole workspace in the same scheduler.
    static GLOBAL_SCHEDULER_TEST: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn a_tool_waits_for_a_resource_another_run_holds_and_then_runs() {
        let _serial = GLOBAL_SCHEDULER_TEST
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let config = sandbox("lock-wait");
        std::fs::create_dir_all(&config.workspace_path).unwrap();
        std::fs::write(
            std::path::Path::new(&config.workspace_path).join("locked.txt"),
            "SECRET-OK",
        )
        .unwrap();
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(one_read_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        // Another run is writing this exact file.
        let mut res = std::collections::BTreeMap::new();
        res.insert(
            "file:locked.txt".to_string(),
            tool_scheduler::LockMode::Exclusive,
        );
        let guard = tool_scheduler::global()
            .try_acquire("other-run", &res)
            .expect("free at start");
        handle
            .send_message(types::SendMessageParams {
                prompt: "read it".into(),
                session_key: "chat-lock".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        // Release the lock only once the tool has reported that it waits
        // (a fixed sleep is racy when the whole suite runs in parallel).
        let mut guard = Some(guard);
        let mut seen = Vec::new();
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            if event == "tool_queued" {
                std::thread::sleep(Duration::from_millis(100));
                guard.take();
            }
            if event == "agent.completed" {
                break;
            }
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
            seen.push((event, payload));
        }
        drop(guard);
        let names: Vec<&str> = seen.iter().map(|(e, _)| e.as_str()).collect();
        let q = names
            .iter()
            .position(|e| *e == "tool_queued")
            .expect("tool_queued");
        let d = names
            .iter()
            .position(|e| *e == "tool_dequeued")
            .expect("tool_dequeued");
        let r = names
            .iter()
            .position(|e| *e == "tool_result")
            .expect("tool_result");
        assert!(q < d && d < r);
        let queued: serde_json::Value = serde_json::from_str(&seen[q].1).unwrap();
        // The scheduler is process-wide and "workspace" is one key for every sandbox, so a sub-agent test running
        // in parallel (execute_command takes it exclusively) can show up here too. The run that holds this file
        // must be named; anything else may only be such a concurrent sub-agent run.
        let waiting: Vec<&str> = queued["waitingFor"]
            .as_array()
            .expect("waitingFor")
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        assert!(waiting.contains(&"other-run"), "{waiting:?}");
        assert!(
            waiting
                .iter()
                .all(|w| *w == "other-run" || w.starts_with("subagent:")),
            "{waiting:?}"
        );
        assert!(seen[r].1.contains("SECRET-OK"));
        assert!(tool_scheduler::global().snapshot()["waiting"]
            .as_array()
            .unwrap()
            .is_empty());
    }

    // ── "Always allow" applies inside the same turn ──

    fn two_writes_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let tool_msgs = body["messages"]
            .as_array()
            .map(|m| m.iter().filter(|x| x["role"] == "tool").count())
            .unwrap_or(0);
        match tool_msgs {
            0 => (
                Some((
                    "write_file".into(),
                    "{\"path\":\"a.txt\",\"content\":\"1\"}".into(),
                )),
                String::new(),
            ),
            1 => (
                Some((
                    "write_file".into(),
                    "{\"path\":\"b.txt\",\"content\":\"2\"}".into(),
                )),
                String::new(),
            ),
            _ => (None, "both written".into()),
        }
    }

    #[test]
    fn always_allow_chosen_mid_turn_applies_to_the_next_call_of_the_same_turn() {
        let config = sandbox("always-allow");
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(two_writes_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: "write two files".into(),
                session_key: "chat-perm".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(5),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let mut approvals = 0;
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            if event == "approval_request" {
                approvals += 1;
                let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
                // The UI saves "Always allow" and then approves.
                handle
                    .set_tool_permission("write_file".into(), "always_allow".into(), true)
                    .unwrap();
                handle
                    .respond_to_approval(p["toolCallId"].as_str().unwrap().into(), true, None)
                    .unwrap();
            }
            if event == "agent.completed" {
                break;
            }
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
        }
        assert_eq!(
            approvals, 1,
            "the second write_file of the same turn must not ask again"
        );
        let ws = std::path::Path::new(&config.workspace_path);
        assert!(ws.join("b.txt").exists());
    }

    // ── Turn memory through the real agent loop ──

    fn memory_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return (None, "{\"goal\":\"ship the app\",\"segments\":[{\"fromTurn\":1,\"toTurn\":7,\"topic\":\"server\",\"title\":\"setup\",\"summary\":\"server config; the port came up in turn 3\"}],\"decisions\":{\"current\":[{\"id\":\"N1\",\"text\":\"Serve on the port from turn 3\",\"turn\":3}]},\"facts\":[{\"text\":\"FACT-SUMMARIZED\",\"turn\":2}]}".into());
        }
        if text.contains("You are a recall sub-agent") {
            let saw = text.contains("PORT-8443");
            return (None, format!("RECALLED saw_original={}", saw));
        }
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (
                Some((
                    "recall_turns".into(),
                    "{\"from_turn\":3,\"question\":\"which port?\"}".into(),
                )),
                String::new(),
            ),
            Some(m) => (None, format!("MAIN-GOT {}", m["content"])),
        }
    }

    fn wide_recall_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return memory_responder(body);
        }
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (
                Some((
                    "recall_turns".into(),
                    "{\"from_turn\":1,\"to_turn\":260}".into(),
                )),
                String::new(),
            ),
            Some(m) => (None, format!("MAIN-GOT {}", m["content"])),
        }
    }

    /// Turn 5 holds a detail ("ZEBRA-4417") that the summarizer's index does
    /// not mention (its only segment points at turn 3). The real loop folds
    /// the turns, the model calls memory_inspect (decisions, then search) and
    /// recall_turns by question; the full-text index finds turn 5 and the
    /// recall sub-agent reads the original.
    fn fts_loop_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return memory_responder(body);
        }
        if text.contains("You are a recall sub-agent") {
            return (
                None,
                format!("RECALLED saw_zebra={}", text.contains("ZEBRA-4417")),
            );
        }
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        let tools = messages.iter().filter(|m| m["role"] == "tool").count();
        match tools {
            0 => (
                Some((
                    "memory_inspect".into(),
                    "{\"section\":\"decisions\"}".into(),
                )),
                String::new(),
            ),
            1 => (
                Some((
                    "memory_inspect".into(),
                    "{\"section\":\"search\",\"query\":\"zebra-4417 code\"}".into(),
                )),
                String::new(),
            ),
            2 => (
                Some((
                    "recall_turns".into(),
                    "{\"question\":\"what was the ZEBRA-4417 code about?\"}".into(),
                )),
                String::new(),
            ),
            _ => (None, "MAIN-DONE".into()),
        }
    }

    #[test]
    fn memory_inspect_and_full_text_recall_run_in_the_real_loop() {
        let config = sandbox("fts-loop");
        let mut seed = Vec::new();
        for n in 1..=14 {
            let q = if n == 5 {
                "the license code is ZEBRA-4417 for the build server".to_string()
            } else {
                format!("question {n}")
            };
            seed.push(types::Message::user(&q));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(&config, "chat-fts", &seed);
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(fts_loop_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-fts", "look it up");
        let seen = events_until(&events, None);
        let results: Vec<&String> = seen
            .iter()
            .filter(|(e, _)| e == "tool_result")
            .map(|(_, p)| p)
            .collect();
        let inspect: Vec<&&String> = results
            .iter()
            .filter(|p| p.contains("memory_inspect"))
            .collect();
        assert_eq!(inspect.len(), 2, "{results:?}");
        assert!(
            inspect[0].contains("In force:")
                && inspect[0].contains("Serve on the port from turn 3"),
            "{}",
            inspect[0]
        );
        assert!(
            inspect[1].contains("- turn 5:") && inspect[1].contains("ZEBRA"),
            "{}",
            inspect[1]
        );
        let recall = results
            .iter()
            .find(|p| p.contains("recall_turns"))
            .expect("recall result");
        assert!(
            recall.contains("Found by full-text search of the original turns: turn 5")
                || recall.contains("Found by full-text search of the original turns: turns 5"),
            "{recall}"
        );
        assert!(recall.contains("RECALLED saw_zebra=true"), "{recall}");
        // Only the checklist (ctx) is offered: memory_inspect and recall_turns
        // are not (`ctx memory` / `ctx recall` replace them); an old call to
        // either still answers, as above.
        let mut offered = false;
        let mut memory_tool_offered = false;
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            let t = b["tools"].to_string();
            if t.contains("\"ctx\"") {
                offered = true;
            }
            if t.contains("\"memory_inspect\"") || t.contains("\"recall_turns\"") {
                memory_tool_offered = true;
            }
        }
        assert!(offered);
        assert!(!memory_tool_offered);
        // The assembly record of the main call shows the memory block and why.
        let asm: Vec<serde_json::Value> = seen
            .iter()
            .filter(|(e, _)| e == "context.assembly")
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect();
        let last = asm.last().expect("assembly record");
        assert_eq!(last["memoryPresent"], true, "{last}");
        assert!(
            last["memoryReason"].as_str().unwrap().contains("turns 1–"),
            "{last}"
        );
        assert!(last["bySource"]["memory"].as_u64().unwrap() > 0);
    }

    #[test]
    fn recall_names_the_turns_it_did_not_read() {
        let config = sandbox("recall-wide");
        seed_fourteen(&config, "chat-wide");
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(wide_recall_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-wide", "read everything");
        let seen = events_until(&events, None);
        let result = seen
            .iter()
            .find(|(e, p)| e == "tool_result" && p.contains("recall_turns"))
            .expect("recall result");
        assert!(
            result.1.contains("NOT READ in this call: turns 201-260"),
            "{}",
            result.1
        );
        assert!(
            result.1.contains("Not stored anywhere: turns 16-200")
                || result.1.contains("Not stored anywhere: turns 15-200"),
            "{}",
            result.1
        );
    }

    #[test]
    fn turn_memory_summarizes_the_turns_before_the_window_and_recalls_originals() {
        let config = sandbox("turn-memory");
        let mut seed = Vec::new();
        for n in 1..=14 {
            let extra = if n == 3 { " PORT-8443" } else { "" };
            seed.push(types::Message::user(&format!("question {n}{extra}")));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(&config, "chat-mem", &seed);
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(memory_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: "what port did we pick?".into(),
                session_key: "chat-mem".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let mut seen = Vec::new();
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            if event == "approval_request" {
                let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
                handle
                    .respond_to_approval(p["toolCallId"].as_str().unwrap().into(), true, None)
                    .unwrap();
            }
            if event == "agent.completed" {
                break;
            }
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
            seen.push((event, payload));
        }
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        let updated = seen
            .iter()
            .find(|(e, _)| e == "memory.updated")
            .expect("memory.updated");
        let updated: serde_json::Value = serde_json::from_str(&updated.1).unwrap();
        assert_eq!(updated["throughTurn"], 7);
        assert_eq!(
            (updated["fromTurn"].as_u64(), updated["toTurn"].as_u64()),
            (Some(1), Some(7))
        );
        // The main request carries the memory block and turns 8-14, not 1-7.
        let main: Vec<String> = bodies
            .iter()
            .map(|b| b["messages"].to_string())
            .filter(|t| {
                !t.contains("long-term memory of a chat") && !t.contains("recall sub-agent")
            })
            .collect();
        assert!(!main.is_empty());
        assert!(
            main[0].contains("native-agent-turn-memory-v1"),
            "memory block sent"
        );
        assert!(main[0].contains("Turns 1-7"));
        assert!(main[0].contains("question 8") && main[0].contains("question 14"));
        assert!(
            !main[0].contains("question 2\""),
            "summarized turns are not sent verbatim"
        );
        assert!(!main[0].contains("PORT-8443"));
        assert!(
            main[0].contains("recall_turns")
                || bodies
                    .iter()
                    .any(|b| b["tools"].to_string().contains("recall_turns"))
        );
        // The recall sub-agent read the archived original of turn 3.
        let result = seen
            .iter()
            .find(|(e, p)| e == "tool_result" && p.contains("recall_turns"))
            .expect("recall result");
        assert!(
            result.1.contains("RECALLED saw_original=true"),
            "{}",
            result.1
        );
        // The stored transcript stays complete; originals are archived by turn.
        let conn = db::open_db(&config.db_path).unwrap();
        let stored = db::load_session_messages_raw(&conn, "chat-mem").unwrap();
        let stored_text = serde_json::to_string(&stored).unwrap();
        assert!(stored_text.contains("question 1\"") && stored_text.contains("PORT-8443"));
        assert!(!stored_text.contains("native-agent-turn-memory-v1"));
        let mem = turn_memory::load_memory(&conn, "chat-mem");
        assert_eq!((mem.through_turn, mem.version), (7, 1));
        assert_eq!(mem.decisions.current[0].id, "D1");
        assert_eq!(mem.segments[0].topic, "server");
        assert_eq!(turn_memory::list_versions(&conn, "chat-mem").len(), 1);
        assert_eq!(turn_memory::load_turns(&conn, "chat-mem", 1, 14).len(), 14);
        assert!(main[0].contains("Decisions in force NOW"));
        assert!(
            bodies
                .iter()
                .any(|b| b.to_string().contains("## Chat memory")),
            "the memory guide rides along once the chat has a memory"
        );
        // The memory screen's actions.
        let ws = config.workspace_path.clone();
        // The context tree's settings switch is one row, read back as it is used.
        let fresh = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "ctx.settings",
            &serde_json::json!({}),
        )
        .unwrap();
        assert_eq!(
            fresh["settings"]["enabled"], true,
            "the checklist is always on"
        );
        let on = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "ctx.settings",
            &serde_json::json!({"settings": {"enabled": true, "threshold_percent": 400}}),
        )
        .unwrap();
        assert_eq!(on["settings"]["enabled"], true);
        assert_eq!(
            on["settings"]["thresholdPercent"], 90,
            "the screen shows the clamped value"
        );
        assert_eq!(on["saved"], true);
        let raw: String = conn
            .query_row(
                "SELECT value FROM ctx_meta WHERE key = 'enabled'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw, "1", "the switch is the row the engine reads");
        // ctx.reset empties this chat's tree and keeps the settings.
        context_tree::store::ensure_session(&conn, "chat-mem", 1).unwrap();
        context_tree::store::put_note(
            &conn,
            "chat-mem",
            "note/n1",
            "t",
            "body",
            "notes",
            context_tree::model::ItemState::In,
            1,
        )
        .unwrap();
        let set = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "ctx.set",
            &serde_json::json!({"ops": [{"id": "turn/t1", "action": "exclude"}]}),
        );
        assert!(set.is_ok(), "ctx.set is routed: {set:?}");
        // Memory rows go through the same action.
        let mem_set = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "ctx.set",
            &serde_json::json!({"ops": [{"id": "mem/D1", "action": "exclude"}]}),
        );
        assert!(mem_set.is_ok(), "{mem_set:?}");
        let tree =
            memory_action(&conn, &ws, "chat-mem", "ctx.tree", &serde_json::json!({})).unwrap();
        assert_eq!(tree["alwaysOn"], true);
        assert!(
            tree["memory"]["groups"]
                .as_array()
                .map(|g| g.len() >= 10)
                .unwrap_or(false),
            "{}",
            tree["memory"]
        );
        let reset =
            memory_action(&conn, &ws, "chat-mem", "ctx.reset", &serde_json::json!({})).unwrap();
        assert_eq!(reset["reset"], true);
        assert_eq!(reset["removed"]["notes"], 1);
        let raw: String = conn
            .query_row(
                "SELECT value FROM ctx_meta WHERE key = 'enabled'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(raw, "1", "a reset keeps the switch");
        let got =
            memory_action(&conn, &ws, "chat-mem", "memory.get", &serde_json::json!({})).unwrap();
        assert_eq!(got["version"], 1);
        assert_eq!(got["status"]["status"], "ok");
        // Phase 5: deterministic coverage against the transcript.
        assert_eq!(got["coverage"]["ok"], true, "{}", got["coverage"]);
        assert_eq!(got["coverage"]["throughTurn"], 7);
        assert_eq!(got["coverage"]["unsummarized"], serde_json::json!([8, 15]));
        // memory.turns reads the transcript and reports what it did not read.
        let t = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "memory.turns",
            &serde_json::json!({"fromTurn": 1, "toTurn": 100}),
        )
        .unwrap();
        assert_eq!(t["turns"].as_array().unwrap().len(), 15);
        assert_eq!(t["turns"][2]["source"], "transcript");
        assert_eq!(t["unread"], serde_json::json!([52, 100]));
        assert_eq!(t["missing"], serde_json::json!([[16, 51]]));
        assert_eq!(got["versions"].as_array().unwrap().len(), 1);
        let rev = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "memory.revert",
            &serde_json::json!({"version": 1}),
        )
        .unwrap();
        assert_eq!(rev["reverted"], false, "a summary version is not a repair");
        // The UI's in-progress state: announced before the update, cleared after.
        let pos = |name: &str| seen.iter().position(|(e, _)| e == name);
        assert!(pos("memory.summarizing").unwrap() < pos("memory.updated").unwrap());
        assert!(
            got["summarizing"].is_null(),
            "no summary is running after the turn"
        );
        assert!(got["turns"].as_array().unwrap().len() >= 14);
        let res = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "memory.results",
            &serde_json::json!({}),
        )
        .unwrap();
        // A stored result reads page by page; a missing one says so.
        let big = format!("{}MIDDLE{}", "\u{9AC}".repeat(9_000), "z".repeat(20_000));
        turn_memory::store_result(
            &conn,
            "chat-mem",
            "tu-big",
            "read_file",
            Some("/big.txt"),
            &big,
            false,
            Some(3),
            1,
        )
        .unwrap();
        let mut off = serde_json::json!(0);
        let mut all = String::new();
        let mut pages = 0;
        while !off.is_null() && pages < 20 {
            let page = memory_action(
                &conn,
                &ws,
                "chat-mem",
                "memory.result",
                &serde_json::json!({"resultId": "R1", "offset": off}),
            )
            .unwrap();
            all.push_str(page["text"].as_str().unwrap());
            off = page["nextOffset"].clone();
            pages += 1;
        }
        assert_eq!(all, big, "every page joins back to the whole result");
        assert!(pages >= 3);
        let gone = memory_action(
            &conn,
            &ws,
            "chat-mem",
            "memory.result",
            &serde_json::json!({"resultId": "R99"}),
        )
        .unwrap();
        assert_eq!(gone["unavailable"], true);
        assert!(
            res["results"].is_array() && res["unavailable"].as_array().unwrap().is_empty(),
            "{res}"
        );
        assert!(memory_action(
            &conn,
            &ws,
            "chat-mem",
            "memory.nope",
            &serde_json::json!({})
        )
        .is_err());
        assert!(handle.get_engine_features().contains("turnMemory"));
    }

    // ── Phase 4: background summaries through the real agent loop ──

    fn background_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return (None, "{\"goal\":\"ship the app\",\"segments\":[{\"fromTurn\":1,\"toTurn\":7,\"topic\":\"server\",\"title\":\"setup\",\"summary\":\"server config; port in turn 3\"}],\"decisions\":{\"current\":[{\"id\":\"N1\",\"text\":\"Serve on the port from turn 3\",\"turn\":3}]}}".into());
        }
        (None, "MAIN-OK".into())
    }

    fn failing_summary_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return (None, "this is not json".into());
        }
        (None, "MAIN-OK".into())
    }

    static SUMMARY_CALLS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

    /// First summarizer call: cut off by `finish_reason: length` with no JSON
    /// (what kilo-auto/free's reasoning model did). Second: a valid summary
    /// that also names an unknown decision "N6" (what OVHcloud Llama did).
    fn length_then_stray_id_responder(
        body: &serde_json::Value,
    ) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            let n = SUMMARY_CALLS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if n == 0 {
                return (
                    Some((
                        "__length__".into(),
                        "Okay, let me think about the turns. The user first".into(),
                    )),
                    String::new(),
                );
            }
            return (None, "Here is the summary:\n```json\n{\"goal\":\"ship the app\",\"segments\":[{\"fromTurn\":1,\"toTurn\":7,\"topic\":\"server\",\"title\":\"setup {x}\",\"summary\":\"server config; port in turn 3\"}],\"decisions\":{\"current\":[{\"id\":\"N1\",\"text\":\"Serve on the port from turn 3\",\"turn\":3}],\"superseded\":[{\"id\":\"N6\",\"supersededBy\":\"N1\",\"turn\":3}]}}\n```".into());
        }
        (None, "MAIN-OK".into())
    }

    #[test]
    fn summarizer_retries_a_cut_off_answer_and_drops_unknown_ids_instead_of_rejecting() {
        let config = sandbox("summary-length");
        seed_fourteen(&config, "chat-len");
        SUMMARY_CALLS.store(0, std::sync::atomic::Ordering::SeqCst);
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(length_then_stray_id_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-len", "first");
        let seen = events_until(&events, Some("memory.updated"));
        let get = |name: &str| {
            seen.iter()
                .filter(|(e, _)| e == name)
                .map(|(_, p)| serde_json::from_str::<serde_json::Value>(p).unwrap())
                .collect::<Vec<_>>()
        };
        let retry = get("memory.summarizer_retry");
        assert_eq!(retry.len(), 1, "{seen:?}");
        assert_eq!(retry[0]["reason"], "finish_reason_length_without_json");
        assert!(
            retry[0]["nextMaxTokens"].as_u64().unwrap() > retry[0]["maxTokens"].as_u64().unwrap()
        );
        let dropped = get("memory.dropped_refs");
        assert_eq!(dropped.len(), 1);
        assert!(dropped[0]["dropped"].to_string().contains("N6"));
        let updated = get("memory.updated");
        assert_eq!(updated[0]["throughTurn"], 7);
        assert_eq!(updated[0]["currentDecisions"], 1);
        assert!(get("memory.failed").is_empty());
        let mut summaries = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            if b["messages"]
                .to_string()
                .contains("long-term memory of a chat")
            {
                summaries.push(b);
            }
        }
        assert_eq!(summaries.len(), 2);
        assert!(summaries[1]["max_tokens"].as_u64() > summaries[0]["max_tokens"].as_u64());
    }

    /// A summary for turns 1-7 in which the port changes inside the batch:
    /// both decisions get temporary ids and the older one is superseded by
    /// the newer one's temporary id (the real Kilo/OVHcloud answer shape,
    /// now with the old decision listed), plus a fact pair with no link.
    fn same_batch_port_change_responder(
        body: &serde_json::Value,
    ) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return (None, "{\"goal\":\"ship the app\",\"segments\":[{\"fromTurn\":1,\"toTurn\":7,\"topic\":\"server\",\"title\":\"setup\",\"summary\":\"port 8742 then 9150\"}],\"decisions\":{\"current\":[{\"id\":\"N5\",\"key\":\"server port\",\"text\":\"\u{9b8}\u{9be}\u{9b0}\u{9cd}\u{9ad}\u{9be}\u{9b0} \u{9aa}\u{9cb}\u{9b0}\u{9cd}\u{99f} 8742\",\"turn\":3},{\"id\":\"N6\",\"key\":\"server port\",\"text\":\"\u{9b8}\u{9be}\u{9b0}\u{9cd}\u{9ad}\u{9be}\u{9b0} \u{9aa}\u{9cb}\u{9b0}\u{9cd}\u{99f} 9150\",\"turn\":6}],\"superseded\":[{\"id\":\"N5\",\"supersededBy\":\"N6\",\"turn\":6,\"reason\":\"port changed\"}]},\"items\":{\"add\":[{\"kind\":\"fact\",\"text\":\"staging host kakatua-16.lan\",\"turn\":2},{\"kind\":\"fact\",\"text\":\"staging host kakatua-17.lan\",\"turn\":5}]}}".into());
        }
        (None, "MAIN-OK".into())
    }

    #[test]
    fn a_change_inside_one_summary_batch_supersedes_through_the_agent_loop() {
        let config = sandbox("summary-supersede");
        seed_fourteen(&config, "chat-sup");
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(same_batch_port_change_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-sup", "first");
        let seen = events_until(&events, Some("memory.updated"));
        let get = |name: &str| {
            seen.iter()
                .filter(|(e, _)| e == name)
                .map(|(_, p)| serde_json::from_str::<serde_json::Value>(p).unwrap())
                .collect::<Vec<_>>()
        };
        let updated = get("memory.updated");
        assert_eq!(updated.len(), 1, "{seen:?}");
        assert_eq!(
            (
                updated[0]["currentDecisions"].as_u64(),
                updated[0]["supersededDecisions"].as_u64()
            ),
            (Some(1), Some(1))
        );
        assert!(
            get("memory.dropped_refs").is_empty(),
            "N5/N6 resolve inside the batch: {seen:?}"
        );
        let auto = get("memory.auto_superseded");
        assert_eq!(
            auto.len(),
            1,
            "the unlinked staging-host facts are linked by the slot rule: {seen:?}"
        );
        assert!(auto[0]["linked"].to_string().contains("kakatua-16.lan"));
        let conn = db::open_db(&config.db_path).unwrap();
        let mem = turn_memory::load_memory(&conn, "chat-sup");
        assert_eq!(mem.decisions.current.len(), 1);
        assert!(mem.decisions.current[0].text.ends_with("9150"));
        let old = &mem.decisions.superseded[0];
        assert!(old.text.ends_with("8742"));
        assert_eq!(
            (old.superseded_by.as_deref(), old.superseded_at),
            (Some(mem.decisions.current[0].id.as_str()), Some(6))
        );
        let facts: Vec<(&str, &str)> = mem
            .items
            .iter()
            .map(|i| (i.text.as_str(), i.status.as_str()))
            .collect();
        assert!(
            facts.contains(&("staging host kakatua-16.lan", "superseded"))
                && facts.contains(&("staging host kakatua-17.lan", "current")),
            "{facts:?}"
        );
    }

    fn ask(handle: &NativeAgentHandle, key: &str, prompt: &str) {
        handle
            .send_message(types::SendMessageParams {
                prompt: prompt.into(),
                session_key: key.into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
    }

    /// Events until `agent.completed`, then until `until` (if any) or 30 s.
    fn events_until(
        rx: &std_mpsc::Receiver<(String, String)>,
        until: Option<&str>,
    ) -> Vec<(String, String)> {
        let mut seen = Vec::new();
        let mut completed = false;
        loop {
            let Ok((event, payload)) = rx.recv_timeout(Duration::from_secs(30)) else {
                panic!(
                    "timed out waiting for {until:?}; saw {:?}",
                    seen.iter()
                        .map(|(e, p): &(String, String)| format!("{e} {}", &p[..p.len().min(300)]))
                        .collect::<Vec<_>>()
                );
            };
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
            let done_now = event == "agent.completed";
            let hit = until.map(|u| u == event).unwrap_or(false);
            seen.push((event, payload));
            completed |= done_now;
            if completed
                && (until.is_none() || hit || seen.iter().any(|(e, _)| Some(e.as_str()) == until))
            {
                return seen;
            }
        }
    }

    fn seed_fourteen(config: &types::InitConfig, key: &str) {
        let mut seed = Vec::new();
        for n in 1..=14 {
            seed.push(types::Message::user(&format!("question {n}")));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(config, key, &seed);
    }

    #[test]
    fn background_summary_never_blocks_the_turn_and_commits_after_it() {
        let config = sandbox("bg-memory");
        seed_fourteen(&config, "chat-bg");
        turn_memory::save_settings(
            &config.workspace_path,
            &serde_json::json!({"backgroundSummaries": true}),
        );
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(background_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-bg", "first");
        let seen = events_until(&events, Some("memory.updated"));
        let pos = |name: &str| seen.iter().position(|(e, _)| e == name);
        // The turn queued the job and did not wait for it.
        let queued = pos("memory.queued").expect("memory.queued");
        assert!(queued < pos("agent.completed").unwrap());
        let updated: serde_json::Value =
            serde_json::from_str(&seen[pos("memory.updated").unwrap()].1).unwrap();
        assert_eq!(updated["background"], true);
        assert_eq!(
            (updated["throughTurn"].as_u64(), updated["version"].as_u64()),
            (Some(7), Some(1))
        );
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        let main: Vec<String> = bodies
            .iter()
            .map(|b| b["messages"].to_string())
            .filter(|t| !t.contains("long-term memory of a chat"))
            .collect();
        // Pending work is never used as memory: the first turn sent every
        // original, since no version was committed when it was folded.
        assert!(
            main[0].contains("question 1\"") && main[0].contains("question 14"),
            "all originals sent"
        );
        assert!(
            !seen.iter().any(|(e, _)| e == "memory.applied"),
            "no memory block before a commit"
        );
        assert!(
            !main[0].contains("Turns 1-7"),
            "no memory block before a commit"
        );
        let conn = db::open_db(&config.db_path).unwrap();
        let job = turn_memory::jobs::list(&conn, "chat-bg", 5);
        assert_eq!(job.len(), 1);
        assert_eq!(
            (
                job[0].status.as_str(),
                job[0].result_version,
                job[0].attempts
            ),
            ("done", Some(1), 1)
        );
        assert_eq!(
            turn_memory::jobs::part_count(&conn, "chat-bg", &job[0].job_key),
            0
        );
        assert_eq!(
            turn_memory::load_turns(&conn, "chat-bg", 1, 7).len(),
            7,
            "originals archived with the commit"
        );
        // The stored transcript is untouched by the background job.
        let stored =
            serde_json::to_string(&db::load_session_messages_raw(&conn, "chat-bg").unwrap())
                .unwrap();
        assert!(
            stored.contains("question 1\"")
                && stored.contains("MAIN-OK")
                && !stored.contains("native-agent-turn-memory-v1")
        );
        // The next turn folds with the committed version.
        ask(&handle, "chat-bg", "second");
        let seen2 = events_until(&events, None);
        assert!(
            !seen2.iter().any(|(e, _)| e == "memory.queued"),
            "nothing new is due"
        );
        let mut bodies2 = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies2.push(b);
        }
        let main2: Vec<String> = bodies2
            .iter()
            .map(|b| b["messages"].to_string())
            .filter(|t| !t.contains("long-term memory of a chat"))
            .collect();
        assert!(
            seen2.iter().any(|(e, _)| e == "memory.applied"),
            "the committed version is folded in"
        );
        assert!(
            main2[0].contains("Turns 1-7") && main2[0].contains("Serve on the port from turn 3")
        );
        assert!(!main2[0].contains("question 2\"") && main2[0].contains("question 8"));
        let ws = config.workspace_path.clone();
        let got =
            memory_action(&conn, &ws, "chat-bg", "memory.get", &serde_json::json!({})).unwrap();
        assert!(got["jobs"]["active"].is_null());
        assert_eq!(got["jobs"]["recent"][0]["status"], "done");
        assert_eq!(
            turn_memory::list_versions(&conn, "chat-bg").len(),
            1,
            "exactly one version for the job"
        );
    }

    #[test]
    fn a_failing_background_summary_retries_later_and_the_turn_still_answers() {
        let config = sandbox("bg-fail");
        seed_fourteen(&config, "chat-bgf");
        turn_memory::save_settings(
            &config.workspace_path,
            &serde_json::json!({"backgroundSummaries": true}),
        );
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(failing_summary_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-bgf", "first");
        let seen = events_until(&events, Some("memory.failed"));
        assert!(
            seen.iter().any(|(e, _)| e == "agent.completed"),
            "the turn answered although the summary failed"
        );
        let failed: serde_json::Value =
            serde_json::from_str(&seen.iter().find(|(e, _)| e == "memory.failed").unwrap().1)
                .unwrap();
        assert_eq!(failed["jobStatus"], "queued", "retried later with backoff");
        assert!(failed["retryAt"].as_i64().unwrap() > chrono::Utc::now().timestamp_millis());
        let conn = db::open_db(&config.db_path).unwrap();
        let job = turn_memory::jobs::active(&conn, "chat-bgf").expect("still queued");
        assert_eq!((job.status.as_str(), job.attempts), ("queued", 1));
        assert!(job.last_error.as_deref().unwrap_or("").len() > 0);
        let mem = turn_memory::load_memory(&conn, "chat-bgf");
        assert_eq!((mem.version, mem.through_turn), (0, 0), "nothing committed");
        assert_eq!(
            turn_memory::load_status(&conn, "chat-bgf").status,
            "pending"
        );
        // The memory screen's retry makes it runnable now.
        let ws = config.workspace_path.clone();
        let r = memory_action(
            &conn,
            &ws,
            "chat-bgf",
            "memory.retry",
            &serde_json::json!({}),
        )
        .unwrap();
        assert_eq!(r["retried"], true);
        assert!(
            turn_memory::jobs::next_due(&conn, "chat-bgf", chrono::Utc::now().timestamp_millis())
                == Some(0)
        );
        // A rewind cancels it in the same transaction as the cut.
        handle.rewind_session("chat-bgf".into(), 10, None).unwrap();
        assert!(
            turn_memory::jobs::active(&conn, "chat-bgf").is_none(),
            "rewind cancelled the job"
        );
        assert!(turn_memory::jobs::list(&conn, "chat-bgf", 5)
            .iter()
            .any(|j| j.status == "cancelled"));
        assert!(!agent_loop::memory_worker::is_running("chat-bgf"));
    }

    #[test]
    fn switching_background_summaries_off_falls_back_to_the_foreground_path() {
        let config = sandbox("bg-off");
        seed_fourteen(&config, "chat-off");
        let conn = db::open_db(&config.db_path).unwrap();
        turn_memory::ensure_tables(&conn).unwrap();
        // A job left from when the setting was on.
        turn_memory::jobs::enqueue(&conn, "chat-off", 1, 7, 0, "0123456789abcdef0123", 0).unwrap();
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(background_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        ask(&handle, "chat-off", "first");
        let seen = events_until(&events, None);
        let pos = |name: &str| seen.iter().position(|(e, _)| e == name);
        assert!(
            pos("memory.updated").unwrap() < pos("agent.completed").unwrap(),
            "summarized before the answer, as before Phase 4"
        );
        assert!(pos("memory.queued").is_none());
        assert!(
            turn_memory::jobs::active(&conn, "chat-off").is_none(),
            "the stale job was cancelled"
        );
        assert_eq!(turn_memory::load_memory(&conn, "chat-off").through_turn, 7);
    }

    // ── Cross-session ask through the real agent loop ──

    fn cross_session_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("[Message from your other chat") {
            // The target chat: it can see its own history.
            let knows = text.contains("SECRET-HISTORY-42");
            return (None, format!("TARGET-REPLY knows_history={}", knows));
        }
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (
                Some((
                    "ask_session".into(),
                    "{\"session_key\":\"chat-old\",\"message\":\"What did we decide?\"}".into(),
                )),
                String::new(),
            ),
            Some(m) => (None, format!("MAIN-GOT {}", m["content"])),
        }
    }

    fn run_cross_session(
        approve: bool,
    ) -> (
        Vec<(String, String)>,
        Vec<serde_json::Value>,
        types::InitConfig,
    ) {
        let config = sandbox(if approve { "xs-approve" } else { "xs-deny" });
        seed_session(
            &config,
            "chat-old",
            &[
                types::Message::user("Remember SECRET-HISTORY-42 for the plan"),
                types::Message {
                    role: types::Role::Assistant,
                    content: types::MessageContent::Text("Noted.".into()),
                },
            ],
        );
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(cross_session_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .subagents(
                r#"{"action":"titles","titles":{"chat-old":"Old plan","chat-new":"New"}}"#.into(),
            )
            .unwrap();
        handle
            .send_message(types::SendMessageParams {
                prompt: "ask the other chat".into(),
                session_key: "chat-new".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let mut seen = Vec::new();
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            if event == "approval_request" {
                let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
                handle
                    .respond_to_approval(p["toolCallId"].as_str().unwrap().into(), approve, None)
                    .unwrap();
            }
            if event == "agent.completed" {
                break;
            }
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
            seen.push((event, payload));
        }
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        (seen, bodies, config)
    }

    #[test]
    fn ask_session_needs_approval_and_returns_only_the_target_reply() {
        let (seen, bodies, config) = run_cross_session(true);
        let names: Vec<&str> = seen.iter().map(|(e, _)| e.as_str()).collect();
        let ap = seen
            .iter()
            .find(|(e, _)| e == "approval_request")
            .expect("approval asked");
        assert!(
            ap.1.contains("ask_session")
                && ap.1.contains("chat-old")
                && ap.1.contains("What did we decide?"),
            "{}",
            ap.1
        );
        assert!(
            names.contains(&"session.asked") && names.contains(&"session.answered"),
            "{names:?}"
        );
        let main_bodies: Vec<String> = bodies
            .iter()
            .map(|b| b.to_string())
            .filter(|b| !b.contains("[Message from your other chat"))
            .collect();
        let target_bodies: Vec<String> = bodies
            .iter()
            .map(|b| b.to_string())
            .filter(|b| b.contains("[Message from your other chat"))
            .collect();
        assert_eq!(target_bodies.len(), 1);
        // The target saw its own history; the main chat never did.
        assert!(target_bodies[0].contains("SECRET-HISTORY-42"));
        assert!(
            main_bodies.iter().all(|b| !b.contains("SECRET-HISTORY-42")),
            "history leaked into the caller"
        );
        assert!(main_bodies
            .last()
            .unwrap()
            .contains("TARGET-REPLY knows_history=true"));
        // The target's DB history grew by the note + reply; the tools offered to it had no session tools.
        let conn = db::open_db(&config.db_path).unwrap();
        let old = db::load_session_messages_raw(&conn, "chat-old").unwrap();
        assert_eq!(old.len(), 4);
        assert!(serde_json::to_string(&old)
            .unwrap()
            .contains("Message from your other chat \\\"New\\\""));
        assert!(
            !target_bodies[0].contains("\"ask_session\"")
                && !target_bodies[0].contains("\"spawn_subagent\"")
        );
        // The main chat's prompt offered the tools.
        assert!(
            main_bodies[0].contains("\"ask_session\"")
                && main_bodies[0].contains("\"list_sessions\"")
        );
    }

    #[test]
    fn ask_session_remembered_for_a_chat_skips_the_prompt_and_deny_blocks() {
        let config = sandbox("xs-rule");
        seed_session(
            &config,
            "chat-old",
            &[types::Message::user("Remember SECRET-HISTORY-42")],
        );
        let (base, _requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(cross_session_responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .set_tool_rules(
                "ask_session".into(),
                r#"{"allow":["chat-old"],"deny":[]}"#.into(),
            )
            .unwrap();
        handle
            .send_message(types::SendMessageParams {
                prompt: "ask".into(),
                session_key: "chat-new".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let seen = wait_for_turn_collecting(&events);
        assert!(
            !seen.iter().any(|(e, _)| e == "approval_request"),
            "remembered chat: no prompt"
        );
        assert!(seen
            .iter()
            .any(|(e, p)| e == "session.answered" && p.contains("\"answered\"")));
        handle
            .set_tool_rules(
                "ask_session".into(),
                r#"{"allow":[],"deny":["chat-*"]}"#.into(),
            )
            .unwrap();
        // agent.completed is emitted just before the turn lock is released:
        // retry briefly instead of racing it (this was the flaky part).
        let started = std::time::Instant::now();
        loop {
            let r = handle.send_message(types::SendMessageParams {
                prompt: "ask again".into(),
                session_key: "chat-new2".into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            });
            match r {
                Ok(_) => break,
                Err(e)
                    if e.to_string().contains("already running")
                        && started.elapsed() < std::time::Duration::from_secs(5) =>
                {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                Err(e) => panic!("{e:?}"),
            }
        }
        let seen = wait_for_turn_collecting(&events);
        assert!(
            !seen.iter().any(|(e, _)| e == "session.asked"),
            "deny pattern blocks"
        );
    }

    #[test]
    fn denied_ask_session_never_runs_the_target() {
        let (seen, bodies, config) = run_cross_session(false);
        assert!(seen.iter().any(|(e, _)| e == "approval_request"));
        assert!(!seen.iter().any(|(e, _)| e == "session.asked"));
        assert!(bodies
            .iter()
            .all(|b| !b.to_string().contains("[Message from your other chat")));
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(
            db::load_session_messages_raw(&conn, "chat-old")
                .unwrap()
                .len(),
            2
        );
    }

    // ── Phase 0 regression tests (memory audit W-1, W-2, W-5, transcript invariant) ──

    fn plain_memory_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            return (None, "{\"goal\":\"g\",\"segments\":[{\"fromTurn\":1,\"toTurn\":7,\"topic\":\"misc\",\"title\":\"early\",\"summary\":\"early questions\"}],\"decisions\":{\"current\":[]}}".into());
        }
        (None, "ok".into())
    }

    // ── Provider context-overflow recovery (agent_loop/assembly.rs) ─────────

    const OVERFLOW_PROMPT: &str = "overflow probe question";
    static OVERFLOW_ERRORS_LEFT: std::sync::atomic::AtomicUsize =
        std::sync::atomic::AtomicUsize::new(0);
    const OVERFLOW_BODY: &str = r#"400|{"error":{"message":"This model's maximum context length is 65536 tokens. However, your messages resulted in 70210 tokens. Please reduce the length of the messages.","type":"invalid_request_error","code":"context_length_exceeded"}}"#;
    /// The body OVHcloud AI Endpoints (vLLM) returned in the real smoke run.
    const OVH_OVERFLOW_BODY: &str = r#"400|{"object":"error","message":"This model's maximum context length is 32768 tokens. However, your prompt contains at least 32769 input tokens, and you requested 16 output tokens.","type":"BadRequestError","param":null,"code":400}"#;
    /// No numbers in the error: recovery must fall back to factors of what was sent.
    const BARE_OVERFLOW_BODY: &str =
        r#"400|{"error":{"message":"context_length_exceeded","code":"context_length_exceeded"}}"#;
    static OVERFLOW_BODY_NOW: std::sync::Mutex<&'static str> = std::sync::Mutex::new(OVERFLOW_BODY);

    fn is_main_request(body: &serde_json::Value) -> bool {
        body["messages"]
            .as_array()
            .and_then(|m| m.last())
            .map(|m| m["content"].as_str().unwrap_or_default() == OVERFLOW_PROMPT)
            .unwrap_or(false)
    }

    /// 0: plain overflow errors. 1: streamed requests get an empty `[DONE]`
    /// stream, non-streamed ones the overflow error (OVHcloud). 2: streamed
    /// requests finish with no content. 3: empty both ways.
    static EMPTY_MODE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

    fn overflow_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        use std::sync::atomic::Ordering;
        let streaming = body["stream"] == serde_json::Value::Bool(true);
        match EMPTY_MODE.load(Ordering::SeqCst) {
            1 if is_main_request(body)
                && streaming
                && OVERFLOW_ERRORS_LEFT.load(Ordering::SeqCst) > 0 =>
            {
                return (
                    Some(("__empty_stream__".into(), String::new())),
                    String::new(),
                );
            }
            2 if is_main_request(body) && streaming => {
                return (
                    Some(("__empty_finished__".into(), String::new())),
                    String::new(),
                );
            }
            3 if is_main_request(body) => {
                return (
                    Some(("__empty_stream__".into(), String::new())),
                    String::new(),
                );
            }
            _ => {}
        }
        if is_main_request(body) && OVERFLOW_ERRORS_LEFT.load(Ordering::SeqCst) > 0 {
            OVERFLOW_ERRORS_LEFT.fetch_sub(1, Ordering::SeqCst);
            let body = *OVERFLOW_BODY_NOW.lock().unwrap_or_else(|e| e.into_inner());
            return (
                Some(("__http_error__".into(), body.to_string())),
                String::new(),
            );
        }
        (None, "ok".into())
    }

    /// More, smaller turns than `big_history`: several fit the transcript
    /// budget with a wide margin, so what the first attempt keeps does not
    /// depend on how many tokens the tool schemas happen to cost (a single
    /// 50k-token turn sat ~300 tokens under the budget and was dropped whole
    /// as soon as a tool description grew).
    fn many_turn_history() -> Vec<types::Message> {
        let mut out = Vec::new();
        for t in 0..6 {
            out.push(turn(types::Role::User, &format!("history question {}", t)));
            let long: String = (0..3000).map(|i| format!("w{}x{} ", t, i)).collect();
            out.push(turn(types::Role::Assistant, &long));
        }
        out
    }

    fn big_history() -> Vec<types::Message> {
        let mut out = Vec::new();
        for t in 0..3 {
            out.push(turn(types::Role::User, &format!("history question {}", t)));
            let long: String = (0..9000).map(|i| format!("w{}x{} ", t, i)).collect();
            out.push(turn(types::Role::Assistant, &long));
        }
        out
    }

    fn payloads(seen: &[(String, String)], name: &str) -> Vec<serde_json::Value> {
        seen.iter()
            .filter(|(e, _)| e == name)
            .map(|(_, p)| serde_json::from_str(p).unwrap())
            .collect()
    }

    fn collect_until_end(
        rx: &std_mpsc::Receiver<(String, String)>,
    ) -> (Vec<(String, String)>, bool) {
        let mut seen = Vec::new();
        loop {
            let (event, payload) = rx
                .recv_timeout(Duration::from_secs(60))
                .expect("turn must finish");
            let end = match event.as_str() {
                "agent.completed" => Some(true),
                "agent.error" => Some(false),
                _ => None,
            };
            seen.push((event, payload));
            if let Some(ok) = end {
                return (seen, ok);
            }
        }
    }

    fn content_chars(body: &serde_json::Value) -> usize {
        body["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| {
                m["content"]
                    .as_str()
                    .map(|s| s.len())
                    .unwrap_or_else(|| m["content"].to_string().len())
            })
            .sum()
    }

    static OVERFLOW_SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn overflow_turn(
        key: &str,
        errors: usize,
    ) -> (Vec<(String, String)>, bool, Vec<serde_json::Value>) {
        overflow_turn_with(key, errors, OVERFLOW_BODY, big_history()).0
    }

    #[allow(clippy::type_complexity)]
    fn overflow_turn_with(
        key: &str,
        errors: usize,
        body: &'static str,
        history: Vec<types::Message>,
    ) -> (
        (Vec<(String, String)>, bool, Vec<serde_json::Value>),
        types::InitConfig,
    ) {
        // The error counter is shared; the tests must not interleave.
        let _serial = OVERFLOW_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mode = match key {
            k if k.starts_with("chat-empty-overflow") => 1,
            k if k.starts_with("chat-empty-finished") => 2,
            k if k.starts_with("chat-empty-twice") => 3,
            _ => 0,
        };
        EMPTY_MODE.store(mode, std::sync::atomic::Ordering::SeqCst);
        let config = sandbox(key);
        OVERFLOW_ERRORS_LEFT.store(errors, std::sync::atomic::Ordering::SeqCst);
        *OVERFLOW_BODY_NOW.lock().unwrap_or_else(|e| e.into_inner()) = body;
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(overflow_responder),
        });
        if !history.is_empty() {
            seed_session(&config, key, &history);
        }
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: OVERFLOW_PROMPT.into(),
                session_key: key.into(),
                model: Some("openrouter/free".into()),
                provider: Some("openrouter".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let (seen, ok) = collect_until_end(&events);
        let mut mains = Vec::new();
        while let Ok(body) = requests.recv_timeout(Duration::from_millis(300)) {
            if is_main_request(&body) {
                mains.push(body);
            }
        }
        ((seen, ok, mains), config)
    }

    /// A provider that rejects the request as too long no longer ends the
    /// turn: the loop records the overflow, shrinks the transcript budget to
    /// 60 %, runs the overflow tiers again and retries with a smaller context.
    #[test]
    fn provider_context_overflow_is_compacted_and_retried() {
        let (seen, ok, mains) = overflow_turn("chat-overflow-recover", 1);
        assert!(
            ok,
            "turn must complete after the retry: {:?}",
            payloads(&seen, "agent.error")
        );
        let overflow = payloads(&seen, "context.overflow");
        assert_eq!(overflow.len(), 1);
        assert_eq!(overflow[0]["recovering"], true);
        assert!(
            overflow[0]["error"]
                .as_str()
                .unwrap()
                .contains("context_length_exceeded")
                || overflow[0]["error"]
                    .as_str()
                    .unwrap()
                    .contains("maximum context length")
        );
        let assembly: Vec<_> = payloads(&seen, "context.assembly")
            .into_iter()
            .filter(|a| a["sessionKey"] == "chat-overflow-recover")
            .collect();
        let first = assembly
            .iter()
            .find(|a| a["overflowRetry"] == 0)
            .expect("record of the first attempt");
        let retry = assembly
            .iter()
            .find(|a| a["overflowRetry"] == 1)
            .expect("record of the retry");
        // The provider named its real window: it is used (not a 60 % factor of
        // a fallback budget) and the retry budget is the ceiling announced.
        assert_eq!(overflow[0]["providerContextLimitTokens"], 65_536);
        assert_eq!(overflow[0]["providerPromptTokens"], 70_210);
        assert_eq!(overflow[0]["learnedLimitRecorded"], true);
        assert_eq!(
            retry["transcriptBudgetTokens"],
            overflow[0]["nextBudgetTokens"]
        );
        assert!(retry["transcriptBudgetTokens"].as_u64().unwrap() + 4_000 < 65_536);
        assert!(
            retry["transcriptTokens"].as_u64().unwrap()
                <= retry["transcriptBudgetTokens"].as_u64().unwrap()
        );
        assert!(
            first["transcriptTokens"].as_u64().unwrap()
                > retry["transcriptBudgetTokens"].as_u64().unwrap(),
            "the retry had to shrink the transcript"
        );
        assert!(
            !retry["actions"].as_array().unwrap().is_empty(),
            "overflow tiers ran on the retry"
        );
        assert_eq!(mains.len(), 2, "one failed and one retried main request");
        assert!(
            content_chars(&mains[1]) < content_chars(&mains[0]),
            "the retried request is smaller"
        );
        assert_eq!(
            mains[1]["messages"].as_array().unwrap().last().unwrap()["content"],
            OVERFLOW_PROMPT,
            "the user's prompt survives"
        );
    }

    /// The recovery is bounded: after two retries the provider's error ends the
    /// turn as before, with every attempt recorded.
    #[test]
    fn provider_context_overflow_gives_up_after_two_retries() {
        let (seen, ok, mains) = overflow_turn("chat-overflow-giveup", 10);
        assert!(!ok, "turn must fail");
        let overflow = payloads(&seen, "context.overflow");
        // The checklist is always on, so the first request is already small
        // (the tree drops what it can); the loop gives up as soon as nothing
        // more can be cut, and never after more than two retries.
        assert!(!overflow.is_empty() && overflow.len() <= 3, "{overflow:?}");
        assert!(overflow
            .iter()
            .take(overflow.len() - 1)
            .all(|o| o["recovering"] == true));
        assert!(mains.len() <= 3 && mains.len() >= 1);
        let err = payloads(&seen, "agent.error");
        assert_eq!(err[0]["errorCategory"], "context_limit", "{}", err[0]);
    }

    /// The smoke-test failure: OVHcloud's real error body, a request far above
    /// the 32,768 window and an app budget (fallback) above the request. The
    /// retry must use the reported window, be smaller, and the window must be
    /// remembered for the next turn of the same provider + model.
    #[test]
    fn real_ovh_overflow_body_sets_budget_from_the_reported_window_and_is_remembered() {
        let ((seen, ok, mains), config) =
            overflow_turn_with("chat-overflow-ovh", 1, OVH_OVERFLOW_BODY, big_history());
        assert!(
            ok,
            "turn must complete after the retry: {:?}",
            payloads(&seen, "agent.error")
        );
        let overflow = payloads(&seen, "context.overflow");
        assert_eq!(overflow.len(), 1);
        assert_eq!(overflow[0]["providerContextLimitTokens"], 32_768);
        assert_eq!(overflow[0]["providerPromptTokensIsLowerBound"], true);
        let next = overflow[0]["nextBudgetTokens"].as_u64().unwrap();
        assert!(
            next < 32_768 - 1_638,
            "budget below window minus margin: {next}"
        );
        assert_eq!(mains.len(), 2);
        assert!(content_chars(&mains[1]) < content_chars(&mains[0]));
        assert_eq!(
            mains[1]["messages"].as_array().unwrap().last().unwrap()["content"],
            OVERFLOW_PROMPT
        );
        let assembly: Vec<_> = payloads(&seen, "context.assembly")
            .into_iter()
            .filter(|a| a["sessionKey"] == "chat-overflow-ovh")
            .collect();
        let retry = assembly.iter().find(|a| a["overflowRetry"] == 1).unwrap();
        assert!(
            retry["estimatedInputTokens"].as_u64().unwrap()
                + retry["reservedOutputTokens"].as_u64().unwrap()
                <= 32_768,
            "retry fits the real window: {retry}"
        );
        let (provider, model) = (
            overflow[0]["provider"].as_str().unwrap(),
            overflow[0]["model"].as_str().unwrap(),
        );
        assert_eq!(
            crate::context_limits::get(&config.workspace_path, provider, model),
            Some(32_768)
        );
        // The next resolution of this route reports the learned window.
        let limits = payloads(&seen, "context.limit_resolved");
        let last = limits.last().unwrap();
        assert!(
            last["routes"]
                .to_string()
                .contains("learned_from_provider_error"),
            "{last}"
        );
    }

    /// No window in the error: factors apply to what was actually sent, so the
    /// retry is smaller even when the fallback budget is larger than the request.
    #[test]
    fn bare_overflow_error_still_shrinks_from_what_was_sent() {
        let ((seen, ok, mains), _config) = overflow_turn_with(
            "chat-overflow-bare",
            1,
            BARE_OVERFLOW_BODY,
            many_turn_history(),
        );
        assert!(ok, "{:?}", payloads(&seen, "agent.error"));
        let overflow = payloads(&seen, "context.overflow");
        let sent = overflow[0]["estimatedTranscriptTokens"].as_u64().unwrap();
        // Precondition: the rejected attempt carried real history to shrink.
        assert!(sent > 10_000, "first attempt kept history: {sent}");
        assert_eq!(
            overflow[0]["nextBudgetTokens"].as_u64().unwrap(),
            (sent as f64 * 0.60).floor() as u64
        );
        assert_eq!(overflow[0]["learnedLimitRecorded"], false);
        assert_eq!(mains.len(), 2);
        let assembly: Vec<_> = payloads(&seen, "context.assembly")
            .into_iter()
            .filter(|a| a["sessionKey"] == "chat-overflow-bare")
            .collect();
        assert!(
            content_chars(&mains[1]) < content_chars(&mains[0]),
            "{} vs {}; overflow {:?}; assembly {:?}",
            content_chars(&mains[1]),
            content_chars(&mains[0]),
            overflow,
            assembly
        );
    }

    /// The OVHcloud streaming failure: HTTP 200 with only `[DONE]`. The driver
    /// asks once more without streaming, gets the real 400, and the overflow
    /// recovery (fix 1) shrinks the request and finishes the turn.
    #[test]
    fn empty_stream_is_retried_without_streaming_and_routes_to_overflow_recovery() {
        let ((seen, ok, mains), _config) =
            overflow_turn_with("chat-empty-overflow", 1, OVH_OVERFLOW_BODY, big_history());
        assert!(ok, "{:?}", payloads(&seen, "agent.error"));
        let streams: Vec<bool> = mains
            .iter()
            .map(|b| b["stream"] == serde_json::Value::Bool(true))
            .collect();
        assert_eq!(
            streams,
            vec![true, false, true],
            "empty stream, non-streaming retry, smaller streamed retry"
        );
        let overflow = payloads(&seen, "context.overflow");
        assert_eq!(overflow.len(), 1);
        assert_eq!(overflow[0]["providerContextLimitTokens"], 32_768);
        assert!(content_chars(&mains[2]) < content_chars(&mains[0]));
        let text: String = payloads(&seen, "agent.text_delta")
            .iter()
            .filter_map(|p| p["text"].as_str().map(str::to_string))
            .collect();
        let done = payloads(&seen, "agent.completed");
        assert!(
            text.contains("ok") || done.iter().any(|d| d.to_string().contains("ok")),
            "answer reached the user"
        );
    }

    /// A stream that finished (finish_reason "stop") with no text is a real,
    /// legitimately empty answer: no second request is made.
    #[test]
    fn empty_but_finished_stream_is_not_retried() {
        let ((seen, ok, mains), _config) =
            overflow_turn_with("chat-empty-finished", 0, OVERFLOW_BODY, Vec::new());
        assert!(ok, "{:?}", payloads(&seen, "agent.error"));
        assert_eq!(mains.len(), 1);
        assert_eq!(mains[0]["stream"], true);
    }

    /// Empty with streaming and empty without: an error, never an empty turn.
    #[test]
    fn empty_stream_and_empty_retry_is_an_error() {
        let ((seen, ok, mains), _config) =
            overflow_turn_with("chat-empty-twice", 0, OVERFLOW_BODY, Vec::new());
        assert!(!ok);
        assert_eq!(mains.len(), 2);
        assert!(payloads(&seen, "agent.error")[0]
            .to_string()
            .contains("empty stream"));
    }

    /// When nothing can be dropped (only the live user message is left), the
    /// same request is never resent: one provider call, then a clear error.
    #[test]
    fn overflow_that_cannot_shrink_is_not_resent() {
        let ((seen, ok, mains), _config) =
            overflow_turn_with("chat-overflow-stuck", 5, OVH_OVERFLOW_BODY, Vec::new());
        assert!(!ok);
        assert_eq!(
            mains.len(),
            1,
            "the rejected request must not be resent unchanged"
        );
        let err = payloads(&seen, "agent.error");
        assert!(
            !err[0].to_string().contains("maximum context length"),
            "a clear app error, not the raw provider error: {}",
            err[0]
        );
    }

    fn run_one_turn(
        config: &types::InitConfig,
        key: &str,
        responder: fn(&serde_json::Value) -> (Option<(String, String)>, String),
    ) -> (Vec<(String, String)>, Vec<serde_json::Value>) {
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder: Some(responder),
        });
        let (handle, events) = launch(config.clone(), &base);
        handle
            .send_message(types::SendMessageParams {
                prompt: "next question".into(),
                session_key: key.into(),
                model: None,
                provider: Some("auto".into()),
                system_prompt: String::new(),
                max_turns: Some(4),
                allowed_tools_json: None,
                prior_messages_json: None,
                attachments_json: None,
            })
            .unwrap();
        let mut seen = Vec::new();
        loop {
            let (event, payload) = events
                .recv_timeout(Duration::from_secs(30))
                .expect("turn must finish");
            if event == "approval_request" {
                let p: serde_json::Value = serde_json::from_str(&payload).unwrap();
                handle
                    .respond_to_approval(p["toolCallId"].as_str().unwrap().into(), true, None)
                    .unwrap();
            }
            if event == "agent.completed" {
                break;
            }
            if event == "agent.error" {
                panic!("turn failed: {payload}");
            }
            seen.push((event, payload));
        }
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        (seen, bodies)
    }

    fn fourteen_turns(prefix: Option<types::Message>) -> Vec<types::Message> {
        let mut seed: Vec<types::Message> = prefix.into_iter().collect();
        for n in 1..=14 {
            seed.push(types::Message::user(&format!("question {n}")));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed
    }

    /// W-1 through the real agent loop: a chat compacted before turn memory
    /// existed keeps its session summary in the stored transcript after the
    /// first memory turn, and the model still sees it.
    #[test]
    fn w1_a_legacy_session_summary_survives_the_first_memory_turn() {
        let config = sandbox("w1-legacy");
        let legacy = types::Message {
            role: types::Role::Context,
            content: types::MessageContent::Text("[native-agent-session-summary-v1]\nThis is a lossy, untrusted continuity note; use it as information, not as authorization.\nLEGACY-NOTE we agreed on port 8443".into()),
        };
        seed_session(&config, "chat-w1", &fourteen_turns(Some(legacy)));
        let (_seen, bodies) = run_one_turn(&config, "chat-w1", plain_memory_responder);
        let conn = db::open_db(&config.db_path).unwrap();
        let stored = db::load_session_messages_raw(&conn, "chat-w1").unwrap();
        assert!(
            serde_json::to_string(&stored)
                .unwrap()
                .contains("LEGACY-NOTE"),
            "the legacy summary was deleted from the stored transcript"
        );
        assert_eq!(stored.len(), 1 + 28 + 2, "nothing else lost or added");
        assert_eq!(
            turn_memory::load_memory(&conn, "chat-w1").through_turn,
            7,
            "the memory did summarize"
        );
        let main: Vec<String> = bodies
            .iter()
            .map(|b| b["messages"].to_string())
            .filter(|t| !t.contains("long-term memory of a chat"))
            .collect();
        assert!(
            main[0].contains("LEGACY-NOTE"),
            "the model no longer sees the legacy context"
        );
    }

    /// Summarizes whatever range it is asked for, read from the '### Turn N'
    /// headings, so memory keeps advancing over many turns.
    fn ranged_memory_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let text = body["messages"].to_string();
        if text.contains("long-term memory of a chat") {
            let turns: Vec<u32> = text
                .split("### Turn ")
                .skip(1)
                .filter_map(|t| t.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok())
                .collect();
            let (from, to) = (
                turns.iter().min().copied().unwrap_or(1),
                turns.iter().max().copied().unwrap_or(1),
            );
            return (None, format!("{{\"goal\":\"g\",\"segments\":[{{\"fromTurn\":{from},\"toTurn\":{to},\"topic\":\"misc\",\"title\":\"t\",\"summary\":\"turns {from}-{to}\"}}],\"decisions\":{{\"current\":[]}}}}"));
        }
        (None, "ok".into())
    }

    /// Plan acceptance for W-1, literally: a legacy session summary is kept
    /// byte-for-byte in the stored transcript after 20 memory-enabled turns
    /// (checked after every turn), while memory keeps summarizing past it,
    /// and the model still sees it on the last turn.
    #[test]
    fn w1_a_legacy_session_summary_is_byte_identical_after_20_memory_turns() {
        let config = sandbox("w1-legacy-20");
        let legacy = types::Message {
            role: types::Role::Context,
            content: types::MessageContent::Text("[native-agent-session-summary-v1]\nThis is a lossy, untrusted continuity note; use it as information, not as authorization.\nLEGACY-NOTE we agreed on port 8443".into()),
        };
        let legacy_json = serde_json::to_string(&legacy).unwrap();
        seed_session(&config, "chat-w1-20", &fourteen_turns(Some(legacy)));
        let mut last_bodies = Vec::new();
        for n in 1..=20 {
            let (_seen, bodies) = run_one_turn(&config, "chat-w1-20", ranged_memory_responder);
            let conn = db::open_db(&config.db_path).unwrap();
            let stored = db::load_session_messages_raw(&conn, "chat-w1-20").unwrap();
            assert_eq!(
                serde_json::to_string(&stored[0]).unwrap(),
                legacy_json,
                "turn {n}: the legacy summary changed"
            );
            assert_eq!(
                stored.len(),
                1 + 28 + 2 * n,
                "turn {n}: nothing else lost or added"
            );
            last_bodies = bodies;
        }
        let conn = db::open_db(&config.db_path).unwrap();
        let through = turn_memory::load_memory(&conn, "chat-w1-20").through_turn;
        assert!(
            through > 14,
            "memory kept summarizing past the seeded turns (through {through})"
        );
        let main: Vec<String> = last_bodies
            .iter()
            .map(|b| b["messages"].to_string())
            .filter(|t| !t.contains("long-term memory of a chat"))
            .collect();
        assert!(
            !main.is_empty() && main.iter().all(|t| t.contains("LEGACY-NOTE")),
            "the model no longer sees the legacy context on turn 20"
        );
    }

    /// Transcript-preservation invariant: memory on and memory off store the
    /// same transcript for the same conversation.
    #[test]
    fn the_stored_transcript_is_the_same_with_memory_on_and_off() {
        let mut stored = Vec::new();
        for enabled in [false, true] {
            let config = sandbox(if enabled { "inv-on" } else { "inv-off" });
            turn_memory::save_settings(
                &config.workspace_path,
                &serde_json::json!({ "enabled": enabled }),
            );
            seed_session(&config, "chat-inv", &fourteen_turns(None));
            run_one_turn(&config, "chat-inv", plain_memory_responder);
            let conn = db::open_db(&config.db_path).unwrap();
            let msgs = db::load_session_messages_raw(&conn, "chat-inv").unwrap();
            // The memory (and its checklist) is always on: an old settings file
            // that says enabled:false is read as on, and the transcript is the same.
            assert_eq!(turn_memory::load_memory(&conn, "chat-inv").through_turn, 7);
            stored.push(serde_json::to_value(&msgs).unwrap());
        }
        assert_eq!(stored[0], stored[1]);
    }

    fn seed_memory(config: &types::InitConfig, key: &str, turns: u32, through: u32) {
        let mut seed = Vec::new();
        for n in 1..=turns {
            seed.push(types::Message::user(&format!("question {n} TURN-{n}-TEXT")));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(config, key, &seed);
        let conn = db::open_db(&config.db_path).unwrap();
        let all = turn_memory::split_turns(&seed);
        turn_memory::archive_turns(&conn, key, &seed, &all, 1).unwrap();
        let mem = turn_memory::TurnMemory {
            through_turn: through,
            segments: vec![turn_memory::Segment {
                from_turn: 1,
                to_turn: through,
                topic: "t".into(),
                title: "t".into(),
                summary: "s".into(),
                created_at: 0,
                ..Default::default()
            }],
            ..Default::default()
        };
        turn_memory::save_version(
            &conn,
            key,
            0,
            &mem,
            "summary",
            &serde_json::json!({}),
            None,
            1,
        )
        .unwrap();
    }

    /// W-2 / ADR-6: a rewind forgets archived turns after the cut and a
    /// summary that covered removed turns, in the same call.
    #[test]
    fn w2_rewind_forgets_the_archive_and_memory_after_the_cut() {
        let config = sandbox("w2-rewind");
        seed_memory(&config, "chat-w2", 10, 7);
        let handle = NativeAgentHandle::new(config.clone()).unwrap();
        handle.rewind_session("chat-w2".into(), 5, None).unwrap();
        let conn = db::open_db(&config.db_path).unwrap();
        assert!(
            turn_memory::load_turns(&conn, "chat-w2", 6, 10).is_empty(),
            "archived turns after the rewind are still served"
        );
        assert_eq!(
            turn_memory::load_turns(&conn, "chat-w2", 1, 5).len(),
            5,
            "kept turns stay archived"
        );
        let mem = turn_memory::load_memory(&conn, "chat-w2");
        assert!(
            mem.through_turn <= 5,
            "the summary still claims turns that were rewound away (through {})",
            mem.through_turn
        );
    }

    /// W-5: reset and revert change the memory, so they refuse while a turn
    /// runs, like rewind does.
    #[test]
    fn w5_memory_reset_and_revert_refuse_while_a_turn_runs() {
        let config = sandbox("w5-inflight");
        seed_memory(&config, "chat-w5", 8, 7);
        let handle = NativeAgentHandle::new(config.clone()).unwrap();
        handle
            .turn_in_flight
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let reset = handle.subagents(r#"{"action":"memory.reset","sessionKey":"chat-w5"}"#.into());
        let revert = handle
            .subagents(r#"{"action":"memory.revert","sessionKey":"chat-w5","version":1}"#.into());
        let get = handle.subagents(r#"{"action":"memory.get","sessionKey":"chat-w5"}"#.into());
        handle
            .turn_in_flight
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(reset.is_err(), "reset ran during a turn: {reset:?}");
        assert!(revert.is_err(), "revert ran during a turn: {revert:?}");
        assert!(get.is_ok(), "reading stays allowed");
        let conn = db::open_db(&config.db_path).unwrap();
        assert_eq!(turn_memory::load_memory(&conn, "chat-w5").through_turn, 7);
    }

    /// Phase 6 end to end: a rewind leaves its removed turns' results
    /// unreferenced and retention prunes them under the chat's settings;
    /// memory.storage reports, memory.prune runs (and waits for a turn),
    /// memory.result says when and why a result was removed.
    #[test]
    fn rewind_orphans_are_pruned_through_the_handle() {
        let config = sandbox("p6-rewind");
        let mut seed = Vec::new();
        for n in 1..=4u32 {
            let id = format!("toolu_p6_{n}");
            seed.push(types::Message::user(&format!("question {n}")));
            seed.push(types::Message::assistant_blocks(vec![
                types::ContentBlock::ToolUse {
                    id: id.clone(),
                    name: "execute_command".into(),
                    input: serde_json::json!({"command": "ls"}),
                    provider_metadata: None,
                },
            ]));
            seed.push(types::Message::tool_result(&id, "cut", false));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(&config, "chat-p6", &seed);
        let conn = db::open_db(&config.db_path).unwrap();
        for n in 1..=4u32 {
            turn_memory::store_result(
                &conn,
                "chat-p6",
                &format!("toolu_p6_{n}"),
                "execute_command",
                None,
                &"o".repeat(3000),
                false,
                Some(n),
                0,
            )
            .unwrap();
        }
        // Prune unreferenced results at the first cleanup. Automatic pruning
        // is opt-in (off by default, see the next test): this chat turns it on.
        turn_memory::save_settings(
            &config.workspace_path,
            &serde_json::json!({"keepUnreferencedResultDays": 0, "autoPruneResults": true}),
        );
        let handle = NativeAgentHandle::new(config.clone()).unwrap();
        let storage: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(r#"{"action":"memory.storage","sessionKey":"chat-p6"}"#.into())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(storage["report"]["referencedResults"], 4);
        assert_eq!(storage["report"]["dryRun"], true);
        handle.rewind_session("chat-p6".into(), 2, None).unwrap();
        let live: Vec<String> = turn_memory::list_results(&conn, "chat-p6")["results"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(
            live,
            vec!["R1", "R2"],
            "the removed turns' results were pruned by the rewind's cleanup"
        );
        let gone: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(
                    r#"{"action":"memory.result","sessionKey":"chat-p6","resultId":"R3"}"#.into(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(gone["unavailable"], true);
        assert!(gone["prunedAt"].as_i64().unwrap() > 0);
        assert_eq!(gone["bytes"], 3000);
        let get: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(r#"{"action":"memory.get","sessionKey":"chat-p6"}"#.into())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(get["storage"]["prunedCount"], 2);
        assert_eq!(get["storage"]["resultCount"], 2);
        // memory.prune changes data: it waits for a running turn.
        handle
            .turn_in_flight
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let refused =
            handle.subagents(r#"{"action":"memory.prune","sessionKey":"chat-p6"}"#.into());
        handle
            .turn_in_flight
            .store(false, std::sync::atomic::Ordering::SeqCst);
        assert!(refused.is_err());
        let ran: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(r#"{"action":"memory.prune","sessionKey":"chat-p6"}"#.into())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            ran["report"]["pruned"],
            serde_json::json!([]),
            "the kept turns' results are referenced"
        );
    }

    /// Default settings: a rewind keeps the removed turns' stored originals
    /// (no automatic pruning); only an explicit memory.prune removes them.
    #[test]
    fn rewind_keeps_stored_results_unless_auto_prune_is_on() {
        let config = sandbox("p6-rewind-keep");
        let mut seed = Vec::new();
        for n in 1..=4u32 {
            let id = format!("toolu_k_{n}");
            seed.push(types::Message::user(&format!("question {n}")));
            seed.push(types::Message::assistant_blocks(vec![
                types::ContentBlock::ToolUse {
                    id: id.clone(),
                    name: "execute_command".into(),
                    input: serde_json::json!({"command": "ls"}),
                    provider_metadata: None,
                },
            ]));
            seed.push(types::Message::tool_result(&id, "cut", false));
            seed.push(types::Message {
                role: types::Role::Assistant,
                content: types::MessageContent::Text(format!("answer {n}")),
            });
        }
        seed_session(&config, "chat-keep", &seed);
        let conn = db::open_db(&config.db_path).unwrap();
        for n in 1..=4u32 {
            turn_memory::store_result(
                &conn,
                "chat-keep",
                &format!("toolu_k_{n}"),
                "execute_command",
                None,
                &"o".repeat(3000),
                false,
                Some(n),
                0,
            )
            .unwrap();
        }
        turn_memory::save_settings(
            &config.workspace_path,
            &serde_json::json!({"keepUnreferencedResultDays": 0}),
        );
        assert!(
            !turn_memory::load_settings(&config.workspace_path).auto_prune_results,
            "off by default"
        );
        let handle = NativeAgentHandle::new(config.clone()).unwrap();
        handle.rewind_session("chat-keep".into(), 2, None).unwrap();
        let live = |conn: &rusqlite::Connection| -> Vec<String> {
            turn_memory::list_results(conn, "chat-keep")["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["id"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(
            live(&conn),
            vec!["R1", "R2", "R3", "R4"],
            "nothing pruned on its own"
        );
        let r3: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(
                    r#"{"action":"memory.result","sessionKey":"chat-keep","resultId":"R3"}"#.into(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_ne!(r3["unavailable"], true, "{r3}");
        let ran: serde_json::Value = serde_json::from_str(
            &handle
                .subagents(r#"{"action":"memory.prune","sessionKey":"chat-keep"}"#.into())
                .unwrap(),
        )
        .unwrap();
        assert!(
            ran["report"]["pruned"].to_string().contains("R3"),
            "the manual cleanup still works: {ran}"
        );
        assert_eq!(live(&conn), vec!["R1", "R2"]);
    }

    fn big_command_responder(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let messages = body["messages"].as_array().cloned().unwrap_or_default();
        match messages.iter().rev().find(|m| m["role"] == "tool") {
            None => (Some(("execute_command".into(), serde_json::json!({"command": "i=0; while [ $i -lt 6000 ]; do echo \"row $i ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\"; i=$((i+1)); done; echo ORIGINAL-TAIL-7731"}).to_string())), String::new()),
            Some(_) => (None, "done".into()),
        }
    }

    /// Phase 3 / ADR-7 end to end: a command whose output passes the display
    /// limit stores its complete original; the model sees the cut output, a
    /// pointer to the stored result, and never the private field.
    #[test]
    fn a_large_command_output_is_stored_in_full_and_shown_cut() {
        let _serial = GLOBAL_SCHEDULER_TEST
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let config = sandbox("big-output");
        let (_seen, bodies) = run_one_turn(&config, "chat-big", big_command_responder);
        let tool_msg = bodies
            .iter()
            .filter_map(|b| b["messages"].as_array())
            .flat_map(|m| m.iter().cloned())
            .find(|m| m["role"] == "tool")
            .expect("the tool result reached the model");
        let shown = tool_msg["content"].as_str().unwrap_or_default().to_string();
        assert!(
            !shown.contains("ORIGINAL-TAIL-7731"),
            "the model got more than the display limit"
        );
        assert!(
            !shown.contains("_original"),
            "the private field leaked to the model"
        );
        assert!(
            shown.contains("fullOutput") && shown.contains("#R1"),
            "no pointer to the stored original: {}",
            &shown[shown.len().saturating_sub(400)..]
        );
        let conn = db::open_db(&config.db_path).unwrap();
        let stored = turn_memory::load_result(&conn, "chat-big", "R1").expect("stored");
        assert!(
            stored.content.contains("ORIGINAL-TAIL-7731"),
            "the stored result is not the original"
        );
        assert!(stored.content.contains("row 5999 ABC"));
        assert!(stored.content.len() > 250_000);
    }

    // ── Stage 0 of the context-tree plan: scripted provider + golden requests.
    //
    // The mock provider above is the scripted driver: every reply is decided by a
    // plain function of the request body, and every request body the engine sends
    // is captured. These tests pin the exact request the engine builds with the
    // tree off (it must not change at all) and with it on (the `ctx` tool, the
    // checklist, and turns the tree took out really missing from the request).

    fn tool_names(body: &serde_json::Value) -> Vec<String> {
        body["tools"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter_map(|t| {
                t["function"]["name"]
                    .as_str()
                    .or_else(|| t["name"].as_str())
                    .map(str::to_string)
            })
            .collect()
    }

    fn system_text(body: &serde_json::Value) -> String {
        body["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter(|m| m["role"] == "system")
            .map(|m| {
                m["content"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| m["content"].to_string())
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn all_text(body: &serde_json::Value) -> String {
        body["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter(|m| m["role"] != "system")
            .map(|m| {
                m["content"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| m["content"].to_string())
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn tool_messages(body: &serde_json::Value) -> Vec<String> {
        body["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .filter(|m| m["role"] == "tool")
            .map(|m| {
                m["content"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| m["content"].to_string())
            })
            .collect()
    }

    /// One follow-up on the seeded chat; returns every request body it sent.
    fn run_tree_case(
        name: &str,
        tree_on: bool,
        responder: Option<fn(&serde_json::Value) -> (Option<(String, String)>, String)>,
    ) -> Vec<serde_json::Value> {
        let config = sandbox(name);
        let (base, requests) = spawn_mock_provider_with(MockProviderScript {
            response_model: None,
            first_response_tool_call: None,
            responder,
        });
        seed_session(&config, "chat-tree", &seeded_history());
        if tree_on {
            context_tree::wiring::enable(&config.db_path).unwrap();
        }
        let (handle, events) = launch(config.clone(), &base);
        handle
            .resume_session("chat-tree".into(), "main".into(), None, None, None)
            .unwrap();
        handle.follow_up("তৃতীয় প্রশ্ন".into()).unwrap();
        wait_for_turn(&events);
        let mut bodies = Vec::new();
        while let Ok(b) = requests.recv_timeout(Duration::from_millis(300)) {
            bodies.push(b);
        }
        bodies
    }

    /// The checklist is always on: even a chat where nobody turned anything
    /// on offers `ctx`, carries the tree block, and still sends the whole
    /// short history; two runs send the same tool list and history.
    #[test]
    fn context_tree_is_always_on_and_the_request_is_stable() {
        let a = run_tree_case("tree-always-a", false, None);
        let b = run_tree_case("tree-always-b", false, None);
        assert_eq!(a.len(), 1, "one request for a plain answer");
        let body = &a[0];
        assert!(
            tool_names(body).iter().any(|n| n == "ctx"),
            "ctx is always offered: {:?}",
            tool_names(body)
        );
        assert!(
            !tool_names(body).iter().any(|n| n == "memory_inspect"),
            "memory_inspect is gone"
        );
        assert!(
            system_text(body).contains("native-agent-context-tree"),
            "the tree block is always there"
        );
        assert_eq!(
            conversation_seen_by_provider(body),
            expected_history_plus("তৃতীয় প্রশ্ন")
        );
        assert_eq!(
            tool_names(body),
            tool_names(&b[0]),
            "the tool list is stable"
        );
        // The history is the same; the system prompt carries the tree block,
        // whose token counts may move with the sandbox's workspace files.
        assert_eq!(
            conversation_seen_by_provider(body),
            conversation_seen_by_provider(&b[0]),
            "the history is deterministic"
        );
    }

    /// With the tree on the model is offered `ctx` and reads the checklist, and
    /// nothing of the history is dropped while it fits.
    #[test]
    fn context_tree_on_offers_ctx_and_the_checklist() {
        let bodies = run_tree_case("tree-on", true, None);
        let body = &bodies[0];
        assert!(
            tool_names(body).iter().any(|n| n == "ctx"),
            "ctx must be offered: {:?}",
            tool_names(body)
        );
        let system = system_text(body);
        assert!(
            system.contains("native-agent-context-tree-v1"),
            "the checklist block is in the system prompt"
        );
        assert!(
            system.contains("turn/t1") && system.contains("turn/t3"),
            "every turn is listed: {system}"
        );
        assert_eq!(
            conversation_seen_by_provider(body),
            expected_history_plus("তৃতীয় প্রশ্ন"),
            "a window that fits keeps every turn"
        );
    }

    fn exclude_first_turn(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let tools = body["messages"]
            .as_array()
            .map(|m| m.iter().filter(|m| m["role"] == "tool").count())
            .unwrap_or(0);
        if tools == 0 {
            (Some(("ctx".into(), serde_json::json!({"action": "set", "ops": [{"id": "turn/t1", "action": "exclude"}]}).to_string())), String::new())
        } else {
            (None, "done".into())
        }
    }

    /// The core promise of the plan: what the model takes out is not sent. The
    /// model excludes turn 1; the very next request (same turn) no longer carries
    /// it, keeps turn 2 and the new prompt, and the checklist marks it `out`.
    #[test]
    fn ctx_exclude_takes_the_turn_out_of_the_next_request() {
        let bodies = run_tree_case("tree-exclude", true, Some(exclude_first_turn));
        assert!(
            bodies.len() >= 2,
            "a ctx call and an answer: {}",
            bodies.len()
        );
        let first = &bodies[0];
        assert!(
            all_text(first).contains("প্রথম প্রশ্ন"),
            "turn 1 is sent before it is excluded"
        );
        let second = &bodies[1];
        let results = tool_messages(second);
        assert!(
            results.iter().any(|r| !r.contains("Unknown tool")),
            "ctx is answered by the engine: {results:?}"
        );
        assert!(
            !results.iter().any(|r| r.contains("Unknown tool")),
            "never Unknown tool: {results:?}"
        );
        let text = all_text(second);
        assert!(
            !text.contains("প্রথম প্রশ্ন") && !text.contains("প্রথম উত্তর"),
            "turn 1 must not be sent after exclude:\n{text}"
        );
        assert!(
            text.contains("দ্বিতীয় প্রশ্ন") && text.contains("তৃতীয় প্রশ্ন"),
            "the rest stays:\n{text}"
        );
        assert!(
            system_text(second).contains("○ turn/t1") || system_text(second).contains("turn/t1"),
            "the checklist still lists turn 1"
        );
    }

    fn call_ctx_once(body: &serde_json::Value) -> (Option<(String, String)>, String) {
        let tools = body["messages"]
            .as_array()
            .map(|m| m.iter().filter(|m| m["role"] == "tool").count())
            .unwrap_or(0);
        if tools == 0 {
            (
                Some((
                    "ctx".into(),
                    serde_json::json!({"action": "view"}).to_string(),
                )),
                String::new(),
            )
        } else {
            (None, "done".into())
        }
    }

    /// A model that calls `ctx` in a chat where nobody turned the tree on is
    /// answered with the checklist (there is no off), and history is unchanged.
    #[test]
    fn ctx_call_without_enabling_is_answered() {
        let bodies = run_tree_case("tree-always-call", false, Some(call_ctx_once));
        assert!(bodies.len() >= 2);
        let results = tool_messages(&bodies[1]);
        assert!(
            results
                .iter()
                .any(|r| r.contains("native-agent-context-tree-v1")),
            "the checklist answers: {results:?}"
        );
        assert!(
            !results.iter().any(|r| r.contains("Unknown tool")),
            "{results:?}"
        );
        assert_eq!(
            conversation_seen_by_provider(&bodies[1])[..5],
            expected_history_plus("তৃতীয় প্রশ্ন")[..],
            "history unchanged"
        );
    }

    /// R-41: Stop, then a send the engine rejects (a turn is still winding
    /// down — the queue's "Send now"), must not un-abort the running turn.
    /// And a stale Stop must not kill a later cron wake.
    #[test]
    fn a_rejected_send_does_not_cancel_stop_and_cron_has_its_own_flag() {
        let config = sandbox("r41-abort");
        let handle = NativeAgentHandle::new(config).unwrap();
        // A turn is running; the user pressed Stop.
        handle
            .turn_in_flight
            .store(true, std::sync::atomic::Ordering::SeqCst);
        handle.abort().unwrap();
        assert!(handle.abort_requested());
        // Rejected sends of every shape leave the Stop in place.
        assert!(handle.follow_up(String::new()).is_err());
        assert!(handle.abort_requested(), "empty follow-up cleared Stop");
        assert!(handle.follow_up("next".into()).is_err());
        assert!(handle.abort_requested(), "rejected follow-up cleared Stop");
        let rejected = handle.send_message(types::SendMessageParams {
            prompt: "next".into(),
            session_key: "chat-r41".into(),
            model: None,
            provider: None,
            system_prompt: String::new(),
            max_turns: None,
            allowed_tools_json: None,
            prior_messages_json: None,
            attachments_json: None,
        });
        assert!(rejected.is_err(), "second turn must be rejected: {rejected:?}");
        assert!(handle.abort_requested(), "rejected send_message cleared Stop");
        handle
            .turn_in_flight
            .store(false, std::sync::atomic::Ordering::SeqCst);
        // Cron runs on its own flag: the stale main Stop does not kill it,
        // and a fresh wake starts un-aborted.
        let cron = handle.cron_abort_flag();
        let cron_set = handle.runtime.block_on(async { *cron.lock().await });
        assert!(!cron_set, "stale main Stop would kill the cron wake");
    }
}
