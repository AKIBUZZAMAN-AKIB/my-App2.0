//! Background summaries (Phase 4, ADR-4): the in-process worker that runs
//! the durable jobs of `turn_memory::jobs` on the existing Tokio runtime.
//!
//! - The user's turn never waits for a summary: `memory_loop::apply` only
//!   queues the next due batch and folds with the latest *committed*
//!   version; every turn after it reaches the model as its original.
//! - One worker per chat in this process (`WORKERS`), and at most one
//!   active job per chat in the database (partial unique index), so batches
//!   run one after another, each on top of the version before it.
//! - A job reads the stored transcript (`messages`, the source of truth),
//!   checks that the turns still hash to the job's `input_hash`, and saves
//!   its version and marks itself `done` in one transaction, only while it
//!   still holds its lease. A rewind/reset/clear cancels it in the database
//!   (same transaction as the change) and here (`cancel`), so its model call
//!   stops and nothing it produced is saved.
//! - A worker that dies (app killed) leaves an expiring lease; the next
//!   worker claims the job when the lease ends, and `recover_orphans` at
//!   startup frees jobs of an earlier process at once.

use super::memory_loop::{Abort, RouteTextModel};
use super::{RoutePlan, WebLlmPending};
use crate::event_bus;
use crate::runtime_config::AgentRuntimeConfig;
use crate::tokens::TokenMeter;
use crate::turn_memory::{self as tm, commit, jobs, results};
use crate::types::Message;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

/// Everything a job needs that outlives the turn that queued it.
pub(crate) struct WorkerEnv {
    pub(super) db_path: String,
    pub(super) workspace_path: String,
    pub(super) session_key: String,
    pub(super) callback: Option<Arc<dyn crate::NativeEventCallback>>,
    pub(super) route_plan: RoutePlan,
    pub(super) runtime_config: AgentRuntimeConfig,
    pub(super) webllm_pending: WebLlmPending,
    pub(super) meter: TokenMeter,
    pub(super) context_budget: usize,
    pub(super) max_output: u32,
}

struct Slot {
    generation: u64,
    abort: Arc<AtomicBool>,
    wake: Arc<Notify>,
}

/// A chat's identity in this process: its database and its session key.
/// Two databases may hold chats with the same session key; they never
/// share a worker, a remembered route, or a cancellation.
type WorkerKey = (String, String);

static WORKERS: LazyLock<Mutex<HashMap<WorkerKey, Slot>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
/// The last model route each chat used, so the memory screen's "retry" can
/// start a job before the next turn.
static ENVS: LazyLock<Mutex<HashMap<WorkerKey, Arc<WorkerEnv>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static GENERATION: AtomicU64 = AtomicU64::new(1);
/// This process: lease owners are `"{INSTANCE}#{generation}"`.
pub(crate) static INSTANCE: LazyLock<String> =
    LazyLock::new(|| uuid::Uuid::new_v4().simple().to_string());

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Messages of turns `from..=to` of the stored transcript.
pub(crate) fn slices_of(
    messages: &[Message],
    turns: &[tm::Turn],
    from: u32,
    to: u32,
) -> Vec<(u32, Vec<Message>)> {
    turns[(from - 1) as usize..to as usize]
        .iter()
        .map(|t| (t.no, messages[t.start..t.end].to_vec()))
        .collect()
}

