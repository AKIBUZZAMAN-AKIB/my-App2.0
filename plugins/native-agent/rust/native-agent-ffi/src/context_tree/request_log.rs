//! The request ledger: every model request a turn really made.
//!
//! One user message is one *turn* in the chat, but answering it can take many
//! requests to the model: one per tool step, a retry after a context overflow,
//! and the summarizer's own requests when the chat memory folds old turns.
//! The checklist's Activity tab reads this ledger to show, per turn, how many
//! requests were really sent and what they cost:
//!
//! * `full_tokens`: what the request would have carried with every item of the
//!   chat in (system prompt, tools and the whole stored transcript plus the
//!   messages of this turn), the number the checklist is measured against;
//! * `sent_tokens`: what was sent after the checklist, the memory and the
//!   context policy took their share out (the engine's own meter);
//! * `input_tokens` / `output_tokens`: what the provider reported (0 when it
//!   reported nothing, for example on an overflow error);
//! * `cache_read_tokens` / `cache_write_tokens`: the provider-reported
//!   prompt-cache split of that request (0 when unreported), so billed cost
//!   can be priced per request. See `TokenUsage` for how they relate to
//!   `input_tokens` per provider.
//!
//! The ledger is always on (it does not depend on the checklist or the context
//! policy being enabled) and best effort: a failure to write it never blocks a
//! request. Rows are kept per session and trimmed to the newest
//! [`KEEP_ROWS`].

use rusqlite::{params, Connection, Result};
use serde_json::{json, Value};

/// Newest rows kept per session.
pub const KEEP_ROWS: i64 = 4_000;
/// Turns returned by [`summary`] (newest first).
pub const SUMMARY_TURNS: usize = 60;

/// What a request was for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestKind {
    /// A step of the agent loop (the answer or a tool step).
    Step,
    /// The summarizer folding old turns into the chat memory.
    Summary,
}

impl RequestKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            RequestKind::Step => "step",
            RequestKind::Summary => "summary",
        }
    }
}

/// One request, as the agent loop saw it.
#[derive(Debug, Clone, Default)]
pub struct RequestRow {
    /// Absolute turn number (the one the checklist shows). `None` attributes the
    /// request to the newest turn already in the ledger (background summaries).
    pub turn: Option<u32>,
    /// 1-based step inside the turn (the agent loop's iteration).
    pub step: u32,
    pub kind: &'static str,
    /// `ok`, `overflow` (the provider rejected the context and it was retried)
    /// or `error`.
    pub status: &'static str,
    pub model: String,
    pub full_tokens: u64,
    pub sent_tokens: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Provider-reported prompt-cache read/write tokens for this request.
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub latency_ms: u64,
    /// The user's prompt of the turn (clipped), stored with the first step.
    pub prompt: Option<String>,
    /// Context policy that built the step (`T1`..`T7`), when one did.
    pub policy: Option<String>,
    /// Provider that actually served (or failed) this request.
    pub provider: String,
    /// Stored account id used, when the route had one. Never the credential.
    pub account_id: Option<String>,
    /// Account display name at request time (snapshot: a later rename or
    /// delete must not rewrite history). Never the credential.
    pub account_label: Option<String>,
    /// Routing group id (`cheapest`, a custom group, `auto` for the Free
    /// Router, `pin` for an account+model pin), when routing chose the route.
    pub route_group: Option<String>,
    /// Routing group display name at request time (snapshot, same rule).
    pub group_name: Option<String>,
    /// Algorithm that ordered the candidates, when a group chose the route.
    pub route_algorithm: Option<String>,
    /// Real cost in USD from reported usage x server price. `None` = price
    /// unknown, labelled by `cost_source`; never a guessed number.
    pub cost_usd: Option<f64>,
    /// `server` / `list:<vendor> <date>` / `subscription` / `web_cookie`
    /// / `local` price provenance, or `unknown`.
    pub cost_source: Option<String>,
    /// Chat this request ultimately belongs to (root session key).
    /// `None` only for old sub-agent rows whose chat cannot be derived.
    pub chat_id: Option<String>,
    /// Session that made the request (`subagent:<id>` for a sub-agent,
    /// otherwise the chat's own key).
    pub session_id: Option<String>,
    /// Sub-agent id when a sub-agent made the request.
    pub subagent_id: Option<String>,
    /// Sub-agent display name snapshot.
    pub subagent_label: Option<String>,
}

/// Identity derivable from a session key alone: a main session is its own
/// chat; a `subagent:<id>` session knows its sub-agent but not (from the
/// key alone) its chat — the caller fills that from the sub-agent record.
pub fn derive_identity(
    session_key: &str,
) -> (Option<String>, Option<String>, Option<String>, Option<String>) {
    if let Some(id) = session_key.strip_prefix("subagent:") {
        if !id.is_empty() {
            return (None, Some(session_key.into()), Some(id.into()), None);
        }
    }
    (
        Some(session_key.into()),
        Some(session_key.into()),
        None,
        None,
    )
}

