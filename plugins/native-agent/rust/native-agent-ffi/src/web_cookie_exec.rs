//! Web-cookie chat executors (providers beyond DeepSeek Web, which keeps
//! its own driver in `deepseek_web.rs`).
//!
//! Each executor speaks the provider's own web protocol with the user's
//! pasted session credential, researched from OmniRoute/public protocol
//! docs (text only, 2026-12-21). Honest limits, same for all of them:
//! - No native tool calling: tool definitions are flattened into the
//!   prompt and tool calls are not parsed back (emulated at best).
//! - Usage tokens are not reported by these web endpoints, so usage
//!   stays zero rather than invented.
//! - Protocols are undocumented and can break or start demanding a
//!   captcha/browser check at any time; errors say so plainly instead
//!   of faking success. Using a web session outside the site may
//!   violate provider terms and risk the account (UI warns first).
//! - Multi-account: the credential and the per-account device identity
//!   (stable device id / user-agent / locale / timezone) come from the
//!   auth store selection, exactly like DeepSeek Web.

use crate::auth::AccountIdentity;
use crate::llm_driver::{
    map_transport_error, read_body_capped, CompletionRequest, CompletionResponse, LlmDriver,
    LlmError, StreamEvent,
};
use crate::types::{ContentBlock, MessageContent, Role, StopReason, TokenUsage};
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

/// Providers with a real executor in this module. DeepSeek Web is ready
/// too but lives in `deepseek_web.rs`.
pub fn is_executor_ready(provider: &str) -> bool {
    matches!(
        provider,
        "claude-web" | "kimi-web" | "huggingchat" | "perplexity-web" | "venice-web"
            | "notion-web" | "gemini-web" | "blackbox-web" | "t3-web"
    )
}

/// (model id, display name, context tokens) shown in the picker.
/// Model ids are the web endpoint's own ids where it has them.
pub fn models_for(provider: &str) -> Option<Vec<(&'static str, &'static str, u64)>> {
    Some(match provider {
        // OmniRoute claude-web static catalog (docs read 2026-12-21).
        "claude-web" => vec![
            ("claude-sonnet-5-5", "Claude Sonnet 5.5 (web)", 200_000),
            ("claude-haiku-5-5", "Claude Haiku 5.5 (web)", 200_000),
            ("claude-sonnet-5", "Claude Sonnet 5 (web)", 200_000),
            ("claude-3-opus-20240229", "Claude Opus 3 (web)", 200_000),
        ],
        // OmniRoute kimi-web catalog; scenario pinned SCENARIO_K2D5.
        "kimi-web" => vec![
            ("kimi-default", "Kimi (web default)", 131_072),
            ("k2d6-thinking", "Kimi Thinking (web)", 131_072),
            ("kimi-k2.6", "Kimi K2.6 (web)", 131_072),
            ("kimi-128k", "Kimi 128k (web)", 131_072),
        ],
        // HuggingChat model ids are Hugging Face repo ids; the endpoint
        // validates them, a retired id errors honestly.
        "huggingchat" => vec![
            (
                "baidu/ERNIE-4.5-VL-424B-A47B-Base-PT",
                "ERNIE 4.5 VL (HuggingChat)",
                131_072,
            ),
            (
                "deepseek-ai/DeepSeek-R1",
                "DeepSeek R1 (HuggingChat)",
                131_072,
            ),
            (
                "Qwen/Qwen3-235B-A22B",
                "Qwen3 235B (HuggingChat)",
                131_072,
            ),
            (
                "meta-llama/Llama-3.3-70B-Instruct",
                "Llama 3.3 70B (HuggingChat)",
                131_072,
            ),
        ],
        // Perplexity model_preference slugs (plan-gated upstream).
        "perplexity-web" => vec![
            ("turbo", "Perplexity Turbo (web)", 131_072),
            ("pplx_pro", "Perplexity Pro (web)", 131_072),
            ("experimental", "Perplexity Experimental (web)", 131_072),
        ],
        "venice-web" => vec![
            ("venice-uncensored-1-2", "Venice Uncensored 1.2 (web)", 131_072),
            ("deepseek-ai-DeepSeek-V3.2", "DeepSeek V3.2 (Venice web)", 131_072),
            ("qwen3-6-27b", "Qwen3.6 27B (Venice web)", 131_072),
            ("zai-org-glm-4.7-app", "GLM 4.7 (Venice web)", 131_072),
            ("google-gemma-4-31b-it", "Gemma 4 31B (Venice web)", 131_072),
        ],
        "notion-web" => vec![
            ("oatmeal-cookie", "GPT-5.2 (Notion AI)", 200_000),
            ("oval-kumquat-medium", "GPT-5.4 (Notion AI)", 200_000),
            ("opal-quince-medium", "GPT-5.5 (Notion AI)", 200_000),
            ("vertex-gemini-3.5-flash", "Gemini 3.5 Flash (Notion AI)", 200_000),
            ("almond-croissant-low", "Claude Sonnet 4.6 (Notion AI)", 200_000),
        ],
        "gemini-web" => vec![
            ("gemini-web-flash", "Gemini Flash (web)", 1_000_000),
            ("gemini-web-flash-lite", "Gemini Flash-Lite (web)", 1_000_000),
            ("gemini-web-pro", "Gemini Pro (web)", 1_000_000),
        ],
        "blackbox-web" => vec![
            ("blackboxai/blackbox-pro", "Blackbox Pro (web)", 200_000),
            ("blackboxai/anthropic/claude-sonnet-4.6", "Claude Sonnet 4.6 (Blackbox web)", 200_000),
            ("blackboxai/openai/gpt-5.5", "GPT-5.5 (Blackbox web)", 200_000),
        ],
        "t3-web" => vec![
            ("claude-fable-5", "Claude Fable 5 (t3.chat)", 200_000),
            ("sonoma-dusk-alpha", "Sonoma Dusk Alpha (t3.chat)", 200_000),
            ("fast", "Fast (t3.chat)", 131_072),
        ],
        _ => return None,
    })
}

pub fn default_model(provider: &str) -> Option<&'static str> {
    models_for(provider).and_then(|m| m.first().map(|(id, _, _)| *id))
}

// ── Shared helpers ──────────────────────────────────────────────────────────

type EventFn<'a> = dyn Fn(StreamEvent) + Send + Sync + 'a;

/// Accumulates answer/thinking and forwards deltas to the stream callback.
pub struct Sink<'a> {
    pub text: String,
    pub thinking: String,
    on_event: Option<&'a EventFn<'a>>,
}

impl<'a> Sink<'a> {
    fn new(on_event: Option<&'a EventFn<'a>>) -> Self {
        Self { text: String::new(), thinking: String::new(), on_event }
    }
    pub fn push_text(&mut self, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.text.push_str(delta);
        if let Some(cb) = self.on_event {
            cb(StreamEvent::TextDelta(delta.to_string()));
        }
    }
    pub fn push_thinking(&mut self, delta: &str) {
        if delta.is_empty() {
            return;
        }
        self.thinking.push_str(delta);
        if let Some(cb) = self.on_event {
            cb(StreamEvent::ThinkingDelta(delta.to_string()));
        }
    }
    /// Cumulative-snapshot streams: emit only the new suffix. If the new
    /// snapshot does not extend the old text, replace without emitting
    /// (the final response still carries the full text).
    pub fn set_text_cumulative(&mut self, full: &str) {
        if full == self.text {
            return;
        }
        if let Some(delta) = full.strip_prefix(self.text.as_str()) {
            let delta = delta.to_string();
            self.push_text(&delta);
        } else {
            self.text = full.to_string();
        }
    }
    fn response(&self, model: &str) -> CompletionResponse {
        let mut content = Vec::new();
        if !self.thinking.is_empty() {
            content.push(ContentBlock::Thinking { thinking: self.thinking.clone() });
        }
        content.push(ContentBlock::Text { text: self.text.clone() });
        CompletionResponse {
            content,
            stop_reason: StopReason::EndTurn,
            tool_calls: Vec::new(),
            usage: TokenUsage::default(),
            model: Some(model.to_string()),
        }
    }
}

