//! Remove a deleted file from stored chat sessions.
//!
//! Text files live in user messages as
//! `<attached_file name="…">…</attached_file>` (both when the engine builds
//! them from `attachments` and when an older WebView inlines them). Images are
//! `Image` blocks. When the user deletes a file from the files manager, every
//! copy in the stored transcripts is replaced by a short marker, so the model
//! never sees the content again on resume and the chat can show it as removed.

use regex::Regex;
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};

use crate::types::ContentBlock;
use crate::NativeAgentError;

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PurgeSpec {
    /// File name as it was attached (`<attached_file name="…">`).
    pub name: Option<String>,
    /// Lowercase hex SHA-256 of an image's base64 data (no `data:` prefix).
    pub image_sha256: Option<String>,
    /// Limit to these sessions; all sessions when absent.
    pub session_keys: Option<Vec<String>>,
}

pub fn removed_marker(name: &str) -> String {
    format!("<attached_file name=\"{}\" removed=\"true\">\n[This file was deleted by the user. Its content is no longer available.]\n</attached_file>", name)
}

fn text_pattern(name: &str) -> Result<Regex, NativeAgentError> {
    let quoted = regex::escape(&name.replace('"', "'"));
    Regex::new(&format!(
        r#"(?s)<attached[_-]file name="{quoted}">\n?.*?\n?</attached[_-]file>"#
    ))
    .map_err(|e| NativeAgentError::Tool { msg: e.to_string() })
}

pub fn sha256_hex(data: &str) -> String {
    let digest = Sha256::digest(data.as_bytes());
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// The rewrite rules for one purge: the `<attached_file name="…">…` wrapper
/// (any role, any copy) and an image identified by the SHA-256 of its base64.
struct Purger {
    re: Option<Regex>,
    /// Candidate base64 tokens for the image hash check, compiled once.
    token_re: Option<Regex>,
    marker: String,
    image_sha: Option<String>,
    name: String,
}

impl Purger {
    fn from_spec(spec: &PurgeSpec) -> Result<Self, NativeAgentError> {
        let name = spec.name.as_deref().map(str::trim).unwrap_or("").to_string();
        let image_sha = spec
            .image_sha256
            .as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| s.len() == 64);
        if name.is_empty() && image_sha.is_none() {
            return Err(NativeAgentError::Tool {
                msg: "name or imageSha256 is required".into(),
            });
        }
        let re = if name.is_empty() {
            None
        } else {
            Some(text_pattern(&name)?)
        };
        let marker = removed_marker(&name.replace('"', "'"));
        let token_re = if image_sha.is_some() {
            Some(Regex::new(r"[A-Za-z0-9+/]{16,}={0,2}").unwrap())
        } else {
            None
        };
        Ok(Self {
            re,
            token_re,
            marker,
            image_sha,
            name,
        })
    }

    fn image_marker(&self) -> String {
        let label = if self.name.is_empty() {
            "image"
        } else {
            &self.name
        };
        format!("[Image {label} was deleted by the user.]")
    }

    fn is_purged_image(&self, data: &str) -> bool {
        self.image_sha
            .as_deref()
            .map(|h| sha256_hex(data) == h)
            .unwrap_or(false)
    }

    /// Plain text: the attachment wrapper, plus a bare base64 token that is
    /// the purged image (a tool result or note quoting it).
    fn text(&self, s: &str) -> Option<String> {
        let mut out = s.to_string();
        let mut changed = false;
        if let Some(re) = &self.re {
            if re.is_match(&out) {
                out = re.replace_all(&out, regex::NoExpand(&self.marker)).into_owned();
                changed = true;
            }
        }
        if let Some(token_re) = &self.token_re {
            // Candidate base64 tokens; only an exact hash match is replaced.
            let mut rebuilt = String::with_capacity(out.len());
            let mut last = 0;
            for m in token_re.find_iter(&out) {
                if self.is_purged_image(m.as_str()) {
                    rebuilt.push_str(&out[last..m.start()]);
                    rebuilt.push_str(&self.image_marker());
                    last = m.end();
                    changed = true;
                }
            }
            if last > 0 {
                rebuilt.push_str(&out[last..]);
                out = rebuilt;
            }
        }
        changed.then_some(out)
    }

    /// A JSON value, walked recursively: every string gets the text rules, an
    /// image block / attachment object for the purged image becomes a marker.
    fn value(&self, v: &mut serde_json::Value) -> bool {
        use serde_json::Value;
        match v {
            Value::String(s) => {
                if self.is_purged_image(s) {
                    *s = self.image_marker();
                    true
                } else if let Some(next) = self.text(s) {
                    *s = next;
                    true
                } else {
                    false
                }
            }
            Value::Array(items) => {
                let mut changed = false;
                for item in items.iter_mut() {
                    changed |= self.value(item);
                }
                changed
            }
            Value::Object(map) => {
                let is_image_block = map.get("type").and_then(Value::as_str) == Some("image")
                    && map
                        .get("data")
                        .and_then(Value::as_str)
                        .map(|d| self.is_purged_image(d))
                        .unwrap_or(false);
                let is_attachment = (map.contains_key("mimeType")
                    || map.contains_key("mediaType")
                    || map.contains_key("media_type"))
                    && map
                        .get("data")
                        .and_then(Value::as_str)
                        .map(|d| self.is_purged_image(d))
                        .unwrap_or(false);
                if is_image_block || is_attachment {
                    *v = serde_json::json!({"type": "text", "text": self.image_marker()});
                    return true;
                }
                let mut changed = false;
                for (_, item) in map.iter_mut() {
                    changed |= self.value(item);
                }
                changed
            }
            _ => false,
        }
    }

    /// One stored cell: JSON (object/array) is walked, anything else gets the
    /// plain-text rules.
    fn any(&self, s: &str) -> Option<String> {
        let trimmed = s.trim_start();
        if trimmed.starts_with('{') || trimmed.starts_with('[') {
            if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(s) {
                if self.value(&mut v) {
                    return serde_json::to_string(&v).ok();
                }
                return None;
            }
        }
        self.text(s)
    }

    fn message(&self, m: &mut crate::types::Message) -> bool {
        use crate::types::MessageContent;
        match &mut m.content {
            MessageContent::Text(t) => match self.text(t) {
                Some(next) => {
                    *t = next;
                    true
                }
                None => false,
            },
            MessageContent::Blocks(blocks) => {
                let mut changed = false;
                for block in blocks.iter_mut() {
                    match block {
                        ContentBlock::Text { text }
                        | ContentBlock::Thinking { thinking: text } => {
                            if let Some(next) = self.text(text) {
                                *text = next;
                                changed = true;
                            }
                        }
                        ContentBlock::Image { data, .. } => {
                            if self.is_purged_image(data) {
                                *block = ContentBlock::Text {
                                    text: self.image_marker(),
                                };
                                changed = true;
                            }
                        }
                        ContentBlock::ToolResult { content, .. } => {
                            if let Some(next) = self.any(content) {
                                *content = next;
                                changed = true;
                            }
                        }
                        ContentBlock::ToolUse { input, .. }
                        | ContentBlock::ServerToolUse { input, .. } => {
                            changed |= self.value(input);
                        }
                        ContentBlock::WebSearchToolResult { content, .. } => {
                            changed |= self.value(content);
                        }
                    }
                }
                changed
            }
        }
    }
}

