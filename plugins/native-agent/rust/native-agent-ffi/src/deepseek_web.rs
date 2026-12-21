//! DeepSeek Web executor (web-cookie provider `deepseek-web`).
//!
//! Protocol (OmniRoute deepseek-web flow, verified live 2026-12-21):
//! userToken -> GET /api/v0/users/current -> short token ->
//! POST /api/v0/chat_session/create -> POST /api/v0/chat/create_pow_challenge
//! -> solve DeepSeekHashV1 proof-of-work natively (Keccak-f[1600] rounds
//! 1..23, rate 136, domain 0x06) -> POST /api/v0/chat/completion with
//! `x-ds-pow-response`, parse SSE fragments.
//!
//! Honest limits: the web endpoint has no native tool calling, so tool
//! definitions are flattened into the prompt and tool calls are not parsed
//! back (emulated at best). Usage tokens are not reported by the web API,
//! so usage stays zero rather than invented. The userToken is short-lived.

use crate::llm_driver::{
    emit_buffered_response, map_transport_error, read_body_capped, CompletionRequest,
    CompletionResponse, LlmDriver, LlmError, StreamEvent,
};
use crate::types::{ContentBlock, MessageContent, Role, StopReason, TokenUsage};
use async_trait::async_trait;
use serde_json::{json, Value};

const API: &str = "https://chat.deepseek.com";
const RC: [u64; 24] = [
    0x1, 0x8082, 0x800000000000808a, 0x8000000080008000, 0x808b, 0x80000001,
    0x8000000080008081, 0x8000000000008009, 0x8a, 0x88, 0x80008009, 0x8000000a,
    0x8000808b, 0x800000000000008b, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x800a, 0x800000008000000a,
    0x8000000080008081, 0x8000000000008080, 0x80000001, 0x8000000080008008,
];
const ROT: [u32; 25] = [
    0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14,
];
const PI: [usize; 25] = [
    0, 10, 20, 5, 15, 16, 1, 11, 21, 6, 7, 17, 2, 12, 22, 23, 8, 18, 3, 13, 14, 24, 9, 19, 4,
];

/// DeepSeekHashV1 of `prefix + nonce` (first 32 bytes of the sponge).
pub fn deepseek_hash_v1(prefix: &str, nonce: u64) -> [u8; 32] {
    let mut buf = [0u8; 136];
    let text = format!("{prefix}{nonce}");
    let bytes = text.as_bytes();
    let n = bytes.len().min(135);
    buf[..n].copy_from_slice(&bytes[..n]);
    buf[n] ^= 0x06;
    buf[135] ^= 0x80;
    let mut s = [0u64; 25];
    for i in 0..17 {
        s[i] = u64::from_le_bytes(buf[i * 8..i * 8 + 8].try_into().unwrap());
    }
    for round in 1..24 {
        let mut c = [0u64; 5];
        for x in 0..5 {
            c[x] = s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20];
        }
        let mut d = [0u64; 5];
        for x in 0..5 {
            d[x] = c[(x + 4) % 5] ^ c[(x + 1) % 5].rotate_left(1);
        }
        for x in 0..5 {
            for y in 0..5 {
                s[x + 5 * y] ^= d[x];
            }
        }
        let mut b = [0u64; 25];
        for i in 0..25 {
            b[PI[i]] = s[i].rotate_left(ROT[i]);
        }
        for y in 0..5 {
            for x in 0..5 {
                let i = x + 5 * y;
                s[i] = b[i] ^ ((!b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y]);
            }
        }
        s[0] ^= RC[round];
    }
    let mut out = [0u8; 32];
    for i in 0..4 {
        out[i * 8..i * 8 + 8].copy_from_slice(&s[i].to_le_bytes());
    }
    out
}

fn hex_bytes(hex: &str) -> Option<Vec<u8>> {
    if hex.len() % 2 != 0 {
        return None;
    }
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).ok())
        .collect()
}