fn excerpt(s: &str, max: usize) -> String {
    let mut end = s.len().min(max);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].replace('\n', " ")
}

fn http_error(provider: &str, status: u16, body: &str, hint: &str) -> LlmError {
    if status == 429 {
        return LlmError::RateLimited { retry_after_ms: 30_000 };
    }
    let detail = excerpt(body.trim(), 300);
    let msg = if detail.is_empty() {
        format!("{provider} returned HTTP {status}. {hint}")
    } else {
        format!("{provider} returned HTTP {status}: {detail} {hint}")
    };
    LlmError::Api { status, message: msg }
}

fn empty_error(provider: &str) -> LlmError {
    LlmError::Parse(format!(
        "{provider} returned no answer text. The session may be expired, \
         the model may be unavailable on this account, or the web protocol changed."
    ))
}

/// Normalize a pasted credential into a Cookie header. Accepts a full
/// Cookie header, a bare value for `default_name`, or `name=value`.
pub fn cookie_header(credential: &str, default_name: &str) -> String {
    let raw = credential.trim();
    let raw = raw.strip_prefix("Cookie:").map(str::trim).unwrap_or(raw);
    if raw.contains('=') {
        raw.to_string()
    } else {
        format!("{default_name}={raw}")
    }
}

/// Extract one cookie value from a pasted header / bare token / JSON blob.
pub fn extract_cookie(credential: &str, name: &str) -> Option<String> {
    let raw = credential.trim();
    for part in raw.split(';') {
        let part = part.trim();
        if let Some(v) = part.strip_prefix(&format!("{name}=")) {
            let v = v.trim().trim_matches('"');
            if !v.is_empty() {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// Extract a bearer token from pasted text: raw token, `Bearer x`,
/// a Cookie header containing `cookie_name=`, or JSON with a token field.
pub fn extract_token(credential: &str, cookie_name: Option<&str>) -> String {
    let raw = credential.trim();
    if let Some(name) = cookie_name {
        if let Some(v) = extract_cookie(raw, name) {
            return v;
        }
    }
    if raw.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(raw) {
            for key in ["access_token", "accessToken", "token", "value"] {
                if let Some(s) = v.get(key).and_then(Value::as_str) {
                    if !s.trim().is_empty() {
                        return s.trim().to_string();
                    }
                }
            }
        }
    }
    raw.strip_prefix("Bearer ").map(str::trim).unwrap_or(raw).to_string()
}

fn message_text(req: &CompletionRequest) -> Vec<(Role, String)> {
    req.messages
        .iter()
        .filter_map(|msg| {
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
                None
            } else {
                Some((msg.role.clone(), text))
            }
        })
        .collect()
}

/// OpenAI-shaped messages for endpoints that accept them.
fn openai_messages(req: &CompletionRequest) -> Vec<Value> {
    let mut out = Vec::new();
    if let Some(system) = &req.system {
        if !system.trim().is_empty() {
            out.push(json!({"role": "system", "content": system}));
        }
    }
    for (role, text) in message_text(req) {
        let role = match role {
            Role::Assistant => "assistant",
            Role::System => "system",
            Role::Context | Role::User => "user",
        };
        out.push(json!({"role": role, "content": text}));
    }
    out
}

fn system_text(req: &CompletionRequest) -> String {
    let mut parts = Vec::new();
    if let Some(system) = &req.system {
        if !system.trim().is_empty() {
            parts.push(system.clone());
        }
    }
    for (role, text) in message_text(req) {
        if matches!(role, Role::System) {
            parts.push(text);
        }
    }
    parts.join("\n\n")
}

/// Flattened transcript prompt (system + tools note + labelled turns).
fn flat_prompt(req: &CompletionRequest) -> String {
    crate::deepseek_web::build_prompt(req)
}

const MAX_STREAM_BYTES: usize = 16 * 1024 * 1024;

/// Feed each response line to `f` as it arrives (SSE / JSONL / NDJSON).
async fn for_each_line(
    resp: reqwest::Response,
    sink: &mut Sink<'_>,
    mut f: impl FnMut(&str, &mut Sink<'_>) -> Result<(), LlmError>,
) -> Result<(), LlmError> {
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut total = 0usize;
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(map_transport_error)?;
        total += chunk.len();
        if total > MAX_STREAM_BYTES {
            return Err(LlmError::Http("web provider response exceeded safety limit".into()));
        }
        buf.extend_from_slice(&chunk);
        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            f(line.trim_end_matches(['\r', '\n']), sink)?;
        }
    }
    if !buf.is_empty() {
        let line = String::from_utf8_lossy(&buf).to_string();
        f(line.trim(), sink)?;
    }
    Ok(())
}

/// Parse one SSE `data:` payload line, if it is one.
fn sse_data(line: &str) -> Option<&str> {
    let payload = line.trim().strip_prefix("data:")?.trim();
    if payload.is_empty() || payload == "[DONE]" {
        None
    } else {
        Some(payload)
    }
}

pub struct WebCookieDriver {
    provider: String,
    credential: String,
    identity: AccountIdentity,
}

impl WebCookieDriver {
    pub fn with_identity(
        provider: String,
        credential: String,
        identity: AccountIdentity,
    ) -> Self {
        Self { provider, credential, identity }
    }

    fn client(&self) -> Result<reqwest::Client, LlmError> {
        crate::runtime_config::provider_client_builder()
            .redirect(crate::runtime_config::credential_redirect_policy())
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(180))
            .build()
            .map_err(|e| LlmError::Http(format!("could not create web provider client: {e}")))
    }

    fn ua(&self) -> &str {
        if self.identity.user_agent.is_empty() {
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        } else {
            &self.identity.user_agent
        }
    }

    fn lang(&self) -> String {
        let locale = if self.identity.locale.is_empty() {
            "en_US"
        } else {
            &self.identity.locale
        };
        locale.replace('_', "-")
    }

    fn device_id(&self) -> String {
        if self.identity.device_id.is_empty() {
            uuid::Uuid::new_v4().to_string()
        } else {
            self.identity.device_id.clone()
        }
    }

    fn base_headers(
        &self,
        builder: reqwest::RequestBuilder,
        origin: &str,
    ) -> reqwest::RequestBuilder {
        builder
            .header("User-Agent", self.ua())
            .header("Origin", origin)
            .header("Referer", format!("{origin}/"))
            .header("Accept-Language", self.lang())
    }

    async fn get_json(
        &self,
        client: &reqwest::Client,
        provider: &str,
        url: &str,
        origin: &str,
        headers: &[(&str, String)],
        hint: &str,
    ) -> Result<Value, LlmError> {
        let mut builder = self.base_headers(client.get(url), origin);
        for (k, v) in headers {
            builder = builder.header(*k, v);
        }
        let resp = builder.send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let body = read_body_capped(resp).await?;
        if !(200..300).contains(&status) {
            return Err(http_error(provider, status, &body, hint));
        }
        serde_json::from_str(&body)
            .map_err(|e| LlmError::Parse(format!("{provider} returned invalid JSON: {e}")))
    }

    async fn post_json(
        &self,
        client: &reqwest::Client,
        provider: &str,
        url: &str,
        origin: &str,
        headers: &[(&str, String)],
        body: &Value,
        hint: &str,
    ) -> Result<(Value, Vec<String>), LlmError> {
        let mut builder = self.base_headers(client.post(url), origin);
        for (k, v) in headers {
            builder = builder.header(*k, v);
        }
        let resp = builder.json(body).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let set_cookies: Vec<String> = resp
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok().map(str::to_string))
            .collect();
        let text = read_body_capped(resp).await?;
        if !(200..300).contains(&status) {
            return Err(http_error(provider, status, &text, hint));
        }
        let value = if text.trim().is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)
                .map_err(|e| LlmError::Parse(format!("{provider} returned invalid JSON: {e}")))?
        };
        Ok((value, set_cookies))
    }

    async fn run(
        &self,
        req: &CompletionRequest,
        on_event: Option<&EventFn<'_>>,
    ) -> Result<CompletionResponse, LlmError> {
        let mut sink = Sink::new(on_event);
        match self.provider.as_str() {
            "claude-web" => self.run_claude(req, &mut sink).await?,
            "kimi-web" => self.run_kimi(req, &mut sink).await?,
            "huggingchat" => self.run_huggingchat(req, &mut sink).await?,
            "perplexity-web" => self.run_perplexity(req, &mut sink).await?,
            "venice-web" => self.run_venice(req, &mut sink).await?,
            "notion-web" => self.run_notion(req, &mut sink).await?,
            "gemini-web" => self.run_gemini(req, &mut sink).await?,
            "blackbox-web" => self.run_blackbox(req, &mut sink).await?,
            "t3-web" => self.run_t3(req, &mut sink).await?,
            other => {
                return Err(LlmError::Http(format!(
                    "web-cookie provider '{other}' has no chat executor yet"
                )))
            }
        }
        if sink.text.trim().is_empty() {
            return Err(empty_error(&self.provider));
        }
        Ok(sink.response(&req.model))
    }

    // ── Claude Web ──────────────────────────────────────────────────────
    // GET /api/organizations -> first org; POST chat_conversations
    // {uuid,name,is_temporary,model}; POST .../{id}/completion SSE with
    // content_block_delta text/thinking deltas. Cloudflare may 403 a
    // non-browser TLS fingerprint or a bare sessionKey; the error says
    // to paste the full Cookie header. Paid-account ban risk is real
    // (OmniRoute warning) and shown in the UI note.
    async fn run_claude(
        &self,
        req: &CompletionRequest,
        sink: &mut Sink<'_>,
    ) -> Result<(), LlmError> {
        let client = self.client()?;
        let cookie = cookie_header(&self.credential, "sessionKey");
        let headers = [("Cookie", cookie)];
        let hint = "Paste the full claude.ai Cookie header (sessionKey alone is often 403) and re-login if expired.";
        let orgs = self
            .get_json(&client, "Claude Web", "https://claude.ai/api/organizations", "https://claude.ai", &headers, hint)
            .await?;
        let org_id = orgs
            .as_array()
            .and_then(|a| a.first())
            .and_then(|o| o.get("uuid").and_then(Value::as_str))
            .ok_or_else(|| LlmError::Parse("Claude Web returned no organization".into()))?
            .to_string();
        let conv_id = uuid::Uuid::new_v4().to_string();
        let create = json!({
            "uuid": conv_id,
            "name": "",
            "is_temporary": true,
            "model": req.model,
        });
        self.post_json(
            &client,
            "Claude Web",
            &format!("https://claude.ai/api/organizations/{org_id}/chat_conversations"),
            "https://claude.ai",
            &headers,
            &create,
            hint,
        )
        .await?;
        let tz = timezone_name(self.identity.timezone_offset);
        let body = json!({
            "prompt": flat_prompt(req),
            "timezone": tz,
            "personalized_styles": [],
            "locale": self.lang(),
            "model": req.model,
            "tools": [],
            "attachments": [],
            "files": [],
            "sync_sources": [],
            "rendering_mode": "messages",
            "turn_message_uuids": {
                "human_message_uuid": uuid::Uuid::new_v4().to_string(),
                "assistant_message_uuid": uuid::Uuid::new_v4().to_string(),
            },
        });
        let resp = self
            .base_headers(
                client.post(format!(
                    "https://claude.ai/api/organizations/{org_id}/chat_conversations/{conv_id}/completion"
                )),
                "https://claude.ai",
            )
            .header("Cookie", &headers[0].1)
            .header("Accept", "text/event-stream")
            .json(&body)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("Claude Web", status, &text, hint));
        }
        for_each_line(resp, sink, |line, sink| {
            let Some(payload) = sse_data(line) else { return Ok(()) };
            let Ok(v) = serde_json::from_str::<Value>(payload) else { return Ok(()) };
            parse_claude_event(&v, sink);
            Ok(())
        })
        .await
    }

    // ── Kimi Web ────────────────────────────────────────────────────────
    // Connect-RPC: POST www.kimi.com/apiv2/kimi.gateway.chat.v1.
    // ChatService/Chat, application/connect+json, 5-byte envelope
    // (flags + big-endian length) around JSON; response frames carry
    // op/mask block.text / block.think deltas. JWT in Bearer + kimi-auth.
    async fn run_kimi(
        &self,
        req: &CompletionRequest,
        sink: &mut Sink<'_>,
    ) -> Result<(), LlmError> {
        let client = self.client()?;
        let jwt = extract_token(&self.credential, Some("kimi-auth"));
        if jwt.is_empty() || !jwt.contains('.') {
            return Err(LlmError::MissingApiKey(
                "Kimi Web needs the kimi-auth JWT (paste the full www.kimi.com Cookie header or the JWT itself)".into(),
            ));
        }
        let thinking = req.model.contains("thinking") && !req.minimal_reasoning;
        let prompt = flat_prompt(req);
        let body = json!({
            "scenario": "SCENARIO_K2D5",
            "tools": [{"type": "TOOL_TYPE_SEARCH", "search": {}}, {"type": "TOOL_TYPE_CRON_JOB"}],
            "message": {
                "role": "user",
                "blocks": [{"message_id": "", "text": {"content": prompt}}],
                "scenario": "SCENARIO_K2D5",
            },
            "options": {"thinking": thinking, "enable_plugin": true},
        });
        let payload = serde_json::to_vec(&body).unwrap_or_default();
        let mut framed = Vec::with_capacity(5 + payload.len());
        framed.push(0u8);
        framed.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        framed.extend_from_slice(&payload);
        let resp = self
            .base_headers(
                client.post("https://www.kimi.com/apiv2/kimi.gateway.chat.v1.ChatService/Chat"),
                "https://www.kimi.com",
            )
            .header("Content-Type", "application/connect+json")
            .header("Accept", "*/*")
            .header("connect-protocol-version", "1")
            .header("Authorization", format!("Bearer {jwt}"))
            .header("Cookie", format!("kimi-auth={jwt}"))
            .body(framed)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error(
                "Kimi Web",
                status,
                &text,
                "Re-copy the kimi-auth JWT from a logged-in www.kimi.com session.",
            ));
        }
        // Connect frames: 1 flag byte + 4-byte BE length + JSON.
        let mut stream = resp.bytes_stream();
        let mut buf: Vec<u8> = Vec::new();
        let mut total = 0usize;
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(map_transport_error)?;
            total += chunk.len();
            if total > MAX_STREAM_BYTES {
                return Err(LlmError::Http("Kimi Web response exceeded safety limit".into()));
            }
            buf.extend_from_slice(&chunk);
            loop {
                if buf.len() < 5 {
                    break;
                }
                let len = u32::from_be_bytes([buf[1], buf[2], buf[3], buf[4]]) as usize;
                if len > 8 * 1024 * 1024 {
                    return Err(LlmError::Parse("Kimi Web frame too large".into()));
                }
                if buf.len() < 5 + len {
                    break;
                }
                let frame: Vec<u8> = buf.drain(..5 + len).collect();
                if let Ok(v) = serde_json::from_slice::<Value>(&frame[5..]) {
                    parse_kimi_event(&v, sink);
                }
            }
        }
        Ok(())
    }

    // ── HuggingChat ─────────────────────────────────────────────────────
    // POST /chat/conversation {model, preprompt?} -> conversationId
    // (+ Set-Cookie merge); GET /chat/api/v2/conversations/{id} ->
    // rootMessageId; POST /chat/conversation/{id} multipart data JSON
    // {inputs,id,generationId,timezone,...} -> JSONL stream/finalAnswer.
    async fn run_huggingchat(
        &self,
        req: &CompletionRequest,
        sink: &mut Sink<'_>,
    ) -> Result<(), LlmError> {
        let client = self.client()?;
        let mut cookie = cookie_header(&self.credential, "hf-chat");
        let hint = "Re-copy the hf-chat cookie from a logged-in huggingface.co/chat session.";
        let system = system_text(req);
        let mut create = json!({"model": req.model});
        if !system.trim().is_empty() {
            create["preprompt"] = json!(system);
        }
        let (created, set_cookies) = self
            .post_json(
                &client,
                "HuggingChat",
                "https://huggingface.co/chat/conversation",
                "https://huggingface.co",
                &[("Cookie", cookie.clone())],
                &create,
                hint,
            )
            .await?;
        cookie = merge_set_cookies(&cookie, &set_cookies);
        let conv_id = created
            .get("conversationId")
            .and_then(Value::as_str)
            .ok_or_else(|| LlmError::Parse("HuggingChat returned no conversationId".into()))?
            .to_string();
        let conv = self
            .get_json(
                &client,
                "HuggingChat",
                &format!("https://huggingface.co/chat/api/v2/conversations/{conv_id}"),
                "https://huggingface.co",
                &[("Cookie", cookie.clone())],
                hint,
            )
            .await?;
        let root = conv
            .get("rootMessageId")
            .or_else(|| conv.pointer("/json/rootMessageId"))
            .and_then(Value::as_str)
            .ok_or_else(|| LlmError::Parse("HuggingChat returned no root message id".into()))?
            .to_string();
        let data = json!({
            "inputs": flat_prompt(req),
            "is_retry": false,
            "is_continue": false,
            "generationId": uuid::Uuid::new_v4().to_string(),
            "selectedMcpServerNames": [],
            "selectedMcpServers": [],
            "timezone": timezone_name(self.identity.timezone_offset),
            "id": root,
        });
        let boundary = format!("----myapp{}", uuid::Uuid::new_v4().simple());
        let multipart = format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"data\"\r\n\r\n{}\r\n--{boundary}--\r\n",
            data
        );
        let resp = self
            .base_headers(
                client.post(format!("https://huggingface.co/chat/conversation/{conv_id}")),
                "https://huggingface.co",
            )
            .header("Cookie", cookie)
            .header("Content-Type", format!("multipart/form-data; boundary={boundary}"))
            .body(multipart)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("HuggingChat", status, &text, hint));
        }
        for_each_line(resp, sink, |line, sink| {
            let line = line.trim();
            if line.is_empty() {
                return Ok(());
            }
            let Ok(v) = serde_json::from_str::<Value>(line) else { return Ok(()) };
            parse_huggingchat_event(&v, sink)
        })
        .await
    }

    // ── Perplexity Web ──────────────────────────────────────────────────
    // POST /rest/sse/perplexity_ask {query_str, params{...}} SSE blocks.
    // Cloudflare may 403 non-browser TLS; include cf_clearance in the
    // pasted cookie header when available.
    async fn run_perplexity(
        &self,
        req: &CompletionRequest,
        sink: &mut Sink<'_>,
    ) -> Result<(), LlmError> {
        let client = self.client()?;
        let cookie = cookie_header(&self.credential, "__Secure-next-auth.session-token");
        let query = flat_prompt(req);
        let body = json!({
            "query_str": query,
            "params": {
                "query_str": query,
                "search_focus": "internet",
                "mode": "concise",
                "model_preference": req.model,
                "sources": ["web"],
                "attachments": [],
                "frontend_uuid": uuid::Uuid::new_v4().to_string(),
                "frontend_context_uuid": self.device_id(),
                "version": "2.18",
                "language": self.lang(),
                "timezone": timezone_name(self.identity.timezone_offset),
                "search_recency_filter": null,
                "is_incognito": true,
                "use_schematized_api": true,
                "last_backend_uuid": null,
            },
        });
        let resp = self
            .base_headers(
                client.post("https://www.perplexity.ai/rest/sse/perplexity_ask"),
                "https://www.perplexity.ai",
            )
            .header("Cookie", cookie)
            .header("Accept", "text/event-stream")
            .header("X-App-ApiClient", "default")
            .header("X-App-ApiVersion", "2.18")
            .json(&body)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error(
                "Perplexity Web",
                status,
                &text,
                "Paste the full perplexity.ai Cookie header including cf_clearance; Cloudflare may still block non-browser clients.",
            ));
        }
        for_each_line(resp, sink, |line, sink| {
            let Some(payload) = sse_data(line) else { return Ok(()) };
            let Ok(v) = serde_json::from_str::<Value>(payload) else { return Ok(()) };
            if let Some(answer) = perplexity_answer(&v) {
                sink.set_text_cumulative(&answer);
            }
            Ok(())
        })
        .await
    }
}