/// Rewrite one stored content value. Returns the new content when it changed.
/// (Kept for the unit tests; `purge` uses `Purger` directly.)
#[cfg(test)]
fn rewrite(
    content: &str,
    kind: Option<&str>,
    re: Option<&Regex>,
    marker: &str,
    image_sha: Option<&str>,
    name: &str,
) -> Option<String> {
    let purger = Purger {
        re: re.cloned(),
        token_re: image_sha.map(|_| Regex::new(r"[A-Za-z0-9+/]{16,}={0,2}").unwrap()),
        marker: marker.to_string(),
        image_sha: image_sha.map(str::to_string),
        name: name.to_string(),
    };
    match kind {
        Some("text") => purger.text(content),
        _ => purger.any(content),
    }
}

/// Purge an in-memory transcript (the live session snapshot, so the next save
/// cannot write the deleted file back). Returns how many messages changed.
pub fn purge_messages(
    messages: &mut [crate::types::Message],
    spec: &PurgeSpec,
) -> Result<usize, NativeAgentError> {
    let purger = Purger::from_spec(spec)?;
    let mut n = 0;
    for m in messages.iter_mut() {
        if purger.message(m) {
            n += 1;
        }
    }
    Ok(n)
}

/// Purge a queued `attachments_json` array (follow-ups / next-run
/// attachments): items for the deleted file/image are dropped outright —
/// a marker object would fail attachment parsing on the next run — and
/// surviving items get the usual text rewrite. `None` when unchanged;
/// `Some("")` when nothing is left.
pub fn purge_attachments_json(
    json: &str,
    spec: &PurgeSpec,
) -> Result<Option<String>, NativeAgentError> {
    let purger = Purger::from_spec(spec)?;
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(json) else {
        // Not an attachment array: fall back to the generic rewrite.
        return rewrite_any_text(json, spec);
    };
    let mut changed = false;
    let mut kept = Vec::new();
    for mut item in items {
        let name_match = !purger.name.is_empty()
            && item.get("name").and_then(serde_json::Value::as_str) == Some(purger.name.as_str());
        let image_match = item
            .get("data")
            .and_then(serde_json::Value::as_str)
            .map(|d| {
                let data = d
                    .strip_prefix("data:")
                    .and_then(|rest| rest.split_once(',').map(|(_, payload)| payload))
                    .unwrap_or(d);
                purger.is_purged_image(data.trim())
            })
            .unwrap_or(false);
        if name_match || image_match {
            changed = true;
            continue;
        }
        changed |= purger.value(&mut item);
        kept.push(item);
    }
    if !changed {
        return Ok(None);
    }
    if kept.is_empty() {
        return Ok(Some(String::new()));
    }
    Ok(serde_json::to_string(&kept).ok())
}

/// Rewrite any stored text/JSON copy outside the database (registry records,
/// branch transcripts, logs, memory files). `None` when unchanged.
pub fn rewrite_any_text(text: &str, spec: &PurgeSpec) -> Result<Option<String>, NativeAgentError> {
    let purger = Purger::from_spec(spec)?;
    let trimmed = text.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        // A whole JSON document first (B1): the state files are pretty
        // printed, and line-by-line the escaped `<attached_file …>` wrapper
        // inside a string value never matches, so the copy survived.
        if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(text) {
            if purger.value(&mut v) {
                let out = if text.contains('\n') {
                    serde_json::to_string_pretty(&v)
                } else {
                    serde_json::to_string(&v)
                };
                return Ok(out.ok());
            }
            return Ok(None);
        }
        // Not one document: JSON-lines (logs) — rewrite line by line so
        // each record stays valid.
        if text.contains('\n') {
            let mut changed = false;
            let mut out: Vec<String> = Vec::new();
            for line in text.lines() {
                match purger.any(line) {
                    Some(next) => {
                        changed = true;
                        out.push(next);
                    }
                    None => out.push(line.to_string()),
                }
            }
            if changed {
                return Ok(Some(out.join("\n") + "\n"));
            }
            return Ok(None);
        }
    }
    Ok(purger.any(text))
}