/// Plan from the stored transcript and queue the first due batch.
/// Idempotent: the same batch is never queued twice. `complete_hint` is the
/// number of complete turns the running turn sees (its own prompt is not
/// stored yet, so every stored turn is complete); without it the last
/// stored turn is treated as possibly unfinished.
pub(crate) fn enqueue_due(
    conn: &rusqlite::Connection,
    session_key: &str,
    workspace_path: &str,
    complete_hint: Option<u32>,
    now: i64,
) -> Option<jobs::Enqueued> {
    let settings = tm::load_settings(workspace_path);
    if !settings.enabled {
        return None;
    }
    let messages = crate::db::load_session_messages_raw(conn, session_key).ok()?;
    let turns = tm::split_turns(&messages);
    let stored = turns.len() as u32;
    let complete = match complete_hint {
        Some(c) => c.min(stored),
        None => stored.saturating_sub(1),
    };
    if complete == 0 {
        return None;
    }
    let mem = tm::load_memory(conn, session_key);
    if mem.from_newer_build()
        || mem.unreadable && mem.through_turn > 0
        || mem.through_turn > complete
    {
        return None;
    }
    let (from, to) = *tm::plan_batches(complete, mem.through_turn, &settings).first()?;
    let hash = jobs::input_hash(&slices_of(&messages, &turns, from, to));
    jobs::enqueue(conn, session_key, from, to, mem.version, &hash, now).ok()
}

/// Queue what is due for the chat and make sure its worker runs.
pub(crate) fn queue_and_kick(
    env: Arc<WorkerEnv>,
    complete: u32,
    handle: &tokio::runtime::Handle,
) -> Option<jobs::Enqueued> {
    let queued = crate::db::open_db(&env.db_path).ok().and_then(|c| {
        enqueue_due(
            &c,
            &env.session_key,
            &env.workspace_path,
            Some(complete),
            now_ms(),
        )
    });
    kick(env, handle);
    queued
}

/// Start the chat's worker, or wake it when it already runs.
fn worker_key(env: &WorkerEnv) -> WorkerKey {
    // R-47: keyed by database + session, so two handles/databases with
    // the same session key cannot share a worker slot.
    (env.db_path.clone(), env.session_key.clone())
}

pub(crate) fn kick(env: Arc<WorkerEnv>, handle: &tokio::runtime::Handle) {
    let key = worker_key(&env);
    if let Ok(mut e) = ENVS.lock() {
        e.insert(key.clone(), env.clone());
        // Bounded: routes for old chats are dropped (retry then waits
        // for the next turn, as documented).
        while e.len() > 64 {
            let Some(old) = e.keys().find(|k| *k != &key).cloned() else {
                break;
            };
            e.remove(&old);
        }
    }
    let Ok(mut w) = WORKERS.lock() else { return };
    if let Some(slot) = w.get(&key) {
        slot.wake.notify_one();
        return;
    }
    let generation = GENERATION.fetch_add(1, Ordering::Relaxed);
    let abort = Arc::new(AtomicBool::new(false));
    let wake = Arc::new(Notify::new());
    w.insert(
        key,
        Slot {
            generation,
            abort: abort.clone(),
            wake: wake.clone(),
        },
    );
    drop(w);
    handle.spawn(run(env, generation, abort, wake));
}

/// Start the worker of a chat with the route it last used ("retry" on the
/// memory screen). False when this process has not run a turn of the chat
/// yet: the job then runs on the next turn.
pub(crate) fn kick_known(
    db_path: &str,
    session_key: &str,
    handle: &tokio::runtime::Handle,
) -> bool {
    let key = (db_path.to_string(), session_key.to_string());
    let env = ENVS.lock().ok().and_then(|e| e.get(&key).cloned());
    match env {
        Some(env) => {
            kick(env, handle);
            true
        }
        None => false,
    }
}

/// Stop the chat's worker now (its model call is dropped). The caller has
/// cancelled the job in the database, so nothing it made is saved; a later
/// turn starts a fresh worker.
pub(crate) fn cancel(db_path: &str, session_key: &str) {
    let key = (db_path.to_string(), session_key.to_string());
    let slot = WORKERS.lock().ok().and_then(|mut w| w.remove(&key));
    if let Some(slot) = slot {
        slot.abort.store(true, Ordering::SeqCst);
        slot.wake.notify_one();
    }
}

/// Does this process run a worker for the chat?
pub(crate) fn is_running(db_path: &str, session_key: &str) -> bool {
    let key = (db_path.to_string(), session_key.to_string());
    WORKERS
        .lock()
        .map(|w| w.contains_key(&key))
        .unwrap_or(false)
}