#[async_trait]
impl LlmDriver for WebCookieDriver {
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

// ── Parsers (unit-tested) ───────────────────────────────────────────────────

fn parse_claude_event(v: &Value, sink: &mut Sink<'_>) {
    // Anthropic-style SSE: content_block_delta with text_delta /
    // thinking_delta; older shapes carry completion text directly.
    if let Some(delta) = v.get("delta") {
        match delta.get("type").and_then(Value::as_str) {
            Some("text_delta") => {
                if let Some(t) = delta.get("text").and_then(Value::as_str) {
                    sink.push_text(t);
                }
            }
            Some("thinking_delta") => {
                if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                    sink.push_thinking(t);
                }
            }
            _ => {}
        }
    }
    if let Some(t) = v.get("completion").and_then(Value::as_str) {
        sink.push_text(t);
    }
}

fn parse_kimi_event(v: &Value, sink: &mut Sink<'_>) {
    let op = v.get("op").and_then(Value::as_str).unwrap_or("");
    let mask = v.get("mask").and_then(Value::as_str).unwrap_or("");
    let block = v.get("block");
    let content = |kind: &str| -> Option<&str> {
        block?.get(kind)?.get("content")?.as_str()
    };
    match (op, mask) {
        ("append", "block.text.content") | ("set", "block.text") => {
            if let Some(t) = content("text") {
                sink.push_text(t);
            }
        }
        ("append", "block.think.content") | ("set", "block.think") => {
            if let Some(t) = content("think") {
                sink.push_thinking(t);
            }
        }
        _ => {}
    }
}