/// Purge an in-memory JSON value (a state struct serialized by its owner,
/// so the purge happens under the owner's lock instead of by reloading a
/// file over newer in-memory state — B1). Returns whether it changed.
pub fn rewrite_json_value(
    v: &mut serde_json::Value,
    spec: &PurgeSpec,
) -> Result<bool, NativeAgentError> {
    Ok(Purger::from_spec(spec)?.value(v))
}

/// Tables that can hold a copy of an attachment, with their session column
/// (`None` = not attributable to one chat; purged only without a session
/// filter). The archive/FTS pair is handled specially in `purge`.
const COPY_TABLES: &[(&str, Option<&str>)] = &[
    ("messages", Some("session_key")),
    ("sessions", Some("session_key")),
    ("turn_memory", Some("session_key")),
    ("turn_memory_versions", Some("session_key")),
    ("turn_memory_quarantine", Some("session_key")),
    ("tool_results", Some("session_key")),
    ("memory_job_parts", Some("session_key")),
    ("memory_goals", Some("session_key")),
    ("memory_goal_events", Some("session_key")),
    ("context_assembly_audit", Some("session_key")),
    ("ctx_nodes", Some("session_key")),
    ("ctx_notes", Some("session_key")),
    ("ctx_temp_summaries", Some("session_key")),
    ("ctx_strategy", Some("session_key")),
    ("ctx_action_log", Some("session_key")),
    ("ctx_categories", Some("session_key")),
    ("ctx_checklists", Some("session_key")),
    ("ctx_checklist_items", Some("session_key")),
    ("ctx_checklist_off", Some("session_key")),
    ("ctx_mem_picks", Some("session_key")),
    ("ctx_mem_versions", Some("session_key")),
    ("ctx_mem_tags", Some("session_key")),
    ("ctx_mem_files", Some("session_key")),
    ("ctx_mem_status", Some("session_key")),
    ("ctx_mem_scope", Some("session_key")),
    ("ctx_mem_longterm", None),
    ("ctx_mem_file_store", None),
    ("ctx_policy_pins", Some("session_key")),
    ("ctx_policy_tasks", Some("session_key")),
    ("ctx_policy_events", Some("session_key")),
    ("ctx_policy_picks", Some("session_key")),
    ("ctx_policy_proposals", Some("session_key")),
    ("ctx_request_log", Some("session_key")),
    ("memory_raw_select", Some("session_key")),
    ("steer_inbox", Some("session_key")),
    ("system_events", Some("session_key")),
    ("hub_messages", Some("session")),
    ("hub_posts", None),
    ("cron_runs", None),
    ("pending_events", None),
];

fn table_exists(conn: &Connection, table: &str) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name=?1",
        params![table],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .unwrap_or(false)
}

/// Rowids fetched per chunk while purging (B3): matching rows only, never
/// the whole table in memory under the write transaction. The chunk holds
/// rowids only — a row can carry up to 8MB of image, so collecting whole
/// rows per chunk was a GB-scale allocation (residual B3). Each row is
/// fetched, processed and updated one at a time, so purge memory is
/// bounded by a single row.
const PURGE_CHUNK: usize = 256;

/// One chunk of matching rowids after `last_rowid`. `sql` selects a single
/// rowid column with `rowid > ?` first, then the scope/prefilter binds.
fn purge_rowid_chunk(
    tx: &Connection,
    sql: &str,
    last_rowid: i64,
    scope_params: &[String],
    pre_params: &[String],
) -> Result<Vec<i64>, NativeAgentError> {
    let mut stmt = tx.prepare(sql)?;
    let mut bind: Vec<rusqlite::types::Value> = vec![last_rowid.into()];
    bind.extend(scope_params.iter().cloned().map(Into::into));
    bind.extend(pre_params.iter().cloned().map(Into::into));
    let rowids = stmt
        .query_map(rusqlite::params_from_iter(bind), |r| r.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rowids)
}

/// `LIKE` patterns that are a superset of the cells a name-only purge can
/// change: the wrapper name as stored plain, and JSON-escaped (one to
/// three levels of string nesting). `%`/`_`/`\` in the name are literal.
/// `None` when there is no safe needle (an image purge can match a cell
/// that never mentions the name, so it scans — chunked).
fn name_like_patterns(purger: &Purger) -> Option<Vec<String>> {
    if purger.image_sha.is_some() || purger.name.is_empty() {
        return None;
    }
    let wrapper_name = purger.name.replace('"', "'");
    let mut variants = vec![wrapper_name.clone()];
    let mut cur = wrapper_name;
    for _ in 0..3 {
        let quoted = serde_json::to_string(&cur).unwrap_or_default();
        cur = quoted[1..quoted.len().saturating_sub(1)].to_string();
        if !variants.contains(&cur) {
            variants.push(cur.clone());
        }
    }
    Some(
        variants
            .iter()
            .map(|v| {
                let escaped = v
                    .replace('\\', "\\\\")
                    .replace('%', "\\%")
                    .replace('_', "\\_");
                format!("%{escaped}%")
            })
            .collect(),
    )
}