/// Solve a PoW challenge across all cores. Native speed: difficulty 144000
/// finishes in a fraction of a second, like the web WASM solver.
pub fn solve_pow(challenge: &str, salt: &str, expire_at: i64, difficulty: u64) -> Option<u64> {
    let target = hex_bytes(&challenge.to_ascii_lowercase())?;
    if target.len() != 32 {
        return None;
    }
    let prefix = format!("{salt}_{expire_at}_");
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(16) as u64;
    if cores <= 1 || difficulty < 4096 {
        return (0..difficulty).find(|&nonce| deepseek_hash_v1(&prefix, nonce).as_slice() == target);
    }
    let found = std::sync::atomic::AtomicI64::new(-1);
    std::thread::scope(|scope| {
        for id in 0..cores {
            let prefix = &prefix;
            let target = &target;
            let found = &found;
            scope.spawn(move || {
                let mut nonce = id;
                while nonce < difficulty {
                    if found.load(std::sync::atomic::Ordering::Relaxed) >= 0 {
                        return;
                    }
                    if deepseek_hash_v1(prefix, nonce).as_slice() == target.as_slice() {
                        let _ = found.compare_exchange(
                            -1,
                            nonce as i64,
                            std::sync::atomic::Ordering::Relaxed,
                            std::sync::atomic::Ordering::Relaxed,
                        );
                        return;
                    }
                    nonce += cores;
                }
            });
        }
    });
    let answer = found.load(std::sync::atomic::Ordering::Relaxed);
    if answer >= 0 {
        Some(answer as u64)
    } else {
        None
    }
}

fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Accept raw userToken or the full `{"value":...}` Local Storage JSON.
pub fn unwrap_token(raw: &str) -> String {
    let text = raw.trim().trim_matches('"').trim_matches('\'').trim();
    if text.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(text) {
            if let Some(value) = v.get("value").and_then(Value::as_str) {
                return value.trim().to_string();
            }
        }
        return String::new();
    }
    text.split_whitespace().next().unwrap_or("").to_string()
}

/// Model id -> web options (mirrors OmniRoute mapping).
pub fn web_options(model: &str) -> (&'static str, bool, bool) {
    let m = model.to_ascii_lowercase();
    let expert = m.contains("pro") || m.contains("expert");
    let think = m.contains("think") || m.contains("reason") || m.contains("r1");
    let search = m.contains("search");
    (if expert { "expert" } else { "default" }, think, search)
}

/// Flatten system + history + tools into one prompt (web endpoint has no
/// messages array and no native tools).
pub fn build_prompt(req: &CompletionRequest) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(system) = &req.system {
        if !system.trim().is_empty() {
            parts.push(system.clone());
        }
    }
    if !req.tools.is_empty() {
        let names: Vec<&str> = req.tools.iter().map(|t| t.name.as_str()).collect();
        parts.push(format!(
            "[Tools available in the app, not natively callable here: {}]",
            names.join(", ")
        ));
    }
    for msg in &req.messages {
        let text = match &msg.content {
            MessageContent::Text(t) => t.clone(),
            MessageContent::Blocks(blocks) => blocks
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(text.clone()),
                    ContentBlock::ToolResult { content, .. } => {
                        Some(format!("Tool result: {content}"))
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
        };
        if text.trim().is_empty() {
            continue;
        }
        let label = match msg.role {
            Role::Assistant => "Assistant",
            Role::System | Role::Context => "System",
            Role::User => "User",
        };
        parts.push(format!("{label}: {text}"));
    }
    parts.join("\n\n")
}

/// Incremental SSE fragment parser (same shapes as the web client).
#[derive(Default)]
pub struct SseParser {
    pub fragments: Vec<(String, String)>,
}