fn parse_huggingchat_event(v: &Value, sink: &mut Sink<'_>) -> Result<(), LlmError> {
    match v.get("type").and_then(Value::as_str) {
        Some("stream") => {
            if let Some(t) = v.get("token").and_then(Value::as_str) {
                sink.push_text(t.trim_end_matches('\0'));
            }
        }
        Some("reasoning") => {
            if let Some(t) = v.get("token").and_then(Value::as_str) {
                sink.push_thinking(t.trim_end_matches('\0'));
            }
        }
        Some("finalAnswer") => {
            if let Some(t) = v.get("text").and_then(Value::as_str) {
                if sink.text.is_empty() {
                    sink.push_text(t);
                } else {
                    sink.set_text_cumulative(t);
                }
            }
        }
        Some("status") if v.get("status").and_then(Value::as_str) == Some("error") => {
            let msg = v.get("message").and_then(Value::as_str).unwrap_or("unknown error");
            return Err(LlmError::Api {
                status: 502,
                message: format!("HuggingChat stream error: {}", excerpt(msg, 300)),
            });
        }
        _ => {}
    }
    Ok(())
}

/// Find the current answer text in a Perplexity SSE block (cumulative).
fn perplexity_answer(v: &Value) -> Option<String> {
    fn walk(v: &Value, best: &mut Option<String>) {
        match v {
            Value::Object(map) => {
                if let Some(answer) = map
                    .get("markdown_block")
                    .and_then(|b| b.get("answer"))
                    .and_then(Value::as_str)
                {
                    if !answer.is_empty() {
                        *best = Some(answer.to_string());
                    }
                }
                if let Some(chunks) = map.get("chunks").and_then(Value::as_array) {
                    let joined: String = chunks
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("");
                    if !joined.is_empty() {
                        *best = Some(joined);
                    }
                }
                for value in map.values() {
                    walk(value, best);
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item, best);
                }
            }
            _ => {}
        }
    }
    // `text` is often a JSON string containing blocks.
    if let Some(text) = v.get("text").and_then(Value::as_str) {
        if let Ok(inner) = serde_json::from_str::<Value>(text) {
            let mut best = None;
            walk(&inner, &mut best);
            if best.is_some() {
                return best;
            }
        }
    }
    let mut best = None;
    walk(v, &mut best);
    best
}

