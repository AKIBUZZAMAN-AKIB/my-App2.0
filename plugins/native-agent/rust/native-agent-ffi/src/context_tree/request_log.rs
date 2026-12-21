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
    /// Routing group id (`cheapest`, a custom group, `auto` for the Free
    /// Router, `pin` for an account+model pin), when routing chose the route.
    pub route_group: Option<String>,
    /// Algorithm that ordered the candidates, when a group chose the route.
    pub route_algorithm: Option<String>,
    /// Real cost in USD from reported usage x server price. `None` = price
    /// unknown, labelled by `cost_source`; never a guessed number.
    pub cost_usd: Option<f64>,
    /// `server` / `catalog` / `fallback` price provenance, or `unknown`.
    pub cost_source: Option<String>,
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
            route_group   TEXT,
            route_algorithm TEXT,
            cost_usd      REAL,
            cost_source   TEXT,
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
        ("route_group", "TEXT"),
        ("route_algorithm", "TEXT"),
        ("cost_usd", "REAL"),
        ("cost_source", "TEXT"),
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
    conn.execute(
        "INSERT INTO ctx_request_log (session_key, turn, step, kind, status, model,
            full_tokens, sent_tokens, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, latency_ms, prompt, policy,
            provider, account_id, route_group, route_algorithm, cost_usd, cost_source, at_ms)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)",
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
            row.route_group,
            row.route_algorithm,
            row.cost_usd,
            row.cost_source,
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
        Option<f64>,
        Option<String>,
    )> = (|| -> Result<_> {
        let mut stmt = conn.prepare(
            "SELECT turn, step, kind, status, model, full_tokens, sent_tokens, input_tokens,
                    output_tokens, cache_read_tokens, cache_write_tokens, latency_ms, prompt,
                    policy, at_ms, provider, account_id, route_group, route_algorithm,
                    cost_usd, cost_source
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
                r.get::<_, Option<f64>>(19)?,
                r.get::<_, Option<String>>(20)?,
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
        route_group,
        route_algorithm,
        cost_usd,
        cost_source,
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
            "routeGroup": route_group,
            "routeAlgorithm": route_algorithm,
            "costUsd": cost_usd,
            "costSource": cost_source,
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
            route_group: Some("cheapest".into()),
            route_algorithm: Some("cheapest".into()),
            cost_usd: Some(0.001),
            cost_source: Some("server".into()),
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
        assert_eq!(row["routeGroup"], "cheapest");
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
}