pub fn ensure_table(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ctx_request_log (
            session_key   TEXT NOT NULL,
            seq           INTEGER PRIMARY KEY AUTOINCREMENT,
            turn          INTEGER NOT NULL DEFAULT 0,
            step          INTEGER NOT NULL DEFAULT 0,
            kind          TEXT NOT NULL DEFAULT 'step',
            status        TEXT NOT NULL DEFAULT 'ok',
            model         TEXT NOT NULL DEFAULT '',
            full_tokens   INTEGER NOT NULL DEFAULT 0,
            sent_tokens   INTEGER NOT NULL DEFAULT 0,
            input_tokens  INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens  INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            latency_ms    INTEGER NOT NULL DEFAULT 0,
            prompt        TEXT,
            policy        TEXT,
            provider      TEXT NOT NULL DEFAULT '',
            account_id    TEXT,
            account_label TEXT,
            route_group   TEXT,
            group_name    TEXT,
            route_algorithm TEXT,
            cost_usd      REAL,
            cost_source   TEXT,
            chat_id       TEXT,
            session_id    TEXT,
            subagent_id   TEXT,
            subagent_label TEXT,
            at_ms         INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS ctx_request_log_turn
            ON ctx_request_log(session_key, turn);",
    )?;
    // Ledgers written before the cache columns existed: CREATE TABLE IF NOT
    // EXISTS never alters them, so patch the columns in (same probe pattern
    // as context_tree/memory_checklist.rs). A duplicate column from a
    // concurrent migration is success, not an error.
    for (column, decl) in [
        ("cache_read_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("cache_write_tokens", "INTEGER NOT NULL DEFAULT 0"),
        ("provider", "TEXT NOT NULL DEFAULT ''"),
        ("account_id", "TEXT"),
        ("account_label", "TEXT"),
        ("route_group", "TEXT"),
        ("group_name", "TEXT"),
        ("route_algorithm", "TEXT"),
        ("cost_usd", "REAL"),
        ("cost_source", "TEXT"),
        ("chat_id", "TEXT"),
        ("session_id", "TEXT"),
        ("subagent_id", "TEXT"),
        ("subagent_label", "TEXT"),
    ] {
        if conn
            .prepare(&format!("SELECT {column} FROM ctx_request_log LIMIT 0"))
            .is_err()
        {
            if let Err(e) = conn.execute(
                &format!("ALTER TABLE ctx_request_log ADD COLUMN {column} {decl}"),
                [],
            ) {
                if !e.to_string().contains("duplicate column") {
                    return Err(e);
                }
            }
        }
    }
    // Backfill identity for rows written before these columns existed:
    // session is the session key; a main session is its own chat; a
    // `subagent:<id>` key yields the sub-agent id, but its chat is not
    // derivable from the key, so it stays NULL = unknown, never guessed.
    conn.execute_batch(
        "UPDATE ctx_request_log SET session_id = session_key WHERE session_id IS NULL;
         UPDATE ctx_request_log SET chat_id = session_key
           WHERE chat_id IS NULL AND session_key NOT LIKE 'subagent:%';
         UPDATE ctx_request_log SET subagent_id = substr(session_key, 10)
           WHERE subagent_id IS NULL AND session_key LIKE 'subagent:%'
             AND length(session_key) > 9;",
    )?;
    // Analysis (analysis.query) filters and groups across every chat by
    // time first, then by each dimension; these keep that off a full scan
    // as the ledger grows. Created after the column patch above so a
    // pre-snapshot ledger gains the columns before the indexes need them.
    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS ctx_request_log_at
            ON ctx_request_log(at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_session_at
            ON ctx_request_log(session_key, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_provider_at
            ON ctx_request_log(provider, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_account_at
            ON ctx_request_log(account_id, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_model_at
            ON ctx_request_log(model, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_group_at
            ON ctx_request_log(route_group, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_chat_at
            ON ctx_request_log(chat_id, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_sessionid_at
            ON ctx_request_log(session_id, at_ms);
         CREATE INDEX IF NOT EXISTS ctx_request_log_subagent_at
            ON ctx_request_log(subagent_id, at_ms);",
    )?;
    Ok(())
}

fn clip(text: &str, max: usize) -> String {
    let one_line: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if one_line.chars().count() <= max {
        return one_line;
    }
    let mut out: String = one_line.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Store one request. Returns the absolute turn it was filed under.
pub fn record(conn: &Connection, session_key: &str, row: &RequestRow, now_ms: i64) -> Result<u32> {
    ensure_table(conn)?;
    let turn = match row.turn {
        Some(t) => t,
        None => conn
            .query_row(
                "SELECT COALESCE(MAX(turn), 0) FROM ctx_request_log WHERE session_key = ?1",
                params![session_key],
                |r| r.get::<_, i64>(0),
            )
            .unwrap_or(0) as u32,
    };
    let (d_chat, d_session, d_sub, d_label) = derive_identity(session_key);
    let chat_id = row.chat_id.clone().or(d_chat);
    let session_id = row.session_id.clone().or(d_session);
    let subagent_id = row.subagent_id.clone().or(d_sub);
    let subagent_label = row.subagent_label.clone().or(d_label);
    conn.execute(
        "INSERT INTO ctx_request_log (session_key, turn, step, kind, status, model,
            full_tokens, sent_tokens, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, latency_ms, prompt, policy,
            provider, account_id, account_label, route_group, group_name,
            route_algorithm, cost_usd, cost_source, chat_id, session_id,
            subagent_id, subagent_label, at_ms)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,?26,?27,?28)",
        params![
            session_key,
            turn as i64,
            row.step as i64,
            row.kind,
            row.status,
            row.model,
            row.full_tokens as i64,
            row.sent_tokens as i64,
            row.input_tokens as i64,
            row.output_tokens as i64,
            row.cache_read_tokens as i64,
            row.cache_write_tokens as i64,
            row.latency_ms as i64,
            row.prompt.as_deref().map(|p| clip(p, 160)),
            row.policy,
            row.provider,
            row.account_id,
            row.account_label,
            row.route_group,
            row.group_name,
            row.route_algorithm,
            row.cost_usd,
            row.cost_source,
            chat_id,
            session_id,
            subagent_id,
            subagent_label,
            now_ms,
        ],
    )?;
    // Keep the ledger bounded.
    conn.execute(
        "DELETE FROM ctx_request_log WHERE session_key = ?1 AND seq <= (
             SELECT seq FROM ctx_request_log WHERE session_key = ?1
             ORDER BY seq DESC LIMIT 1 OFFSET ?2)",
        params![session_key, KEEP_ROWS],
    )?;
    Ok(turn)
}

/// Forget a session's ledger (the chat was reset or deleted).
pub fn clear(conn: &Connection, session_key: &str) -> Result<()> {
    ensure_table(conn)?;
    conn.execute(
        "DELETE FROM ctx_request_log WHERE session_key = ?1",
        params![session_key],
    )?;
    Ok(())
}

fn pct(saved: u64, full: u64) -> f64 {
    if full == 0 {
        0.0
    } else {
        ((saved as f64 / full as f64) * 1000.0).round() / 10.0
    }
}

#[derive(Default)]
struct Acc {
    requests: u64,
    steps: u64,
    summaries: u64,
    overflows: u64,
    full: u64,
    sent: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
    latency: u64,
    /// Sum of costs whose price was known; `cost_known` counts those rows so
    /// the UI never presents a partial sum as the whole bill.
    cost_usd: f64,
    cost_known: u64,
    first_at: i64,
    last_at: i64,
    prompt: Option<String>,
    models: Vec<String>,
    list: Vec<Value>,
}

impl Acc {
    fn totals(&self) -> Value {
        // Savings are measured on one meter (the engine's), so they never mix
        // an estimate with the provider's count. Summarizer requests have no
        // "full" counterpart: they are reported apart and add to the cost.
        let saved = self.full.saturating_sub(self.sent);
        json!({
            "requests": self.requests,
            "steps": self.steps,
            "summaryRequests": self.summaries,
            "overflowRetries": self.overflows,
            "fullTokens": self.full,
            "sentTokens": self.sent,
            "savedTokens": saved,
            "savedPct": pct(saved, self.full),
            "inputTokens": self.input,
            "outputTokens": self.output,
            "cacheReadTokens": self.cache_read,
            "cacheWriteTokens": self.cache_write,
            "latencyMs": self.latency,
            "costUsd": (self.cost_usd * 1_000_000.0).round() / 1_000_000.0,
            "costKnownRequests": self.cost_known,
        })
    }
}

/// The ledger of a session, ready for the panel: per-turn totals (newest
/// first, at most [`SUMMARY_TURNS`] turns, each with its requests in order)
/// and the totals of the whole chat.
pub fn summary(conn: &Connection, session_key: &str) -> Value {
    if ensure_table(conn).is_err() {
        return json!({"turns": [], "total": Value::Null});
    }
    let rows: Vec<(
        u32,
        u32,
        String,
        String,
        String,
        u64,
        u64,
        u64,
        u64,
        u64,
        u64,
        u64,
        Option<String>,
        Option<String>,
        i64,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<f64>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = (|| -> Result<_> {
        let mut stmt = conn.prepare(
            "SELECT turn, step, kind, status, model, full_tokens, sent_tokens, input_tokens,
                    output_tokens, cache_read_tokens, cache_write_tokens, latency_ms, prompt,
                    policy, at_ms, provider, account_id, account_label, route_group,
                    group_name, route_algorithm, cost_usd, cost_source,
                    chat_id, session_id, subagent_id, subagent_label
             FROM ctx_request_log WHERE session_key = ?1 ORDER BY seq ASC",
        )?;
        let it = stmt.query_map(params![session_key], |r| {
            Ok((
                r.get::<_, i64>(0)? as u32,
                r.get::<_, i64>(1)? as u32,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, i64>(5)?.max(0) as u64,
                r.get::<_, i64>(6)?.max(0) as u64,
                r.get::<_, i64>(7)?.max(0) as u64,
                r.get::<_, i64>(8)?.max(0) as u64,
                r.get::<_, i64>(9)?.max(0) as u64,
                r.get::<_, i64>(10)?.max(0) as u64,
                r.get::<_, i64>(11)?.max(0) as u64,
                r.get::<_, Option<String>>(12)?,
                r.get::<_, Option<String>>(13)?,
                r.get::<_, i64>(14)?,
                r.get::<_, String>(15)?,
                r.get::<_, Option<String>>(16)?,
                r.get::<_, Option<String>>(17)?,
                r.get::<_, Option<String>>(18)?,
                r.get::<_, Option<String>>(19)?,
                r.get::<_, Option<String>>(20)?,
                r.get::<_, Option<f64>>(21)?,
                r.get::<_, Option<String>>(22)?,
                r.get::<_, Option<String>>(23)?,
                r.get::<_, Option<String>>(24)?,
                r.get::<_, Option<String>>(25)?,
                r.get::<_, Option<String>>(26)?,
            ))
        })?;
        it.collect()
    })()
    .unwrap_or_default();

    let mut total = Acc::default();
    let mut turns: std::collections::BTreeMap<u32, Acc> = std::collections::BTreeMap::new();
    // Per-provider totals for Analysis graphs (all rows, not just shown turns).
    let mut by_provider: std::collections::BTreeMap<String, (u64, u64, u64, f64, u64)> =
        std::collections::BTreeMap::new();
    for (
        turn,
        step,
        kind,
        status,
        model,
        full,
        sent,
        input,
        output,
        cache_read,
        cache_write,
        latency,
        prompt,
        policy,
        at,
        provider,
        account_id,
        account_label,
        route_group,
        group_name,
        route_algorithm,
        cost_usd,
        cost_source,
        chat_id,
        session_id,
        subagent_id,
        subagent_label,
    ) in rows
    {
        let is_summary = kind == "summary";
        for acc in [&mut total, turns.entry(turn).or_default()] {
            acc.requests += 1;
            if is_summary {
                acc.summaries += 1;
            } else {
                acc.steps += 1;
                acc.full += full;
                acc.sent += sent;
            }
            if status == "overflow" {
                acc.overflows += 1;
            }
            acc.input += input;
            acc.output += output;
            acc.cache_read += cache_read;
            acc.cache_write += cache_write;
            acc.latency += latency;
            if let Some(cost) = cost_usd {
                acc.cost_usd += cost;
                acc.cost_known += 1;
            }
            if acc.first_at == 0 || at < acc.first_at {
                acc.first_at = at;
            }
            acc.last_at = acc.last_at.max(at);
            if !model.is_empty() && !acc.models.contains(&model) {
                acc.models.push(model.clone());
            }
        }
        if !provider.is_empty() {
            let entry = by_provider.entry(provider.clone()).or_default();
            entry.0 += 1;
            entry.1 += input;
            entry.2 += output;
            if let Some(cost) = cost_usd {
                entry.3 += cost;
                entry.4 += 1;
            }
        }
        let acc = turns.get_mut(&turn).expect("inserted above");
        if acc.prompt.is_none() {
            acc.prompt = prompt.clone();
        }
        let saved = if is_summary {
            0
        } else {
            full.saturating_sub(sent)
        };
        acc.list.push(json!({
            "n": acc.list.len() + 1,
            "step": step,
            "kind": kind,
            "status": status,
            "model": model,
            "fullTokens": if is_summary { Value::Null } else { json!(full) },
            "sentTokens": sent,
            "savedTokens": saved,
            "savedPct": pct(saved, full),
            "inputTokens": input,
            "outputTokens": output,
            "cacheReadTokens": cache_read,
            "cacheWriteTokens": cache_write,
            "latencyMs": latency,
            "policy": policy,
            "provider": provider,
            "accountId": account_id,
            "accountLabel": account_label,
            "routeGroup": route_group,
            "groupName": group_name,
            "routeAlgorithm": route_algorithm,
            "costUsd": cost_usd,
            "costSource": cost_source,
            "chatId": chat_id,
            "sessionId": session_id,
            "subagentId": subagent_id,
            "subagentLabel": subagent_label,
            "at": at,
        }));
    }
    let turn_count = turns.len();
    let list: Vec<Value> = turns
        .iter()
        .rev()
        .take(SUMMARY_TURNS)
        .map(|(turn, acc)| {
            let mut v = acc.totals();
            v["turn"] = json!(turn);
            v["prompt"] = json!(acc.prompt);
            v["models"] = json!(acc.models);
            v["startedAt"] = json!(acc.first_at);
            v["endedAt"] = json!(acc.last_at);
            v["list"] = Value::Array(acc.list.clone());
            v
        })
        .collect();
    let mut t = total.totals();
    t["turns"] = json!(turn_count);
    t["byProvider"] = Value::Array(
        by_provider
            .into_iter()
            .map(|(provider, (requests, input, output, cost, cost_known))| {
                json!({
                    "provider": provider,
                    "requests": requests,
                    "inputTokens": input,
                    "outputTokens": output,
                    "costUsd": (cost * 1_000_000.0).round() / 1_000_000.0,
                    "costKnownRequests": cost_known,
                })
            })
            .collect(),
    );
    t["requestsPerTurn"] = json!(if turn_count == 0 {
        0.0
    } else {
        ((total.requests as f64 / turn_count as f64) * 10.0).round() / 10.0
    });
    json!({ "turns": list, "total": t })
}

/// Observed per-route behaviour across every session in this database:
/// attempts, successes, mean latency of successful requests, last use.
/// Routing scores candidates with this; a route with no rows is unknown,
/// never assumed fast or reliable.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RouteStats {
    pub provider: String,
    pub account_id: Option<String>,
    pub model: String,
    pub attempts: u64,
    pub successes: u64,
    pub avg_latency_ms: Option<f64>,
    pub last_at_ms: i64,
}

impl RouteStats {
    pub fn success_rate(&self) -> Option<f64> {
        (self.attempts > 0).then(|| self.successes as f64 / self.attempts as f64)
    }
}

pub fn route_stats(conn: &Connection) -> Vec<RouteStats> {
    if ensure_table(conn).is_err() {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare(
        "SELECT provider, account_id, model, COUNT(*),
                SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END),
                AVG(CASE WHEN status = 'ok' AND latency_ms > 0 THEN latency_ms END),
                MAX(at_ms)
         FROM ctx_request_log
         WHERE provider <> '' AND model <> ''
         GROUP BY provider, account_id, model",
    ) else {
        return Vec::new();
    };
    let rows = stmt.query_map([], |r| {
        Ok(RouteStats {
            provider: r.get(0)?,
            account_id: r.get(1)?,
            model: r.get(2)?,
            attempts: r.get::<_, i64>(3)?.max(0) as u64,
            successes: r.get::<_, i64>(4)?.max(0) as u64,
            avg_latency_ms: r.get(5)?,
            last_at_ms: r.get::<_, Option<i64>>(6)?.unwrap_or(0),
        })
    });
    match rows {
        Ok(it) => it.filter_map(Result::ok).collect(),
        Err(_) => Vec::new(),
    }
}

/// Bounded samples for `analysis_query`: percentiles read at most this many
/// newest latencies, the day series at most this many days, each facet at
/// most this many values. Every cap is reported in the result (`truncated`
/// flags) so the UI labels a partial number instead of presenting it whole.
pub const ANALYSIS_LATENCY_SAMPLE: usize = 20_000;
pub const ANALYSIS_SERIES_DAYS: usize = 400;
pub const ANALYSIS_FACET_VALUES: usize = 50;

#[derive(Default, Clone)]
struct Where {
    clauses: Vec<String>,
    params: Vec<rusqlite::types::Value>,
}

impl Where {
    fn push(&mut self, clause: &str, value: rusqlite::types::Value) {
        self.params.push(value);
        self.clauses
            .push(clause.replace('?', &format!("?{}", self.params.len())));
    }
    fn sql(&self) -> String {
        if self.clauses.is_empty() {
            String::new()
        } else {
            format!(" WHERE {}", self.clauses.join(" AND "))
        }
    }
    fn params(&self) -> rusqlite::ParamsFromIter<std::slice::Iter<'_, rusqlite::types::Value>> {
        rusqlite::params_from_iter(self.params.iter())
    }
}

/// One filter value: absent/empty means no filter; `__none__` is the
/// drill-down token for the "(none recorded)" bar of a dimension.
fn filter_value(req: &Value, key: &str) -> Option<String> {
    req.get(key)
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn add_filter(w: &mut Where, column: &str, value: Option<String>) {
    match value.as_deref() {
        None => {}
        Some("__none__") => w
            .clauses
            .push(format!("({column} IS NULL OR {column} = '')")),
        Some(v) => w.push(
            &format!("{column} = ?"),
            rusqlite::types::Value::Text(v.to_string()),
        ),
    }
}

const AGG_COLS: &str = "COUNT(*), \
    SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), \
    SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), \
    SUM(CASE WHEN status = 'overflow' THEN 1 ELSE 0 END), \
    COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0), \
    COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0), \
    COALESCE(SUM(CASE WHEN kind <> 'summary' THEN full_tokens ELSE 0 END), 0), \
    COALESCE(SUM(CASE WHEN kind <> 'summary' THEN sent_tokens ELSE 0 END), 0), \
    COALESCE(SUM(cost_usd), 0), SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END), \
    COALESCE(SUM(latency_ms), 0), SUM(CASE WHEN latency_ms > 0 THEN 1 ELSE 0 END), \
    SUM(CASE WHEN cost_source IN ('subscription','web_cookie','local') THEN 1 ELSE 0 END), \
    SUM(CASE WHEN cost_usd = 0 AND COALESCE(cost_source,'') NOT IN ('subscription','web_cookie','local') THEN 1 ELSE 0 END), \
    SUM(CASE WHEN cost_source LIKE 'list:%' OR cost_source LIKE 'server+list:%' THEN 1 ELSE 0 END), \
    SUM(CASE WHEN cost_source IN ('server','catalog') THEN 1 ELSE 0 END)";

fn agg_json(r: &rusqlite::Row<'_>, base: usize) -> rusqlite::Result<Value> {
    let requests = r.get::<_, i64>(base)?.max(0) as u64;
    let full = r.get::<_, i64>(base + 8)?.max(0) as u64;
    let sent = r.get::<_, i64>(base + 9)?.max(0) as u64;
    let saved = full.saturating_sub(sent);
    let cost_known = r.get::<_, Option<i64>>(base + 11)?.unwrap_or(0).max(0) as u64;
    let latency_total = r.get::<_, i64>(base + 12)?.max(0) as u64;
    let latency_count = r.get::<_, Option<i64>>(base + 13)?.unwrap_or(0).max(0) as u64;
    let count_at = |offset: usize| -> u64 {
        r.get::<_, Option<i64>>(base + offset)
            .ok()
            .flatten()
            .unwrap_or(0)
            .max(0) as u64
    };
    let input = r.get::<_, i64>(base + 4)?.max(0) as u64;
    let output = r.get::<_, i64>(base + 5)?.max(0) as u64;
    let cache_read = r.get::<_, i64>(base + 6)?.max(0) as u64;
    let errors = r.get::<_, Option<i64>>(base + 2)?.unwrap_or(0).max(0) as u64;
    Ok(json!({
        "requests": requests,
        "ok": r.get::<_, Option<i64>>(base + 1)?.unwrap_or(0).max(0),
        "errors": r.get::<_, Option<i64>>(base + 2)?.unwrap_or(0).max(0),
        "overflows": r.get::<_, Option<i64>>(base + 3)?.unwrap_or(0).max(0),
        "inputTokens": r.get::<_, i64>(base + 4)?.max(0),
        "outputTokens": r.get::<_, i64>(base + 5)?.max(0),
        "cacheReadTokens": r.get::<_, i64>(base + 6)?.max(0),
        "cacheWriteTokens": r.get::<_, i64>(base + 7)?.max(0),
        "fullTokens": full,
        "sentTokens": sent,
        "savedTokens": saved,
        "savedPct": pct(saved, full),
        "costUsd": (r.get::<_, f64>(base + 10)? * 1_000_000.0).round() / 1_000_000.0,
        "costKnown": cost_known,
        "costUnknown": requests.saturating_sub(cost_known),
        "avgLatencyMs": if latency_count > 0 { latency_total as f64 / latency_count as f64 } else { 0.0 },
        "latencyCount": latency_count,
        "costIncluded": count_at(14),
        "costFree": count_at(15),
        "costList": count_at(16),
        "costServer": count_at(17),
        "billedTokens": input + output,
        "errorRatePct": if requests > 0 { (errors as f64 / requests as f64 * 1000.0).round() / 10.0 } else { 0.0 },
        "cacheHitPct": if input > 0 { (cache_read as f64 / input as f64 * 1000.0).round() / 10.0 } else { 0.0 },
    }))
}

fn query_agg(conn: &Connection, w: &Where, extra: &str) -> Value {
    let sql = format!("SELECT {AGG_COLS} FROM ctx_request_log{}{extra}", w.sql());
    conn.query_row(&sql, w.params(), |r| agg_json(r, 0))
        .unwrap_or_else(|_| agg_json_empty())
}

fn agg_json_empty() -> Value {
    json!({"requests":0,"ok":0,"errors":0,"overflows":0,"inputTokens":0,"outputTokens":0,
        "cacheReadTokens":0,"cacheWriteTokens":0,"fullTokens":0,"sentTokens":0,
        "savedTokens":0,"savedPct":0.0,"costUsd":0.0,"costKnown":0,"costUnknown":0,
        "avgLatencyMs":0.0,"latencyCount":0,"costIncluded":0,"costFree":0,
        "costList":0,"costServer":0,"billedTokens":0,"errorRatePct":0.0,"cacheHitPct":0.0})
}

/// Dimension definitions: (result key, key expression, label expression).
/// Account/group labels are the write-time snapshots; when several snapshots
/// exist for one id (a rename), MAX keeps the choice stable and sourced.
const DIMENSIONS: [(&str, &str, &str); 9] = [
    ("chat", "chat_id", "chat_id"),
    ("session", "session_id", "session_id"),
    (
        "subagent",
        "subagent_id",
        "COALESCE(MAX(NULLIF(subagent_label, '')), subagent_id)",
    ),
    ("provider", "NULLIF(provider, '')", "NULLIF(provider, '')"),
    (
        "account",
        "account_id",
        "COALESCE(MAX(NULLIF(account_label, '')), account_id)",
    ),
    ("model", "NULLIF(model, '')", "NULLIF(model, '')"),
    (
        "group",
        "route_group",
        "COALESCE(MAX(NULLIF(group_name, '')), route_group)",
    ),
    ("algorithm", "route_algorithm", "route_algorithm"),
    ("policy", "policy", "policy"),
];

fn dimension_rows(
    conn: &Connection,
    w: &Where,
    key_expr: &str,
    label_expr: &str,
    top: usize,
) -> Value {
    let total_groups: i64 = conn
        .query_row(
            &format!(
                "SELECT COUNT(*) FROM (SELECT 1 FROM ctx_request_log{} GROUP BY {key_expr})",
                w.sql()
            ),
            w.params(),
            |r| r.get(0),
        )
        .unwrap_or(0);
    let sql = format!(
        "SELECT {key_expr}, {label_expr}, {AGG_COLS} FROM ctx_request_log{} \
         GROUP BY {key_expr} ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0)) DESC, COUNT(*) DESC LIMIT {}",
        w.sql(),
        top
    );
    let mut rows: Vec<Value> = Vec::new();
    let mut keys: Vec<Option<String>> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(it) = stmt.query_map(w.params(), |r| {
            let key: Option<String> = r.get(0)?;
            let label: Option<String> = r.get(1)?;
            let mut v = agg_json(r, 2)?;
            v["key"] = json!(key);
            v["label"] = json!(label);
            Ok((key, v))
        }) {
            for row in it.flatten() {
                keys.push(row.0);
                rows.push(row.1);
            }
        }
    }
    let mut other = Value::Null;
    if total_groups as usize > rows.len() && !keys.is_empty() {
        // Everything past the top rows, aggregated in SQL (never dropped):
        // `IS NOT` also excludes the NULL key correctly.
        let mut w2 = w.clone();
        for key in &keys {
            w2.push(
                &format!("{key_expr} IS NOT ?"),
                match key {
                    Some(k) => rusqlite::types::Value::Text(k.clone()),
                    None => rusqlite::types::Value::Null,
                },
            );
        }
        let mut v = query_agg(conn, &w2, "");
        v["key"] = json!("__other__");
        v["label"] = json!(format!("Other ({} more)", total_groups as usize - rows.len()));
        v["groups"] = json!(total_groups as usize - rows.len());
        other = v;
    }
    json!({ "rows": rows, "other": other, "totalGroups": total_groups })
}

fn facet_rows(conn: &Connection, w: &Where, key_expr: &str, label_expr: &str) -> Value {
    let sql = format!(
        "SELECT {key_expr}, {label_expr}, COUNT(*) FROM ctx_request_log{} \
         GROUP BY {key_expr} ORDER BY COUNT(*) DESC LIMIT {}",
        w.sql(),
        ANALYSIS_FACET_VALUES + 1
    );
    let mut rows: Vec<Value> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&sql) {
        if let Ok(it) = stmt.query_map(w.params(), |r| {
            Ok(json!({
                "key": r.get::<_, Option<String>>(0)?,
                "label": r.get::<_, Option<String>>(1)?,
                "requests": r.get::<_, i64>(2)?.max(0),
            }))
        }) {
            rows = it.flatten().collect();
        }
    }
    let truncated = rows.len() > ANALYSIS_FACET_VALUES;
    rows.truncate(ANALYSIS_FACET_VALUES);
    json!({ "rows": rows, "truncated": truncated })
}

/// `analysis.query`: server-side aggregation over the whole ledger (all
/// chats) or one chat, with filters. Every number is a real ledger row;
/// bounded parts (request list, latency sample, day series, facets) say so.
pub fn analysis_query(conn: &Connection, session_key: &str, req: &Value) -> Result<Value, String> {
    ensure_table(conn).map_err(|e| e.to_string())?;
    let scope = filter_value(req, "scope").unwrap_or_else(|| "all".into());
    if scope != "all" && scope != "chat" {
        return Err(format!("analysis.query: unknown scope '{scope}' (all or chat)"));
    }
    if scope == "chat" && session_key.trim().is_empty() {
        return Err("analysis.query: scope 'chat' needs a sessionKey".into());
    }
    let from_ms = req.get("fromMs").and_then(|v| v.as_i64());
    let to_ms = req.get("toMs").and_then(|v| v.as_i64());
    let now_ms = req
        .get("nowMs")
        .and_then(|v| v.as_i64())
        .unwrap_or_else(|| to_ms.unwrap_or(0));
    // Minutes east of UTC (Dhaka = +360); local day/hour buckets use it.
    let tz_ms = req
        .get("tzOffsetMinutes")
        .and_then(|v| v.as_i64())
        .unwrap_or(0)
        .clamp(-840, 840)
        * 60_000;
    let row_limit = req
        .get("limit")
        .and_then(|v| v.as_i64())
        .unwrap_or(100)
        .clamp(1, 5000) as usize;
    let top = req
        .get("top")
        .and_then(|v| v.as_i64())
        .unwrap_or(8)
        .clamp(3, 25) as usize;

    // Base = scope + time; facets read the base so a filter can be switched
    // without first clearing it. The full filter set drives everything else.
    let scoped = |from: Option<i64>, to: Option<i64>| -> Where {
        let mut base = Where::default();
        if scope == "chat" {
            // The chat's own rows plus its sub-agents' rows (chat_id is
            // the root session); session_key keeps pre-identity rows in.
            base.params
                .push(rusqlite::types::Value::Text(session_key.to_string()));
            let a = base.params.len();
            base.params
                .push(rusqlite::types::Value::Text(session_key.to_string()));
            let b = base.params.len();
            base.clauses.push(format!("(chat_id = ?{a} OR session_key = ?{b})"));
        }
        if let Some(from) = from {
            base.push("at_ms >= ?", rusqlite::types::Value::Integer(from));
        }
        if let Some(to) = to {
            base.push("at_ms <= ?", rusqlite::types::Value::Integer(to));
        }
        base
    };
    let apply_filters = |w: &mut Where| {
        add_filter(w, "chat_id", filter_value(req, "chatId"));
        add_filter(w, "session_id", filter_value(req, "sessionId"));
        add_filter(w, "subagent_id", filter_value(req, "subagentId"));
        add_filter(w, "provider", filter_value(req, "provider"));
        add_filter(w, "account_id", filter_value(req, "accountId"));
        add_filter(w, "model", filter_value(req, "model"));
        add_filter(w, "route_group", filter_value(req, "group"));
        add_filter(w, "route_algorithm", filter_value(req, "algorithm"));
        add_filter(w, "status", filter_value(req, "status"));
        add_filter(w, "kind", filter_value(req, "kind"));
        add_filter(w, "policy", filter_value(req, "policy"));
    };
    let base = scoped(from_ms, to_ms);
    let mut w = base.clone();
    apply_filters(&mut w);

    let mut totals = query_agg(conn, &w, "");
    let distinct = |expr: &str| -> i64 {
        conn.query_row(
            &format!(
                "SELECT COUNT(DISTINCT {expr}) FROM ctx_request_log{}",
                w.sql()
            ),
            w.params(),
            |r| r.get(0),
        )
        .unwrap_or(0)
    };
    totals["chats"] = json!(distinct("COALESCE(chat_id, session_key)"));
    totals["sessions"] = json!(distinct("session_id"));
    totals["subagents"] = json!(distinct("subagent_id"));

    // Latency percentiles over the newest bounded sample, labelled.
    let mut latencies: Vec<i64> = Vec::new();
    {
        let mut w2 = w.clone();
        w2.clauses.push("latency_ms > 0".into());
        let sql = format!(
            "SELECT latency_ms FROM ctx_request_log{} ORDER BY at_ms DESC, seq DESC LIMIT {}",
            w2.sql(),
            ANALYSIS_LATENCY_SAMPLE + 1
        );
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(it) = stmt.query_map(w2.params(), |r| r.get::<_, i64>(0)) {
                latencies = it.flatten().collect();
            }
        }
    }
    let latency_truncated = latencies.len() > ANALYSIS_LATENCY_SAMPLE;
    latencies.truncate(ANALYSIS_LATENCY_SAMPLE);
    latencies.sort_unstable();
    let percentile = |p: f64| -> Value {
        if latencies.is_empty() {
            return Value::Null;
        }
        let rank = ((p / 100.0) * latencies.len() as f64).ceil().max(1.0) as usize;
        json!(latencies[rank.min(latencies.len()) - 1])
    };
    totals["latencyP50Ms"] = percentile(50.0);
    totals["latencyP95Ms"] = percentile(95.0);
    totals["latencySample"] = json!(latencies.len());
    totals["latencySampleTruncated"] = json!(latency_truncated);

    let mut dimensions = serde_json::Map::new();
    for (name, key_expr, label_expr) in DIMENSIONS {
        dimensions.insert(
            name.to_string(),
            dimension_rows(conn, &w, key_expr, label_expr, top),
        );
    }

    // Day series in the caller's timezone, newest bounded window.
    let day_expr = format!("CAST((at_ms + {tz_ms}) / 86400000 AS INTEGER)");
    let series_sql = format!(
        "SELECT {day_expr}, {AGG_COLS} FROM ctx_request_log{} GROUP BY 1 ORDER BY 1 DESC LIMIT {}",
        w.sql(),
        ANALYSIS_SERIES_DAYS + 1
    );
    let mut series: Vec<Value> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&series_sql) {
        if let Ok(it) = stmt.query_map(w.params(), |r| {
            let mut v = agg_json(r, 1)?;
            v["day"] = json!(r.get::<_, i64>(0)?);
            Ok(v)
        }) {
            series = it.flatten().collect();
        }
    }
    let series_truncated = series.len() > ANALYSIS_SERIES_DAYS;
    series.truncate(ANALYSIS_SERIES_DAYS);
    series.reverse();

    // Heatmap: the last 7 local days ending today (caller's clock), by hour.
    let today = (now_ms + tz_ms).div_euclid(86_400_000);
    let mut heat_w = w.clone();
    heat_w.push(
        &format!("{day_expr} >= ?"),
        rusqlite::types::Value::Integer(today - 6),
    );
    heat_w.push(
        &format!("{day_expr} <= ?"),
        rusqlite::types::Value::Integer(today),
    );
    let hour_expr = format!("CAST(((at_ms + {tz_ms}) % 86400000) / 3600000 AS INTEGER)");
    let heat_sql = format!(
        "SELECT {day_expr}, {hour_expr}, COUNT(*), \
         COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0), \
         SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) \
         FROM ctx_request_log{} GROUP BY 1, 2 ORDER BY 1, 2",
        heat_w.sql()
    );
    let mut heat: Vec<Value> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&heat_sql) {
        if let Ok(it) = stmt.query_map(heat_w.params(), |r| {
            Ok(json!({
                "day": r.get::<_, i64>(0)?,
                "hour": r.get::<_, i64>(1)?,
                "requests": r.get::<_, i64>(2)?.max(0),
                "tokens": r.get::<_, i64>(3)?.max(0),
                "errors": r.get::<_, Option<i64>>(4)?.unwrap_or(0).max(0),
            }))
        }) {
            heat = it.flatten().collect();
        }
    }

    // Previous equal-length period, same scope+filters, for comparison.
    // No bounded range = no previous period (labelled null, not invented).
    let previous = match (from_ms, to_ms) {
        (Some(from), Some(to)) if to >= from => {
            let span = to - from;
            let mut pw = scoped(Some(from - span - 1), Some(from - 1));
            apply_filters(&mut pw);
            let mut agg = query_agg(conn, &pw, "");
            agg["fromMs"] = json!(from - span - 1);
            agg["toMs"] = json!(from - 1);
            agg
        }
        _ => Value::Null,
    };

    // Top tasks: one chat turn (the prompt that started it) by tokens.
    let mut top_tasks: Vec<Value> = Vec::new();
    {
        let sql = format!(
            "SELECT chat_id, turn, MAX(prompt), {AGG_COLS} FROM ctx_request_log{} \
             GROUP BY chat_id, turn \
             ORDER BY (COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0)) DESC, COUNT(*) DESC LIMIT {top}",
            w.sql()
        );
        if let Ok(mut stmt) = conn.prepare(&sql) {
            if let Ok(it) = stmt.query_map(w.params(), |r| {
                let mut v = agg_json(r, 3)?;
                v["chatId"] = json!(r.get::<_, Option<String>>(0)?);
                v["turn"] = json!(r.get::<_, i64>(1)?);
                v["label"] = json!(r.get::<_, Option<String>>(2)?);
                Ok(v)
            }) {
                top_tasks = it.flatten().collect();
            }
        }
    }

    // Facets over scope+time, so switching a filter never needs a clear first.
    let mut facets = serde_json::Map::new();
    for (name, key_expr, label_expr) in DIMENSIONS {
        facets.insert(
            name.to_string(),
            facet_rows(conn, &base, key_expr, label_expr),
        );
    }
    facets.insert(
        "status".into(),
        facet_rows(conn, &base, "status", "status"),
    );
    facets.insert("kind".into(), facet_rows(conn, &base, "kind", "kind"));

    // Newest matching requests, bounded and labelled.
    let total_matching = totals["requests"].as_u64().unwrap_or(0);
    let rows_sql = format!(
        "SELECT seq, session_key, turn, step, kind, status, model, provider, account_id, \
         account_label, route_group, group_name, route_algorithm, policy, input_tokens, \
         output_tokens, cache_read_tokens, cache_write_tokens, full_tokens, sent_tokens, \
         latency_ms, cost_usd, cost_source, prompt, at_ms, chat_id, session_id, \
         subagent_id, subagent_label, full_tokens, sent_tokens \
         FROM ctx_request_log{} ORDER BY at_ms DESC, seq DESC LIMIT {row_limit}",
        w.sql()
    );
    let mut rows: Vec<Value> = Vec::new();
    if let Ok(mut stmt) = conn.prepare(&rows_sql) {
        if let Ok(it) = stmt.query_map(w.params(), |r| {
            let kind: String = r.get(4)?;
            let full = r.get::<_, i64>(18)?.max(0) as u64;
            let sent = r.get::<_, i64>(19)?.max(0) as u64;
            Ok(json!({
                "seq": r.get::<_, i64>(0)?,
                "sessionKey": r.get::<_, String>(1)?,
                "turn": r.get::<_, i64>(2)?,
                "step": r.get::<_, i64>(3)?,
                "kind": kind,
                "status": r.get::<_, String>(5)?,
                "model": r.get::<_, String>(6)?,
                "provider": r.get::<_, String>(7)?,
                "accountId": r.get::<_, Option<String>>(8)?,
                "accountLabel": r.get::<_, Option<String>>(9)?,
                "routeGroup": r.get::<_, Option<String>>(10)?,
                "groupName": r.get::<_, Option<String>>(11)?,
                "routeAlgorithm": r.get::<_, Option<String>>(12)?,
                "policy": r.get::<_, Option<String>>(13)?,
                "inputTokens": r.get::<_, i64>(14)?.max(0),
                "outputTokens": r.get::<_, i64>(15)?.max(0),
                "cacheReadTokens": r.get::<_, i64>(16)?.max(0),
                "cacheWriteTokens": r.get::<_, i64>(17)?.max(0),
                "savedTokens": if kind == "summary" { 0 } else { full.saturating_sub(sent) },
                "latencyMs": r.get::<_, i64>(20)?.max(0),
                "costUsd": r.get::<_, Option<f64>>(21)?,
                "costSource": r.get::<_, Option<String>>(22)?,
                "prompt": r.get::<_, Option<String>>(23)?,
                "at": r.get::<_, i64>(24)?,
                "chatId": r.get::<_, Option<String>>(25)?,
                "sessionId": r.get::<_, Option<String>>(26)?,
                "subagentId": r.get::<_, Option<String>>(27)?,
                "subagentLabel": r.get::<_, Option<String>>(28)?,
                "fullTokens": r.get::<_, i64>(29)?.max(0),
                "sentTokens": r.get::<_, i64>(30)?.max(0),
            }))
        }) {
            rows = it.flatten().collect();
        }
    }

    Ok(json!({
        "scope": scope,
        "fromMs": from_ms,
        "toMs": to_ms,
        "totals": totals,
        "dimensions": Value::Object(dimensions),
        "previous": previous,
        "topTasks": top_tasks,
        "series": series,
        "seriesTruncated": series_truncated,
        "heatmap": { "today": today, "cells": heat },
        "facets": Value::Object(facets),
        "rows": rows,
        "rowsTotal": total_matching,
        "rowsTruncated": total_matching as usize > rows.len(),
        "rowLimit": row_limit,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        ensure_table(&c).unwrap();
        c
    }

    fn step(turn: u32, step: u32, full: u64, sent: u64) -> RequestRow {
        RequestRow {
            turn: Some(turn),
            step,
            kind: RequestKind::Step.as_str(),
            status: "ok",
            model: "m".into(),
            full_tokens: full,
            sent_tokens: sent,
            input_tokens: sent + 5,
            output_tokens: 10,
            cache_read_tokens: (step as u64) * 100,
            cache_write_tokens: (step as u64) * 10,
            latency_ms: 100,
            prompt: if step == 1 {
                Some("fix   the\nbuild".into())
            } else {
                None
            },
            policy: None,
            provider: "openrouter".into(),
            account_id: Some("openrouter-api_key".into()),
            account_label: Some("Main key".into()),
            route_group: Some("cheapest".into()),
            group_name: Some("Cheapest first".into()),
            route_algorithm: Some("cheapest".into()),
            cost_usd: Some(0.001),
            cost_source: Some("server".into()),
            ..Default::default()
        }
    }

    #[test]
    fn one_turn_with_many_requests_is_counted_per_request() {
        let c = conn();
        record(&c, "s", &step(3, 1, 1000, 600), 10).unwrap();
        record(&c, "s", &step(3, 2, 1200, 700), 20).unwrap();
        record(&c, "s", &step(3, 3, 1400, 800), 30).unwrap();
        record(&c, "s", &step(4, 1, 500, 500), 40).unwrap();
        let s = summary(&c, "s");
        let turns = s["turns"].as_array().unwrap();
        assert_eq!(turns.len(), 2);
        // Newest turn first.
        assert_eq!(turns[0]["turn"], 4);
        let t3 = &turns[1];
        assert_eq!(t3["requests"], 3);
        assert_eq!(t3["fullTokens"], 3600);
        assert_eq!(t3["sentTokens"], 2100);
        assert_eq!(t3["savedTokens"], 1500);
        assert_eq!(t3["savedPct"], 41.7);
        assert_eq!(t3["inputTokens"], 2115);
        assert_eq!(t3["cacheReadTokens"], 600);
        assert_eq!(t3["cacheWriteTokens"], 60);
        assert_eq!(t3["list"][0]["cacheReadTokens"], 100);
        assert_eq!(t3["list"][0]["cacheWriteTokens"], 10);
        assert_eq!(t3["prompt"], "fix the build");
        assert_eq!(t3["list"].as_array().unwrap().len(), 3);
        let total = &s["total"];
        assert_eq!(total["turns"], 2);
        assert_eq!(total["requests"], 4);
        assert_eq!(total["requestsPerTurn"], 2.0);
        assert_eq!(total["savedTokens"], 1500);
    }

    #[test]
    fn a_background_summary_is_filed_under_the_newest_turn_and_saves_nothing() {
        let c = conn();
        record(&c, "s", &step(7, 1, 1000, 400), 10).unwrap();
        let turn = record(
            &c,
            "s",
            &RequestRow {
                turn: None,
                kind: RequestKind::Summary.as_str(),
                status: "ok",
                input_tokens: 900,
                output_tokens: 120,
                ..Default::default()
            },
            20,
        )
        .unwrap();
        assert_eq!(turn, 7);
        let s = summary(&c, "s");
        let t = &s["turns"][0];
        assert_eq!(t["requests"], 2);
        assert_eq!(t["summaryRequests"], 1);
        assert_eq!(t["fullTokens"], 1000);
        assert_eq!(t["sentTokens"], 400);
        assert_eq!(t["inputTokens"], 1305);
    }

    #[test]
    fn a_ledger_written_before_cache_columns_is_migrated_in_place() {
        // The pre-cache schema, as an older build left it on disk.
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE ctx_request_log (
                session_key TEXT NOT NULL, seq INTEGER PRIMARY KEY AUTOINCREMENT,
                turn INTEGER NOT NULL DEFAULT 0, step INTEGER NOT NULL DEFAULT 0,
                kind TEXT NOT NULL DEFAULT 'step', status TEXT NOT NULL DEFAULT 'ok',
                model TEXT NOT NULL DEFAULT '', full_tokens INTEGER NOT NULL DEFAULT 0,
                sent_tokens INTEGER NOT NULL DEFAULT 0, input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER NOT NULL DEFAULT 0,
                prompt TEXT, policy TEXT, at_ms INTEGER NOT NULL);
             INSERT INTO ctx_request_log (session_key, turn, step, input_tokens, output_tokens, at_ms)
             VALUES ('s', 1, 1, 50, 5, 1);",
        )
        .unwrap();
        record(&c, "s", &step(1, 2, 1000, 600), 10).unwrap();
        let s = summary(&c, "s");
        let t = &s["turns"][0];
        assert_eq!(t["requests"], 2);
        // The legacy row reads as 0 cache tokens; the new row carries its split.
        assert_eq!(t["cacheReadTokens"], 200);
        assert_eq!(t["cacheWriteTokens"], 20);
        assert_eq!(t["list"][0]["cacheReadTokens"], 0);
        // Migrating twice (every record/summary re-runs ensure_table) is fine.
        record(&c, "s", &step(1, 3, 1000, 600), 20).unwrap();
        assert_eq!(summary(&c, "s")["total"]["cacheReadTokens"], 500);
    }

    #[test]
    fn route_fields_and_cost_reach_the_summary_and_stats() {
        let c = conn();
        record(&c, "s", &step(1, 1, 1000, 600), 10).unwrap();
        record(&c, "s", &step(1, 2, 1000, 600), 20).unwrap();
        // A failed attempt on another route: counted, cost unknown.
        record(&c, "s", &RequestRow {
            turn: Some(1), step: 2, kind: "step", status: "error",
            model: "m2".into(), provider: "kilo".into(),
            account_id: Some("kilo-api_key".into()),
            route_group: Some("cheapest".into()),
            route_algorithm: Some("cheapest".into()),
            cost_source: Some("unknown".into()),
            ..Default::default()
        }, 30).unwrap();
        let s = summary(&c, "s");
        let total = &s["total"];
        assert_eq!(total["costKnownRequests"], 2);
        assert!((total["costUsd"].as_f64().unwrap() - 0.002).abs() < 1e-9);
        let row = &s["turns"][0]["list"][0];
        assert_eq!(row["provider"], "openrouter");
        assert_eq!(row["accountId"], "openrouter-api_key");
        assert_eq!(row["accountLabel"], "Main key");
        assert_eq!(row["routeGroup"], "cheapest");
        assert_eq!(row["groupName"], "Cheapest first");
        assert_eq!(row["routeAlgorithm"], "cheapest");
        assert_eq!(row["costSource"], "server");
        let stats = route_stats(&c);
        let ok = stats.iter().find(|r| r.provider == "openrouter").unwrap();
        assert_eq!((ok.attempts, ok.successes), (2, 2));
        assert_eq!(ok.avg_latency_ms, Some(100.0));
        assert_eq!(ok.success_rate(), Some(1.0));
        let bad = stats.iter().find(|r| r.provider == "kilo").unwrap();
        assert_eq!((bad.attempts, bad.successes), (1, 0));
        assert_eq!(bad.avg_latency_ms, None);
    }

    #[test]
    fn sessions_are_apart_and_clear_forgets_one() {
        let c = conn();
        record(&c, "a", &step(1, 1, 10, 10), 1).unwrap();
        record(&c, "b", &step(1, 1, 10, 10), 1).unwrap();
        clear(&c, "a").unwrap();
        assert_eq!(summary(&c, "a")["total"]["requests"], 0);
        assert_eq!(summary(&c, "b")["total"]["requests"], 1);
    }

    fn analysis_seed(c: &Connection) {
        // Two chats, two providers/accounts/groups, ok + error + summary.
        let day = 86_400_000i64;
        let base = 20_000 * day; // a fixed UTC midnight
        record(c, "chat-a", &step(1, 1, 1000, 600), base + 3_600_000).unwrap();
        record(c, "chat-a", &RequestRow {
            turn: Some(1), step: 2, kind: "step", status: "error",
            model: "m2".into(), provider: "kilo".into(),
            account_id: Some("kilo-1".into()), account_label: Some("Kilo main".into()),
            route_group: Some("cheapest".into()), group_name: Some("Cheapest first".into()),
            route_algorithm: Some("cheapest".into()), policy: Some("T6".into()),
            input_tokens: 100, output_tokens: 0, latency_ms: 500,
            cost_source: Some("unknown".into()), ..Default::default()
        }, base + 7_200_000).unwrap();
        record(c, "chat-b", &RequestRow {
            turn: Some(1), step: 1, kind: "summary", status: "ok",
            model: "m".into(), provider: "openrouter".into(),
            account_id: Some("openrouter-api_key".into()),
            account_label: Some("Main key".into()),
            route_group: Some("cheapest".into()), group_name: Some("Cheapest first".into()),
            route_algorithm: Some("cheapest".into()),
            input_tokens: 900, output_tokens: 120, latency_ms: 2000,
            cost_usd: Some(0.003), cost_source: Some("server".into()),
            ..Default::default()
        }, base + day + 3_600_000).unwrap();
        // An old, unattributed row (pre-snapshot ledger shape).
        record(c, "chat-b", &RequestRow {
            turn: Some(2), step: 1, kind: "step", status: "ok", model: "legacy".into(),
            input_tokens: 50, output_tokens: 5, latency_ms: 100, ..Default::default()
        }, base - 40 * day).unwrap();
    }

    #[test]
    fn analysis_query_aggregates_all_chats_with_dimensions_and_facets() {
        let c = conn();
        analysis_seed(&c);
        let day = 86_400_000i64;
        let base = 20_000 * day;
        let out = analysis_query(&c, "chat-a", &json!({
            "scope": "all", "fromMs": base - 90 * day, "toMs": base + 2 * day,
            "nowMs": base + day, "tzOffsetMinutes": 0, "limit": 2, "top": 8,
        })).unwrap();
        let t = &out["totals"];
        assert_eq!(t["requests"], 4);
        assert_eq!(t["ok"], 3);
        assert_eq!(t["errors"], 1);
        assert_eq!(t["chats"], 2);
        assert_eq!(t["costKnown"], 2);
        assert_eq!(t["costUnknown"], 2);
        assert!((t["costUsd"].as_f64().unwrap() - 0.004).abs() < 1e-9);
        // Saved is transcript-only and excludes the summary row.
        assert_eq!(t["savedTokens"], 400);
        assert_eq!(t["latencyP50Ms"], 100);
        assert_eq!(t["latencyP95Ms"], 2000);
        assert_eq!(t["latencySampleTruncated"], false);
        let providers = out["dimensions"]["provider"]["rows"].as_array().unwrap();
        assert_eq!(providers[0]["key"], "openrouter");
        assert!(providers.iter().any(|r| r["key"].is_null()), "legacy row is its own (none) group");
        let accounts = out["dimensions"]["account"]["rows"].as_array().unwrap();
        assert!(accounts.iter().any(|r| r["label"] == "Main key"));
        let groups = out["dimensions"]["group"]["rows"].as_array().unwrap();
        assert!(groups.iter().any(|r| r["key"] == "cheapest" && r["label"] == "Cheapest first"));
        assert_eq!(out["series"].as_array().unwrap().len(), 3);
        assert_eq!(out["seriesTruncated"], false);
        assert!(!out["heatmap"]["cells"].as_array().unwrap().is_empty());
        let facet = out["facets"]["provider"]["rows"].as_array().unwrap();
        assert!(facet.iter().any(|r| r["key"] == "kilo" && r["requests"] == 1));
        // Bounded rows, honestly labelled.
        assert_eq!(out["rows"].as_array().unwrap().len(), 2);
        assert_eq!(out["rowsTotal"], 4);
        assert_eq!(out["rowsTruncated"], true);
        assert_eq!(out["rows"][0]["accountLabel"], "Main key");
    }

    #[test]
    fn analysis_query_scopes_to_one_chat_and_filters_every_dimension() {
        let c = conn();
        analysis_seed(&c);
        let chat = analysis_query(&c, "chat-a", &json!({"scope": "chat"})).unwrap();
        assert_eq!(chat["totals"]["requests"], 2);
        assert_eq!(chat["totals"]["chats"], 1);
        let filtered = analysis_query(&c, "", &json!({
            "scope": "all", "provider": "kilo", "accountId": "kilo-1",
            "group": "cheapest", "algorithm": "cheapest", "status": "error",
            "kind": "step", "policy": "T6", "model": "m2",
        })).unwrap();
        assert_eq!(filtered["totals"]["requests"], 1);
        assert_eq!(filtered["rows"][0]["provider"], "kilo");
        // Drill-down token for the unattributed legacy row.
        let none = analysis_query(&c, "", &json!({"provider": "__none__"})).unwrap();
        assert_eq!(none["totals"]["requests"], 1);
        assert_eq!(none["rows"][0]["model"], "legacy");
        // Time filter excludes the 40-day-old row.
        let day = 86_400_000i64;
        let recent = analysis_query(&c, "", &json!({"fromMs": 20_000 * day - day})).unwrap();
        assert_eq!(recent["totals"]["requests"], 3);
        assert!(analysis_query(&c, "", &json!({"scope": "chat"})).is_err());
        assert!(analysis_query(&c, "", &json!({"scope": "everything"})).is_err());
    }

    #[test]
    fn chat_session_subagent_identity_backfill_and_drilldown() {
        let c = conn();
        let day = 86_400_000i64;
        let base = 20_000 * day;
        // Main chat row: identity derived from the session key.
        record(&c, "chat-a", &step(1, 1, 1000, 600), base).unwrap();
        // Sub-agent row with explicit identity (as the engine now writes).
        record(&c, "subagent:sa_1", &RequestRow {
            turn: Some(1), step: 1, kind: "step", status: "ok",
            model: "m".into(), provider: "codex".into(),
            input_tokens: 500, output_tokens: 50, latency_ms: 300,
            prompt: Some("research pricing".into()),
            cost_usd: Some(0.0), cost_source: Some("subscription".into()),
            chat_id: Some("chat-a".into()),
            session_id: Some("subagent:sa_1".into()),
            subagent_id: Some("sa_1".into()),
            subagent_label: Some("Researcher".into()),
            ..Default::default()
        }, base + 1000).unwrap();
        // Old sub-agent row without identity: sub-agent derivable, chat not.
        record(&c, "subagent:sa_old", &RequestRow {
            turn: Some(1), step: 1, kind: "step", status: "error",
            model: "m".into(), input_tokens: 10, output_tokens: 0,
            latency_ms: 50, ..Default::default()
        }, base + 2000).unwrap();

        let out = analysis_query(&c, "chat-a", &json!({
            "scope": "all", "fromMs": base - day, "toMs": base + day,
            "nowMs": base, "tzOffsetMinutes": 0,
        })).unwrap();
        let t = &out["totals"];
        assert_eq!(t["requests"], 3);
        assert_eq!(t["chats"], 2); // chat-a + unknown-chat legacy session
        assert_eq!(t["sessions"], 3);
        assert_eq!(t["subagents"], 2);
        assert_eq!(t["costIncluded"], 1);
        assert_eq!(t["costServer"], 1);
        assert_eq!(t["costUnknown"], 1);
        let subs = out["dimensions"]["subagent"]["rows"].as_array().unwrap();
        assert!(subs.iter().any(|r| r["key"] == "sa_1" && r["label"] == "Researcher"
            && r["inputTokens"] == 500 && r["costIncluded"] == 1));
        assert!(subs.iter().any(|r| r["key"].is_null()), "main chat is (none) subagent");
        let chats = out["dimensions"]["chat"]["rows"].as_array().unwrap();
        assert!(chats.iter().any(|r| r["key"] == "chat-a" && r["requests"] == 2));
        assert!(chats.iter().any(|r| r["key"].is_null()), "old subagent chat unknown");
        // Drilldown filters: chat -> session -> subagent.
        let by_chat = analysis_query(&c, "", &json!({"chatId": "chat-a"})).unwrap();
        assert_eq!(by_chat["totals"]["requests"], 2);
        let by_session = analysis_query(&c, "", &json!({
            "chatId": "chat-a", "sessionId": "subagent:sa_1"})).unwrap();
        assert_eq!(by_session["totals"]["requests"], 1);
        let by_sub = analysis_query(&c, "", &json!({"subagentId": "sa_1"})).unwrap();
        assert_eq!(by_sub["rows"][0]["subagentLabel"], "Researcher");
        assert_eq!(by_sub["rows"][0]["chatId"], "chat-a");
        // Scope chat includes its sub-agents.
        let scoped = analysis_query(&c, "chat-a", &json!({"scope": "chat"})).unwrap();
        assert_eq!(scoped["totals"]["requests"], 2);
        // Previous equal period + top tasks.
        assert_eq!(out["previous"]["requests"], 0);
        let tasks = out["topTasks"].as_array().unwrap();
        assert!(tasks.iter().any(|r| r["chatId"] == "chat-a" && r["turn"] == 1));
        // Facets carry the new filters.
        assert!(out["facets"]["subagent"]["rows"].as_array().unwrap()
            .iter().any(|r| r["key"] == "sa_1" && r["label"] == "Researcher"));
    }

    #[test]
    fn analysis_top_rows_roll_the_rest_into_other() {
        let c = conn();
        for i in 0..6 {
            record(&c, "s", &RequestRow {
                turn: Some(1), step: 1, kind: "step", status: "ok",
                model: format!("model-{i}"), provider: format!("p{i}"),
                input_tokens: (6 - i) as u64 * 100, output_tokens: 0,
                latency_ms: 10, ..Default::default()
            }, 1_000 + i as i64).unwrap();
        }
        let out = analysis_query(&c, "", &json!({"top": 3})).unwrap();
        let dim = &out["dimensions"]["provider"];
        assert_eq!(dim["rows"].as_array().unwrap().len(), 3);
        assert_eq!(dim["totalGroups"], 6);
        assert_eq!(dim["other"]["requests"], 3);
        assert_eq!(dim["other"]["groups"], 3);
        assert_eq!(dim["other"]["inputTokens"], 600);
    }
}