fn merge_set_cookies(cookie_header_value: &str, set_cookies: &[String]) -> String {
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut upsert = |pair: &str| {
        let pair = pair.trim();
        if let Some((name, value)) = pair.split_once('=') {
            let name = name.trim().to_string();
            if name.is_empty() || value.is_empty() {
                return;
            }
            if let Some(existing) = pairs.iter_mut().find(|(n, _)| *n == name) {
                existing.1 = value.to_string();
            } else {
                pairs.push((name, value.to_string()));
            }
        }
    };
    for part in cookie_header_value.split(';') {
        upsert(part);
    }
    for set_cookie in set_cookies {
        if let Some(pair) = set_cookie.split(';').next() {
            upsert(pair);
        }
    }
    pairs
        .iter()
        .map(|(n, v)| format!("{n}={v}"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// Best-effort IANA-ish name from the account timezone offset (seconds
/// east of UTC as stored by the identity profiles; sign conventions in
/// stored profiles vary, so only common offsets are mapped).
fn timezone_name(offset_secs: i64) -> &'static str {
    match offset_secs {
        21600 | -21600 => "Asia/Dhaka",
        19800 | -19800 => "Asia/Kolkata",
        0 => "UTC",
        3600 | -3600 => "Europe/London",
        18000 | -18000 => "America/New_York",
        -36000 | 36000 => "Australia/Sydney",
        _ => "UTC",
    }
}

// ── Batch B executors ───────────────────────────────────────────────────────

impl WebCookieDriver {
    // Venice Web: Clerk __client -> session JWT (~60s) -> client
    // attestation -> POST outerface /api/inference/chat (JSON lines).
    // Wallet sessions (__venice-auth.session-token) authenticate by
    // cookie alone. Cloudflare TLS fingerprinting may 403 non-browser
    // clients; the error says so.
    async fn run_venice(&self, req: &CompletionRequest, sink: &mut Sink<'_>) -> Result<(), LlmError> {
        let client = self.client()?;
        let hint = "Re-copy the __client cookie from .clerk.venice.ai; Cloudflare may block non-browser TLS fingerprints.";
        let wallet = self.credential.contains("__venice-auth");
        let cookie = if wallet {
            cookie_header(&self.credential, "__venice-auth.session-token")
        } else {
            cookie_header(&self.credential, "__client")
        };
        let mut bearer = String::new();
        if !wallet {
            let client_info = self.get_json(&client, "Venice Web", "https://clerk.venice.ai/v1/client", "https://venice.ai", &[("Cookie", cookie.clone())], hint).await?;
            let session_id = find_string_key(&client_info, "last_active_session_id")
                .or_else(|| find_string_key(&client_info, "id"))
                .ok_or_else(|| LlmError::Parse("Venice Web: no active Clerk session found".into()))?;
            let (token_resp, _) = self.post_json(&client, "Venice Web", &format!("https://clerk.venice.ai/v1/client/sessions/{session_id}/tokens"), "https://venice.ai", &[("Cookie", cookie.clone())], &json!({}), hint).await?;
            bearer = find_string_key(&token_resp, "jwt").unwrap_or_default();
        }
        let mut auth_headers: Vec<(&str, String)> = vec![("Cookie", cookie.clone())];
        if !bearer.is_empty() {
            auth_headers.push(("Authorization", format!("Bearer {bearer}")));
        }
        let (attest_resp, _) = self.post_json(&client, "Venice Web", "https://outerface.venice.ai/api/app/user/client_attestation/mint", "https://venice.ai", &auth_headers, &json!({"count": 1, "env": {}}), hint).await.unwrap_or((Value::Null, Vec::new()));
        let attestation = find_string_key(&attest_resp, "token")
            .or_else(|| find_string_key(&attest_resp, "attestation"))
            .unwrap_or_default();
        let prompt: Vec<Value> = openai_messages(req).into_iter().filter(|m| m.get("role").and_then(Value::as_str) != Some("system")).collect();
        let body = json!({
            "modelId": req.model,
            "prompt": prompt,
            "systemPrompt": system_text(req),
            "reasoning": !req.minimal_reasoning,
            "includeVeniceSystemPrompt": false,
            "enableLargeContextChat": true,
            "webEnabled": false,
            "temperature": req.temperature,
            "maxResponseTokens": req.max_tokens,
        });
        let mut builder = self.base_headers(client.post("https://outerface.venice.ai/api/inference/chat"), "https://venice.ai")
            .header("Cookie", cookie)
            .header("x-venice-middleface-version", "0.1.1128")
            .header("x-venice-request-timestamp-ms", chrono::Utc::now().timestamp_millis().to_string());
        if !bearer.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {bearer}"));
        }
        if !attestation.is_empty() {
            builder = builder.header("x-venice-client-attestation", attestation);
        }
        let resp = builder.json(&body).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("Venice Web", status, &text, hint));
        }
        for_each_line(resp, sink, |line, sink| {
            let line = line.trim().trim_start_matches("data:").trim();
            if line.is_empty() || line == "[DONE]" { return Ok(()); }
            let Ok(v) = serde_json::from_str::<Value>(line) else { return Ok(()) };
            parse_venice_event(&v, sink);
            Ok(())
        }).await
    }

    // Notion AI Web: token_v2 -> loadUserContent (space/user) ->
    // runInferenceTranscript NDJSON patch stream. IP-trust may 403 a
    // cookie moved to another network.
    async fn run_notion(&self, req: &CompletionRequest, sink: &mut Sink<'_>) -> Result<(), LlmError> {
        let client = self.client()?;
        let hint = "Paste only the token_v2 value from app.notion.com; Notion may 403 (trust-rule) if the cookie is used from a different network than login.";
        let token = extract_token(&self.credential, Some("token_v2"));
        let device = self.device_id();
        let cookie = format!("token_v2={token}; device_id={device}; notion_browser_id={device}; notion_check_cookie_consent=false");
        let headers: Vec<(&str, String)> = vec![
            ("Cookie", cookie.clone()),
            ("notion-client-version", "23.13.20260617.1538".into()),
        ];
        let (content, _) = self.post_json(&client, "Notion AI Web", "https://app.notion.com/api/v3/loadUserContent", "https://app.notion.com", &headers, &json!({}), hint).await?;
        let space_id = content.pointer("/recordMap/space").and_then(Value::as_object).and_then(|m| m.keys().next().cloned())
            .ok_or_else(|| LlmError::Parse("Notion AI Web: no workspace found for this token".into()))?;
        let user_id = content.pointer("/recordMap/notion_user").and_then(Value::as_object).and_then(|m| m.keys().next().cloned()).unwrap_or_default();
        let prompt = flat_prompt(req);
        let now_ms = chrono::Utc::now().timestamp_millis();
        let body = json!({
            "traceId": uuid::Uuid::new_v4().to_string(),
            "spaceId": space_id,
            "patches": [],
            "transcript": [
                {"id": uuid::Uuid::new_v4().to_string(), "type": "config", "value": {
                    "type": "workflow", "model": req.model, "modelFromUser": true,
                    "enableAgentAutomations": true, "enableAgentIntegrations": true,
                    "enableCustomAgents": true, "enableExperimentalIntegrations": false,
                    "enableAgentDiffs": true, "enableCsvAttachmentSupport": true,
                    "enableAgentGenerateImage": true, "useWebSearch": true,
                    "isHipaa": false, "internetAccess": false, "writerMode": false,
                    "availableConnectors": [], "searchScopes": [{"type": "everything"}]
                }},
                {"id": uuid::Uuid::new_v4().to_string(), "type": "agent-instruction-state",
                 "owner": "regular", "root": {"type": "none"}, "sources": [],
                 "selectedSkillPageIds": [], "trackedInstructionTreePages": [],
                 "currentDatetime": chrono::Utc::now().to_rfc3339(), "surface": "ai_module"},
                {"id": uuid::Uuid::new_v4().to_string(), "type": "agent-turn-full-record-map", "value": {}},
                {"id": uuid::Uuid::new_v4().to_string(), "type": "agent-inference",
                 "value": [{"type": "text", "content": prompt}],
                 "traceId": uuid::Uuid::new_v4().to_string(), "startedAt": now_ms,
                 "previousAttemptValues": []}
            ]
        });
        let resp = self.base_headers(client.post("https://app.notion.com/api/v3/runInferenceTranscript"), "https://app.notion.com")
            .header("Cookie", cookie)
            .header("Accept", "application/x-ndjson")
            .header("notion-client-version", "23.13.20260617.1538")
            .header("x-notion-active-user-header", user_id)
            .header("x-notion-space-id", &space_id)
            .json(&body).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("Notion AI Web", status, &text, hint));
        }
        let prompt_echo = prompt.clone();
        for_each_line(resp, sink, |line, sink| {
            let line = line.trim();
            if line.is_empty() { return Ok(()); }
            let Ok(v) = serde_json::from_str::<Value>(line) else { return Ok(()) };
            parse_notion_event(&v, &prompt_echo, sink);
            Ok(())
        }).await
    }

    // Gemini Web: full cookie jar -> GET /app scrape WIZ tokens ->
    // StreamGenerate form f.req positional array -> wrb.fr frames with
    // cumulative candidate text. Model header tokens rotate per build.
    async fn run_gemini(&self, req: &CompletionRequest, sink: &mut Sink<'_>) -> Result<(), LlmError> {
        let client = self.client()?;
        let hint = "Paste the full gemini.google.com Cookie header (all cookies, incl. __Secure-1PSID/TS/CC); a bare __Secure-1PSID often redirects to login.";
        let cookie = cookie_header(&self.credential, "__Secure-1PSID");
        let resp = self.base_headers(client.get("https://gemini.google.com/app"), "https://gemini.google.com")
            .header("Cookie", &cookie).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let html = read_body_capped(resp).await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(http_error("Gemini Web", status, &html, hint));
        }
        let at = extract_wiz(&html, "SNlM0e").or_else(|| extract_wiz(&html, "thykhd"))
            .ok_or_else(|| LlmError::Api { status: 401, message: format!("Gemini Web: session tokens not found in page (logged out?). {hint}") })?;
        let bl = extract_wiz(&html, "cfb2h").unwrap_or_default();
        let f_sid = extract_wiz(&html, "FdrFJe").unwrap_or_default();
        let trace_id = format!("{:016x}", uuid::Uuid::new_v4().as_u128() as u64);
        let request_id = uuid::Uuid::new_v4().to_string();
        let (model_token, category) = match req.model.as_str() {
            "gemini-web-pro" => ("e6fa609c3fa255c0", 3),
            "gemini-web-flash-lite" => ("1d44b34bcaa1c04d", 6),
            _ => ("56fdd199312815e2", 1),
        };
        let mut inner: Vec<Value> = vec![Value::Null; 80];
        inner[0] = json!([flat_prompt(req), 0, null, null, null, null, 0]);
        inner[1] = json!([self.lang()]);
        inner[2] = json!(["", "", "", null, null, null, null, null, null, ""]);
        inner[4] = json!(trace_id);
        inner[6] = json!([1]);
        inner[7] = json!(1);
        inner[10] = json!(1);
        inner[59] = json!(request_id);
        inner[79] = json!(category);
        let f_req = json!([null, Value::Array(inner).to_string()]).to_string();
        let form = format!("f.req={}&at={}", percent_encode(&f_req), percent_encode(&at));
        let url = format!(
            "https://gemini.google.com/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?bl={}&f.sid={}&hl={}&_reqid={}&rt=c",
            percent_encode(&bl), percent_encode(&f_sid), self.lang(),
            (chrono::Utc::now().timestamp_millis() % 900000 + 100000)
        );
        let model_header = json!([1, null, null, null, model_token, null, null, null, null, null, null, null, 1, null, null, null, null, self.device_id()]).to_string();
        let resp = self.base_headers(client.post(url), "https://gemini.google.com")
            .header("Cookie", cookie)
            .header("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8")
            .header("x-same-domain", "1")
            .header("x-goog-ext-525001261-jspb", model_header)
            .header("x-goog-ext-525005358-jspb", json!([request_id]).to_string())
            .body(form).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("Gemini Web", status, &text, hint));
        }
        for_each_line(resp, sink, |line, sink| {
            parse_gemini_line(line, sink);
            Ok(())
        }).await
    }

    // Blackbox Web: session cookie + scraped `validated` token ->
    // POST www.blackbox.ai/api/chat plain-text stream.
    async fn run_blackbox(&self, req: &CompletionRequest, sink: &mut Sink<'_>) -> Result<(), LlmError> {
        let client = self.client()?;
        let hint = "Paste the full app.blackbox.ai Cookie header; if it still fails the validated token scrape may have changed.";
        let cookie = cookie_header(&self.credential, "__Secure-authjs.session-token");
        let validated = self.blackbox_validated(&client, &cookie).await.unwrap_or_default();
        let messages: Vec<Value> = openai_messages(req).into_iter()
            .filter(|m| matches!(m.get("role").and_then(Value::as_str), Some("user") | Some("assistant")))
            .collect();
        let body = json!({
            "messages": messages,
            "modelId": req.model,
            "userSystemPrompt": system_text(req),
            "webSearchMode": false,
            "imageGenerationMode": false,
            "chatId": uuid::Uuid::new_v4().to_string(),
            "validated": validated,
            "isChromeExt": false,
            "isMicMode": false,
            "userId": self.device_id(),
            "maxTokens": req.max_tokens,
        });
        let resp = self.base_headers(client.post("https://www.blackbox.ai/api/chat"), "https://www.blackbox.ai")
            .header("Cookie", cookie)
            .json(&body).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("Blackbox Web", status, &text, hint));
        }
        let mut first = true;
        for_each_line(resp, sink, |line, sink| {
            let trimmed = line.trim();
            if trimmed.starts_with('{') {
                if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                    if let Some(delta) = v.pointer("/choices/0/delta/content").and_then(Value::as_str) {
                        sink.push_text(delta);
                        return Ok(());
                    }
                    if let Some(err) = v.get("error").and_then(Value::as_str) {
                        return Err(LlmError::Api { status: 502, message: format!("Blackbox Web error: {}", excerpt(err, 300)) });
                    }
                }
            }
            if !first { sink.push_text("\n"); }
            first = false;
            sink.push_text(line);
            Ok(())
        }).await?;
        sink.text = sink.text.trim().to_string();
        Ok(())
    }

    async fn blackbox_validated(&self, client: &reqwest::Client, cookie: &str) -> Option<String> {
        let resp = self.base_headers(client.get("https://www.blackbox.ai/"), "https://www.blackbox.ai")
            .header("Cookie", cookie).send().await.ok()?;
        let html = read_body_capped(resp).await.ok()?;
        if let Some(v) = find_uuid_near(&html, "validated") {
            return Some(v);
        }
        // Scan a few JS chunks for the validated uuid (g4f approach).
        let mut chunks: Vec<String> = Vec::new();
        let mut rest = html.as_str();
        while let Some(pos) = rest.find("static/chunks/") {
            let tail = &rest[pos..];
            let end = tail.find(|c: char| c == '"' || c == '\'' || c == ' ').unwrap_or(tail.len());
            let chunk = &tail[..end];
            if chunk.ends_with(".js") && !chunks.iter().any(|c| c == chunk) {
                chunks.push(chunk.to_string());
            }
            if chunks.len() >= 8 { break; }
            rest = &tail[14..];
        }
        for chunk in chunks {
            let url = format!("https://www.blackbox.ai/_next/{chunk}");
            if let Ok(resp) = self.base_headers(client.get(url), "https://www.blackbox.ai").header("Cookie", cookie).send().await {
                if let Ok(js) = read_body_capped(resp).await {
                    if let Some(v) = find_uuid_near(&js, "validated") {
                        return Some(v);
                    }
                }
            }
        }
        None
    }

    // t3.chat: full Cookie header + convex-session-id ->
    // POST t3.chat/api/chat SSE. Paid account required upstream.
    async fn run_t3(&self, req: &CompletionRequest, sink: &mut Sink<'_>) -> Result<(), LlmError> {
        let client = self.client()?;
        let hint = "Paste both the full t3.chat Cookie header and convex-session-id; t3.chat chat needs a paid account.";
        let convex = extract_cookie(&self.credential, "convex-session-id")
            .or_else(|| {
                // Bare two-part paste: first line/token is the session id.
                self.credential.split_whitespace().next()
                    .filter(|t| !t.contains('='))
                    .map(str::to_string)
            })
            .ok_or_else(|| LlmError::MissingApiKey(format!("t3.chat needs convex-session-id. {hint}")))?;
        let cookie_parts: Vec<&str> = self.credential.split(';').map(str::trim).filter(|p| p.contains('=')).collect();
        if cookie_parts.is_empty() {
            return Err(LlmError::MissingApiKey(format!("t3.chat needs the full Cookie header too. {hint}")));
        }
        let cookie = cookie_parts.join("; ");
        let convex_value = if convex.starts_with('"') { convex.clone() } else { format!("\"{convex}\"") };
        let messages: Vec<Value> = message_text(req).into_iter().map(|(role, text)| json!({
            "id": uuid::Uuid::new_v4().to_string(),
            "role": match role { Role::Assistant => "assistant", _ => "user" },
            "content": text,
            "model": req.model,
        })).collect();
        let body = json!({
            "messages": messages,
            "threadMetadata": {"id": uuid::Uuid::new_v4().to_string()},
            "responseMessageId": uuid::Uuid::new_v4().to_string(),
            "model": req.model,
            "convexSessionId": convex_value,
            "modelParams": {"reasoningEffort": "medium", "includeSearch": false},
            "userInfo": {"timezone": timezone_name(self.identity.timezone_offset), "locale": self.lang()},
        });
        let resp = self.base_headers(client.post("https://t3.chat/api/chat"), "https://t3.chat")
            .header("Cookie", cookie)
            .header("Accept", "text/event-stream")
            .json(&body).send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let text = read_body_capped(resp).await.unwrap_or_default();
            return Err(http_error("t3.chat", status, &text, hint));
        }
        for_each_line(resp, sink, |line, sink| {
            let Some(payload) = sse_data(line) else { return Ok(()) };
            let Ok(v) = serde_json::from_str::<Value>(payload) else { return Ok(()) };
            parse_t3_event(&v, sink);
            Ok(())
        }).await
    }
}