fn leave(key: &WorkerKey, generation: u64) {
    if let Ok(mut w) = WORKERS.lock() {
        if w.get(key).map(|s| s.generation) == Some(generation) {
            w.remove(key);
        }
    }
}

/// Longest wait for a retry or a lease before the worker exits (the next
/// turn starts it again).
const MAX_IDLE_WAIT_MS: i64 = jobs::BACKOFF_CAP_MS + jobs::LEASE_MS;

async fn run(env: Arc<WorkerEnv>, generation: u64, abort: Arc<AtomicBool>, wake: Arc<Notify>) {
    // R-47: the slot is released even if the worker panics.
    struct LeaveGuard(WorkerKey, u64);
    impl Drop for LeaveGuard {
        fn drop(&mut self) {
            leave(&self.0, self.1);
        }
    }
    let _leave = LeaveGuard(worker_key(&env), generation);
    let key = env.session_key.clone();
    let wkey = worker_key(&env);
    let owner = format!("{}#{}", *INSTANCE, generation);
    loop {
        if abort.load(Ordering::SeqCst) {
            break;
        }
        let claimed = crate::db::open_db(&env.db_path).ok().and_then(|c| {
            jobs::claim(&c, &key, &owner, now_ms(), jobs::LEASE_MS)
                .ok()
                .flatten()
        });
        if let Some(job) = claimed {
            if run_job(&env, &job, &owner, &abort).await {
                if let Ok(c) = crate::db::open_db(&env.db_path) {
                    enqueue_due(&c, &key, &env.workspace_path, None, now_ms());
                }
            }
            continue;
        }
        // Nothing runnable now. Decide under the registry lock, so a job
        // queued meanwhile either is seen here or finds no worker and
        // starts one.
        let wait_until = {
            let Ok(mut w) = WORKERS.lock() else { break };
            if w.get(&wkey).map(|s| s.generation) != Some(generation) {
                break;
            }
            let now = now_ms();
            match crate::db::open_db(&env.db_path)
                .ok()
                .and_then(|c| jobs::next_due(&c, &key, now))
            {
                // R-47: due-but-unclaimable must back off, not spin.
                Some(0) => Some(now + 250),
                Some(t) if t - now <= MAX_IDLE_WAIT_MS => Some(t),
                _ => {
                    w.remove(&wkey);
                    return;
                }
            }
        };
        if let Some(t) = wait_until {
            let ms = (t - now_ms()).max(0) as u64 + 50;
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(ms)) => {}
                _ = wake.notified() => {}
            }
        }
    }
}

