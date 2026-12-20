//! agent-bench — headless benchmark driver for the REAL engine.
//!
//! One process = one benchmark run: fresh temp workspace + SQLite DB,
//! scripted history seeded as a stored session, context policy mode set
//! explicitly (`auto` = Task Context Policy Engine Auto, `off` = always
//! T7 full context), one user request through `NativeAgentHandle::
//! send_message` (the same entry point the app uses), tool approvals
//! auto-granted inside the throwaway workspace, steering never fed.
//!
//! Input: one JSON spec on stdin (or `--spec <path>`):
//!   { "task_id", "history": [{"role","content"}], "request",
//!     "workspace_files": {"rel/path": "content"},
//!     "policy_mode": "auto"|"off", "model", "provider_id" (default
//!     "openrouter"), "base_url", "context_window", "max_turns", "timeout_s",
//!     "system_prompt" (optional), "mock": bool, "mock_answer" }
//!
//! Context window: spec `context_window` or env `BENCH_CONTEXT_WINDOW`
//! (default 131072). It is written as an explicit user-supplied
//! `providerModelContextWindows` entry so a generic OpenAI-compatible
//! endpoint (whose /models catalog reports no context length) passes the
//! engine's verified-limit check without weakening app behaviour: normal
//! app users never get this value unless they configure it themselves.
//!
//! Provider key: environment only (`BENCH_PROVIDER_API_KEY`), written to
//! the temp auth-profiles.json via the engine's own `set_auth_key`, never
//! printed. `mock: true` needs no key: a local OpenAI-compatible mock
//! provider answers (first a `read_file` tool call when the request asks
//! for it, then `mock_answer`), so the whole path can be dry-run offline.
//!
//! Output: one JSON object on stdout — answer text, every engine event
//! (type + payload), per-request ledger rows from `ctx_request_log`
//! (policy, input/output/cache tokens, latency), policy metrics
//! (escalations/fallbacks/savedPct), tool calls seen, approvals granted,
//! final workspace files, wall-clock latency, and any error. This is the
//! evidence record the benchmark runner grades; nothing is summarised away.

use native_agent_ffi::types::{InitConfig, Message, MessageContent, Role, SendMessageParams};
use native_agent_ffi::{context_policy, context_tree, db, runtime_config, NativeAgentHandle,
                       NativeEventCallback};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Read;
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Capture(mpsc::Sender<(String, String)>);
impl NativeEventCallback for Capture {
    fn on_event(&self, event_type: String, payload_json: String) {
        let _ = self.0.send((event_type, payload_json));
    }
}

fn fail(msg: String) -> ! {
    println!("{}", json!({"ok": false, "error": msg}));
    std::process::exit(2);
}