fn parse_venice_event(v: &Value, sink: &mut Sink<'_>) {
    if let Some(reasoning) = v.get("reasoning_content").and_then(Value::as_str) {
        sink.push_thinking(reasoning);
    }
    match v.get("kind").and_then(Value::as_str) {
        Some("content") => {
            if let Some(t) = v.get("content").and_then(Value::as_str) {
                sink.push_text(t);
            }
        }
        _ => {
            if let Some(delta) = v.pointer("/choices/0/delta/content").and_then(Value::as_str) {
                sink.push_text(delta);
            } else if let Some(t) = v.get("delta").and_then(Value::as_str) {
                sink.push_text(t);
            }
        }
    }
}

fn parse_notion_event(v: &Value, prompt_echo: &str, sink: &mut Sink<'_>) {
    // Direct agent-inference records (cumulative content).
    fn walk(v: &Value, prompt_echo: &str, sink: &mut Sink<'_>) {
        match v {
            Value::Object(map) => {
                if map.get("type").and_then(Value::as_str) == Some("agent-inference") {
                    if let Some(content) = map.get("value").and_then(|v| v.get(0)).and_then(|v| v.get("content")).and_then(Value::as_str) {
                        if content != prompt_echo && !content.is_empty() {
                            sink.set_text_cumulative(content);
                        }
                    }
                }
                // Patch ops: {o:"x", p:[...,"content"], v:"delta-or-full"}
                if map.get("o").and_then(Value::as_str) == Some("x") {
                    let path_has_content = map.get("p").and_then(Value::as_array)
                        .map(|p| p.iter().any(|x| x.as_str() == Some("content")))
                        .unwrap_or(false);
                    if path_has_content {
                        if let Some(text) = map.get("v").and_then(Value::as_str) {
                            if text != prompt_echo && !text.is_empty() {
                                if text.starts_with(sink.text.as_str()) && text.len() > sink.text.len() {
                                    sink.set_text_cumulative(text);
                                } else if !sink.text.ends_with(text) {
                                    sink.push_text(text);
                                }
                            }
                        }
                    }
                }
                for value in map.values() {
                    walk(value, prompt_echo, sink);
                }
            }
            Value::Array(items) => {
                for item in items {
                    walk(item, prompt_echo, sink);
                }
            }
            _ => {}
        }
    }
    walk(v, prompt_echo, sink);
}