/// Run one claimed job. True when it ended well (done or not needed) and the
/// next due batch may be queued.
async fn run_job(env: &WorkerEnv, job: &jobs::Job, owner: &str, abort: &Arc<AtomicBool>) -> bool {
    let key = env.session_key.as_str();
    let callback = env.callback.as_deref();
    let (from, to) = (job.from_turn, job.to_turn);
    let base_payload = |extra: serde_json::Value| {
        let mut v = serde_json::json!({"fromTurn": from, "toTurn": to, "jobKey": job.job_key, "attempt": job.attempts, "maxAttempts": job.max_attempts, "background": true, "sessionKey": key});
        if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
            for (k, x) in e {
                o.insert(k.clone(), x.clone());
            }
        }
        v
    };

    // ── Check the job still fits the chat (before any model call) ──
    let Ok(conn) = crate::db::open_db(&env.db_path) else {
        // The lease runs out and the job is claimed again.
        return false;
    };
    let mem = tm::load_memory(&conn, key);
    if mem.through_turn >= to {
        let _ = jobs::finish(&conn, key, &job.job_key, owner, None, now_ms());
        return true;
    }
    if mem.through_turn + 1 != from || mem.from_newer_build() {
        let _ = jobs::supersede(
            &conn,
            key,
            &job.job_key,
            owner,
            &format!(
                "the summary now ends at turn {}, not {}",
                mem.through_turn,
                from - 1
            ),
            now_ms(),
        );
        return true;
    }
    let Ok(messages) = crate::db::load_session_messages_raw(&conn, key) else {
        let _ = jobs::fail(
            &conn,
            key,
            &job.job_key,
            owner,
            "could not read the stored transcript",
            now_ms(),
        );
        return false;
    };
    let turns = tm::split_turns(&messages);
    if (to as usize) > turns.len() {
        let _ = jobs::supersede(
            &conn,
            key,
            &job.job_key,
            owner,
            "those turns are no longer in the transcript",
            now_ms(),
        );
        return true;
    }
    let originals = slices_of(&messages, &turns, from, to);
    if jobs::input_hash(&originals) != job.input_hash {
        let _ = jobs::supersede(
            &conn,
            key,
            &job.job_key,
            owner,
            "the turns changed after the job was queued",
            now_ms(),
        );
        return true;
    }
    let ids = tm::result_ids(&conn, key);
    let mut slices = originals;
    results::use_stored_originals(&mut slices, &|tu| {
        ids.get(tu)
            .and_then(|id| tm::load_result(&conn, key, id))
            .map(|r| r.content)
    });
    drop(conn);

    // ── Summarize, renewing the lease ──
    let _busy = tm::mark_summarizing(&env.db_path, key, from, to);
    event_bus::emit(
        callback,
        "memory.summarizing",
        &base_payload(serde_json::json!({"version": mem.version})),
    );
    let model = RouteTextModel::owned(
        env.route_plan.clone(),
        env.runtime_config.clone(),
        env.callback.clone(),
        env.webllm_pending.clone(),
        key.to_string(),
        Abort::Flag(abort.clone()),
    )
    .with_ledger(&env.db_path);
    let input_limit = (env.context_budget.saturating_mul(2) / 3).clamp(1_500, 120_000);
    let out_tokens = env.max_output.min(4_096);
    let now = now_ms();
    let cache = jobs::DbPartCache {
        db_path: env.db_path.clone(),
        session_key: key.to_string(),
        job_key: job.job_key.clone(),
    };
    let sjob = tm::SummarizeJob {
        turns: &slices,
        from,
        to,
        input_limit,
        max_output: out_tokens,
        result_ids: &ids,
        now_ms: now,
        parts: Some(&cache),
    };
    let mut mem = mem;
    if let Ok(c) = crate::db::open_db(&env.db_path) {
        super::memory_loop::with_tracked_goals(&c, key, &mut mem);
    }
    let meter = &env.meter;
    let count = |s: &str| meter.text(s);
    let work = tm::summarize_range(&model, &mem, &sjob, &count);
    tokio::pin!(work);
    let outcome = loop {
        tokio::select! {
            r = &mut work => break Some(r),
            _ = tokio::time::sleep(Duration::from_millis(jobs::HEARTBEAT_MS)) => {
                let held = crate::db::open_db(&env.db_path).map(|c| jobs::heartbeat(&c, key, &job.job_key, owner, now_ms(), jobs::LEASE_MS)).unwrap_or(true);
                if !held || abort.load(Ordering::SeqCst) {
                    break None;
                }
            }
        }
    };
    let Some(result) = outcome else {
        event_bus::emit(
            callback,
            "memory.cancelled",
            &base_payload(serde_json::json!({"reason": "the job was cancelled or taken over"})),
        );
        return false;
    };
    let Ok(conn) = crate::db::open_db(&env.db_path) else {
        return false;
    };
    match result {
        Ok(out) => {
            let (goal_ops, rejected_goal_ops) = super::memory_loop::validate_summary_goal_ops(
                &out.update.goal_ops,
                from,
                to,
                &slices,
            );
            let detail = serde_json::json!({
                "fromTurn": from, "toTurn": to, "portions": out.portions, "calls": out.calls,
                "readerCalls": out.reader_calls, "corrections": out.corrections, "droppedRefs": out.dropped_refs, "autoSuperseded": out.auto_superseded, "background": true, "jobKey": job.job_key, "attempt": job.attempts,
                "current": out.memory.decisions.current.iter().map(|d| d.id.clone()).collect::<Vec<_>>(),
                "superseded": out.memory.decisions.superseded.iter().filter(|d| !mem.decisions.superseded.iter().any(|p| p.id == d.id)).map(|d| serde_json::json!({"id": d.id, "by": d.superseded_by})).collect::<Vec<_>>(),
            });
            let batch = &turns[(from - 1) as usize..to as usize];
            let cjob = commit::CommitJob {
                session_key: key,
                kind: "summary",
                detail,
                archive: Some(tm::ArchiveTurns {
                    messages: &messages,
                    turns: batch,
                }),
                goal_ops: &goal_ops,
                now_ms: now,
            };
            match commit::commit_for_job(
                &conn,
                cjob,
                (&job.job_key, owner),
                mem.version,
                out.memory,
                commit::summary_rebuild(&mem, &out.update, from, to, now),
            ) {
                commit::CommitOutcome::Saved {
                    version,
                    tries,
                    goal_outcomes,
                } => {
                    super::memory_loop::emit_summary_goal_outcomes(
                        callback,
                        &conn,
                        key,
                        rejected_goal_ops,
                        goal_outcomes,
                    );
                    let m = tm::load_memory(&conn, key);
                    if tm::load_status(&conn, key).status != "ok" {
                        let _ = tm::set_status(&conn, key, "ok", "", now_ms());
                    }
                    event_bus::emit(
                        callback,
                        "memory.updated",
                        &base_payload(
                            serde_json::json!({"throughTurn": m.through_turn, "version": version, "saveTries": tries, "portions": out.portions, "calls": out.calls, "readerCalls": out.reader_calls, "corrections": out.corrections, "segments": m.segments.len(), "currentDecisions": m.decisions.current.len(), "supersededDecisions": m.decisions.superseded.len()}),
                        ),
                    );
                    true
                }
                commit::CommitOutcome::AlreadyDone {
                    version,
                    goal_outcomes,
                } => {
                    super::memory_loop::emit_summary_goal_outcomes(
                        callback,
                        &conn,
                        key,
                        rejected_goal_ops,
                        goal_outcomes,
                    );
                    event_bus::emit(
                        callback,
                        "memory.updated",
                        &base_payload(
                            serde_json::json!({"throughTurn": tm::load_memory(&conn, key).through_turn, "version": version, "alreadyDone": true}),
                        ),
                    );
                    true
                }
                commit::CommitOutcome::Pending { reason, tries } => {
                    failed(
                        &conn,
                        env,
                        job,
                        owner,
                        &format!(
                            "the summary did not pass validation after {} tries: {}",
                            tries, reason
                        ),
                        &base_payload,
                    );
                    false
                }
                commit::CommitOutcome::JobLost { reason } => {
                    event_bus::emit(
                        callback,
                        "memory.cancelled",
                        &base_payload(serde_json::json!({"reason": reason})),
                    );
                    false
                }
            }
        }
        Err(error) => {
            if abort.load(Ordering::SeqCst) {
                // Cancelled here: whoever cancelled settled the job.
                event_bus::emit(
                    callback,
                    "memory.cancelled",
                    &base_payload(serde_json::json!({"reason": "cancelled"})),
                );
                return false;
            }
            failed(&conn, env, job, owner, &error, &base_payload);
            false
        }
    }
}