/// `(col LIKE ? ESCAPE '\' OR …)` over `cols` × `patterns`, plus the
/// pattern params in order. Empty when there is no prefilter.
fn prefilter_clause(cols: &[&str], patterns: &Option<Vec<String>>) -> (String, Vec<String>) {
    let Some(patterns) = patterns else {
        return (String::new(), Vec::new());
    };
    let mut parts = Vec::new();
    let mut params = Vec::new();
    for col in cols {
        for pat in patterns {
            parts.push(format!("{col} LIKE ? ESCAPE '\\'"));
            params.push(pat.clone());
        }
    }
    (format!(" AND ({})", parts.join(" OR ")), params)
}

/// ` AND col IN (?,…)` for a session-scoped purge, plus its params.
fn session_clause(col: &str, only: &Option<Vec<String>>) -> (String, Vec<String>) {
    match only {
        None => (String::new(), Vec::new()),
        Some(keys) if keys.is_empty() => (" AND 0".to_string(), Vec::new()),
        Some(keys) => (
            format!(" AND {col} IN ({})", vec!["?"; keys.len()].join(",")),
            keys.clone(),
        ),
    }
}

/// Replace EVERY stored copy of the deleted file (R-29): all message roles,
/// the turn archive and its FTS index, memory and its versions, context-tree
/// rows, tool results, the steer inbox and the other copy tables — in one
/// transaction, with an original-content guard on each update. Before this
/// only `role='user'` rows of `messages` were rewritten, so search/recall
/// brought the file back from the archive.
///
/// B3: rows are prefiltered in SQL (name needle / session scope) and
/// streamed in rowid-only chunks, each row fetched and rewritten one at
/// a time, so purge memory is bounded by a single row while holding the
/// write transaction.
pub fn purge(conn: &Connection, spec: &PurgeSpec) -> Result<serde_json::Value, NativeAgentError> {
    let purger = Purger::from_spec(spec)?;
    let only: Option<Vec<String>> = spec.session_keys.clone();
    let patterns = name_like_patterns(&purger);
    let mut sessions: Vec<String> = Vec::new();
    let mut changed_messages = 0usize;
    let mut changed_copies = 0usize;
    crate::turn_memory::write_tx(conn, |tx| {
        // ── turn archive + FTS ──────────────────────────────────────────
        if table_exists(tx, "turn_archive") {
            let (scope_sql, scope_params) = session_clause("session_key", &only);
            let (pre_sql, pre_params) =
                prefilter_clause(&["messages_json", "preview"], &patterns);
            let mut last_rowid = i64::MIN;
            loop {
                let rowids = purge_rowid_chunk(
                    tx,
                    &format!(
                        "SELECT rowid FROM turn_archive WHERE rowid > ?{scope_sql}{pre_sql}
                         ORDER BY rowid LIMIT {PURGE_CHUNK}"
                    ),
                    last_rowid,
                    &scope_params,
                    &pre_params,
                )?;
                if rowids.is_empty() {
                    break;
                }
                last_rowid = *rowids.last().unwrap();
                for rowid in rowids {
                    // One row in memory at a time (residual B3).
                    let Some((key, turn_no, messages_json, preview)): Option<(
                        String,
                        i64,
                        String,
                        Option<String>,
                    )> = tx
                        .query_row(
                            "SELECT session_key, turn_no, messages_json, preview
                             FROM turn_archive WHERE rowid = ?1",
                            params![rowid],
                            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
                        )
                        .optional()?
                    else {
                        continue;
                    };
                    let parsed: Option<Vec<crate::types::Message>> =
                        serde_json::from_str(&messages_json).ok();
                    match parsed {
                        Some(mut msgs) => {
                            let mut changed = false;
                            for m in msgs.iter_mut() {
                                changed |= purger.message(m);
                            }
                            if changed {
                                let next_json =
                                    serde_json::to_string(&msgs).unwrap_or(messages_json.clone());
                                // Preview is the first message clipped: recompute
                                // it, or a truncated secret survives there.
                                let next_preview = msgs
                                    .first()
                                    .map(|m| m.text().chars().take(160).collect::<String>())
                                    .unwrap_or_default();
                                tx.execute(
                                    "UPDATE turn_archive SET messages_json=?1, preview=?2
                                     WHERE rowid=?3 AND messages_json IS ?4",
                                    params![next_json, next_preview, rowid, messages_json],
                                )?;
                                crate::turn_memory::fts::index_turn(
                                    tx,
                                    &key,
                                    turn_no.max(0) as u32,
                                    &msgs,
                                )?;
                                changed_copies += 1;
                                if !sessions.contains(&key) {
                                    sessions.push(key);
                                }
                            } else if let Some(p) =
                                preview.as_deref().and_then(|p| purger.text(p))
                            {
                                tx.execute(
                                    "UPDATE turn_archive SET preview=?1 WHERE rowid=?2 AND preview IS ?3",
                                    params![p, rowid, preview],
                                )?;
                                changed_copies += 1;
                            }
                        }
                        None => {
                            if let Some(next) = purger.any(&messages_json) {
                                tx.execute(
                                    "UPDATE turn_archive SET messages_json=?1, preview=''
                                     WHERE rowid=?2 AND messages_json IS ?3",
                                    params![next, rowid, messages_json],
                                )?;
                                if crate::turn_memory::fts::available(tx) {
                                    tx.execute(
                                        "DELETE FROM turn_fts WHERE rowid=?1",
                                        params![rowid],
                                    )?;
                                }
                                changed_copies += 1;
                                if !sessions.contains(&key) {
                                    sessions.push(key);
                                }
                            }
                        }
                    }
                }
            }
            // FTS rows whose archive row is already gone.
            if crate::turn_memory::fts::available(tx) {
                let (scope_sql, scope_params) = session_clause("session_key", &only);
                let (pre_sql, pre_params) = prefilter_clause(&["body"], &patterns);
                let mut last_rowid = i64::MIN;
                loop {
                    let rowids = purge_rowid_chunk(
                        tx,
                        &format!(
                            "SELECT rowid FROM turn_fts
                             WHERE rowid > ?{scope_sql}{pre_sql}
                             ORDER BY rowid LIMIT {PURGE_CHUNK}"
                        ),
                        last_rowid,
                        &scope_params,
                        &pre_params,
                    )?;
                    if rowids.is_empty() {
                        break;
                    }
                    last_rowid = *rowids.last().unwrap();
                    for rowid in rowids {
                        // One row in memory at a time (residual B3). The
                        // row may already have been re-indexed by the
                        // archive pass above; fetch it as it stands now.
                        let Some((key, body)) = tx
                            .query_row(
                                "SELECT session_key, body FROM turn_fts WHERE rowid = ?1",
                                params![rowid],
                                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
                            )
                            .optional()?
                        else {
                            continue;
                        };
                        if let Some(next) = purger.text(&body) {
                            tx.execute("DELETE FROM turn_fts WHERE rowid=?1", params![rowid])?;
                            tx.execute(
                                "INSERT INTO turn_fts (rowid, session_key, turn_no, body)
                                 SELECT ?1, session_key, turn_no, ?2 FROM turn_archive WHERE rowid=?1",
                                params![rowid, next],
                            )?;
                            // No archive row: keep the purged body searchable
                            // under its own session/turn instead of dropping it.
                            let kept: i64 = tx.query_row(
                                "SELECT COUNT(*) FROM turn_fts WHERE rowid=?1",
                                params![rowid],
                                |r| r.get(0),
                            )?;
                            if kept == 0 {
                                tx.execute(
                                    "INSERT INTO turn_fts (rowid, session_key, turn_no, body)
                                     VALUES (?1, ?2, 0, ?3)",
                                    params![rowid, key, next],
                                )?;
                            }
                            changed_copies += 1;
                        }
                    }
                }
            }
        }
        // ── every other copy table, generically ─────────────────────────
        for (table, session_col) in COPY_TABLES {
            if !table_exists(tx, table) {
                continue;
            }
            if session_col.is_none() && only.is_some() {
                continue;
            }
            let cols: Vec<(String, String, i64)> = {
                let mut stmt = tx.prepare(&format!("PRAGMA table_info({table})"))?;
                let cols = stmt
                    .query_map([], |r| {
                        Ok((
                            r.get::<_, String>(1)?,
                            r.get::<_, String>(2)?,
                            r.get::<_, i64>(5)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                cols
            };
            let text_cols: Vec<String> = cols
                .iter()
                .filter(|(name, ty, pk)| {
                    *pk == 0
                        && Some(name.as_str()) != *session_col
                        && (ty.is_empty()
                            || ty.to_uppercase().contains("CHAR")
                            || ty.to_uppercase().contains("TEXT")
                            || ty.to_uppercase().contains("CLOB"))
                })
                .map(|(name, _, _)| name.clone())
                .collect();
            if text_cols.is_empty() {
                continue;
            }
            // messages.content_kind decides text vs blocks rewriting; it is
            // read alongside but never itself a purge target.
            let kind_idx = if *table == "messages" {
                text_cols.iter().position(|c| c == "content_kind")
            } else {
                None
            };
            let (scope_sql, scope_params) = match session_col {
                Some(col) => session_clause(col, &only),
                None => (String::new(), Vec::new()),
            };
            let col_refs: Vec<&str> = text_cols.iter().map(String::as_str).collect();
            let (pre_sql, pre_params) = prefilter_clause(&col_refs, &patterns);
            let session_expr = session_col.unwrap_or("''");
            // Rowids only per chunk; each row is then fetched on its own
            // (residual B3: a chunk of whole rows could hold GBs of image).
            let chunk_sql = format!(
                "SELECT rowid FROM {table}
                 WHERE rowid > ?{scope_sql}{pre_sql} ORDER BY rowid LIMIT {PURGE_CHUNK}"
            );
            let row_sql = format!(
                "SELECT {session_expr}, {} FROM {table} WHERE rowid = ?1",
                text_cols.join(", ")
            );
            let mut last_rowid = i64::MIN;
            loop {
                let rowids = purge_rowid_chunk(
                    tx,
                    &chunk_sql,
                    last_rowid,
                    &scope_params,
                    &pre_params,
                )?;
                if rowids.is_empty() {
                    break;
                }
                last_rowid = *rowids.last().unwrap();
                for rowid in rowids {
                    let n = text_cols.len();
                    let Some((key, cells)) = tx
                        .query_row(&row_sql, params![rowid], |r| {
                            let mut cells = Vec::with_capacity(n);
                            for i in 0..n {
                                cells.push(r.get::<_, Option<String>>(1 + i)?);
                            }
                            Ok((r.get::<_, String>(0)?, cells))
                        })
                        .optional()?
                    else {
                        continue;
                    };
                    let mut row_changed = false;
                    for (i, col) in text_cols.iter().enumerate() {
                        let Some(cell) = &cells[i] else { continue };
                        let next = if *table == "messages" && col == "content" {
                            let kind = kind_idx
                                .and_then(|k| cells[k].as_deref())
                                .unwrap_or("");
                            if kind == "text" {
                                purger.text(cell)
                            } else {
                                purger.any(cell)
                            }
                        } else {
                            purger.any(cell)
                        };
                        if let Some(next) = next {
                            let n = tx.execute(
                                &format!(
                                    "UPDATE {table} SET {col}=?1 WHERE rowid=?2 AND {col} IS ?3"
                                ),
                                params![next, rowid, cell],
                            )?;
                            if n > 0 {
                                row_changed = true;
                                if *table == "tool_results" && col == "content" {
                                    let _ = tx.execute(
                                        "UPDATE tool_results SET bytes=?1 WHERE rowid=?2",
                                        params![next.len() as i64, rowid],
                                    );
                                }
                            }
                        }
                    }
                    if row_changed {
                        changed_copies += 1;
                        if *table == "messages" {
                            changed_messages += 1;
                        }
                        if session_col.is_some() && !sessions.contains(&key) {
                            sessions.push(key);
                        }
                    }
                }
            }
        }
        Ok::<(), NativeAgentError>(())
    })?;
    Ok(serde_json::json!({
        "sessions": sessions,
        "messages": changed_messages,
        "copies": changed_copies,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_the_webview_hyphen_form_too() {
        let re = text_pattern("a.md").unwrap();
        assert!(re.is_match("<attached-file name=\"a.md\">\nx\n</attached-file>"));
        assert!(re.is_match("<attached_file name=\"a.md\">x</attached_file>"));
        assert!(!re.is_match("<attached-file name=\"b.md\">\nx\n</attached-file>"));
    }

    #[test]
    fn replaces_text_attachments_in_plain_and_block_rows() {
        let re = text_pattern("notes.md").unwrap();
        let marker = removed_marker("notes.md");
        let plain = "see this\n<attached_file name=\"notes.md\">\nsecret\n</attached_file>\nthanks";
        let out = rewrite(plain, Some("text"), Some(&re), &marker, None, "notes.md").unwrap();
        assert!(!out.contains("secret"));
        assert!(
            out.contains("removed=\"true\"")
                && out.starts_with("see this")
                && out.ends_with("thanks")
        );
        let other = "<attached_file name=\"other.md\">\nkeep\n</attached_file>";
        assert!(rewrite(other, Some("text"), Some(&re), &marker, None, "notes.md").is_none());
        let blocks = serde_json::to_string(&vec![
            ContentBlock::Text {
                text: "<attached_file name=\"notes.md\">\nsecret\n</attached_file>".into(),
            },
            ContentBlock::Image {
                media_type: "image/png".into(),
                data: "AAAA".into(),
            },
        ])
        .unwrap();
        let sha = sha256_hex("AAAA");
        let out = rewrite(
            &blocks,
            Some("blocks"),
            Some(&re),
            &marker,
            Some(&sha),
            "notes.md",
        )
        .unwrap();
        assert!(!out.contains("secret") && !out.contains("AAAA"));
    }

    #[test]
    fn purge_updates_the_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE messages (session_key TEXT, sequence INTEGER, role TEXT, content TEXT, content_kind TEXT);").unwrap();
        conn.execute(
            "INSERT INTO messages VALUES ('s1', 0, 'user', ?, 'text')",
            params!["<attached_file name=\"a.txt\">\nhello\n</attached_file>"],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO messages VALUES ('s2', 0, 'user', 'nothing here', 'text')",
            [],
        )
        .unwrap();
        let out = purge(
            &conn,
            &PurgeSpec {
                name: Some("a.txt".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["messages"], 1);
        assert_eq!(out["sessions"][0], "s1");
        let c: String = conn
            .query_row(
                "SELECT content FROM messages WHERE session_key='s1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert!(!c.contains("hello"));
        assert!(purge(&conn, &PurgeSpec::default()).is_err());
    }

    /// R-29: purge reaches every stored copy — all message roles, the turn
    /// archive and its FTS index, memory + versions, ctx notes, tool results
    /// and the steer inbox — so search/recall cannot bring the file back.
    #[test]
    fn purge_removes_every_stored_copy() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::ensure_schema(&conn).unwrap();
        crate::turn_memory::ensure_tables(&conn).unwrap();
        crate::context_tree::store::ensure_tables(&conn).unwrap();
        crate::steer::ensure_schema(&conn).unwrap();
        let secret = "ZEBRASECRET";
        let attached = format!("<attached_file name=\"a.txt\">\n{secret}\n</attached_file>");
        let image_data = "aGVsbG8td29ybGQ=";
        let sha = sha256_hex(image_data);
        conn.execute("INSERT INTO sessions (session_key, created_at, updated_at) VALUES ('s1',0,0)", []).unwrap();
        // messages: user text, assistant quote, context copy, image block.
        conn.execute("INSERT INTO messages (session_key, sequence, role, content, content_kind) VALUES ('s1',0,'user',?1,'text')", params![attached]).unwrap();
        conn.execute("INSERT INTO messages (session_key, sequence, role, content, content_kind) VALUES ('s1',1,'assistant',?1,'text')", params![attached]).unwrap();
        conn.execute("INSERT INTO messages (session_key, sequence, role, content, content_kind) VALUES ('s1',2,'context',?1,'text')", params![attached]).unwrap();
        let blocks = serde_json::to_string(&vec![
            ContentBlock::Text { text: attached.clone() },
            ContentBlock::Image { media_type: "image/png".into(), data: image_data.into() },
        ]).unwrap();
        conn.execute("INSERT INTO messages (session_key, sequence, role, content, content_kind) VALUES ('s1',3,'user',?1,'blocks')", params![blocks]).unwrap();
        conn.execute("INSERT INTO messages (session_key, sequence, role, content, content_kind) VALUES ('s1',4,'user','<attached_file name=\"keep.txt\">\nKEEPME\n</attached_file>','text')", []).unwrap();
        // Archive + FTS.
        let archived = serde_json::to_string(&vec![
            crate::types::Message::user(&attached),
            crate::types::Message { role: crate::types::Role::User, content: crate::types::MessageContent::Blocks(vec![
                ContentBlock::Image { media_type: "image/png".into(), data: image_data.into() },
            ])},
        ]).unwrap();
        conn.execute("INSERT INTO turn_archive (session_key, turn_no, messages_json, preview) VALUES ('s1',1,?1,?2)",
            params![archived, format!("<attached_file name=\"a.txt\"> {secret}")]).unwrap();
        let rowid: i64 = conn.query_row("SELECT rowid FROM turn_archive WHERE session_key='s1'", [], |r| r.get(0)).unwrap();
        conn.execute("INSERT INTO turn_fts (rowid, session_key, turn_no, body) VALUES (?1,'s1',1,?2)",
            params![rowid, format!("{attached} {image_data}")]).unwrap();
        // Memory, versions, quarantine, ctx note, tool result, steer inbox.
        let mem_json = serde_json::json!({"notes": [attached]}).to_string();
        conn.execute("INSERT INTO turn_memory (session_key, memory_json) VALUES ('s1',?1)", params![mem_json]).unwrap();
        conn.execute("INSERT INTO turn_memory_versions (session_key, version, kind, through_turn, memory_json, detail_json) VALUES ('s1',1,'summary',1,?1,?1)", params![mem_json]).unwrap();
        conn.execute("INSERT INTO turn_memory_quarantine (session_key, version, memory_json) VALUES ('s1',1,?1)", params![mem_json]).unwrap();
        conn.execute("INSERT INTO ctx_notes (session_key, id, title, text, created_at, updated_at) VALUES ('s1','n1','t',?1,0,0)", params![attached]).unwrap();
        conn.execute("INSERT INTO tool_results (session_key, result_no, tool_use_id, tool_name, content, bytes) VALUES ('s1',1,'tu1','read_file',?1,10)", params![attached]).unwrap();
        conn.execute("INSERT INTO steer_inbox (id, session_key, text, attachments_json, at, status, patch_json, updated_at) VALUES ('st1','s1',?1,?2,0,'applied',?1,0)",
            params![attached, serde_json::json!([{"mimeType":"image/png","data":image_data}]).to_string()]).unwrap();

        let out = purge(&conn, &PurgeSpec {
            name: Some("a.txt".into()),
            image_sha256: Some(sha),
            session_keys: None,
        }).unwrap();
        assert!(out["messages"].as_u64().unwrap() >= 4, "{out}");

        // No copy anywhere still holds the secret or the image data.
        let tables: Vec<String> = conn.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'turn_fts_%'",
        ).unwrap().query_map([], |r| r.get::<_, String>(0)).unwrap().collect::<Result<_, _>>().unwrap();
        for t in &tables {
            let cols: Vec<String> = conn.prepare(&format!("PRAGMA table_info({t})")).unwrap()
                .query_map([], |r| r.get::<_, String>(1)).unwrap().collect::<Result<_, _>>().unwrap();
            for c in cols {
                let n: i64 = conn.query_row(
                    &format!("SELECT COUNT(*) FROM {t} WHERE CAST({c} AS TEXT) LIKE ?1 OR CAST({c} AS TEXT) LIKE ?2"),
                    params![format!("%{secret}%"), format!("%{image_data}%")], |r| r.get(0),
                ).unwrap_or(0);
                assert_eq!(n, 0, "{t}.{c} still holds the purged file");
            }
        }
        let hits: i64 = conn.query_row(
            "SELECT COUNT(*) FROM turn_fts WHERE turn_fts MATCH ?1", params![secret], |r| r.get(0),
        ).unwrap();
        assert_eq!(hits, 0, "FTS search still finds the purged file");
        let keep: i64 = conn.query_row(
            "SELECT COUNT(*) FROM messages WHERE content LIKE '%KEEPME%'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(keep, 1, "another file was purged by mistake");
    }

    /// B1: a pretty-printed JSON object/array file (comms/settings/titles/
    /// allows are written pretty) must be parsed whole — line-by-line the
    /// escaped wrapper never matches and the copy survives. JSONL logs must
    /// still be rewritten line by line.
    #[test]
    fn rewrite_any_text_purges_pretty_json_and_jsonl() {
        let spec = PurgeSpec {
            name: Some("a.txt".into()),
            ..Default::default()
        };
        let attached = "<attached_file name=\"a.txt\">\nPRETTYSECRET\n</attached_file>";
        for value in [
            serde_json::json!({"chat": {"note": attached}, "n": 1}),
            serde_json::json!([{"note": attached}]),
        ] {
            let pretty = serde_json::to_string_pretty(&value).unwrap();
            let out = rewrite_any_text(&pretty, &spec)
                .unwrap()
                .expect("pretty JSON copy must be purged");
            assert!(!out.contains("PRETTYSECRET"), "{out}");
            let back: serde_json::Value = serde_json::from_str(&out).unwrap();
            assert!(back.to_string().contains("removed"), "{back}");
        }
        let jsonl = format!(
            "{}\n{}\n",
            serde_json::json!({"note": attached}),
            serde_json::json!({"note": "keep"})
        );
        let out = rewrite_any_text(&jsonl, &spec).unwrap().unwrap();
        assert!(!out.contains("PRETTYSECRET"), "{out}");
        assert!(out.contains("keep"), "{out}");
        for line in out.lines() {
            serde_json::from_str::<serde_json::Value>(line).unwrap();
        }
    }

    /// B3 guard: the SQL prefilter must treat `%`/`_`/`\` in a file name
    /// literally, purge across chunk boundaries, and an image-only purge
    /// (no name needle) must still find every copy.
    #[test]
    fn purge_prefilter_is_literal_and_chunks_cover_every_row() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (session_key TEXT, sequence INTEGER, role TEXT, content TEXT, content_kind TEXT);",
        )
        .unwrap();
        for i in 0..600 {
            conn.execute(
                "INSERT INTO messages VALUES ('s1', ?1, 'user', '<attached_file name=\"a%b_c.txt\">\nWILDSECRET\n</attached_file>', 'text')",
                params![i],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO messages VALUES ('s1', 999, 'user', '<attached_file name=\"aXbYc.txt\">\nKEEPWILD\n</attached_file>', 'text')",
            [],
        )
        .unwrap();
        let out = purge(
            &conn,
            &PurgeSpec {
                name: Some("a%b_c.txt".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(out["messages"], 600, "{out}");
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE content LIKE '%WILDSECRET%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0);
        let keep: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE content LIKE '%KEEPWILD%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(keep, 1, "LIKE wildcards purged another file");

        // Image-only: no name to prefilter on.
        let data = "QUJDREVGR0hJSktMTU5PUA==";
        conn.execute(
            "INSERT INTO messages VALUES ('s1', 1000, 'user', ?1, 'text')",
            params![format!("quoted {data} here")],
        )
        .unwrap();
        purge(
            &conn,
            &PurgeSpec {
                image_sha256: Some(sha256_hex(data)),
                ..Default::default()
            },
        )
        .unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE content LIKE ?1",
                params![format!("%{data}%")],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "image-only purge missed a copy");
    }

    /// Residual B3: a chunk must not collect whole rows up front (256 rows
    /// x up to 8MB of image each is a GB-scale allocation). Rows are
    /// fetched one at a time after the rowid chunk, so a change made while
    /// an earlier row is processed is seen when the later row is fetched.
    /// A trigger stands in for that interleaving: before the fix the later
    /// row was already in memory stale, its guarded update failed, and
    /// the secret survived.
    #[test]
    fn purge_fetches_rows_one_at_a_time_not_a_whole_chunk() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE messages (session_key TEXT, sequence INTEGER, role TEXT, content TEXT, content_kind TEXT);
             CREATE TRIGGER touch_next AFTER UPDATE ON messages WHEN NEW.sequence = 0
             BEGIN
               UPDATE messages SET content = content || ' TRIGGERED' WHERE sequence = 1;
             END;",
        )
        .unwrap();
        for i in 0..2 {
            conn.execute(
                "INSERT INTO messages VALUES ('s1', ?1, 'user', '<attached_file name=\"a.txt\">\nCHUNKSECRET\n</attached_file>', 'text')",
                params![i],
            )
            .unwrap();
        }
        purge(
            &conn,
            &PurgeSpec {
                name: Some("a.txt".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM messages WHERE content LIKE '%CHUNKSECRET%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "later row was fetched stale in the chunk and kept the secret");
        let second: String = conn
            .query_row("SELECT content FROM messages WHERE sequence = 1", [], |r| r.get(0))
            .unwrap();
        assert!(second.contains("TRIGGERED"), "interleaved change was clobbered: {second}");
    }

    /// Residual B3, archive site: same one-row-at-a-time fetch for
    /// turn_archive (its messages_json can hold many images per row).
    #[test]
    fn purge_fetches_archive_rows_one_at_a_time() {
        let conn = Connection::open_in_memory().unwrap();
        crate::db::ensure_schema(&conn).unwrap();
        crate::turn_memory::ensure_tables(&conn).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER touch_next_archive AFTER UPDATE ON turn_archive WHEN NEW.turn_no = 1
             BEGIN
               UPDATE turn_archive SET messages_json = messages_json || ' ' WHERE turn_no = 2;
             END;",
        )
        .unwrap();
        let attached = "<attached_file name=\"a.txt\">\nARCHSECRET\n</attached_file>";
        for turn in 1..=2 {
            let msgs = serde_json::to_string(&vec![crate::types::Message::user(attached)]).unwrap();
            conn.execute(
                "INSERT INTO turn_archive (session_key, turn_no, messages_json, preview) VALUES ('s1', ?1, ?2, '')",
                params![turn, msgs],
            )
            .unwrap();
        }
        purge(
            &conn,
            &PurgeSpec {
                name: Some("a.txt".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let left: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM turn_archive WHERE messages_json LIKE '%ARCHSECRET%'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(left, 0, "later archive row was fetched stale in the chunk");
    }
}