fn parse_gemini_line(line: &str, sink: &mut Sink<'_>) {
    let line = line.trim();
    if !line.starts_with("[[\"wrb.fr\"") {
        return;
    }
    let Ok(outer) = serde_json::from_str::<Value>(line) else { return };
    let Some(items) = outer.as_array() else { return };
    for item in items {
        let Some(inner_raw) = item.get(2).and_then(Value::as_str) else { continue };
        let Ok(inner) = serde_json::from_str::<Value>(inner_raw) else { continue };
        if let Some(candidates) = inner.get(4).and_then(Value::as_array) {
            for candidate in candidates {
                if let Some(text) = candidate.pointer("/1/0").and_then(Value::as_str) {
                    if !text.is_empty() {
                        sink.set_text_cumulative(text);
                    }
                }
                if let Some(thoughts) = candidate.pointer("/37/0/0").and_then(Value::as_str) {
                    if !thoughts.is_empty() && thoughts != sink.thinking {
                        if let Some(delta) = thoughts.strip_prefix(sink.thinking.as_str()) {
                            let delta = delta.to_string();
                            sink.push_thinking(&delta);
                        } else {
                            sink.thinking = thoughts.to_string();
                        }
                    }
                }
            }
        }
    }
}

fn parse_t3_event(v: &Value, sink: &mut Sink<'_>) {
    for key in ["textDelta", "delta", "text"] {
        if let Some(t) = v.get(key).and_then(Value::as_str) {
            if !t.is_empty() {
                sink.push_text(t);
                return;
            }
        }
    }
    if let Some(delta) = v.pointer("/choices/0/delta/content").and_then(Value::as_str) {
        sink.push_text(delta);
    }
}