/// A failed attempt: retry later with backoff, or give up (the memory
/// screen can retry). The memory stays as it was; turns stay unsummarized.
fn failed(
    conn: &rusqlite::Connection,
    env: &WorkerEnv,
    job: &jobs::Job,
    owner: &str,
    error: &str,
    payload: &dyn Fn(serde_json::Value) -> serde_json::Value,
) {
    let key = env.session_key.as_str();
    tracing::warn!(session = %key, job = %job.job_key, %error, "background summary failed");
    let now = now_ms();
    let Ok(Some(after)) = jobs::fail(conn, key, &job.job_key, owner, error, now) else {
        return;
    };
    let detail = if after.status == "failed" {
        format!(
            "{} ({}; gave up after {} attempts, retry from the memory screen)",
            commit::PENDING_TEXT,
            tm::clip(error, 300),
            after.attempts
        )
    } else {
        format!(
            "{} ({}; retry {} of {})",
            commit::PENDING_TEXT,
            tm::clip(error, 300),
            after.attempts + 1,
            after.max_attempts
        )
    };
    let _ = tm::set_status(conn, key, "pending", &detail, now);
    event_bus::emit(
        env.callback.as_deref(),
        "memory.failed",
        &payload(
            serde_json::json!({"error": error, "message": commit::PENDING_TEXT, "jobStatus": after.status, "retryAt": if after.status == "queued" { serde_json::json!(after.next_attempt_at) } else { serde_json::Value::Null }}),
        ),
    );
}