impl SseParser {
    fn last(&mut self) -> &mut (String, String) {
        if self.fragments.is_empty() {
            self.fragments.push(("RESPONSE".into(), String::new()));
        }
        self.fragments.last_mut().unwrap()
    }
    fn add(&mut self, kind: &str, content: &str, out: &mut Vec<(String, String)>) {
        if content.is_empty() {
            return;
        }
        self.fragments.push((kind.to_string(), content.to_string()));
        out.push((kind.to_string(), content.to_string()));
    }
    fn append(&mut self, idx: Option<usize>, content: &str, out: &mut Vec<(String, String)>) {
        if content.is_empty() {
            return;
        }
        let kind = match idx {
            None => {
                let frag = self.last();
                frag.1.push_str(content);
                frag.0.clone()
            }
            Some(i) => {
                while self.fragments.len() <= i {
                    self.fragments.push(("RESPONSE".into(), String::new()));
                }
                self.fragments[i].1.push_str(content);
                self.fragments[i].0.clone()
            }
        };
        out.push((kind, content.to_string()));
    }
    pub fn feed(&mut self, ev: &Value) -> Vec<(String, String)> {
        let mut out = Vec::new();
        let (v, p) = (ev.get("v"), ev.get("p").and_then(Value::as_str));
        if let Some(items) = v.and_then(Value::as_array) {
            if ev.get("o").and_then(Value::as_str) == Some("BATCH") || p.is_none() {
                for sub in items {
                    out.extend(self.feed(sub));
                }
                return out;
            }
        }
        if let Some(fragments) = v
            .and_then(|v| v.get("response"))
            .and_then(|r| r.get("fragments"))
            .and_then(Value::as_array)
        {
            for f in fragments {
                self.add(
                    f.get("type").and_then(Value::as_str).unwrap_or("RESPONSE"),
                    f.get("content").and_then(Value::as_str).unwrap_or(""),
                    &mut out,
                );
            }
        } else if p == Some("response/fragments") {
            if let Some(items) = v.and_then(Value::as_array) {
                for f in items {
                    self.add(
                        f.get("type").and_then(Value::as_str).unwrap_or("RESPONSE"),
                        f.get("content").and_then(Value::as_str).unwrap_or(""),
                        &mut out,
                    );
                }
            }
        } else if let (Some(path), Some(text)) = (p, v.and_then(Value::as_str)) {
            if path.starts_with("response/fragments/") && path.ends_with("/content") {
                let idx = path.split('/').nth(2).and_then(|s| s.parse::<usize>().ok());
                self.append(idx, text, &mut out);
            }
        } else if let Some(text) = v.and_then(Value::as_str) {
            if p.is_none() {
                self.append(None, text, &mut out);
            }
        }
        out
    }
    pub fn reply(&self) -> String {
        self.fragments
            .iter()
            .filter(|(kind, _)| kind != "THINK")
            .map(|(_, content)| content.as_str())
            .collect()
    }
    pub fn thinking(&self) -> String {
        self.fragments
            .iter()
            .filter(|(kind, _)| kind == "THINK")
            .map(|(_, content)| content.as_str())
            .collect()
    }
}

pub struct DeepSeekWebDriver {
    token: String,
    identity: crate::auth::AccountIdentity,
}

impl DeepSeekWebDriver {
    pub fn new(credential: String) -> Self {
        Self::with_identity(credential, crate::auth::AccountIdentity::default())
    }
    pub fn with_identity(credential: String, identity: crate::auth::AccountIdentity) -> Self {
        Self { token: unwrap_token(&credential), identity }
    }

    fn client() -> reqwest::Client {
        crate::runtime_config::provider_client_builder()
            .redirect(crate::runtime_config::credential_redirect_policy())
            .connect_timeout(std::time::Duration::from_secs(15))
            .read_timeout(std::time::Duration::from_secs(180))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    }

    async fn call(
        &self,
        client: &reqwest::Client,
        path: &str,
        token: &str,
        body: Option<Value>,
        pow: Option<String>,
    ) -> Result<reqwest::Response, LlmError> {
        let mut req = if body.is_some() {
            client.post(format!("{API}{path}"))
        } else {
            client.get(format!("{API}{path}"))
        };
        req = req
            .header("Authorization", format!("Bearer {token}"))
            .header("x-client-bundle-id", "com.deepseek.chat")
            .header("x-client-platform", "web")
            .header("x-client-version", "2.4.0")
            .header("x-client-locale", if self.identity.locale.is_empty() { "en_US" } else { &self.identity.locale })
            .header("x-client-timezone-offset", self.identity.timezone_offset.to_string());
        if !self.identity.user_agent.is_empty() {
            req = req.header("User-Agent", &self.identity.user_agent);
        }
        if !self.identity.device_id.is_empty() {
            req = req.header("x-device-id", &self.identity.device_id);
        }
        if let Some(pow) = pow {
            req = req.header("x-ds-pow-response", pow);
        }
        if let Some(body) = body {
            req = req.json(&body);
        }
        let resp = req.send().await.map_err(map_transport_error)?;
        let status = resp.status();
        if !status.is_success() {
            let text = read_body_capped(resp).await.unwrap_or_default();
            let excerpt: String = text.chars().take(300).collect();
            return Err(LlmError::Api {
                status: status.as_u16(),
                message: format!(
                    "DeepSeek Web {path} failed: {excerpt}. If the token is invalid or expired, log out and back in at chat.deepseek.com and paste a fresh userToken."
                ),
            });
        }
        Ok(resp)
    }