fn find_string_key(v: &Value, key: &str) -> Option<String> {
    match v {
        Value::Object(map) => {
            if let Some(s) = map.get(key).and_then(Value::as_str) {
                if !s.is_empty() {
                    return Some(s.to_string());
                }
            }
            map.values().find_map(|value| find_string_key(value, key))
        }
        Value::Array(items) => items.iter().find_map(|item| find_string_key(item, key)),
        _ => None,
    }
}

fn extract_wiz(html: &str, key: &str) -> Option<String> {
    let needle = format!("\"{key}\":\"");
    let start = html.find(&needle)? + needle.len();
    let rest = &html[start..];
    let end = rest.find('"')?;
    let value = &rest[..end];
    if value.is_empty() { None } else { Some(value.to_string()) }
}

fn find_uuid_near(text: &str, marker: &str) -> Option<String> {
    let mut search_from = 0;
    while let Some(pos) = text[search_from..].find(marker) {
        let at = search_from + pos;
        let window_start = at.saturating_sub(200);
        let window_end = (at + 200).min(text.len());
        let window = &text[window_start..window_end];
        for candidate in window.split(|c: char| !(c.is_ascii_hexdigit() || c == '-')) {
            if candidate.len() == 36 && candidate.matches('-').count() == 4 {
                return Some(candidate.to_string());
            }
        }
        search_from = at + marker.len();
    }
    None
}

fn percent_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}


#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credential_normalization() {
        assert_eq!(cookie_header("abc", "sessionKey"), "sessionKey=abc");
        assert_eq!(cookie_header("a=1; b=2", "x"), "a=1; b=2");
        assert_eq!(cookie_header("Cookie: a=1", "x"), "a=1");
        assert_eq!(
            extract_cookie("foo=1; kimi-auth=eyJ.a.b; bar=2", "kimi-auth").as_deref(),
            Some("eyJ.a.b")
        );
        assert_eq!(extract_token("Bearer tok123", None), "tok123");
        assert_eq!(
            extract_token(r#"{"access_token":"tok9"}"#, None),
            "tok9"
        );
        assert_eq!(
            merge_set_cookies("a=1; b=2", &["b=3; Path=/; HttpOnly".into(), "c=4".into()]),
            "a=1; b=3; c=4"
        );
    }

    #[test]
    fn claude_and_kimi_parsers() {
        let mut sink = Sink::new(None);
        parse_claude_event(
            &json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"hm "}}),
            &mut sink,
        );
        parse_claude_event(
            &json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}),
            &mut sink,
        );
        parse_claude_event(&json!({"completion":"world"}), &mut sink);
        assert_eq!(sink.text, "Hello world");
        assert_eq!(sink.thinking, "hm ");

        let mut sink = Sink::new(None);
        parse_kimi_event(
            &json!({"op":"set","mask":"block.think","block":{"think":{"content":"think "}}}),
            &mut sink,
        );
        parse_kimi_event(
            &json!({"op":"append","mask":"block.text.content","block":{"text":{"content":"Hi"}}}),
            &mut sink,
        );
        parse_kimi_event(
            &json!({"op":"append","mask":"block.text.content","block":{"text":{"content":" there"}}}),
            &mut sink,
        );
        assert_eq!(sink.text, "Hi there");
        assert_eq!(sink.thinking, "think ");
    }

    #[test]
    fn huggingchat_and_perplexity_parsers() {
        let mut sink = Sink::new(None);
        parse_huggingchat_event(&json!({"type":"stream","token":"Hel\0\0"}), &mut sink).unwrap();
        parse_huggingchat_event(&json!({"type":"stream","token":"lo"}), &mut sink).unwrap();
        parse_huggingchat_event(&json!({"type":"finalAnswer","text":"Hello!"}), &mut sink)
            .unwrap();
        assert_eq!(sink.text, "Hello!");
        assert!(parse_huggingchat_event(
            &json!({"type":"status","status":"error","message":"boom"}),
            &mut sink
        )
        .is_err());

        let v = json!({"blocks":[{"markdown_block":{"answer":"Answer [1]"}}]});
        assert_eq!(perplexity_answer(&v).as_deref(), Some("Answer [1]"));
        let inner = json!({"chunks":["A","B"]}).to_string();
        let v = json!({"text": inner});
        assert_eq!(perplexity_answer(&v).as_deref(), Some("AB"));

        let mut sink = Sink::new(None);
        sink.set_text_cumulative("Hello");
        sink.set_text_cumulative("Hello world");
        assert_eq!(sink.text, "Hello world");
    }

    #[test]
    fn batch_b_parsers() {
        let mut sink = Sink::new(None);
        parse_venice_event(&json!({"kind":"content","content":"Hi","reasoning_content":"hm"}), &mut sink);
        assert_eq!(sink.text, "Hi");
        assert_eq!(sink.thinking, "hm");

        let mut sink = Sink::new(None);
        parse_notion_event(&json!({"type":"agent-inference","value":[{"type":"text","content":"prompt"}]}), "prompt", &mut sink);
        assert_eq!(sink.text, "");
        parse_notion_event(&json!({"type":"patch","o":"x","p":["s",0,"value",0,"content"],"v":"Hello"}), "prompt", &mut sink);
        parse_notion_event(&json!({"type":"agent-inference","value":[{"type":"text","content":"Hello world"}]}), "prompt", &mut sink);
        assert_eq!(sink.text, "Hello world");

        let inner = json!([null, ["c_1","r_1"], null, null, [["rc_1", ["Gemini answer"], null]]]).to_string();
        let line = json!([["wrb.fr", null, inner, null, null, null, "generic"]]).to_string();
        let mut sink = Sink::new(None);
        parse_gemini_line(&line, &mut sink);
        assert_eq!(sink.text, "Gemini answer");

        let mut sink = Sink::new(None);
        parse_t3_event(&json!({"type":"text-delta","textDelta":"t3 hi"}), &mut sink);
        assert_eq!(sink.text, "t3 hi");

        assert_eq!(extract_wiz(r#"{"SNlM0e":"abc123","cfb2h":"bl1"}"#, "SNlM0e").as_deref(), Some("abc123"));
        assert_eq!(percent_encode("a b&c"), "a%20b%26c");
        assert_eq!(
            find_uuid_near("validated: \"123e4567-e89b-12d3-a456-426614174000\"", "validated").as_deref(),
            Some("123e4567-e89b-12d3-a456-426614174000")
        );
    }

    #[test]
    fn ready_providers_have_models() {
        for provider in ["claude-web", "kimi-web", "huggingchat", "perplexity-web", "venice-web", "notion-web", "gemini-web", "blackbox-web", "t3-web"] {
            assert!(is_executor_ready(provider), "{provider}");
            assert!(models_for(provider).is_some_and(|m| !m.is_empty()), "{provider}");
            assert!(default_model(provider).is_some(), "{provider}");
        }
        assert!(!is_executor_ready("grok-web"));
    }
}