/// Local OpenAI-compatible mock provider for offline dry runs. Answers
/// GET /models with a catalog row for the requested model and POST
/// chat/completions with a scripted tool call / final answer, reporting
/// usage incl. cache tokens so the ledger shape is exercised.
fn spawn_mock(model: String, mock_answer: String) -> String {
    use std::io::Write;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("mock bind");
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut raw: Vec<u8> = Vec::new();
            let mut chunk = [0u8; 8192];
            let request = loop {
                match stream.read(&mut chunk) {
                    Ok(0) | Err(_) => break None,
                    Ok(n) => {
                        raw.extend_from_slice(&chunk[..n]);
                        if let Some(end) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                            let headers = String::from_utf8_lossy(&raw[..end]).to_string();
                            let len = headers.lines().find_map(|l| {
                                l.to_ascii_lowercase().strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            }).unwrap_or(0);
                            if raw.len() >= end + 4 + len {
                                let line = headers.lines().next().unwrap_or_default().to_string();
                                let body = if len > 0 {
                                    serde_json::from_slice::<Value>(&raw[end + 4..end + 4 + len]).ok()
                                } else { None };
                                break Some((line, body, headers));
                            }
                        }
                    }
                }
            };
            let Some((line, body, headers)) = request else { continue };
            // Cloudflare-fronted gateways (Litol) 403 requests with no
            // User-Agent (error 1010). Mirror that so dry runs prove the
            // engine sends one on catalog and chat calls alike.
            if !headers.to_ascii_lowercase().contains("user-agent:") {
                let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                continue;
            }
            let mut parts = line.split_whitespace();
            let method = parts.next().unwrap_or_default().to_string();
            let path = parts.next().unwrap_or_default().to_string();
            let payload: String;
            if method == "GET" && path.trim_end_matches('/').ends_with("/models") {
                payload = json!({"data": [{
                    "id": model, "name": model, "context_length": 262144,
                    "top_provider": {"context_length": 262144, "max_completion_tokens": 8192},
                    "architecture": {"input_modalities": ["text"], "output_modalities": ["text"]},
                    "supported_parameters": ["tools"],
                    "pricing": {"prompt": "0", "completion": "0"}
                }]}).to_string();
            } else {
                let body = body.unwrap_or_else(|| json!({}));
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let text = body["messages"].to_string();
                let has_tool_result = msgs.iter().any(|m| m["role"] == "tool");
                let wants_read = text.contains("read_file") && !has_tool_result
                    && !text.contains("long-term memory of a chat")
                    && !text.contains("You are a recall sub-agent");
                let streaming = body["stream"] == Value::Bool(true);
                let usage = json!({"prompt_tokens": 1200, "completion_tokens": 40,
                    "total_tokens": 1240,
                    "prompt_tokens_details": {"cached_tokens": 300}});
                if streaming {
                    let delta = if wants_read {
                        json!({"tool_calls": [{"index": 0, "id": "call_mock_1", "type": "function",
                            "function": {"name": "read_file",
                                         "arguments": "{\"path\":\"report.txt\"}"}}]})
                    } else {
                        json!({"content": mock_answer})
                    };
                    let finish = if wants_read { "tool_calls" } else { "stop" };
                    payload = format!(
                        "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
                        json!({"id": "mock", "object": "chat.completion.chunk", "model": model,
                            "choices": [{"index": 0, "delta": delta, "finish_reason": null}]}),
                        json!({"id": "mock", "object": "chat.completion.chunk", "model": model,
                            "choices": [{"index": 0, "delta": {}, "finish_reason": finish}],
                            "usage": usage}));
                    let wire = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\
                        Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                        payload.len(), payload);
                    let _ = stream.write_all(wire.as_bytes());
                    continue;
                }
                let message = if wants_read {
                    json!({"role": "assistant", "content": null,
                        "tool_calls": [{"id": "call_mock_1", "type": "function",
                            "function": {"name": "read_file",
                                         "arguments": "{\"path\":\"report.txt\"}"}}]})
                } else {
                    json!({"role": "assistant", "content": mock_answer})
                };
                payload = json!({"id": "mock", "object": "chat.completion", "model": model,
                    "choices": [{"index": 0, "message": message,
                                 "finish_reason": if wants_read { "tool_calls" } else { "stop" }}],
                    "usage": usage}).to_string();
            }
            let wire = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\
                Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                payload.len(), payload);
            let _ = stream.write_all(wire.as_bytes());
        }
    });
    format!("http://{addr}/v1")
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let spec_text = if let Some(i) = args.iter().position(|a| a == "--spec") {
        std::fs::read_to_string(args.get(i + 1).unwrap_or_else(|| fail("--spec needs a path".into())))
            .unwrap_or_else(|e| fail(format!("read spec: {e}")))
    } else {
        let mut s = String::new();
        std::io::stdin().read_to_string(&mut s).unwrap_or_else(|e| fail(format!("stdin: {e}")));
        s
    };
    let spec: Value = serde_json::from_str(&spec_text)
        .unwrap_or_else(|e| fail(format!("spec is not JSON: {e}")));
    let get = |k: &str| spec.get(k).cloned().unwrap_or(Value::Null);
    let task_id = get("task_id").as_str().unwrap_or("task").to_string();
    let policy_mode = get("policy_mode").as_str().unwrap_or("auto").to_string();
    if !matches!(policy_mode.as_str(), "auto" | "off" | "manual") {
        fail(format!("policy_mode must be auto|off|manual, got {policy_mode}"));
    }
    let model = get("model").as_str().unwrap_or("mock/model").to_string();
    let provider_id = get("provider_id").as_str().unwrap_or("openrouter").to_string();
    let mock = get("mock").as_bool().unwrap_or(false);
    let timeout_s = get("timeout_s").as_u64().unwrap_or(300);
    let context_window = get("context_window").as_u64()
        .or_else(|| std::env::var("BENCH_CONTEXT_WINDOW").ok()
            .and_then(|v| v.trim().parse::<u64>().ok()))
        .unwrap_or(131_072);
    if !(4_096..=10_000_000).contains(&context_window) {
        fail(format!("context_window must be 4096..=10000000, got {context_window}"));
    }
    let max_turns = get("max_turns").as_u64().unwrap_or(12) as u32;

    let base_url = if mock {
        spawn_mock(model.clone(),
                   get("mock_answer").as_str().unwrap_or("MOCK ANSWER").to_string())
    } else {
        get("base_url").as_str().map(str::to_string)
            .or_else(|| std::env::var("BENCH_BASE_URL").ok())
            .unwrap_or_else(|| fail("base_url missing (spec or BENCH_BASE_URL)".into()))
    };
    let api_key = if mock {
        "mock-key".to_string()
    } else {
        std::env::var("BENCH_PROVIDER_API_KEY")
            .unwrap_or_else(|_| fail("BENCH_PROVIDER_API_KEY env var not set".into()))
    };

    // Fresh throwaway sandbox per run.
    let root = std::env::temp_dir().join(format!("agent-bench-{}-{}",
        task_id.replace(|c: char| !c.is_ascii_alphanumeric() && c != '-', "_"),
        uuid::Uuid::new_v4()));
    let workspace = root.join("workspace");
    std::fs::create_dir_all(&workspace).unwrap_or_else(|e| fail(format!("workspace: {e}")));
    if let Some(files) = get("workspace_files").as_object() {
        for (rel, content) in files {
            // Spec paths are benchmark-authored; still refuse escapes.
            if rel.contains("..") || rel.starts_with('/') {
                fail(format!("unsafe workspace_files path {rel}"));
            }
            let path = workspace.join(rel);
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            std::fs::write(&path, content.as_str().unwrap_or_default())
                .unwrap_or_else(|e| fail(format!("write {rel}: {e}")));
        }
    }
    let config = InitConfig {
        db_path: root.join("agent.db").display().to_string(),
        workspace_path: workspace.display().to_string(),
        auth_profiles_path: root.join("auth-profiles.json").display().to_string(),
    };
    let session_key = format!("bench-{task_id}");

    // Seed history + policy mode before launch, exactly as a stored chat.
    {
        let conn = db::open_db(&config.db_path).unwrap_or_else(|e| fail(format!("db: {e}")));
        db::ensure_schema(&conn).unwrap_or_else(|e| fail(format!("schema: {e}")));
        context_tree::store::ensure_tables(&conn)
            .unwrap_or_else(|e| fail(format!("ctx tables: {e}")));
        context_tree::settings::Settings::save(&conn, &json!({"policy_mode": policy_mode}))
            .unwrap_or_else(|e| fail(format!("settings: {e}")));
        context_policy::store::ensure_tables(&conn)
            .unwrap_or_else(|e| fail(format!("policy tables: {e}")));
        let history: Vec<Message> = get("history").as_array().cloned().unwrap_or_default()
            .iter().map(|m| Message {
                role: if m["role"] == "assistant" { Role::Assistant } else { Role::User },
                content: MessageContent::Text(m["content"].as_str().unwrap_or_default().into()),
            }).collect();
        if !history.is_empty() {
            db::save_session(&conn, &session_key, "main",
                &serde_json::to_string(&history).unwrap(),
                Some(&model), Some(&provider_id),
                chrono::Utc::now().timestamp_millis(), None)
                .unwrap_or_else(|e| fail(format!("seed session: {e}")));
        }
    }

    let handle = NativeAgentHandle::new(config.clone())
        .unwrap_or_else(|e| fail(format!("handle: {e}")));
    // Runtime config: point the provider at the benchmark gateway, confirm
    // tool capability for the (possibly uncatalogued) model, temperature 0.
    // Retry budget is bench-only (app defaults unchanged): enough for
    // free-tier minute rate limits, but a hard network failure must not
    // burn ~6 minutes per row (5 retries x 15s..120s backoff did).
    // Override with BENCH_MAX_RETRIES / BENCH_BASE_RETRY_DELAY_MS /
    // BENCH_MAX_RETRY_DELAY_MS.
    let env_u64 = |name: &str, default: u64| {
        std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
    };
    let runtime_path = runtime_config::runtime_config_path(&config.workspace_path);
    std::fs::write(&runtime_path, json!({
        "temperature": 0.0,
        "maxTokens": 4096,
        "maxRetries": env_u64("BENCH_MAX_RETRIES", 3),
        "baseRetryDelayMs": env_u64("BENCH_BASE_RETRY_DELAY_MS", 10000),
        "maxRetryDelayMs": env_u64("BENCH_MAX_RETRY_DELAY_MS", 60000),
        "contextTokenBudget": context_window,
        "providerBaseUrls": { provider_id.clone(): base_url },
        "providerToolCapabilities": { provider_id.clone(): { model.clone(): true } },
        "providerModelContextWindows": { provider_id.clone(): { model.clone(): context_window } },
    }).to_string()).unwrap_or_else(|e| fail(format!("runtime config: {e}")));
    handle.set_auth_key(api_key, provider_id.clone(), "api_key".into())
        .unwrap_or_else(|e| fail(format!("auth: {e}")));

    let (tx, rx) = mpsc::channel::<(String, String)>();
    handle.set_event_callback(Box::new(Capture(tx)))
        .unwrap_or_else(|e| fail(format!("callback: {e}")));

    let started = Instant::now();
    let send = handle.send_message(SendMessageParams {
        prompt: get("request").as_str().unwrap_or_default().to_string(),
        session_key: session_key.clone(),
        model: Some(model.clone()),
        provider: Some(provider_id.clone()),
        system_prompt: get("system_prompt").as_str().unwrap_or_default().to_string(),
        max_turns: Some(max_turns),
        allowed_tools_json: None,
        prior_messages_json: None,
        attachments_json: None,
    });

    let mut events: Vec<Value> = Vec::new();
    let mut approvals = 0u32;
    let mut error: Option<String> = None;
    let mut completed_payload: Option<Value> = None;
    let mut deltas = String::new();
    if let Err(e) = send {
        error = Some(format!("send_message: {e}"));
    } else {
        let deadline = Instant::now() + Duration::from_secs(timeout_s);
        loop {
            let Some(remain) = deadline.checked_duration_since(Instant::now()) else {
                error = Some(format!("timeout after {timeout_s}s"));
                let _ = handle.abort();
                break;
            };
            match rx.recv_timeout(remain.min(Duration::from_secs(5))) {
                Ok((event, payload)) => {
                    let parsed: Value = serde_json::from_str(&payload)
                        .unwrap_or_else(|_| json!(payload));
                    if event == "approval_request" {
                        approvals += 1;
                        if let Some(id) = parsed["toolCallId"].as_str() {
                            // Throwaway workspace: auto-approve, recorded.
                            let _ = handle.respond_to_approval(id.to_string(), true, None);
                        }
                    }
                    if event == "text_delta" {
                        if let Some(t) = parsed["text"].as_str().or(parsed.as_str()) {
                            deltas.push_str(t);
                        }
                    }
                    let done = event == "agent.completed";
                    let failed = event == "agent.error";
                    if done { completed_payload = Some(parsed.clone()); }
                    if failed {
                        error = Some(parsed["error"].as_str()
                            .unwrap_or("agent.error").to_string());
                    }
                    events.push(json!({"event": event, "payload": parsed}));
                    if done || failed { break; }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    error = Some("event channel closed".into());
                    break;
                }
            }
        }
    }
    let latency_ms = started.elapsed().as_millis() as u64;

    // Answer: last assistant text in the completed transcript, else deltas.
    let mut answer = deltas;
    if let Some(done) = &completed_payload {
        if let Some(msgs) = done["messagesJson"].as_str()
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .and_then(|v| v.as_array().cloned())
        {
            for m in msgs.iter().rev() {
                let is_assistant = m["role"] == "assistant"
                    || m["role"].as_str().map(|r| r.eq_ignore_ascii_case("assistant"))
                        .unwrap_or(false);
                if !is_assistant { continue; }
                let text = match &m["content"] {
                    Value::String(s) => s.clone(),
                    Value::Object(o) => o["Text"].as_str().unwrap_or_default().to_string(),
                    Value::Array(blocks) => blocks.iter()
                        .filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join(""),
                    _ => String::new(),
                };
                if !text.trim().is_empty() { answer = text; break; }
            }
        }
    }

    // Evidence from the engine's own ledger + policy metrics.
    let mut requests: Vec<Value> = Vec::new();
    let mut metrics = json!(null);
    if let Ok(conn) = db::open_db(&config.db_path) {
        if let Ok(mut stmt) = conn.prepare(
            "SELECT seq, turn, step, kind, status, model, full_tokens, sent_tokens,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                    latency_ms, policy FROM ctx_request_log
             WHERE session_key = ?1 ORDER BY seq") {
            if let Ok(rows) = stmt.query_map([&session_key], |r| {
                Ok(json!({
                    "seq": r.get::<_, i64>(0)?, "turn": r.get::<_, i64>(1)?,
                    "step": r.get::<_, i64>(2)?, "kind": r.get::<_, String>(3)?,
                    "status": r.get::<_, String>(4)?, "model": r.get::<_, String>(5)?,
                    "full_tokens": r.get::<_, i64>(6)?, "sent_tokens": r.get::<_, i64>(7)?,
                    "input_tokens": r.get::<_, i64>(8)?, "output_tokens": r.get::<_, i64>(9)?,
                    "cache_read_tokens": r.get::<_, i64>(10)?,
                    "cache_write_tokens": r.get::<_, i64>(11)?,
                    "latency_ms": r.get::<_, i64>(12)?,
                    "policy": r.get::<_, Option<String>>(13)?,
                }))
            }) {
                requests = rows.filter_map(|r| r.ok()).collect();
            }
        }
        if let Ok(m) = context_policy::metrics::compute(&conn, &session_key, 50) {
            metrics = m.to_json();
        }
    }

    // Final workspace files (state evidence for write tasks).
    let mut final_files = BTreeMap::new();
    fn walk(dir: &std::path::Path, base: &std::path::Path, out: &mut BTreeMap<String, String>) {
        if let Ok(entries) = std::fs::read_dir(dir) {
            for e in entries.flatten() {
                let p = e.path();
                if p.is_dir() {
                    if e.file_name() != ".git" { walk(&p, base, out); }
                } else if let Ok(rel) = p.strip_prefix(base) {
                    if let Ok(text) = std::fs::read_to_string(&p) {
                        out.insert(rel.display().to_string(),
                                   text.chars().take(4000).collect());
                    }
                }
            }
        }
    }
    walk(&workspace, &workspace, &mut final_files);

    let tool_calls: Vec<Value> = events.iter()
        .filter(|e| matches!(e["event"].as_str(),
            Some("tool_use") | Some("tool_call") | Some("tool_result")))
        .cloned().collect();

    // Analysis/Activity tab evidence, computed exactly as www/agent.html
    // renders it: requests strip from ctx_request_log (turns, requests,
    // sent/full tokens, savedPct) + Overall tiles from policy.metrics
    // (requests, saved, tokens sent vs T7, avg latency, fallbacks,
    // byPolicy, bySource). Same tables the app reads, dumped verbatim.
    let sum = |key: &str| requests.iter()
        .map(|r| r[key].as_i64().unwrap_or(0)).sum::<i64>();
    let (sent_tokens, full_tokens) = (sum("sent_tokens"), sum("full_tokens"));
    let turns = requests.iter()
        .filter_map(|r| r["turn"].as_i64())
        .collect::<std::collections::BTreeSet<_>>().len();
    let analysis_tab = json!({
        "policy_mode": policy_mode,
        "requests_strip": {
            "turns": turns,
            "requests": requests.len(),
            "requestsPerTurn": if turns > 0 {
                json!((requests.len() as f64 / turns as f64 * 10.0).round() / 10.0)
            } else { json!(null) },
            "sentTokens": sent_tokens,
            "fullTokens": full_tokens,
            "savedTokens": (full_tokens - sent_tokens).max(0),
            "savedPct": if full_tokens > 0 {
                json!(((1.0 - sent_tokens as f64 / full_tokens as f64) * 1000.0).round() / 10.0)
            } else { json!(null) },
            "inputTokens": sum("input_tokens"),
            "outputTokens": sum("output_tokens"),
            "cacheReadTokens": sum("cache_read_tokens"),
            "cacheWriteTokens": sum("cache_write_tokens"),
        },
        "overall": metrics["total"].clone(),
        "byPolicy": metrics["byPolicy"].clone(),
        "bySource": metrics["bySource"].clone(),
    });

    println!("{}", json!({
        "ok": error.is_none(),
        "engine": true,
        "mock": mock,
        "task_id": task_id,
        "policy_mode": policy_mode,
        "model": model,
        "provider_id": provider_id,
        "context_window": context_window,
        "context_window_source": "explicit_user_config (bench BENCH_CONTEXT_WINDOW/spec, default 131072)",
        "answer_text": answer,
        "error": error,
        "latency_ms": latency_ms,
        "approvals_granted": approvals,
        "requests": requests,
        "policy_metrics": metrics,
        "analysis_tab": analysis_tab,
        "tool_events": tool_calls,
        "events": events,
        "usage": completed_payload.as_ref().map(|d| d["usage"].clone()),
        "final_files": final_files,
        "sandbox": root.display().to_string(),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn mock_provider_serves_models_and_chat_with_cache_usage() {
        let base = spawn_mock("mock/model".into(), "54".into());
        let host = base.trim_start_matches("http://").trim_end_matches("/v1");
        let get = |path: &str, body: Option<&str>| -> String {
            let mut stream = std::net::TcpStream::connect(host).unwrap();
            let (method, payload) = match body {
                Some(b) => ("POST", b.to_string()),
                None => ("GET", String::new()),
            };
            write!(stream, "{method} {path} HTTP/1.1\r\nHost: {host}\r\n\
                User-Agent: MyApp/1.0 (native-agent)\r\n\
                Content-Type: application/json\r\nContent-Length: {}\r\n\
                Connection: close\r\n\r\n{payload}", payload.len()).unwrap();
            let mut out = String::new();
            stream.read_to_string(&mut out).unwrap();
            out
        };
        // No User-Agent -> 403, like a Cloudflare-fronted gateway.
        let mut bare = std::net::TcpStream::connect(host).unwrap();
        write!(bare, "GET /v1/models HTTP/1.1\r\nHost: {host}\r\n\
            Connection: close\r\n\r\n").unwrap();
        let mut bare_out = String::new();
        bare.read_to_string(&mut bare_out).unwrap();
        assert!(bare_out.contains("403"), "{bare_out}");
        let models = get("/v1/models", None);
        assert!(models.contains("mock/model"), "{models}");
        let chat = get("/v1/chat/completions",
            Some(r#"{"messages":[{"role":"user","content":"hi"}]}"#));
        assert!(chat.contains("54"), "{chat}");
        assert!(chat.contains("cached_tokens"), "{chat}");
        let tool = get("/v1/chat/completions",
            Some(r#"{"messages":[{"role":"user","content":"use read_file"}]}"#));
        assert!(tool.contains("read_file"), "{tool}");
    }
}