    async fn call_json(
        &self,
        client: &reqwest::Client,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> Result<Value, LlmError> {
        let resp = self.call(client, path, token, body, None).await?;
        let text = read_body_capped(resp).await?;
        let data: Value = serde_json::from_str(&text)
            .map_err(|e| LlmError::Parse(format!("DeepSeek Web {path}: {e}")))?;
        if let Some(code) = data.get("code").and_then(Value::as_i64) {
            if code != 0 {
                return Err(LlmError::Api {
                    status: 400,
                    message: format!(
                        "DeepSeek Web {path} code={code} msg={}. If the token is invalid or expired, paste a fresh userToken.",
                        data.get("msg").and_then(Value::as_str).unwrap_or("")
                    ),
                });
            }
        }
        Ok(data
            .get("data")
            .and_then(|d| d.get("biz_data"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    async fn run(
        &self,
        req: &CompletionRequest,
        on_event: Option<&(dyn Fn(StreamEvent) + Send + Sync)>,
    ) -> Result<CompletionResponse, LlmError> {
        if self.token.is_empty() {
            return Err(LlmError::MissingApiKey(
                "DeepSeek Web userToken is empty; connect it in Web Cookie providers.".into(),
            ));
        }
        let client = Self::client();
        let current = self.call_json(&client, "/api/v0/users/current", &self.token, None).await?;
        let short = current
            .get("token")
            .and_then(Value::as_str)
            .unwrap_or(&self.token)
            .to_string();
        let session = self
            .call_json(&client, "/api/v0/chat_session/create", &short, Some(json!({})))
            .await?;
        let session_id = session
            .get("chat_session")
            .and_then(|s| s.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| LlmError::Parse("DeepSeek Web: no chat_session id".into()))?
            .to_string();
        let challenge_data = self
            .call_json(
                &client,
                "/api/v0/chat/create_pow_challenge",
                &short,
                Some(json!({"target_path": "/api/v0/chat/completion"})),
            )
            .await?;
        let ch = challenge_data
            .get("challenge")
            .cloned()
            .ok_or_else(|| LlmError::Parse("DeepSeek Web: no PoW challenge".into()))?;
        let (challenge, salt, signature) = (
            ch.get("challenge").and_then(Value::as_str).unwrap_or("").to_string(),
            ch.get("salt").and_then(Value::as_str).unwrap_or("").to_string(),
            ch.get("signature").and_then(Value::as_str).unwrap_or("").to_string(),
        );
        let expire_at = ch.get("expire_at").and_then(Value::as_i64).unwrap_or(0);
        let difficulty = ch.get("difficulty").and_then(Value::as_u64).unwrap_or(144_000);
        let answer = tokio::task::spawn_blocking(move || {
            solve_pow(&challenge, &salt, expire_at, difficulty)
        })
        .await
        .map_err(|e| LlmError::Http(format!("PoW solver failed: {e}")))?
        .ok_or_else(|| LlmError::Http("DeepSeek Web PoW: no answer found, try again".into()))?;
        let pow_header = b64(
            json!({
                "algorithm": ch.get("algorithm").and_then(Value::as_str).unwrap_or("DeepSeekHashV1"),
                "challenge": ch.get("challenge"),
                "salt": ch.get("salt"),
                "answer": answer,
                "signature": signature,
                "target_path": "/api/v0/chat/completion",
            })
            .to_string()
            .as_bytes(),
        );
        let (model_type, think, search) = web_options(&req.model);
        let resp = self
            .call(
                &client,
                "/api/v0/chat/completion",
                &short,
                Some(json!({
                    "chat_session_id": session_id,
                    "parent_message_id": null,
                    "model_type": model_type,
                    "prompt": build_prompt(req),
                    "ref_file_ids": [],
                    "thinking_enabled": think && !req.minimal_reasoning,
                    "search_enabled": search,
                    "action": null,
                    "preempt": false,
                })),
                Some(pow_header),
            )
            .await?;
        let text = read_body_capped(resp).await?;
        let mut parser = SseParser::default();
        for line in text.lines() {
            let Some(payload) = line.trim().strip_prefix("data:") else { continue };
            let payload = payload.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            let Ok(ev) = serde_json::from_str::<Value>(payload) else { continue };
            if let Some(code) = ev.get("code").and_then(Value::as_i64) {
                if code != 0 {
                    return Err(LlmError::Api {
                        status: 400,
                        message: format!(
                            "DeepSeek Web completion code={code} msg={}",
                            ev.get("msg").and_then(Value::as_str).unwrap_or("")
                        ),
                    });
                }
            }
            for (kind, delta) in parser.feed(&ev) {
                if let Some(on_event) = on_event {
                    if kind == "THINK" {
                        on_event(StreamEvent::ThinkingDelta(delta));
                    } else {
                        on_event(StreamEvent::TextDelta(delta));
                    }
                }
            }
        }
        let reply = parser.reply();
        if reply.trim().is_empty() {
            return Err(LlmError::Parse(
                "DeepSeek Web returned no reply; token may be expired or rate limited.".into(),
            ));
        }
        let mut content = Vec::new();
        let thinking = parser.thinking();
        if !thinking.is_empty() {
            content.push(ContentBlock::Thinking { thinking });
        }
        content.push(ContentBlock::Text { text: reply });
        Ok(CompletionResponse {
            content,
            stop_reason: StopReason::EndTurn,
            tool_calls: Vec::new(),
            // Web API reports no usage; zero, never invented.
            usage: TokenUsage::default(),
            model: Some(req.model.clone()),
        })
    }
}

#[async_trait]
impl LlmDriver for DeepSeekWebDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        self.run(req, None).await
    }
    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        let response = self.run(req, Some(on_event)).await?;
        on_event(StreamEvent::MessageDone(response.clone()));
        Ok(response)
    }
}

// Keep the buffered helper referenced for drivers that cannot stream.
#[allow(dead_code)]
fn _buffered(response: &CompletionResponse, on_event: &(dyn Fn(StreamEvent) + Send + Sync)) {
    emit_buffered_response(response, on_event);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pow_hash_matches_verified_vector_and_solves() {
        // Vector generated with the independently verified Python solver
        // (live CHAT_OK run 2026-12-21): prefix testsalt_1797851832375_, nonce 42.
        let target = "04797c1a783ec858c6aed82f68ea0d709f90b77cd0cc05f8ed569a64d0d10eb6";
        assert_eq!(
            solve_pow(target, "testsalt", 1797851832375, 1000),
            Some(42)
        );
        assert_eq!(solve_pow("zz", "s", 1, 10), None);
    }

    #[test]
    fn token_unwrap_and_model_options() {
        assert_eq!(unwrap_token("  abc123 "), "abc123");
        assert_eq!(unwrap_token(r#"{"value":"tok42","__version":"0"}"#), "tok42");
        assert_eq!(unwrap_token(""), "");
        assert_eq!(web_options("deepseek-web"), ("default", false, false));
        assert_eq!(web_options("deepseek-v4-pro-think-search"), ("expert", true, true));
    }

    #[test]
    fn sse_parser_reads_fragments_and_patches() {
        let mut parser = SseParser::default();
        parser.feed(&json!({"v":{"response":{"fragments":[{"type":"THINK","content":"hmm "},{"type":"RESPONSE","content":"CHAT"}]}}}));
        parser.feed(&json!({"p":"response/fragments/-1/content","o":"APPEND","v":"_OK"}));
        parser.feed(&json!({"v":"!"}));
        assert_eq!(parser.reply(), "CHAT_OK!");
        assert_eq!(parser.thinking(), "hmm ");
    }
}