/// Startup: jobs another process left running (it was killed) are queued
/// again, runnable now. Jobs of this process are left alone.
pub(crate) fn recover_orphans(conn: &rusqlite::Connection) -> usize {
    jobs::recover_not_owned_by(conn, &format!("{}#", *INSTANCE), now_ms()).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(db_path: &str, session_key: &str) -> Arc<WorkerEnv> {
        Arc::new(WorkerEnv {
            db_path: db_path.to_string(),
            workspace_path: std::env::temp_dir().to_string_lossy().into_owned(),
            session_key: session_key.to_string(),
            callback: None,
            route_plan: RoutePlan {
                candidates: Vec::new(),
                automatic: false,
                free_only: false,
            },
            runtime_config: AgentRuntimeConfig::default(),
            webllm_pending: crate::protocol_drivers::new_webllm_pending(),
            meter: TokenMeter::for_model("", ""),
            context_budget: 1_000,
            max_output: 100,
        })
    }

    /// Two databases holding chats with the same session key: each has
    /// its own worker and remembered route. `kick_known` starts only the
    /// named database's worker, `cancel` stops only that one, and
    /// `is_running` answers per database.
    #[test]
    fn workers_are_scoped_by_database_not_just_session() {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let session = format!("chat-scope-{id}");
        let dir = std::env::temp_dir();
        let db_a = dir.join(format!("mw-scope-a-{id}.db"));
        let db_b = dir.join(format!("mw-scope-b-{id}.db"));
        let (path_a, path_b) = (
            db_a.to_string_lossy().into_owned(),
            db_b.to_string_lossy().into_owned(),
        );
        // A queued job due in a minute keeps each worker alive (waiting)
        // instead of exiting for lack of work.
        for path in [&path_a, &path_b] {
            let conn = crate::db::open_db(path).unwrap();
            jobs::enqueue(
                &conn,
                &session,
                1,
                7,
                0,
                "0123456789abcdef0123",
                now_ms() + 60_000,
            )
            .unwrap();
        }
        let rt = tokio::runtime::Runtime::new().unwrap();
        let handle = rt.handle().clone();

        kick(env(&path_a, &session), &handle);
        kick(env(&path_b, &session), &handle);
        assert!(is_running(&path_a, &session));
        assert!(is_running(&path_b, &session));

        // Cancelling A leaves B running.
        cancel(&path_a, &session);
        assert!(!is_running(&path_a, &session));
        assert!(is_running(&path_b, &session), "cancel(A) must not stop B");

        // The remembered route is per database too: an unknown database
        // with the same session key starts nothing, A restarts its own.
        assert!(!kick_known("/no/such/db-scope.db", &session, &handle));
        assert!(kick_known(&path_a, &session, &handle));
        assert!(is_running(&path_a, &session));
        assert!(is_running(&path_b, &session));

        cancel(&path_a, &session);
        cancel(&path_b, &session);
        assert!(!is_running(&path_a, &session));
        assert!(!is_running(&path_b, &session));
        rt.shutdown_timeout(Duration::from_secs(2));
        for path in [&db_a, &db_b] {
            for suffix in ["", "-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
            }
        }
    }
}
