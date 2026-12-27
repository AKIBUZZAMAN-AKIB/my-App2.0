//! LLM driver — Anthropic Messages API with streaming and OAuth support.
//!
//! Adapted from openfang's anthropic driver, stripped to essentials.

use crate::types::{
    ContentBlock, Message, MessageContent, Role, StopReason, TokenUsage, ToolCall, ToolDefinition,
};
use async_trait::async_trait;
use futures::StreamExt;
use serde::{Deserialize, Serialize};

// ── Errors ──────────────────────────────────────────────────────────────────

#[derive(Debug, thiserror::Error)]
pub enum LlmError {
    #[error("HTTP error: {0}")]
    Http(String),
    #[error("Network connection error: {0}")]
    Network(String),
    #[error("HTTP request timed out: {0}")]
    Timeout(String),
    #[error("API error ({status}): {message}")]
    Api { status: u16, message: String },
    #[error("Rate limited, retry after {retry_after_ms}ms")]
    RateLimited { retry_after_ms: u64 },
    #[error("Model overloaded, retry after {retry_after_ms}ms")]
    Overloaded { retry_after_ms: u64 },
    #[error("Parse error: {0}")]
    Parse(String),
    #[error("Missing API key: {0}")]
    MissingApiKey(String),
    /// The same failure, carrying the usage the provider had already
    /// reported (and billed) before the turn failed or was cut short.
    /// Without this the error path silently undercounts cost: an
    /// incomplete/error turn still consumed input + output tokens.
    #[error("{source}")]
    WithUsage {
        usage: TokenUsage,
        #[source]
        source: Box<LlmError>,
    },
}

impl LlmError {
    /// Attach provider-reported usage to a failure. Idempotent: zero
    /// usage and an already-wrapped error pass through unchanged.
    /// Inner stream layers wrap first and callers wrap the same
    /// accumulator usage again — that must count once, never add.
    /// A genuinely separate attempt's usage goes through `add_usage`.
    pub fn with_usage(self, usage: TokenUsage) -> LlmError {
        if usage.is_zero() || matches!(self, LlmError::WithUsage { .. }) {
            self
        } else {
            LlmError::WithUsage {
                usage,
                source: Box::new(self),
            }
        }
    }

    /// Add a SEPARATE attempt's billed usage to this failure (explicit
    /// opt-in; `with_usage` never adds). Zero usage is a no-op.
    pub fn add_usage(self, usage: TokenUsage) -> LlmError {
        if usage.is_zero() {
            self
        } else if let LlmError::WithUsage { usage: mut existing, source } = self {
            existing.add(&usage);
            LlmError::WithUsage { usage: existing, source }
        } else {
            LlmError::WithUsage {
                usage,
                source: Box::new(self),
            }
        }
    }

    /// Usage billed before this failure, when the provider reported it.
    pub fn usage(&self) -> Option<TokenUsage> {
        match self {
            LlmError::WithUsage { usage, .. } => Some(usage.clone()),
            _ => None,
        }
    }

    /// The underlying failure, unwrapping any usage carrier.
    pub fn root(&self) -> &LlmError {
        match self {
            LlmError::WithUsage { source, .. } => source.root(),
            other => other,
        }
    }

    pub fn is_retryable(&self) -> bool {
        if let LlmError::WithUsage { source, .. } = self {
            return source.is_retryable();
        }
        match self {
            LlmError::RateLimited { .. }
            | LlmError::Overloaded { .. }
            | LlmError::Network(_)
            | LlmError::Timeout(_) => true,
            LlmError::Api { status, .. } => {
                matches!(*status, 408 | 425 | 500 | 502 | 503 | 504 | 520..=599)
            }
            LlmError::Http(message) => {
                let message = message.to_lowercase();
                message.contains("timeout")
                    || message.contains("temporarily unavailable")
                    || message.contains("connection reset")
            }
            _ => false,
        }
    }

    pub fn status_code(&self) -> Option<u16> {
        if let LlmError::WithUsage { source, .. } = self {
            return source.status_code();
        }
        match self {
            LlmError::Api { status, .. } => Some(*status),
            LlmError::RateLimited { .. } => Some(429),
            LlmError::Overloaded { .. } => Some(529),
            _ => None,
        }
    }
}

// ── Request / Response ──────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct CompletionRequest {
    pub model: String,
    pub messages: Vec<Message>,
    pub tools: Vec<ToolDefinition>,
    pub max_tokens: u32,
    pub temperature: f32,
    pub system: Option<String>,
    /// Ask for as little hidden reasoning as the provider allows. Set for
    /// structured background calls (the memory summarizer), where a reasoning
    /// model can otherwise spend the whole output budget thinking and return
    /// no answer (`finish_reason: length`). Each driver maps it to its own
    /// control, or ignores it where the API has none.
    pub minimal_reasoning: bool,
}

#[derive(Debug, Clone)]
pub struct CompletionResponse {
    pub content: Vec<ContentBlock>,
    pub stop_reason: StopReason,
    pub tool_calls: Vec<ToolCall>,
    pub usage: TokenUsage,
    /// Concrete model ID reported by a gateway/router, when available.
    pub model: Option<String>,
}

impl CompletionResponse {
    pub fn text(&self) -> String {
        self.content
            .iter()
            .filter_map(|b| match b {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }
}

// ── Stream events (for callback dispatch) ───────────────────────────────────

#[derive(Debug, Clone)]
pub enum StreamEvent {
    TextDelta(String),
    ThinkingDelta(String),
    ToolUseStart {
        id: String,
        name: String,
    },
    /// A piece of a tool call's JSON arguments as the provider streams them
    /// (Anthropic `input_json_delta`, OpenAI `tool_calls[].function.arguments`,
    /// Responses `function_call_arguments.delta`). Always after the call's
    /// `ToolUseStart`, in order; joined they are the arguments `ToolUseEnd`
    /// carries parsed. Providers that send whole calls send no deltas.
    ToolInputDelta {
        id: String,
        name: String,
        delta: String,
    },
    ToolUseEnd {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    WebSearchStart {
        query: String,
    },
    WebSearchComplete {
        results_count: u32,
    },
    MessageDone(CompletionResponse),
}

// ── Driver trait ────────────────────────────────────────────────────────────

#[async_trait]
pub trait LlmDriver: Send + Sync {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError>;

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError>;
}

pub(crate) fn emit_buffered_response(
    response: &CompletionResponse,
    on_event: &(dyn Fn(StreamEvent) + Send + Sync),
) {
    let text = response.text();
    if !text.is_empty() {
        on_event(StreamEvent::TextDelta(text));
    }
    for call in &response.tool_calls {
        on_event(StreamEvent::ToolUseStart {
            id: call.id.clone(),
            name: call.name.clone(),
        });
        on_event(StreamEvent::ToolUseEnd {
            id: call.id.clone(),
            name: call.name.clone(),
            input: call.input.clone(),
        });
    }
    on_event(StreamEvent::MessageDone(response.clone()));
}

/// Take at most `max_bytes` from `s` without splitting a UTF-8 character.
/// `&s[..n]` panics when the cut lands mid-character, which any non-ASCII
/// error body can trigger.
/// Hard cap for a non-streaming provider body (R-03).
pub(crate) const MAX_RESPONSE_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Hard cap for accumulated streamed text/arguments (R-03).
pub(crate) const MAX_ACCUMULATED_CHARS: usize = 8_000_000;

/// Read a response body with a hard byte cap: Content-Length pre-check,
/// then streaming accumulation that stops at the cap instead of buffering
/// an unbounded (buggy/malicious gateway) body into phone memory.
pub(crate) async fn read_body_capped(resp: reqwest::Response) -> Result<String, LlmError> {
    if let Some(len) = resp.content_length() {
        if len > MAX_RESPONSE_BODY_BYTES as u64 {
            return Err(LlmError::Http(format!(
                "provider response is {len} bytes, over the {MAX_RESPONSE_BODY_BYTES}-byte safety limit"
            )));
        }
    }
    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(map_transport_error)?;
        if buf.len() + chunk.len() > MAX_RESPONSE_BODY_BYTES {
            return Err(LlmError::Http(format!(
                "provider response exceeded the {MAX_RESPONSE_BODY_BYTES}-byte safety limit"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf)
        .map_err(|e| LlmError::Parse(format!("provider response is not valid UTF-8: {e}")))
}

/// Saturating u64 -> u32 for provider-reported usage (R-10).
pub(crate) fn clamp_u32(v: u64) -> u32 {
    v.min(u32::MAX as u64) as u32
}

pub(crate) fn safe_excerpt(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub(crate) fn map_transport_error(error: reqwest::Error) -> LlmError {
    let message = error.to_string();
    let lowered = message.to_ascii_lowercase();
    if error.is_timeout() {
        LlmError::Timeout(message)
    } else if error.is_connect()
        && !lowered.contains("certificate")
        && !lowered.contains("tls")
        && !lowered.contains("invalid peer")
    {
        // DNS/connect/reset failures are transient network failures. Do not
        // classify TLS certificate errors as retryable; that would conceal a
        // permanent trust/configuration error behind provider failover.
        LlmError::Network(message)
    } else {
        LlmError::Http(message)
    }
}

/// Parse a `Retry-After` header: either delta-seconds or an HTTP date.
pub(crate) fn parse_retry_after_ms(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    let raw = headers.get(reqwest::header::RETRY_AFTER)?.to_str().ok()?;
    if let Ok(seconds) = raw.trim().parse::<u64>() {
        return Some(seconds.saturating_mul(1000).min(300_000));
    }
    let when = chrono::DateTime::parse_from_rfc2822(raw.trim()).ok()?;
    let delta = when.timestamp_millis() - chrono::Utc::now().timestamp_millis();
    if delta > 0 {
        Some((delta as u64).min(300_000))
    } else {
        None
    }
}

fn llm_client() -> reqwest::Client {
    crate::runtime_config::provider_client_builder()
        .redirect(crate::runtime_config::credential_redirect_policy())
        .connect_timeout(std::time::Duration::from_secs(15))
        // R-04: idle (per-read) timeout, not a total deadline — a healthy
        // long generation that keeps streaming must not be killed at 120s
        // and retried (and billed) from scratch.
        .read_timeout(std::time::Duration::from_secs(180))
        .build()
        .unwrap_or_else(|_| {
            crate::runtime_config::provider_client_builder()
                .build()
                .unwrap_or_else(|_| reqwest::Client::new())
        })
}

// ── Anthropic Driver ────────────────────────────────────────────────────────

pub struct AnthropicDriver {
    api_key: String,
    is_oauth: bool,
    bearer_auth: bool,
    base_url: String,
    client: reqwest::Client,
    streaming_supported: bool,
}

fn collect_system_prompt(req: &CompletionRequest) -> (String, bool) {
    let mut system = req.system.clone().unwrap_or_default();
    let mut present = req.system.is_some();
    for message in req
        .messages
        .iter()
        .filter(|message| message.role == Role::System)
    {
        let extra = match &message.content {
            MessageContent::Text(text) => text.clone(),
            MessageContent::Blocks(blocks) => blocks
                .iter()
                .filter_map(|block| match block {
                    ContentBlock::Text { text } => Some(text.as_str()),
                    _ => None,
                })
                .collect::<String>(),
        };
        if !extra.is_empty() {
            if !system.is_empty() {
                system.push('\n');
            }
            system.push_str(&extra);
            present = true;
        }
    }
    (system, present)
}

impl AnthropicDriver {
    pub fn new(api_key: String, base_url: Option<String>) -> Self {
        Self::with_bearer_auth(api_key, base_url, false)
    }

    pub fn with_bearer_auth(api_key: String, base_url: Option<String>, bearer_auth: bool) -> Self {
        let base_url = base_url.unwrap_or_else(|| "https://api.anthropic.com".to_string());
        // The Claude-Code identity headers, the `anthropic-beta` flags and the
        // `web_search_20250305` *server* tool are Anthropic-first-party only.
        // This driver also serves OpenRouter, which rejects the unknown server
        // tool and the beta headers — so an OAuth-shaped key pointed at
        // OpenRouter failed every request. Gate the extras on the host, not just
        // on the key prefix.
        let is_anthropic_host = base_url.contains("api.anthropic.com");
        let is_oauth = api_key.starts_with("sk-ant-oat") && is_anthropic_host;
        Self {
            api_key,
            is_oauth,
            bearer_auth,
            base_url,
            client: llm_client(),
            streaming_supported: true,
        }
    }

    pub fn with_streaming_support(mut self, supported: bool) -> Self {
        self.streaming_supported = supported;
        self
    }

    /// Claude Code OAuth: the stored token is an OAuth access token even
    /// when its prefix is not the usual `sk-ant-oat`, so select the Bearer
    /// + Claude Code identity path explicitly.
    pub fn with_oauth(api_key: String, base_url: Option<String>) -> Self {
        let mut driver = Self::with_bearer_auth(api_key, base_url, true);
        driver.is_oauth = true;
        driver
    }

    fn build_request(&self, req: &CompletionRequest, stream: bool) -> reqwest::RequestBuilder {
        let url = if self.base_url.trim_end_matches('/').ends_with("/v1") {
            format!("{}/messages", self.base_url.trim_end_matches('/'))
        } else {
            format!("{}/v1/messages", self.base_url.trim_end_matches('/'))
        };
        let mut builder = self.client.post(&url);

        // OAuth: full Claude Code identity (must match pi-ai/anthropic.ts exactly)
        if self.is_oauth {
            builder = builder
                .header("Authorization", format!("Bearer {}", self.api_key))
                .header(
                    "anthropic-beta",
                    "claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14",
                )
                .header("user-agent", "claude-cli/2.1.75")
                .header("x-app", "cli")
                .header("accept", "application/json")
                .header("anthropic-dangerous-direct-browser-access", "true");
        } else if self.bearer_auth {
            if !self.api_key.trim().is_empty() {
                builder = builder.header("Authorization", format!("Bearer {}", self.api_key));
            }
        } else if !self.api_key.trim().is_empty() {
            builder = builder.header("x-api-key", &self.api_key);
        }

        builder = builder
            .header("anthropic-version", "2023-06-01")
            .header("content-type", "application/json");

        let mut api_tools: Vec<ApiToolEntry> = req
            .tools
            .iter()
            .map(|t| {
                ApiToolEntry::ClientTool(ApiTool {
                    name: t.name.clone(),
                    description: t.description.clone(),
                    input_schema: t.input_schema.clone(),
                })
            })
            .collect();

        // Inject web_search server tool when using OAuth
        if self.is_oauth {
            // Remove any client-side tool named "web_search" to avoid duplicate name error
            api_tools.retain(|t| match t {
                ApiToolEntry::ClientTool(ct) => ct.name != "web_search",
                _ => true,
            });
            api_tools.push(ApiToolEntry::ServerTool(serde_json::json!({
                "type": "web_search_20250305",
                "name": "web_search",
                "max_uses": 8
            })));
        }

        // Role::System transcript items are also folded into Anthropic's
        // dedicated `system` field. This is required for persisted rolling
        // context summaries; Messages API has no system role in `messages`.
        let (system_text, has_system) = collect_system_prompt(req);
        // OAuth: system prompt must be an array of {type:"text",text:...}
        // objects with Claude Code identity first (matches pi-ai/anthropic.ts).
        let system_value = if self.is_oauth {
            let mut blocks = vec![
                serde_json::json!({"type": "text", "text": "You are Claude Code, Anthropic's official CLI for Claude."}),
            ];
            if !system_text.is_empty() {
                blocks.push(serde_json::json!({"type": "text", "text": system_text}));
            }
            Some(serde_json::json!(blocks))
        } else if has_system {
            Some(serde_json::json!(system_text))
        } else {
            None
        };

        let body = ApiRequest {
            model: req.model.clone(),
            max_tokens: req.max_tokens,
            system: system_value,
            messages: req
                .messages
                .iter()
                .filter(|m| m.role != Role::System)
                .map(convert_message)
                .collect(),
            tools: api_tools,
            // Newer Claude thinking models reject temperature outright;
            // omit it for those instead of failing every request.
            temperature: if req.temperature > 0.0
                && !OpenAiDriver::model_rejects_temperature(&req.model)
            {
                Some(req.temperature)
            } else {
                None
            },
            stream,
        };

        builder.json(&body)
    }

    /// `retry_after` comes from the response's `Retry-After` header when we have
    /// it. Previously this was hardcoded to 5 s, so a server asking for 60 s was
    /// hammered twelve times inside its own cool-off window — which on most
    /// providers extends the rate limit instead of clearing it.
    fn handle_error_response_with_retry_after(
        &self,
        status: u16,
        body: &str,
        retry_after: Option<u64>,
    ) -> LlmError {
        if status == 429 {
            return LlmError::RateLimited {
                retry_after_ms: retry_after.unwrap_or(5_000),
            };
        }
        if status == 529 {
            return LlmError::Overloaded {
                retry_after_ms: retry_after.unwrap_or(5_000),
            };
        }
        let message = serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(String::from))
            .unwrap_or_else(|| safe_excerpt(body, 1_000).to_string());
        LlmError::Api { status, message }
    }
}

#[async_trait]
impl LlmDriver for AnthropicDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let resp = self
            .build_request(req, false)
            .send()
            .await
            .map_err(map_transport_error)?;

        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = read_body_capped(resp).await?;

        if status != 200 {
            return Err(self.handle_error_response_with_retry_after(status, &body, retry_after));
        }

        let api_resp: ApiResponse = serde_json::from_str(&body)
            .map_err(|e| LlmError::Parse(format!("{}: {}", e, safe_excerpt(&body, 200))))?;

        parse_api_response(api_resp)
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        if !self.streaming_supported {
            let response = self.complete(req).await?;
            emit_buffered_response(&response, on_event);
            return Ok(response);
        }
        let resp = self
            .build_request(req, true)
            .send()
            .await
            .map_err(map_transport_error)?;

        let status = resp.status().as_u16();
        if status != 200 {
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = read_body_capped(resp).await?;
            return Err(self.handle_error_response_with_retry_after(status, &body, retry_after));
        }

        let mut stream = resp.bytes_stream();
        // Raw bytes, not a String: a chunk may end mid-character (see
        // `find_frame_end_bytes`). Decode per complete frame instead.
        let mut buf: Vec<u8> = Vec::new();
        let mut accum = StreamAccumulator::new();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk
                .map_err(map_transport_error)
                .map_err(|e| e.with_usage(accum.usage()))?;
            buf.extend_from_slice(&bytes);

            // Process complete SSE frames.
            //
            // The separator used to be hardcoded to "\n\n". Per the SSE spec a
            // frame may equally end with CRLF ("\r\n\r\n"), and plenty of
            // proxies/CDNs rewrite line endings — against such a stream no frame
            // ever matched, so the entire response was silently discarded while
            // `buf` grew without bound until the process ran out of memory.
            // Handle both terminators and cap the buffer.
            while let Some((pos, sep_len)) = find_frame_end_bytes(&buf) {
                // R-02: same strict SSE parsing as the OpenAI path — strict
                // UTF-8, multi-line `data:` joined, invalid JSON is an
                // error, never a silently dropped delta.
                let frame_bytes: Vec<u8> = buf.drain(..pos + sep_len).collect();
                let frame = std::str::from_utf8(&frame_bytes[..pos])
                    .map_err(|error| {
                        LlmError::Parse(format!(
                            "provider SSE frame is not valid UTF-8: {error}"
                        ))
                        .with_usage(accum.usage())
                    })?
                    .to_string();
                if let Some(json) = parse_sse_data_frame(&frame)
                    .map_err(|e| e.with_usage(accum.usage()))?
                {
                    accum
                        .process_sse(&json, on_event)
                        .map_err(|e| e.with_usage(accum.usage()))?;
                }
            }

            // Defensive cap: a server that never emits a frame separator must
            // not be able to exhaust memory on a phone.
            if buf.len() > MAX_SSE_BUFFER_BYTES {
                return Err(LlmError::Http(format!(
                    "SSE buffer exceeded {} bytes without a complete frame — malformed stream",
                    MAX_SSE_BUFFER_BYTES
                ))
                .with_usage(accum.usage()));
            }
        }

        // R-02: dispatch a final frame that arrived without its blank-line
        // separator instead of discarding it.
        if buf.iter().any(|byte| !byte.is_ascii_whitespace()) {
            let frame = std::str::from_utf8(&buf)
                .map_err(|error| {
                    LlmError::Parse(format!("provider SSE tail is not valid UTF-8: {error}"))
                        .with_usage(accum.usage())
                })?
                .to_string();
            if let Some(json) =
                parse_sse_data_frame(&frame).map_err(|e| e.with_usage(accum.usage()))?
            {
                accum
                    .process_sse(&json, on_event)
                    .map_err(|e| e.with_usage(accum.usage()))?;
            }
        }
        let response = accum.finish()?;
        on_event(StreamEvent::MessageDone(response.clone()));
        Ok(response)
    }
}

/// Largest amount of un-parsed SSE text we are willing to hold.
pub(crate) const MAX_SSE_BUFFER_BYTES: usize = 8 * 1024 * 1024;

/// Locate the end of the first complete SSE frame in a RAW BYTE buffer.
///
/// Why bytes and not `&str`: a chunk boundary can fall in the middle of a
/// multi-byte UTF-8 character. Decoding each chunk on its own with
/// `String::from_utf8_lossy` replaces the split halves with U+FFFD, so the
/// character is destroyed before it is ever parsed — verified: the Bangla word
/// "আমি" split after 2 bytes decodes to "\u{fffd}\u{fffd}মি". Every non-ASCII
/// script (Bangla, Arabic, CJK, and emoji) corrupts at random points in a
/// stream. Accumulating bytes and decoding only whole frames keeps characters
/// intact across chunk boundaries.
///
/// Returns the byte offset of the separator plus its length, handling both
/// "\n\n" (LF) and "\r\n\r\n" (CRLF) terminators.
pub(crate) fn find_frame_end_bytes(buf: &[u8]) -> Option<(usize, usize)> {
    // LF, CRLF, and mixed terminators (a proxy rewriting only some line
    // endings must not stall the stream until the buffer cap).
    let mut best: Option<(usize, usize)> = None;
    for (sep, len) in [
        (&b"\r\n\r\n"[..], 4usize),
        (&b"\n\r\n"[..], 3),
        (&b"\r\n\n"[..], 3),
        (&b"\n\n"[..], 2),
    ] {
        if let Some(pos) = buf.windows(len).position(|w| w == sep) {
            if best.map_or(true, |(b, _)| pos < b) {
                best = Some((pos, len));
            }
        }
    }
    best
}

// ── OpenAI Driver ───────────────────────────────────────────────────────────
//
// `create_driver` previously only knew "anthropic" and "openrouter", yet
// `default_model("openai")` returned "gpt-4o" and `workspace::get_models_json`
// advertised a full OpenAI model list. Selecting OpenAI in the UI therefore
// always died with "Unsupported provider: openai". This is a real
// implementation of the Chat Completions API, translating between the engine's
// Anthropic-shaped types and OpenAI's wire format.

pub struct OpenAiDriver {
    api_key: String,
    base_url: String,
    client: reqwest::Client,
    use_max_completion_tokens: bool,
    include_stream_usage: bool,
    completion_path: String,
    streaming_supported: bool,
    replay_reasoning_content: bool,
    reasoning_dialect: ReasoningDialect,
    extra_headers: Vec<(String, String)>,
    forced_stream: bool,
    omit_max_tokens: bool,
}

/// How an OpenAI-shaped endpoint takes a request for less reasoning
/// (`CompletionRequest::minimal_reasoning`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReasoningDialect {
    /// No documented control: nothing is sent (OVHcloud vLLM, other hosts).
    #[default]
    None,
    /// OpenRouter's unified `reasoning` object, also accepted by the Kilo
    /// gateway: `{"effort": "none"}` turns reasoning off where the model
    /// allows it (https://openrouter.ai/docs/use-cases/reasoning-tokens).
    OpenRouter,
    /// OpenAI Chat Completions `reasoning_effort`, only for reasoning models
    /// (https://platform.openai.com/docs/api-reference/chat/create).
    OpenAi,
}

impl OpenAiDriver {
    /// First-party OpenAI defaults. Other Chat Completions gateways should use
    /// `with_compat_options`, since many only accept the standard `max_tokens`.
    pub fn new(api_key: String, base_url: Option<String>) -> Self {
        Self::with_compat_options(api_key, base_url, true, true)
    }

    pub fn with_compat_options(
        api_key: String,
        base_url: Option<String>,
        use_max_completion_tokens: bool,
        include_stream_usage: bool,
    ) -> Self {
        Self::with_endpoint_options(
            api_key,
            base_url,
            use_max_completion_tokens,
            include_stream_usage,
            "chat/completions",
        )
    }

    /// Configure the request path independently of the API root for an
    /// OpenAI-shaped gateway with a documented nonstandard completion path.
    pub fn with_endpoint_options(
        api_key: String,
        base_url: Option<String>,
        use_max_completion_tokens: bool,
        include_stream_usage: bool,
        completion_path: &str,
    ) -> Self {
        let completion_path = completion_path.trim_matches('/');
        Self {
            api_key,
            base_url: base_url.unwrap_or_else(|| "https://api.openai.com/v1".to_string()),
            client: llm_client(),
            use_max_completion_tokens,
            include_stream_usage,
            completion_path: if completion_path.is_empty() {
                "chat/completions".into()
            } else {
                completion_path.into()
            },
            streaming_supported: true,
            replay_reasoning_content: false,
            reasoning_dialect: if use_max_completion_tokens {
                ReasoningDialect::OpenAi
            } else {
                ReasoningDialect::None
            },
            extra_headers: Vec::new(),
            forced_stream: false,
            omit_max_tokens: false,
        }
    }

    /// Provider-required headers beyond Bearer auth (Copilot integration
    /// id, CodeBuddy fingerprint + X-API-Key, Kimi device identity, ...).
    pub fn with_extra_headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.extra_headers = headers;
        self
    }

    /// Some OAuth gateways (CodeBuddy) reject non-streaming requests:
    /// complete() then aggregates the stream instead of posting stream:false.
    pub fn with_forced_stream(mut self, forced: bool) -> Self {
        self.forced_stream = forced;
        self
    }

    pub fn with_omit_max_tokens(mut self, omit: bool) -> Self {
        self.omit_max_tokens = omit;
        self
    }

    /// Some OpenAI-shaped gateways implement only the non-streaming completion
    /// endpoint. Keep the request/response wire shape but emit its completed
    /// result as one final delta to the Native Agent event stream.
    pub fn with_streaming_support(mut self, supported: bool) -> Self {
        self.streaming_supported = supported;
        self
    }

    /// Replay each stored assistant thinking block as the OpenAI-style
    /// `reasoning_content` field on that assistant message.
    ///
    /// Kilo's gateway (a vLLM-style reasoning parser) REQUIRES this: replaying
    /// earlier assistant messages without the reasoning they produced fails
    /// the whole request with HTTP 400 "Missing required parameter:
    /// 'messages[N].reasoning_content'". Other gateways either ignore the
    /// field or reject it (DeepSeek documents that reasoning_content must NOT
    /// be sent back), so this is opt-in per provider, and the field is only
    /// emitted for assistant messages that actually carry a thinking block.
    pub fn with_reasoning_replay(mut self, enabled: bool) -> Self {
        self.replay_reasoning_content = enabled;
        self
    }

    pub fn with_reasoning_dialect(mut self, dialect: ReasoningDialect) -> Self {
        self.reasoning_dialect = dialect;
        self
    }

    /// Adds the provider's control for less reasoning to a built body.
    pub(crate) fn apply_reasoning_hint(
        body: &mut serde_json::Value,
        req: &CompletionRequest,
        dialect: ReasoningDialect,
    ) {
        if !req.minimal_reasoning {
            return;
        }
        match dialect {
            ReasoningDialect::None => {}
            ReasoningDialect::OpenRouter => {
                body["reasoning"] = serde_json::json!({ "effort": "none" });
            }
            ReasoningDialect::OpenAi => {
                if Self::is_reasoning_model(&req.model) {
                    body["reasoning_effort"] = serde_json::json!("low");
                }
            }
        }
    }

    /// Translate the engine's Anthropic-style messages into OpenAI messages.
    ///
    /// The shapes differ in two important ways:
    ///  * tool *calls* live in `assistant.tool_calls`, not as content blocks;
    ///  * tool *results* are their own `role: "tool"` messages keyed by
    ///    `tool_call_id`, rather than user content blocks.
    fn convert_messages(
        req: &CompletionRequest,
        replay_reasoning_content: bool,
    ) -> Vec<serde_json::Value> {
        let mut out: Vec<serde_json::Value> = Vec::new();

        if let Some(system) = req.system.as_ref().filter(|s| !s.is_empty()) {
            out.push(serde_json::json!({ "role": "system", "content": system }));
        }

        for message in &req.messages {
            let role = match message.role {
                Role::User | Role::Context => "user",
                Role::Assistant => "assistant",
                Role::System => "system",
            };

            match &message.content {
                MessageContent::Text(text) => {
                    out.push(serde_json::json!({ "role": role, "content": text }));
                }
                MessageContent::Blocks(blocks) => {
                    let mut text_parts: Vec<String> = Vec::new();
                    // Image inputs (user role only): sent as an array content
                    // with image_url data URLs, the OpenAI-compatible shape.
                    let mut image_parts: Vec<serde_json::Value> = Vec::new();
                    let mut reasoning_parts: Vec<String> = Vec::new();
                    let mut tool_calls: Vec<serde_json::Value> = Vec::new();
                    // Emitted after the assistant message they belong to.
                    let mut tool_messages: Vec<serde_json::Value> = Vec::new();

                    for block in blocks {
                        match block {
                            ContentBlock::Text { text } => text_parts.push(text.clone()),
                            ContentBlock::Thinking { thinking } => {
                                // Opt-in (Kilo): the gateway demands the exact
                                // reasoning_content it produced on that
                                // assistant message be replayed with it. Empty
                                // blocks are skipped — an empty field could
                                // trip the same 400 we are fixing here.
                                if replay_reasoning_content && !thinking.is_empty() {
                                    reasoning_parts.push(thinking.clone());
                                }
                            }
                            ContentBlock::ToolUse {
                                id, name, input, ..
                            } => {
                                tool_calls.push(serde_json::json!({
                                    "id": id,
                                    "type": "function",
                                    "function": {
                                        "name": name,
                                        "arguments": input.to_string(),
                                    }
                                }));
                            }
                            ContentBlock::ToolResult {
                                tool_use_id,
                                content,
                                ..
                            } => {
                                tool_messages.push(serde_json::json!({
                                    "role": "tool",
                                    "tool_call_id": tool_use_id,
                                    "content": content,
                                }));
                            }
                            ContentBlock::Image { media_type, data } => {
                                if role == "user" {
                                    image_parts.push(serde_json::json!({
                                        "type": "image_url",
                                        "image_url": { "url": format!("data:{};base64,{}", media_type, data) }
                                    }));
                                }
                            }
                            ContentBlock::ServerToolUse { .. }
                            | ContentBlock::WebSearchToolResult { .. } => {}
                        }
                    }

                    if !image_parts.is_empty() {
                        // Tool results first (they answer the previous
                        // assistant turn), then the multimodal user message.
                        out.extend(tool_messages.drain(..));
                        let mut content: Vec<serde_json::Value> = Vec::new();
                        if !text_parts.is_empty() {
                            content.push(serde_json::json!({ "type": "text", "text": text_parts.join("\n\n") }));
                        }
                        content.extend(image_parts);
                        out.push(serde_json::json!({ "role": role, "content": content }));
                        continue;
                    }

                    let has_text = !text_parts.is_empty();
                    if has_text || !tool_calls.is_empty() {
                        let mut msg = serde_json::Map::new();
                        msg.insert("role".into(), serde_json::json!(role));
                        msg.insert(
                            "content".into(),
                            if has_text {
                                serde_json::json!(text_parts.join(""))
                            } else {
                                serde_json::Value::Null
                            },
                        );
                        if !tool_calls.is_empty() {
                            msg.insert("tool_calls".into(), serde_json::json!(tool_calls));
                        }
                        if role == "assistant" && !reasoning_parts.is_empty() {
                            msg.insert(
                                "reasoning_content".into(),
                                serde_json::json!(reasoning_parts.join("")),
                            );
                        }
                        out.push(serde_json::Value::Object(msg));
                    }
                    out.extend(tool_messages);
                }
            }
        }
        out
    }

    /// Families whose sampling parameters are fixed by the server.
    ///
    /// Matched as PREFIXES so dated builds (`o4-mini-2025-04-16`) and new
    /// members of a family are covered without a code change. Erring toward
    /// omission is deliberate: dropping `temperature` for a model that would
    /// have accepted it costs one setting, whereas sending it to a model that
    /// refuses it fails the whole request.
    /// Models that reject a `temperature` field: OpenAI reasoning families
    /// plus Claude thinking/newer Claude models (also via Copilot, where
    /// the same ids arrive on the OpenAI-shaped wire).
    pub(crate) fn model_rejects_temperature(model: &str) -> bool {
        if Self::is_reasoning_model(model) {
            return true;
        }
        let name = model
            .rsplit('/')
            .next()
            .unwrap_or(model)
            .to_ascii_lowercase();
        if name.contains("-thinking") || name.ends_with("thinking") {
            return true;
        }
        const CLAUDE_FIXED_SAMPLING: [&str; 8] = [
            "claude-opus-4-7",
            "claude-opus-4.7",
            "claude-sonnet-4-7",
            "claude-sonnet-4.7",
            "claude-opus-5",
            "claude-sonnet-5",
            "claude-haiku-5",
            "claude-fable-5",
        ];
        CLAUDE_FIXED_SAMPLING
            .iter()
            .any(|p| name == *p || name.starts_with(&format!("{}-", p)) || name.starts_with(&format!("{}.", p)))
    }

    pub(crate) fn is_reasoning_model(model: &str) -> bool {
        // Tolerate an `openai/` (OpenRouter-style) prefix on the model id.
        let name = model.rsplit('/').next().unwrap_or(model);
        const FIXED_SAMPLING_PREFIXES: [&str; 6] = ["o1", "o3", "o4", "gpt-5", "gpt-6", "gpt-6.1"];
        FIXED_SAMPLING_PREFIXES
            .iter()
            .any(|p| name == *p || name.starts_with(&format!("{}-", p)))
    }

    pub(crate) fn build_body(
        req: &CompletionRequest,
        stream: bool,
        use_max_completion_tokens: bool,
        include_stream_usage: bool,
        replay_reasoning_content: bool,
    ) -> serde_json::Value {
        let tools: Vec<serde_json::Value> = req
            .tools
            .iter()
            .map(|t| {
                serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    }
                })
            })
            .collect();

        // Reasoning models (o1/o3/o4, gpt-5*) reject `temperature` outright with
        // HTTP 400 `unsupported_value` unless it is exactly the default of 1 —
        // and some endpoints reject the field's mere presence. Sending it would
        // fail EVERY request to `o4-mini`, which `get_models_json()` advertises.
        // Omit rather than rewrite: substituting 1.0 would silently invent a
        // value the caller never chose.
        let reasoning_model = Self::model_rejects_temperature(&req.model);

        let mut body = serde_json::json!({
            "model": req.model,
            "messages": Self::convert_messages(req, replay_reasoning_content),
            "max_tokens": req.max_tokens,
            "stream": stream,
        });
        if use_max_completion_tokens {
            body.as_object_mut().unwrap().remove("max_tokens");
            body["max_completion_tokens"] = serde_json::json!(req.max_tokens);
        }
        if !reasoning_model {
            body["temperature"] = serde_json::json!(req.temperature);
        }
        if stream && include_stream_usage {
            body["stream_options"] = serde_json::json!({ "include_usage": true });
        }
        if !tools.is_empty() {
            body["tools"] = serde_json::json!(tools);
            body["tool_choice"] = serde_json::json!("auto");
        }
        body
    }

    fn build_request(&self, req: &CompletionRequest, stream: bool) -> reqwest::RequestBuilder {
        let mut builder = self
            .client
            .post(format!(
                "{}/{}",
                self.base_url.trim_end_matches('/'),
                self.completion_path
            ))
            .header("content-type", "application/json");
        if !self.api_key.is_empty() {
            builder = builder.header("Authorization", format!("Bearer {}", self.api_key));
        }
        for (key, value) in &self.extra_headers {
            builder = builder.header(key, value);
        }
        let mut body = Self::build_body(
            req,
            stream,
            self.use_max_completion_tokens,
            self.include_stream_usage,
            self.replay_reasoning_content,
        );
        if self.omit_max_tokens {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("max_tokens");
                obj.remove("max_completion_tokens");
            }
        }
        Self::apply_reasoning_hint(&mut body, req, self.reasoning_dialect);
        builder.json(&body)
    }

    fn error_from(status: u16, body: &str, retry_after: Option<u64>) -> LlmError {
        if status == 429 {
            return LlmError::RateLimited {
                retry_after_ms: retry_after.unwrap_or(5_000),
            };
        }
        if status == 503 || status == 529 {
            return LlmError::Overloaded {
                retry_after_ms: retry_after.unwrap_or(5_000),
            };
        }
        let message = serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v["error"]["message"].as_str().map(String::from))
            .unwrap_or_else(|| safe_excerpt(body, 1_000).to_string());
        LlmError::Api { status, message }
    }

    /// Deliberate gateway tolerance (R-01): some OpenAI-compatible gateways
    /// omit `finish_reason` entirely; a complete-JSON tool call is then
    /// accepted as ToolUse. Explicit truncation signals (`length`,
    /// `content_filter`, in-band errors) still error in the caller.
    fn finish_reason_to_stop(reason: Option<&str>, has_tools: bool) -> StopReason {
        match reason {
            Some("tool_calls") | Some("function_call") => StopReason::ToolUse,
            Some("length") => StopReason::MaxTokens,
            Some("stop") if has_tools => StopReason::ToolUse,
            Some("stop") => StopReason::EndTurn,
            None if has_tools => StopReason::ToolUse,
            _ => StopReason::EndTurn,
        }
    }

    pub(crate) fn build_response(
        text: String,
        tool_calls: Vec<ToolCall>,
        finish_reason: Option<&str>,
        usage: TokenUsage,
        model: Option<String>,
        reasoning: Option<String>,
    ) -> CompletionResponse {
        let mut content: Vec<ContentBlock> = Vec::new();
        if let Some(thinking) = reasoning.filter(|text| !text.is_empty()) {
            content.push(ContentBlock::Thinking { thinking });
        }
        if !text.is_empty() {
            content.push(ContentBlock::Text { text });
        }
        for call in &tool_calls {
            content.push(ContentBlock::ToolUse {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
                provider_metadata: None,
            });
        }
        CompletionResponse {
            stop_reason: Self::finish_reason_to_stop(finish_reason, !tool_calls.is_empty()),
            content,
            tool_calls,
            usage,
            model,
        }
    }

    fn usage_from(value: &serde_json::Value) -> TokenUsage {
        let input = clamp_u32(value["prompt_tokens"].as_u64().unwrap_or(0));
        let output = clamp_u32(value["completion_tokens"].as_u64().unwrap_or(0));
        // Prompt-cache breakdown. OpenAI reports reads as
        // `prompt_tokens_details.cached_tokens` (a subset of prompt_tokens)
        // and writes, where reported at all, as `cache_write_tokens` in the
        // same details object; Anthropic-shaped gateways behind an
        // OpenAI-compatible endpoint use the top-level
        // `cache_read_input_tokens` / `cache_creation_input_tokens` names.
        // Accept both spellings so billed-cost accounting sees the cache
        // whichever dialect answered.
        let details = &value["prompt_tokens_details"];
        let cache_read = details["cached_tokens"]
            .as_u64()
            .or_else(|| value["cache_read_input_tokens"].as_u64())
            .unwrap_or(0);
        let cache_write = details["cache_write_tokens"]
            .as_u64()
            .or_else(|| details["cache_creation_tokens"].as_u64())
            .or_else(|| value["cache_creation_input_tokens"].as_u64())
            .unwrap_or(0);
        TokenUsage {
            input_tokens: input,
            output_tokens: output,
            total_tokens: value["total_tokens"]
                .as_u64()
                .map(clamp_u32)
                .unwrap_or_else(|| input.saturating_add(output)),
            cache_read_tokens: clamp_u32(cache_read),
            cache_write_tokens: clamp_u32(cache_write),
        }
    }
}

pub(crate) fn parse_openai_tool_call(call: &serde_json::Value) -> Result<ToolCall, LlmError> {
    let id = call["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LlmError::Parse("OpenAI tool call is missing its id".into()))?
        .to_string();
    let name = call["function"]["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            LlmError::Parse(format!(
                "OpenAI tool call {id} is missing its function name"
            ))
        })?
        .to_string();
    let raw = call
        .get("function")
        .and_then(|f| f.get("arguments"))
        .ok_or_else(|| LlmError::Parse(format!("OpenAI tool call {id} is missing arguments")))?;
    let input = if let Some(encoded) = raw.as_str() {
        serde_json::from_str::<serde_json::Value>(encoded).map_err(|e| {
            LlmError::Parse(format!("Invalid JSON arguments for tool '{name}': {e}"))
        })?
    } else if raw.is_object() {
        raw.clone()
    } else {
        return Err(LlmError::Parse(format!(
            "Arguments for tool '{name}' must be a JSON object or encoded JSON object"
        )));
    };
    if !input.is_object() {
        return Err(LlmError::Parse(format!(
            "Arguments for tool '{name}' must decode to a JSON object"
        )));
    }
    Ok(ToolCall { id, name, input })
}

pub(crate) fn parse_chat_completion(
    json: &serde_json::Value,
) -> Result<CompletionResponse, LlmError> {
    if let Some(error) = json.get("error") {
        return Err(LlmError::Api {
            status: 200,
            message: error
                .get("message")
                .and_then(|v| v.as_str())
                .unwrap_or("provider returned an error object")
                .to_string(),
        });
    }
    let choice = json
        .get("choices")
        .and_then(|v| v.get(0))
        .filter(|v| !v.is_null())
        .ok_or_else(|| LlmError::Parse("Chat Completions response has no choices[0]".into()))?;
    let content = &choice["message"]["content"];
    let text = if let Some(text) = content.as_str() {
        text.to_string()
    } else if let Some(parts) = content.as_array() {
        parts
            .iter()
            .filter_map(|part| part.get("text").and_then(|v| v.as_str()))
            .collect::<String>()
    } else {
        String::new()
    };
    let mut tool_calls = Vec::new();
    if let Some(calls) = choice["message"]["tool_calls"].as_array() {
        for call in calls {
            tool_calls.push(parse_openai_tool_call(call)?);
        }
    } else if !choice["message"]["tool_calls"].is_null() {
        return Err(LlmError::Parse(
            "Chat Completions message.tool_calls must be an array".into(),
        ));
    }
    let finish = choice["finish_reason"].as_str();
    if matches!(finish, Some("length" | "content_filter")) && !tool_calls.is_empty() {
        return Err(LlmError::Parse(format!(
            "Provider ended with {finish:?} while emitting incomplete tool calls"
        )));
    }
    let model = json
        .get("model")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 512)
        .map(str::to_string);
    let reasoning = openai_reasoning_text(&choice["message"]);
    Ok(OpenAiDriver::build_response(
        text,
        tool_calls,
        finish,
        OpenAiDriver::usage_from(&json["usage"]),
        model,
        reasoning,
    ))
}

#[derive(Default)]
struct OpenAiCallAccum {
    id: String,
    name: String,
    arguments: String,
    has_arguments: bool,
    start_emitted: bool,
}

#[async_trait]
impl LlmDriver for OpenAiDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        if self.forced_stream {
            // Aggregate the forced stream without emitting events.
            return self.stream(req, &|_| {}).await;
        }
        let resp = self
            .build_request(req, false)
            .send()
            .await
            .map_err(map_transport_error)?;

        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = read_body_capped(resp).await?;

        if status != 200 {
            return Err(Self::error_from(status, &body, retry_after));
        }

        let json: serde_json::Value = serde_json::from_str(&body)
            .map_err(|e| LlmError::Parse(format!("{}: {}", e, safe_excerpt(&body, 200))))?;

        parse_chat_completion(&json)
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        if !self.streaming_supported {
            let response = self.complete(req).await?;
            let text = response.text();
            if !text.is_empty() {
                on_event(StreamEvent::TextDelta(text));
            }
            for call in &response.tool_calls {
                on_event(StreamEvent::ToolUseStart {
                    id: call.id.clone(),
                    name: call.name.clone(),
                });
                on_event(StreamEvent::ToolUseEnd {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    input: call.input.clone(),
                });
            }
            on_event(StreamEvent::MessageDone(response.clone()));
            return Ok(response);
        }

        let resp = self
            .build_request(req, true)
            .send()
            .await
            .map_err(map_transport_error)?;

        let status = resp.status().as_u16();
        if status != 200 {
            let retry_after = parse_retry_after_ms(resp.headers());
            let body = read_body_capped(resp).await?;
            return Err(Self::error_from(status, &body, retry_after));
        }

        let mut stream = resp.bytes_stream();
        // Raw bytes: a chunk may end mid-character (see find_frame_end_bytes).
        let mut buf: Vec<u8> = Vec::new();
        let mut state = OpenAiStreamState::default();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(map_transport_error).map_err(|e| e.with_usage(state.usage.clone()))?;
            buf.extend_from_slice(&bytes);

            while let Some((pos, sep_len)) = find_frame_end_bytes(&buf) {
                let frame_bytes: Vec<u8> = buf.drain(..pos + sep_len).collect();
                // Strict decode of a complete frame: lossy replacement would
                // silently turn a broken character into U+FFFD in the answer.
                let frame = std::str::from_utf8(&frame_bytes[..pos]).map_err(|error| {
                    LlmError::Parse(format!("provider SSE frame is not valid UTF-8: {error}"))
                        .with_usage(state.usage.clone())
                })?;
                if let Some(json) = parse_sse_data_frame(frame).map_err(|e| e.with_usage(state.usage.clone()))? {
                    state.apply_chunk(&json, on_event).map_err(|e| e.with_usage(state.usage.clone()))?;
                }
            }

            if buf.len() > MAX_SSE_BUFFER_BYTES {
                return Err(LlmError::Http(format!(
                    "SSE buffer exceeded {} bytes without a complete frame — malformed stream",
                    MAX_SSE_BUFFER_BYTES
                ))
                .with_usage(state.usage.clone()));
            }
        }

        // Some gateways close the connection right after the last `data:` line
        // without the blank separator. Dispatch that final frame rather than
        // losing its text. A truncated JSON body still fails loudly as Parse.
        if buf.iter().any(|byte| !byte.is_ascii_whitespace()) {
            let frame = std::str::from_utf8(&buf).map_err(|error| {
                LlmError::Parse(format!("provider SSE tail is not valid UTF-8: {error}"))
                    .with_usage(state.usage.clone())
            })?;
            if let Some(json) = parse_sse_data_frame(frame).map_err(|e| e.with_usage(state.usage.clone()))? {
                state.apply_chunk(&json, on_event).map_err(|e| e.with_usage(state.usage.clone()))?;
            }
        }

        let OpenAiStreamState {
            text,
            reasoning,
            model,
            partial_calls,
            finish_reason,
            usage,
        } = state;
        if stream_is_empty(
            &text,
            &reasoning,
            partial_calls.is_empty(),
            finish_reason.as_deref(),
        ) {
            // HTTP 200 with nothing but `[DONE]` (or no frames at all): no
            // text, no tool call and no finish_reason. OVHcloud AI Endpoints
            // answers a context overflow this way when streaming is on; the
            // same request without streaming returns the real HTTP 400. Ask
            // once more without streaming so the real error (or answer)
            // surfaces instead of an empty turn. A response that did finish
            // (finish_reason present) is never treated as empty here.
            // The empty stream may still have reported (billed) usage; fold
            // it into whichever outcome the retry produces.
            let empty_usage = usage.clone();
            return match self.complete_after_empty_stream(req, on_event).await {
                Ok(mut response) => {
                    response.usage.add(&empty_usage);
                    Ok(response)
                }
                // The retry is a separate billed attempt: add_usage,
                // not with_usage (which is idempotent and would drop
                // the empty stream's usage when the retry error
                // already carries its own).
                Err(e) => Err(e.add_usage(empty_usage)),
            };
        }
        let mut tool_calls = Vec::new();
        for (_, partial) in partial_calls {
            if partial.id.is_empty() || partial.name.is_empty() || !partial.has_arguments {
                return Err(LlmError::Parse("OpenAI-compatible stream ended with an incomplete tool call (missing id, name, or arguments)".into()).with_usage(usage.clone()));
            }
            let input: serde_json::Value =
                serde_json::from_str(&partial.arguments).map_err(|e| {
                    LlmError::Parse(format!(
                        "Invalid streamed JSON arguments for tool '{}': {e}",
                        partial.name
                    ))
                    .with_usage(usage.clone())
                })?;
            if !input.is_object() {
                return Err(LlmError::Parse(format!(
                    "Streamed arguments for tool '{}' must be a JSON object",
                    partial.name
                ))
                .with_usage(usage.clone()));
            }
            on_event(StreamEvent::ToolUseEnd {
                id: partial.id.clone(),
                name: partial.name.clone(),
                input: input.clone(),
            });
            tool_calls.push(ToolCall {
                id: partial.id,
                name: partial.name,
                input,
            });
        }
        if matches!(finish_reason.as_deref(), Some("length" | "content_filter"))
            && !tool_calls.is_empty()
        {
            return Err(LlmError::Parse(format!(
                "Provider ended with {:?} while emitting incomplete tool calls",
                finish_reason
            ))
            .with_usage(usage.clone()));
        }

        let response = Self::build_response(
            text,
            tool_calls,
            finish_reason.as_deref(),
            usage,
            model,
            (!reasoning.is_empty()).then_some(reasoning),
        );
        on_event(StreamEvent::MessageDone(response.clone()));
        Ok(response)
    }
}

/// A stream that carried no answer and never said it finished.
pub(crate) fn stream_is_empty(
    text: &str,
    reasoning: &str,
    no_tool_calls: bool,
    finish_reason: Option<&str>,
) -> bool {
    text.is_empty()
        && reasoning.is_empty()
        && no_tool_calls
        && finish_reason.is_none_or(|reason| reason.trim().is_empty())
}

impl OpenAiDriver {
    /// The one non-streaming retry after an empty stream. Its error is the
    /// provider's real one (for example an overflow the agent loop recovers
    /// from); a second empty answer is reported as an error, never as an
    /// empty turn.
    async fn complete_after_empty_stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        if self.forced_stream {
            return Err(LlmError::Parse(EMPTY_STREAM_ERROR.into()));
        }
        let response = self.complete(req).await?;
        let text = response.text();
        if response.content.is_empty() && response.tool_calls.is_empty() {
            // The empty retry may still have reported billed usage;
            // carry it so the caller can add the empty stream's.
            return Err(
                LlmError::Parse(EMPTY_STREAM_ERROR.into()).with_usage(response.usage.clone())
            );
        }
        if !text.is_empty() {
            on_event(StreamEvent::TextDelta(text));
        }
        for call in &response.tool_calls {
            on_event(StreamEvent::ToolUseStart {
                id: call.id.clone(),
                name: call.name.clone(),
            });
            on_event(StreamEvent::ToolUseEnd {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
            });
        }
        on_event(StreamEvent::MessageDone(response.clone()));
        Ok(response)
    }
}

pub(crate) const EMPTY_STREAM_ERROR: &str = "provider returned an empty stream (no content, tool call or finish_reason), and the non-streaming retry returned nothing either";

/// Parses one complete SSE event for OpenAI-compatible streams.
///
/// Per the SSE spec every `data:` line of an event is joined with `\n` before
/// the JSON is read, so a payload folded over several lines is one value.
/// `[DONE]` and events without data yield `None`. Invalid JSON is an error:
/// dropping it silently is how a stream lost phrases without any signal.
pub(crate) fn parse_sse_data_frame(frame: &str) -> Result<Option<serde_json::Value>, LlmError> {
    let mut data_lines: Vec<&str> = Vec::new();
    for raw in frame.lines() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(rest) = line.strip_prefix("data:") {
            data_lines.push(rest.strip_prefix(' ').unwrap_or(rest));
        }
    }
    if data_lines.is_empty() {
        return Ok(None);
    }
    let data = data_lines.join("\n");
    if data.trim() == "[DONE]" {
        return Ok(None);
    }
    serde_json::from_str::<serde_json::Value>(&data)
        .map(Some)
        .map_err(|error| {
            LlmError::Parse(format!(
                "invalid JSON in provider SSE event ({error}); excerpt: {}",
                safe_excerpt(&data, 160)
            ))
        })
}

/// Text pieces of one `delta.content` value. Gateways send either a plain
/// string or an array of `{ "type": "text", "text": ... }` parts.
fn openai_content_text(content: &serde_json::Value) -> Option<String> {
    match content {
        serde_json::Value::String(text) => Some(text.clone()),
        serde_json::Value::Array(parts) => {
            let joined: String = parts
                .iter()
                .filter(|part| part["type"].as_str().map_or(true, |kind| kind == "text"))
                .filter_map(|part| part["text"].as_str())
                .collect();
            Some(joined)
        }
        _ => None,
    }
}

/// Reasoning text carried by one OpenAI-compatible delta. OpenRouter sends the
/// same reasoning both as `reasoning` and inside `reasoning_details`, so the
/// structured list wins when present and the flat string is only a fallback.
fn openai_reasoning_text(delta: &serde_json::Value) -> Option<String> {
    let from_details: String = delta["reasoning_details"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item["text"].as_str().or_else(|| item["summary"].as_str()))
                .collect()
        })
        .unwrap_or_default();
    if !from_details.is_empty() {
        return Some(from_details);
    }
    ["reasoning_content", "reasoning"].iter().find_map(|key| {
        delta[*key]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    })
}

/// Mutable state of one OpenAI-compatible stream, updated per SSE event.
#[derive(Default)]
struct OpenAiStreamState {
    text: String,
    reasoning: String,
    model: Option<String>,
    partial_calls: std::collections::BTreeMap<u64, OpenAiCallAccum>,
    finish_reason: Option<String>,
    usage: TokenUsage,
}

impl OpenAiStreamState {
    fn apply_chunk(
        &mut self,
        json: &serde_json::Value,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<(), LlmError> {
        // An in-band error object (HTTP 200 followed by `{"error": ...}`) means
        // the answer is incomplete. Treat it as a failed turn, never as text.
        if let Some(u) = json.get("usage").filter(|u| !u.is_null()) {
            self.usage = OpenAiDriver::usage_from(u);
        }
        if let Some(error) = json.get("error").filter(|error| !error.is_null()) {
            let status = error["code"]
                .as_u64()
                .or_else(|| error["code"].as_str().and_then(|code| code.parse().ok()))
                .unwrap_or(502) as u16;
            let message = error["message"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| error.to_string());
            let message = safe_excerpt(&message, 400).to_string();
            return Err(match status {
                429 => LlmError::RateLimited {
                    retry_after_ms: 5_000,
                },
                503 | 529 => LlmError::Overloaded {
                    retry_after_ms: 5_000,
                },
                other => LlmError::Api {
                    status: other,
                    message,
                },
            }
            .with_usage(self.usage.clone()));
        }

                if self.model.is_none() {
            self.model = json
                .get("model")
                .and_then(serde_json::Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty() && value.len() <= 512)
                .map(str::to_string);
        }

        // With `stream_options.include_usage` the final chunk carries usage and
        // an EMPTY `choices` array; indexing `[0]` on it yields Null.
        let Some(choice) = json["choices"].get(0).filter(|c| !c.is_null()) else {
            return Ok(());
        };
        if let Some(reason) = choice["finish_reason"].as_str() {
            self.finish_reason = Some(reason.to_string());
        }
        let delta = &choice["delta"];

        if let Some(reasoning) = openai_reasoning_text(delta) {
            self.reasoning.push_str(&reasoning);
            on_event(StreamEvent::ThinkingDelta(reasoning));
        }

        if let Some(piece) = openai_content_text(&delta["content"]) {
            if !piece.is_empty() {
                if self.text.len() + self.reasoning.len() + piece.len()
                    > MAX_ACCUMULATED_CHARS
                {
                    return Err(LlmError::Http(
                        "provider stream exceeded the accumulated-text safety limit".into(),
                    )
                    .with_usage(self.usage.clone()));
                }
                self.text.push_str(&piece);
                on_event(StreamEvent::TextDelta(piece));
            }
        }

        if let Some(calls) = delta["tool_calls"].as_array() {
            for call in calls {
                let index = call["index"].as_u64().unwrap_or(0);
                let entry = self.partial_calls.entry(index).or_default();
                if let Some(id) = call["id"].as_str() {
                    if !id.is_empty() {
                        entry.id = id.to_string();
                    }
                }
                // Only the first delta normally carries the name/id; some gateways
                // split those fields across events, so announce only when both exist.
                if let Some(name) = call["function"]["name"].as_str() {
                    if !name.is_empty() && entry.name.is_empty() {
                        entry.name = name.to_string();
                    }
                }
                let piece = call["function"]["arguments"].as_str().unwrap_or("");
                if !piece.is_empty() {
                    entry.arguments.push_str(piece);
                    entry.has_arguments = true;
                } else if call["function"]["arguments"].is_string() {
                    entry.has_arguments = true;
                }
                if !entry.start_emitted && !entry.id.is_empty() && !entry.name.is_empty() {
                    on_event(StreamEvent::ToolUseStart {
                        id: entry.id.clone(),
                        name: entry.name.clone(),
                    });
                    entry.start_emitted = true;
                    // Arguments that arrived before the id and name were known go out as the first delta.
                    if !entry.arguments.is_empty() {
                        on_event(StreamEvent::ToolInputDelta {
                            id: entry.id.clone(),
                            name: entry.name.clone(),
                            delta: entry.arguments.clone(),
                        });
                    }
                } else if entry.start_emitted && !piece.is_empty() {
                    on_event(StreamEvent::ToolInputDelta {
                        id: entry.id.clone(),
                        name: entry.name.clone(),
                        delta: piece.to_string(),
                    });
                }
            }
        }
        Ok(())
    }
}

// ── SSE stream accumulator ──────────────────────────────────────────────────

enum BlockAccum {
    Text(String),
    ToolUse {
        id: String,
        name: String,
        initial_input: serde_json::Value,
        input_json: String,
    },
    Thinking(String),
    ServerToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
        input_json: String,
    },
    WebSearchResult {
        tool_use_id: String,
        content: serde_json::Value,
    },
}

struct StreamAccumulator {
    blocks: Vec<BlockAccum>,
    current_block: Option<BlockAccum>,
    stop_reason: StopReason,
    /// A terminal signal arrived: `message_stop`, or a `message_delta`
    /// carrying an explicit stop_reason. Without one the stream was cut
    /// mid-turn, so tool calls in it must not execute (R-01). Text-only
    /// streams keep the old gateway tolerance.
    saw_terminal: bool,
    /// The provider explicitly stated a stop_reason (vs. the EndTurn
    /// default). `message_stop` alone terminates the stream but says
    /// nothing about why: with tool blocks present, finish() infers
    /// ToolUse; an explicit non-tool_use reason still errors.
    explicit_stop_reason: bool,
    input_tokens: u32,
    output_tokens: u32,
    cache_read_tokens: u32,
    cache_write_tokens: u32,
    model: Option<String>,
    accumulated_chars: usize,
}

impl StreamAccumulator {
    fn new() -> Self {
        Self {
            blocks: vec![],
            current_block: None,
            stop_reason: StopReason::EndTurn,
            saw_terminal: false,
            explicit_stop_reason: false,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            model: None,
            accumulated_chars: 0,
        }
    }

    fn usage(&self) -> TokenUsage {
        TokenUsage {
            input_tokens: self.input_tokens,
            output_tokens: self.output_tokens,
            total_tokens: self.input_tokens.saturating_add(self.output_tokens),
            cache_read_tokens: self.cache_read_tokens,
            cache_write_tokens: self.cache_write_tokens,
        }
    }

    fn process_sse(
        &mut self,
        json: &serde_json::Value,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<(), LlmError> {
        let event_type = json["type"].as_str().unwrap_or("");

        match event_type {
            "message_start" => {
                self.model = json
                    .pointer("/message/model")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty() && value.len() <= 512)
                    .map(str::to_string);
                self.input_tokens = clamp_u32(
                    json["message"]["usage"]["input_tokens"].as_u64().unwrap_or(0),
                );
                // message_start carries a small seed for output_tokens. Take it
                // as a starting point so a stream that somehow ends without a
                // message_delta still reports something sane; the cumulative
                // message_delta value supersedes it via `max` above.
                self.output_tokens = clamp_u32(
                    json["message"]["usage"]["output_tokens"].as_u64().unwrap_or(0),
                );
                // Anthropic reports the prompt-cache split here, apart from
                // input_tokens (which counts only uncached input). Dropping
                // these made billed cost unmeasurable.
                self.cache_read_tokens = clamp_u32(
                    json["message"]["usage"]["cache_read_input_tokens"]
                        .as_u64()
                        .unwrap_or(0),
                );
                self.cache_write_tokens = clamp_u32(
                    json["message"]["usage"]["cache_creation_input_tokens"]
                        .as_u64()
                        .unwrap_or(0),
                );
            }

            "content_block_start" => {
                let block = &json["content_block"];
                let block_type = block["type"].as_str().unwrap_or("");
                self.current_block = match block_type {
                    "text" => Some(BlockAccum::Text(String::new())),
                    "tool_use" => {
                        let id = block["id"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                LlmError::Parse("Anthropic tool_use block is missing its id".into())
                            })?
                            .to_string();
                        let name = block["name"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| {
                                LlmError::Parse(format!(
                                    "Anthropic tool_use {id} is missing its name"
                                ))
                            })?
                            .to_string();
                        let initial_input = block
                            .get("input")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!({}));
                        on_event(StreamEvent::ToolUseStart {
                            id: id.clone(),
                            name: name.clone(),
                        });
                        Some(BlockAccum::ToolUse {
                            id,
                            name,
                            initial_input,
                            input_json: String::new(),
                        })
                    }
                    "thinking" => Some(BlockAccum::Thinking(String::new())),
                    "server_tool_use" => {
                        let id = block["id"].as_str().unwrap_or("").to_string();
                        let name = block["name"].as_str().unwrap_or("").to_string();
                        let input = block["input"].clone();
                        Some(BlockAccum::ServerToolUse {
                            id,
                            name,
                            input,
                            input_json: String::new(),
                        })
                    }
                    "web_search_tool_result" => {
                        let tool_use_id = block["tool_use_id"].as_str().unwrap_or("").to_string();
                        let content = block["content"].clone();
                        Some(BlockAccum::WebSearchResult {
                            tool_use_id,
                            content,
                        })
                    }
                    _ => None,
                };
            }

            "content_block_delta" => {
                let delta = &json["delta"];
                self.accumulated_chars += delta["text"].as_str().map_or(0, str::len)
                    + delta["partial_json"].as_str().map_or(0, str::len)
                    + delta["thinking"].as_str().map_or(0, str::len);
                if self.accumulated_chars > MAX_ACCUMULATED_CHARS {
                    return Err(LlmError::Http(
                        "provider stream exceeded the accumulated-text safety limit".into(),
                    )
                    .with_usage(self.usage()));
                }
                let delta_type = delta["type"].as_str().unwrap_or("");
                match (&mut self.current_block, delta_type) {
                    (Some(BlockAccum::Text(ref mut text)), "text_delta") => {
                        let d = delta["text"].as_str().unwrap_or("");
                        text.push_str(d);
                        on_event(StreamEvent::TextDelta(d.to_string()));
                    }
                    (
                        Some(BlockAccum::ToolUse {
                            ref id,
                            ref name,
                            ref mut input_json,
                            ..
                        }),
                        "input_json_delta",
                    ) => {
                        let d = delta["partial_json"].as_str().unwrap_or("");
                        input_json.push_str(d);
                        if !d.is_empty() {
                            on_event(StreamEvent::ToolInputDelta {
                                id: id.clone(),
                                name: name.clone(),
                                delta: d.to_string(),
                            });
                        }
                    }
                    (
                        Some(BlockAccum::ServerToolUse {
                            ref mut input_json, ..
                        }),
                        "input_json_delta",
                    ) => {
                        let d = delta["partial_json"].as_str().unwrap_or("");
                        input_json.push_str(d);
                    }
                    (Some(BlockAccum::Thinking(ref mut text)), "thinking_delta") => {
                        let d = delta["thinking"].as_str().unwrap_or("");
                        text.push_str(d);
                        on_event(StreamEvent::ThinkingDelta(d.to_string()));
                    }
                    _ => {}
                }
            }

            "content_block_stop" => {
                if let Some(block) = self.current_block.take() {
                    match &block {
                        BlockAccum::ToolUse {
                            id,
                            name,
                            initial_input,
                            input_json,
                        } => {
                            let input: serde_json::Value = if input_json.trim().is_empty() {
                                initial_input.clone()
                            } else {
                                serde_json::from_str(input_json).map_err(|e| LlmError::Parse(format!("Invalid streamed JSON arguments for Anthropic tool '{name}': {e}")))?
                            };
                            if !input.is_object() {
                                return Err(LlmError::Parse(format!(
                                    "Arguments for Anthropic tool '{name}' must be a JSON object"
                                )));
                            }
                            on_event(StreamEvent::ToolUseEnd {
                                id: id.clone(),
                                name: name.clone(),
                                input,
                            });
                        }
                        BlockAccum::ServerToolUse {
                            input, input_json, ..
                        } => {
                            // Merge streamed input_json with initial input (which may be {})
                            let final_input = if !input_json.is_empty() {
                                serde_json::from_str::<serde_json::Value>(input_json)
                                    .unwrap_or_else(|_| input.clone())
                            } else {
                                input.clone()
                            };
                            // Emit WebSearchStart now that we have the full input
                            if let Some(query) = final_input.get("query").and_then(|q| q.as_str()) {
                                on_event(StreamEvent::WebSearchStart {
                                    query: query.to_string(),
                                });
                            }
                        }
                        BlockAccum::WebSearchResult { content, .. } => {
                            let results_count =
                                content.as_array().map(|a| a.len() as u32).unwrap_or(0);
                            on_event(StreamEvent::WebSearchComplete { results_count });
                        }
                        _ => {}
                    }
                    self.blocks.push(block);
                }
            }

            "message_delta" => {
                if let Some(sr) = json["delta"]["stop_reason"].as_str() {
                    self.stop_reason = parse_stop_reason(sr);
                    self.saw_terminal = true;
                    self.explicit_stop_reason = true;
                }
                // Anthropic documents message_delta usage as CUMULATIVE: each
                // event repeats the running total, and the terminal one carries
                // the final count. Accumulating with `+=` therefore multiplied
                // the reported output tokens whenever more than one
                // message_delta arrived (and even a single one double-counted
                // the seed from message_start). Adopt the value instead.
                if let Some(tokens) = json["usage"]["output_tokens"].as_u64() {
                    self.output_tokens = self.output_tokens.max(clamp_u32(tokens));
                }
                // Newer Anthropic streams repeat the cumulative cache split
                // on message_delta too; adopt it the same way (max, never
                // sum) so a value only present here is not lost.
                if let Some(tokens) = json["usage"]["cache_read_input_tokens"].as_u64() {
                    self.cache_read_tokens = self.cache_read_tokens.max(clamp_u32(tokens));
                }
                if let Some(tokens) = json["usage"]["cache_creation_input_tokens"].as_u64() {
                    self.cache_write_tokens = self.cache_write_tokens.max(clamp_u32(tokens));
                }
            }

            "message_stop" => {
                self.saw_terminal = true;
            }

            // An in-band error is a failed turn, however complete the blocks
            // before it looked (R-01): surfacing it stops the loop executing
            // a tool call from a turn the provider aborted.
            "error" => {
                let kind = json["error"]["type"].as_str().unwrap_or("");
                let message = json["error"]["message"]
                    .as_str()
                    .unwrap_or("Anthropic stream error")
                    .to_string();
                return Err(match kind {
                    "overloaded_error" => LlmError::Overloaded {
                        retry_after_ms: 5_000,
                    },
                    "rate_limit_error" => LlmError::RateLimited {
                        retry_after_ms: 5_000,
                    },
                    _ => LlmError::Api {
                        status: 500,
                        message,
                    },
                }
                .with_usage(self.usage()));
            }

            _ => {} // ignore ping etc.
        }
        Ok(())
    }

    fn finish(self) -> Result<CompletionResponse, LlmError> {
        let usage = self.usage();
        self.finish_inner().map_err(|e| e.with_usage(usage))
    }

    fn finish_inner(mut self) -> Result<CompletionResponse, LlmError> {
        if self.current_block.is_some() {
            return Err(LlmError::Parse(
                "Anthropic stream ended before content_block_stop".into(),
            ));
        }
        let mut content = vec![];
        let mut tool_calls = vec![];

        for block in self.blocks {
            match block {
                BlockAccum::Text(text) => {
                    content.push(ContentBlock::Text { text });
                }
                BlockAccum::ToolUse {
                    id,
                    name,
                    initial_input,
                    input_json,
                } => {
                    let input: serde_json::Value = if input_json.trim().is_empty() {
                        initial_input
                    } else {
                        serde_json::from_str(&input_json).map_err(|e| {
                            LlmError::Parse(format!(
                                "Invalid streamed JSON arguments for Anthropic tool '{name}': {e}"
                            ))
                        })?
                    };
                    if id.is_empty() || name.is_empty() || !input.is_object() {
                        return Err(LlmError::Parse(
                            "Anthropic stream contained an invalid tool-use block".into(),
                        ));
                    }
                    content.push(ContentBlock::ToolUse {
                        id: id.clone(),
                        name: name.clone(),
                        input: input.clone(),
                        provider_metadata: None,
                    });
                    tool_calls.push(ToolCall { id, name, input });
                }
                BlockAccum::Thinking(text) => {
                    content.push(ContentBlock::Thinking { thinking: text });
                }
                BlockAccum::ServerToolUse {
                    id,
                    name,
                    input,
                    input_json,
                } => {
                    // Merge streamed input_json with initial input
                    let final_input = if !input_json.is_empty() {
                        serde_json::from_str::<serde_json::Value>(&input_json).unwrap_or(input)
                    } else {
                        input
                    };
                    // Server-executed tool — add to content for conversation history
                    // but NOT to tool_calls (no local execution needed)
                    content.push(ContentBlock::ServerToolUse {
                        id,
                        name,
                        input: final_input,
                    });
                }
                BlockAccum::WebSearchResult {
                    tool_use_id,
                    content: result_content,
                } => {
                    // Encrypted search results — must preserve for multi-turn citations
                    content.push(ContentBlock::WebSearchToolResult {
                        tool_use_id,
                        content: result_content,
                    });
                }
            }
        }

        // R-01: never hand the loop tool calls from a turn that did not
        // terminate as tool_use. No terminal signal = truncated stream;
        // an explicit different stop reason mirrors the non-streaming gate.
        if !tool_calls.is_empty() && !self.saw_terminal {
            return Err(LlmError::Parse(
                "Anthropic stream ended without a terminal event; refusing to execute its tool calls".into(),
            ));
        }
        if !tool_calls.is_empty() && self.explicit_stop_reason {
            if self.stop_reason != StopReason::ToolUse {
                return Err(LlmError::Parse(
                    "Anthropic stream returned tool_use blocks without stop_reason=tool_use".into(),
                ));
            }
        } else if !tool_calls.is_empty() {
            // Terminated by message_stop alone (some gateways never send
            // the message_delta stop_reason): the tool blocks are the
            // reason the turn stopped.
            self.stop_reason = StopReason::ToolUse;
        }

        Ok(CompletionResponse {
            content,
            stop_reason: self.stop_reason,
            tool_calls,
            usage: TokenUsage {
                input_tokens: self.input_tokens,
                output_tokens: self.output_tokens,
                total_tokens: self.input_tokens.saturating_add(self.output_tokens),
                cache_read_tokens: self.cache_read_tokens,
                cache_write_tokens: self.cache_write_tokens,
            },
            model: self.model,
        })
    }
}

// ── API types (serde) ───────────────────────────────────────────────────────

#[derive(Serialize)]
#[serde(untagged)]
enum ApiToolEntry {
    ClientTool(ApiTool),
    ServerTool(serde_json::Value),
}

#[derive(Serialize)]
struct ApiRequest {
    model: String,
    max_tokens: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<serde_json::Value>,
    messages: Vec<ApiMessage>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tools: Vec<ApiToolEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    temperature: Option<f32>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    stream: bool,
}

#[derive(Serialize)]
struct ApiMessage {
    role: String,
    content: ApiContent,
}

#[derive(Serialize)]
#[serde(untagged)]
enum ApiContent {
    Text(String),
    Blocks(Vec<serde_json::Value>),
}

#[derive(Serialize)]
struct ApiTool {
    name: String,
    description: String,
    input_schema: serde_json::Value,
}

// ── Response parsing ────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct ApiResponse {
    #[serde(default)]
    model: Option<String>,
    content: Vec<ApiResponseBlock>,
    stop_reason: Option<String>,
    usage: ApiUsage,
}

#[derive(Deserialize)]
struct ApiUsage {
    input_tokens: u32,
    output_tokens: u32,
    /// Prompt-cache split, reported apart from `input_tokens`.
    #[serde(default)]
    cache_read_input_tokens: u32,
    #[serde(default)]
    cache_creation_input_tokens: u32,
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum ApiResponseBlock {
    #[serde(rename = "text")]
    Text { text: String },
    #[serde(rename = "tool_use")]
    ToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    #[serde(rename = "thinking")]
    Thinking { thinking: String },
    #[serde(rename = "server_tool_use")]
    ServerToolUse {
        id: String,
        name: String,
        input: serde_json::Value,
    },
    #[serde(rename = "web_search_tool_result")]
    WebSearchToolResult {
        tool_use_id: String,
        content: serde_json::Value,
    },
}

fn convert_message(msg: &Message) -> ApiMessage {
    let role = match msg.role {
        Role::User | Role::Context | Role::System => "user",
        Role::Assistant => "assistant",
    };

    let content = match &msg.content {
        MessageContent::Text(t) => ApiContent::Text(t.clone()),
        MessageContent::Blocks(blocks) => ApiContent::Blocks(
            blocks
                .iter()
                .filter_map(|b| match b {
                    ContentBlock::Text { text } => Some(serde_json::json!({
                        "type": "text",
                        "text": text,
                    })),
                    ContentBlock::ToolUse {
                        id, name, input, ..
                    } => {
                        // API requires input to be a dict — normalize null/non-object to {}
                        let safe_input = if input.is_object() {
                            input.clone()
                        } else {
                            serde_json::json!({})
                        };
                        Some(serde_json::json!({
                            "type": "tool_use",
                            "id": id,
                            "name": name,
                            "input": safe_input,
                        }))
                    }
                    ContentBlock::ToolResult {
                        tool_use_id,
                        content,
                        is_error,
                    } => {
                        let mut obj = serde_json::json!({
                            "type": "tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content,
                        });
                        if *is_error {
                            obj["is_error"] = serde_json::json!(true);
                        }
                        Some(obj)
                    }
                    ContentBlock::Image { media_type, data } => Some(serde_json::json!({
                        "type": "image",
                        "source": { "type": "base64", "media_type": media_type, "data": data },
                    })),
                    // Strip thinking blocks from outbound requests.
                    //
                    // DO NOT "improve" this by echoing them back: Anthropic
                    // signs each thinking block and validates the `signature`
                    // on replay. This accumulator never captures
                    // `signature_delta`, so a replayed block would carry an
                    // empty/absent signature and the API answers
                    // 400 "Invalid `signature` in `thinking` block" — which
                    // bricks the whole session, not just one turn. Omitting
                    // prior-turn thinking entirely is explicitly permitted and
                    // is the safe half of the documented either/or.
                    //
                    // Echoing them back would require capturing signature_delta
                    // (appending, never overwriting — it arrives in several
                    // chunks) and storing it on ContentBlock::Thinking. That is
                    // only needed if extended thinking is ever enabled together
                    // with tool use; this driver does not request thinking.
                    ContentBlock::Thinking { .. } => None,
                    ContentBlock::ServerToolUse { id, name, input } => {
                        // Preserve server_tool_use in conversation history for multi-turn
                        Some(serde_json::json!({
                            "type": "server_tool_use",
                            "id": id,
                            "name": name,
                            "input": input,
                        }))
                    }
                    ContentBlock::WebSearchToolResult {
                        tool_use_id,
                        content,
                    } => {
                        // Encrypted content must be preserved for multi-turn citations
                        Some(serde_json::json!({
                            "type": "web_search_tool_result",
                            "tool_use_id": tool_use_id,
                            "content": content,
                        }))
                    }
                })
                .collect(),
        ),
    };

    ApiMessage {
        role: role.to_string(),
        content,
    }
}

fn parse_stop_reason(s: &str) -> StopReason {
    match s {
        "end_turn" => StopReason::EndTurn,
        "tool_use" => StopReason::ToolUse,
        "max_tokens" => StopReason::MaxTokens,
        "stop_sequence" => StopReason::StopSequence,
        _ => StopReason::EndTurn,
    }
}

fn parse_api_response(resp: ApiResponse) -> Result<CompletionResponse, LlmError> {
    let mut content = vec![];
    let mut tool_calls = vec![];

    for block in resp.content {
        match block {
            ApiResponseBlock::Text { text } => {
                content.push(ContentBlock::Text { text });
            }
            ApiResponseBlock::ToolUse { id, name, input } => {
                if id.is_empty() || name.is_empty() || !input.is_object() {
                    return Err(LlmError::Parse("Anthropic response contained a tool call with a missing id/name or non-object input".into()));
                }
                content.push(ContentBlock::ToolUse {
                    id: id.clone(),
                    name: name.clone(),
                    input: input.clone(),
                    provider_metadata: None,
                });
                tool_calls.push(ToolCall { id, name, input });
            }
            ApiResponseBlock::Thinking { thinking } => {
                content.push(ContentBlock::Thinking { thinking });
            }
            ApiResponseBlock::ServerToolUse { id, name, input } => {
                // Server-executed tool — add to content but NOT to tool_calls
                content.push(ContentBlock::ServerToolUse { id, name, input });
            }
            ApiResponseBlock::WebSearchToolResult {
                tool_use_id,
                content: result_content,
            } => {
                // Encrypted search results — preserve for multi-turn citations
                content.push(ContentBlock::WebSearchToolResult {
                    tool_use_id,
                    content: result_content,
                });
            }
        }
    }

    let stop_reason = resp
        .stop_reason
        .as_deref()
        .map(parse_stop_reason)
        .unwrap_or(StopReason::EndTurn);
    if !tool_calls.is_empty() && stop_reason != StopReason::ToolUse {
        return Err(LlmError::Parse(
            "Anthropic returned tool_use blocks without stop_reason=tool_use".into(),
        ));
    }

    Ok(CompletionResponse {
        content,
        stop_reason,
        tool_calls,
        usage: TokenUsage {
            input_tokens: resp.usage.input_tokens,
            output_tokens: resp.usage.output_tokens,
            total_tokens: resp.usage.input_tokens.saturating_add(resp.usage.output_tokens),
            cache_read_tokens: resp.usage.cache_read_input_tokens,
            cache_write_tokens: resp.usage.cache_creation_input_tokens,
        },
        model: resp
            .model
            .filter(|value| !value.trim().is_empty() && value.len() <= 512),
    })
}

#[cfg(test)]
mod anthropic_stream_tests {
    use super::*;

    fn noop() -> impl Fn(StreamEvent) + Send + Sync {
        |_| {}
    }

    fn feed(accum: &mut StreamAccumulator, raw: &str) {
        let json: serde_json::Value = serde_json::from_str(raw).unwrap();
        accum.process_sse(&json, &noop()).unwrap();
    }

    #[test]
    fn anthropic_cache_tokens_are_captured_from_message_start_and_delta() {
        let mut accum = StreamAccumulator::new();
        feed(
            &mut accum,
            r#"{"type":"message_start","message":{"usage":{"input_tokens":120,"output_tokens":3,"cache_read_input_tokens":8000,"cache_creation_input_tokens":500}}}"#,
        );
        feed(
            &mut accum,
            r#"{"type":"content_block_start","content_block":{"type":"text","text":""}}"#,
        );
        feed(
            &mut accum,
            r#"{"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}"#,
        );
        feed(&mut accum, r#"{"type":"content_block_stop"}"#);
        // Cumulative repeat on message_delta must not double-count.
        feed(
            &mut accum,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42,"cache_read_input_tokens":8000,"cache_creation_input_tokens":500}}"#,
        );
        feed(&mut accum, r#"{"type":"message_stop"}"#);
        let done = accum.finish().unwrap();
        assert_eq!(done.usage.input_tokens, 120);
        assert_eq!(done.usage.output_tokens, 42);
        assert_eq!(done.usage.cache_read_tokens, 8000);
        assert_eq!(done.usage.cache_write_tokens, 500);
    }

    #[test]
    fn anthropic_non_streaming_cache_tokens_are_captured() {
        let resp: ApiResponse = serde_json::from_str(
            r#"{"model":"m","content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":120,"output_tokens":42,"cache_read_input_tokens":8000,"cache_creation_input_tokens":500}}"#,
        )
        .unwrap();
        let done = parse_api_response(resp).unwrap();
        assert_eq!(
            (
                done.usage.cache_read_tokens,
                done.usage.cache_write_tokens
            ),
            (8000, 500)
        );
        // Providers that report no cache split still parse, as zeros.
        let resp: ApiResponse = serde_json::from_str(
            r#"{"content":[{"type":"text","text":"hi"}],"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":2}}"#,
        )
        .unwrap();
        let done = parse_api_response(resp).unwrap();
        assert_eq!(
            (
                done.usage.cache_read_tokens,
                done.usage.cache_write_tokens
            ),
            (0, 0)
        );
    }

    /// Anthropic documents message_delta usage as cumulative. Summing it
    /// inflated the reported (and billed) output tokens.
    #[test]
    fn cumulative_output_tokens_are_adopted_not_summed() {
        let mut accum = StreamAccumulator::new();
        feed(
            &mut accum,
            r#"{"type":"message_start","message":{"usage":{"input_tokens":1000,"output_tokens":3}}}"#,
        );
        // Several message_delta events, each repeating the RUNNING TOTAL.
        feed(
            &mut accum,
            r#"{"type":"message_delta","usage":{"output_tokens":50}}"#,
        );
        feed(
            &mut accum,
            r#"{"type":"message_delta","usage":{"output_tokens":120}}"#,
        );
        feed(
            &mut accum,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":200}}"#,
        );

        let done = accum.finish().unwrap();
        assert_eq!(done.usage.input_tokens, 1000);
        // Correct: the final cumulative value. Old behaviour: 3+50+120+200=373.
        assert_eq!(
            done.usage.output_tokens, 200,
            "output tokens must be the cumulative total, not a sum of deltas"
        );
    }

    #[test]
    fn a_single_message_delta_does_not_double_count_the_seed() {
        let mut accum = StreamAccumulator::new();
        feed(
            &mut accum,
            r#"{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}"#,
        );
        feed(
            &mut accum,
            r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}"#,
        );
        // Old behaviour: 1 + 42 = 43.
        assert_eq!(accum.finish().unwrap().usage.output_tokens, 42);
    }

    fn tool_block(accum: &mut StreamAccumulator) {
        feed(accum, r#"{"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":1}}}"#);
        feed(accum, r#"{"type":"content_block_start","content_block":{"type":"tool_use","id":"tu_1","name":"write_file","input":{}}}"#);
        feed(accum, r#"{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\"path\":\"a.txt\"}"}}"#);
        feed(accum, r#"{"type":"content_block_stop"}"#);
    }

    /// R-01: an in-band `error` event after a complete tool block (even after
    /// `message_delta` said tool_use) must surface as an error, never as a
    /// successful ToolUse turn the loop would execute.
    #[test]
    fn anthropic_error_event_after_tool_use_is_an_error_not_a_turn() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        feed(&mut accum, r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}"#);
        let json: serde_json::Value = serde_json::from_str(
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        )
        .unwrap();
        let err = accum.process_sse(&json, &noop()).unwrap_err();
        assert!(err.is_retryable(), "overloaded stays retryable: {err}");
        // Mandated C1: usage billed before the error rides along.
        let usage = err.usage().expect("error carries usage");
        assert_eq!((usage.input_tokens, usage.output_tokens), (10, 9));
        assert!(err.to_string().to_lowercase().contains("overloaded"), "{err}");
    }

    /// C1 review blocking 1: the stream caller wraps the accumulator's
    /// error with the same usage again (`map_err(|e| e.with_usage(...))`
    /// in `stream()`), so `with_usage` must be idempotent — the billed
    /// usage counts once, not twice. Only the explicit `add_usage`
    /// (a genuinely separate attempt) adds.
    #[test]
    fn with_usage_is_idempotent_and_add_usage_is_explicit() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        feed(&mut accum, r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}"#);
        let json: serde_json::Value = serde_json::from_str(
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
        )
        .unwrap();
        // Caller path: process_sse already wrapped the usage; stream()
        // wraps the same accumulator usage a second time.
        let err = accum
            .process_sse(&json, &noop())
            .unwrap_err()
            .with_usage(accum.usage());
        let usage = err.usage().expect("error carries usage");
        assert_eq!(
            (usage.input_tokens, usage.output_tokens),
            (10, 9),
            "in-band error usage must count once through the caller path"
        );
        // A separate attempt's usage adds only via add_usage.
        let err = err.add_usage(TokenUsage {
            input_tokens: 3,
            output_tokens: 2,
            total_tokens: 5,
            ..Default::default()
        });
        let usage = err.usage().unwrap();
        assert_eq!((usage.input_tokens, usage.output_tokens), (13, 11));
    }

    /// R-01: EOF with a complete tool block but no terminal signal
    /// (message_delta stop_reason / message_stop) is a truncated turn.
    #[test]
    fn anthropic_tool_use_without_terminal_signal_is_an_error() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        assert!(accum.finish().is_err());
    }

    /// R-01: tool blocks with a non-tool_use stop reason mirror the
    /// non-streaming gate instead of reaching the loop as an orphan.
    #[test]
    fn anthropic_tool_use_with_end_turn_stop_is_an_error() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        feed(&mut accum, r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}"#);
        feed(&mut accum, r#"{"type":"message_stop"}"#);
        assert!(accum.finish().is_err());
    }

    /// B1 review: a gateway may send `message_stop` without any
    /// `message_delta` stop_reason. The stream did terminate, so a tool
    /// block in it infers ToolUse instead of erroring as end_turn+tool.
    /// (An explicit end_turn above still errors.)
    #[test]
    fn anthropic_tool_use_with_message_stop_only_infers_tool_use() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        feed(&mut accum, r#"{"type":"message_stop"}"#);
        let done = accum.finish().unwrap();
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.tool_calls.len(), 1);
    }

    /// The well-formed sequence still succeeds, usage intact.
    #[test]
    fn anthropic_tool_use_with_terminal_signal_succeeds() {
        let mut accum = StreamAccumulator::new();
        tool_block(&mut accum);
        feed(&mut accum, r#"{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}"#);
        feed(&mut accum, r#"{"type":"message_stop"}"#);
        let done = accum.finish().unwrap();
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.tool_calls.len(), 1);
        assert_eq!(done.usage.output_tokens, 9);
    }

    /// Replaying a thinking block without its signature is a hard 400 that
    /// bricks the session, so they must not reach the request body.
    fn wire_blocks(blocks: Vec<ContentBlock>) -> serde_json::Value {
        let msg = Message {
            role: Role::Assistant,
            content: MessageContent::Blocks(blocks),
        };
        serde_json::to_value(convert_message(&msg)).unwrap()
    }

    #[test]
    fn system_transcript_messages_are_folded_into_anthropic_system_prompt() {
        let req = CompletionRequest {
            model: "claude-sonnet-5-5".into(),
            messages: vec![
                Message {
                    role: Role::System,
                    content: MessageContent::Text("Earlier context summary".into()),
                },
                Message::user("continue"),
            ],
            tools: vec![],
            max_tokens: 64,
            temperature: 0.0,
            system: Some("Workspace instructions".into()),
            minimal_reasoning: false,
        };
        let (system, present) = collect_system_prompt(&req);
        assert!(present);
        assert_eq!(system, "Workspace instructions\nEarlier context summary");
    }

    #[test]
    fn internal_context_summary_is_sent_as_user_content_not_system_instruction() {
        let message = Message {
            role: Role::Context,
            content: MessageContent::Text("lossy session note".into()),
        };
        let wire = serde_json::to_value(convert_message(&message)).unwrap();
        assert_eq!(wire["role"], "user");
    }

    #[test]
    fn zen_anthropic_route_uses_x_api_key_and_omits_empty_auth() {
        let driver = AnthropicDriver::with_bearer_auth(
            String::new(),
            Some("https://opencode.ai/zen/v1".into()),
            false,
        );
        let req = CompletionRequest {
            model: "claude-sonnet-4-6".into(),
            messages: vec![Message::user("hi")],
            tools: vec![],
            max_tokens: 32,
            temperature: 0.0,
            system: None,
            minimal_reasoning: false,
        };
        let built = driver.build_request(&req, false).build().unwrap();
        assert!(built.headers().get("authorization").is_none());
        assert!(built.headers().get("x-api-key").is_none());

        let authenticated = AnthropicDriver::with_bearer_auth(
            "zen-secret".into(),
            Some("https://opencode.ai/zen/v1".into()),
            false,
        );
        let built = authenticated.build_request(&req, false).build().unwrap();
        assert_eq!(built.headers().get("x-api-key").unwrap(), "zen-secret");
        assert!(built.headers().get("authorization").is_none());
    }

    /// Replaying a thinking block without its signature is a hard 400 that
    /// bricks the session, so they must not reach the request body.
    #[test]
    fn thinking_blocks_are_stripped_from_outbound_requests() {
        let wire = wire_blocks(vec![
            ContentBlock::Thinking {
                thinking: "internal reasoning".into(),
            },
            ContentBlock::Text {
                text: "the answer".into(),
            },
        ]);
        let blocks = wire["content"].as_array().unwrap();
        assert_eq!(blocks.len(), 1, "only the text block may survive");
        assert_eq!(blocks[0]["type"], "text");
        assert!(
            !serde_json::to_string(&wire).unwrap().contains("thinking"),
            "a thinking block without a signature must never be sent back"
        );
    }

    #[test]
    fn tool_use_round_trips_and_a_non_object_input_is_normalised() {
        let wire = wire_blocks(vec![ContentBlock::ToolUse {
            id: "toolu_1".into(),
            name: "read_file".into(),
            input: serde_json::json!({"path": "a.txt"}),
            provider_metadata: None,
        }]);
        let blocks = wire["content"].as_array().unwrap();
        assert_eq!(blocks[0]["type"], "tool_use");
        assert_eq!(blocks[0]["id"], "toolu_1");
        assert_eq!(blocks[0]["input"]["path"], "a.txt");

        // The API rejects a non-object `input`; null must become {}.
        let wire = wire_blocks(vec![ContentBlock::ToolUse {
            id: "toolu_2".into(),
            name: "noop".into(),
            input: serde_json::Value::Null,
            provider_metadata: None,
        }]);
        let blocks = wire["content"].as_array().unwrap();
        assert!(blocks[0]["input"].is_object());
    }
}

#[cfg(test)]
mod openai_wire_tests {
    use super::*;

    /// Regression: a chunk boundary inside a multi-byte character used to
    /// destroy it, because each chunk was decoded with from_utf8_lossy before
    /// being appended. Bangla/CJK/emoji text corrupted at random points.
    #[test]
    fn multibyte_text_survives_a_split_chunk_boundary() {
        let payload = b"data: {\"text\":\"\xe0\xa6\x86\xe0\xa6\xae\xe0\xa6\xbf\"}\n\n";
        // Byte 16 falls INSIDE the first Bangla character (e0 a6 86), which is
        // what makes the lossy-per-chunk decode destroy it. Splitting in the
        // ASCII prefix would not reproduce the bug.
        let (a, b) = payload.split_at(16);

        // Old behaviour: decode each chunk separately.
        let broken = format!(
            "{}{}",
            String::from_utf8_lossy(a),
            String::from_utf8_lossy(b)
        );
        assert!(broken.contains('\u{fffd}'), "old path should corrupt");

        // New behaviour: accumulate bytes, decode whole frames only.
        let mut buf: Vec<u8> = Vec::new();
        buf.extend_from_slice(a);
        assert!(
            find_frame_end_bytes(&buf).is_none(),
            "frame is incomplete yet"
        );
        buf.extend_from_slice(b);
        let (pos, sep) = find_frame_end_bytes(&buf).expect("frame completes");
        let frame = String::from_utf8_lossy(&buf[..pos]).into_owned();
        buf.drain(..pos + sep);

        assert!(!frame.contains('\u{fffd}'), "no replacement chars");
        let json: serde_json::Value =
            serde_json::from_str(frame.strip_prefix("data: ").unwrap()).unwrap();
        assert_eq!(json["text"], "\u{986}\u{9ae}\u{9bf}");
        assert!(buf.is_empty());
    }

    #[test]
    fn frame_finder_handles_both_terminators() {
        assert_eq!(find_frame_end_bytes(b"data: a\n\nrest"), Some((7, 2)));
        assert_eq!(find_frame_end_bytes(b"data: a\r\n\r\nrest"), Some((7, 4)));
        assert_eq!(find_frame_end_bytes(b"data: incomplete"), None);
        // CRLF earlier than LF must win, and vice versa.
        assert_eq!(find_frame_end_bytes(b"a\r\n\r\nb\n\n"), Some((1, 4)));
    }

    fn req(model: &str) -> CompletionRequest {
        CompletionRequest {
            model: model.to_string(),
            messages: vec![Message::user("hi")],
            system: None,
            tools: vec![],
            max_tokens: 1024,
            temperature: 0.2,
            minimal_reasoning: false,
        }
    }

    #[test]
    fn reasoning_models_are_detected_by_family_prefix() {
        for m in [
            "o1",
            "o1-mini",
            "o3",
            "o3-mini",
            "o4-mini",
            "gpt-5",
            "gpt-5-mini",
        ] {
            assert!(
                OpenAiDriver::is_reasoning_model(m),
                "{m} should be reasoning"
            );
        }
        // Prefix match must not catch a merely similar name.
        for m in [
            "gpt-4o",
            "gpt-4o-mini",
            "gpt-4.1",
            "o1x-turbo",
            "gpt-50-turbo",
        ] {
            assert!(
                !OpenAiDriver::is_reasoning_model(m),
                "{m} should NOT be reasoning"
            );
        }
        // OpenRouter-style ids carry a vendor prefix.
        assert!(OpenAiDriver::is_reasoning_model("openai/o4-mini"));
        assert!(!OpenAiDriver::is_reasoning_model("openai/gpt-4o"));
    }

    #[test]
    fn temperature_is_omitted_only_for_reasoning_models() {
        // Reasoning model: sending temperature is a hard 400.
        let body = OpenAiDriver::build_body(&req("o4-mini"), false, true, true, false);
        assert!(body.get("temperature").is_none());
        // Regular chat model keeps the caller's value.
        let body = OpenAiDriver::build_body(&req("gpt-4o"), false, true, true, false);
        assert_eq!(body["temperature"].as_f64().unwrap(), 0.2_f32 as f64);
        // Claude thinking / newer Claude models (incl. via Copilot) reject it.
        for model in [
            "claude-sonnet-4-6-thinking",
            "claude-opus-4-7",
            "claude-sonnet-5",
        ] {
            let body = OpenAiDriver::build_body(&req(model), false, false, true, false);
            assert!(body.get("temperature").is_none(), "{model}");
            assert!(OpenAiDriver::model_rejects_temperature(model), "{model}");
        }
        assert!(!OpenAiDriver::model_rejects_temperature("claude-sonnet-4-6"));
    }

    #[test]
    fn reasoning_content_is_replayed_only_when_the_provider_opts_in() {
        // Kilo's gateway 400s without this field ("Missing required parameter:
        // 'messages[N].reasoning_content'"), while DeepSeek-style gateways
        // reject requests that DO include it — so it must be opt-in.
        let mut request = req("kilo-auto/free");
        request.messages.push(Message::assistant_blocks(vec![
            ContentBlock::Thinking {
                thinking: "step one, step two".into(),
            },
            ContentBlock::Text {
                text: "answer".into(),
            },
            ContentBlock::ToolUse {
                id: "t1".into(),
                name: "web_search".into(),
                input: serde_json::json!({}),
                provider_metadata: None,
            },
        ]));

        let replayed = OpenAiDriver::build_body(&request, false, false, false, true);
        let assistant = &replayed["messages"][1];
        assert_eq!(assistant["role"], "assistant");
        assert_eq!(assistant["reasoning_content"], "step one, step two");
        assert_eq!(assistant["content"], "answer");
        assert_eq!(assistant["tool_calls"][0]["id"], "t1");

        let omitted = OpenAiDriver::build_body(&request, false, false, false, false);
        assert!(
            omitted["messages"][1].get("reasoning_content").is_none(),
            "default providers must not receive reasoning_content"
        );

        // With the flag on, an assistant message without thinking still emits
        // no field — non-reasoning turns stay untouched.
        let mut plain = req("kilo-auto/free");
        plain
            .messages
            .push(Message::assistant_blocks(vec![ContentBlock::Text {
                text: "hi".into(),
            }]));
        let body = OpenAiDriver::build_body(&plain, false, false, false, true);
        assert!(body["messages"][1].get("reasoning_content").is_none());
    }

    #[test]
    fn token_limit_field_is_provider_specific() {
        for m in ["gpt-4o", "o4-mini"] {
            let body = OpenAiDriver::build_body(&req(m), false, true, true, false);
            assert_eq!(body["max_completion_tokens"], 1024);
            assert!(body.get("max_tokens").is_none());
        }
        let compatible = OpenAiDriver::build_body(&req("model"), false, false, false, false);
        assert_eq!(compatible["max_tokens"], 1024);
        assert!(compatible.get("max_completion_tokens").is_none());
    }

    #[test]
    fn chat_completion_keeps_the_resolved_model_and_provider_reasoning() {
        let response = parse_chat_completion(&serde_json::json!({
            "model": "nvidia/nemotron-3-ultra-550b-a55b:free",
            "choices": [{
                "finish_reason": "stop",
                "message": {
                    "role": "assistant",
                    "content": "চূড়ান্ত উত্তর",
                    "reasoning": "আগে যাচাই করি",
                    "reasoning_details": [{"type":"reasoning.text","text":"আগে যাচাই করি"}]
                }
            }],
            "usage": {"prompt_tokens": 42, "completion_tokens": 8, "total_tokens": 50}
        }))
        .unwrap();
        assert_eq!(
            response.model.as_deref(),
            Some("nvidia/nemotron-3-ultra-550b-a55b:free")
        );
        assert_eq!(response.text(), "চূড়ান্ত উত্তর");
        assert!(response.content.iter().any(|block| matches!(
            block, ContentBlock::Thinking { thinking } if thinking == "আগে যাচাই করি"
        )));
    }

    #[tokio::test]
    async fn non_streaming_gateway_uses_json_completion_and_emits_one_final_delta() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 2048];
            loop {
                let count = socket.read(&mut chunk).await.unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
                let text = String::from_utf8_lossy(&request);
                if let Some(header_end) = text.find("\r\n\r\n") {
                    let content_length = text[..header_end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|value| value.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if request.len() >= header_end + 4 + content_length {
                        break;
                    }
                }
            }
            let text = String::from_utf8_lossy(&request);
            let header_end = text.find("\r\n\r\n").unwrap();
            let body: serde_json::Value = serde_json::from_str(&text[header_end + 4..]).unwrap();
            assert_eq!(body["stream"], false);
            assert!(body.get("stream_options").is_none());
            assert!(body.get("tools").is_none());

            let response = serde_json::json!({
                "choices": [{"message": {"role": "assistant", "content": "AI Horde response"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
            }).to_string();
            let wire = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                response.len(), response,
            );
            socket.write_all(wire.as_bytes()).await.unwrap();
        });

        let driver = OpenAiDriver::with_compat_options(
            "0000000000".into(),
            Some(format!("http://{address}/v1")),
            false,
            false,
        )
        .with_streaming_support(false);
        let events = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = events.clone();
        let on_event = move |event: StreamEvent| sink.lock().unwrap().push(event);
        let response = driver
            .stream(&req("koboldcpp/Llama-3.2-1B-Instruct"), &on_event)
            .await
            .unwrap();
        server.await.unwrap();

        assert_eq!(response.text(), "AI Horde response");
        let events = events.lock().unwrap();
        assert_eq!(events.len(), 2);
        assert!(matches!(&events[0], StreamEvent::TextDelta(text) if text == "AI Horde response"));
        assert!(matches!(&events[1], StreamEvent::MessageDone(_)));
    }

    #[test]
    fn pollinations_uses_the_current_v1_chat_completions_path() {
        let driver = OpenAiDriver::with_compat_options(
            "pollinations-key".into(),
            Some("https://gen.pollinations.ai/v1".into()),
            false,
            false,
        );
        let built = driver.build_request(&req("openai"), false).build().unwrap();
        assert_eq!(
            built.url().as_str(),
            "https://gen.pollinations.ai/v1/chat/completions"
        );
    }

    #[test]
    fn streaming_requests_ask_for_usage() {
        let body = OpenAiDriver::build_body(&req("gpt-4o"), true, true, true, false);
        assert_eq!(body["stream"], true);
        assert_eq!(body["stream_options"]["include_usage"], true);
        // Non-streaming must not carry stream_options.
        let body = OpenAiDriver::build_body(&req("gpt-4o"), false, true, true, false);
        assert!(body.get("stream_options").is_none());
    }

    #[test]
    fn a_usage_only_chunk_has_no_choices() {
        // This is the exact shape of the final chunk when include_usage is set.
        let chunk: serde_json::Value = serde_json::from_str(
            r#"{"choices":[],"usage":{"prompt_tokens":41,"completion_tokens":17,"total_tokens":58}}"#,
        )
        .unwrap();
        // Guard used by the stream loop: `.get(0)` is None for an empty array,
        // whereas the old `["choices"][0]` silently produced Null.
        assert!(chunk["choices"].get(0).is_none());
        let usage = OpenAiDriver::usage_from(&chunk["usage"]);
        assert_eq!(usage.input_tokens, 41);
        assert_eq!(usage.output_tokens, 17);
        assert_eq!(
            (usage.cache_read_tokens, usage.cache_write_tokens),
            (0, 0),
            "no cache details reported means zeros, not a parse failure"
        );
    }

    #[test]
    fn openai_cache_tokens_are_captured_from_usage_details() {
        // OpenAI shape: cached_tokens is a subset of prompt_tokens.
        let usage = OpenAiDriver::usage_from(&serde_json::json!({
            "prompt_tokens": 10000,
            "completion_tokens": 42,
            "total_tokens": 10042,
            "prompt_tokens_details": {"cached_tokens": 8192, "cache_write_tokens": 1024}
        }));
        assert_eq!(usage.input_tokens, 10000);
        assert_eq!(usage.cache_read_tokens, 8192);
        assert_eq!(usage.cache_write_tokens, 1024);
        // Anthropic-shaped gateway behind an OpenAI-compatible endpoint.
        let usage = OpenAiDriver::usage_from(&serde_json::json!({
            "prompt_tokens": 120,
            "completion_tokens": 42,
            "cache_read_input_tokens": 8000,
            "cache_creation_input_tokens": 500
        }));
        assert_eq!(
            (usage.cache_read_tokens, usage.cache_write_tokens),
            (8000, 500)
        );
    }
}

#[cfg(test)]
mod retry_classification_tests {
    use super::LlmError;

    #[tokio::test]
    async fn refused_connection_is_classified_as_retryable_network_failure() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let client = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_millis(500))
            .build()
            .unwrap();
        let error = client
            .get(format!("http://{address}/"))
            .send()
            .await
            .unwrap_err();
        let mapped = super::map_transport_error(error);
        assert!(matches!(mapped, LlmError::Network(_)));
        assert!(mapped.is_retryable());
    }

    #[tokio::test]
    async fn provider_client_sends_user_agent_for_cloudflare_gateways() {
        // Cloudflare-fronted gateways (e.g. Litol) 403 requests with no
        // User-Agent (error 1010); reqwest sends none by default.
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                let has_ua = request.contains("user-agent: myapp/1.0 (native-agent)");
                seen.push(has_ua);
                let response = if has_ua {
                    "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok"
                } else {
                    "HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                };
                socket.write_all(response.as_bytes()).await.unwrap();
            }
            seen
        });
        let bare = reqwest::Client::new()
            .get(format!("http://{address}/v1/chat/completions"))
            .send()
            .await
            .unwrap();
        assert_eq!(bare.status().as_u16(), 403);
        let with_ua = super::llm_client()
            .get(format!("http://{address}/v1/chat/completions"))
            .send()
            .await
            .unwrap();
        assert_eq!(with_ua.status().as_u16(), 200);
        assert_eq!(server.await.unwrap(), vec![false, true]);
    }

    #[test]
    fn retries_transient_errors_but_not_auth_or_invalid_request_errors() {
        assert!(LlmError::Timeout("read timeout".into()).is_retryable());
        assert!(LlmError::Network("connection refused".into()).is_retryable());
        assert!(LlmError::RateLimited {
            retry_after_ms: 1_000
        }
        .is_retryable());
        assert!(LlmError::Overloaded {
            retry_after_ms: 1_000
        }
        .is_retryable());
        assert!(LlmError::Api {
            status: 503,
            message: "temporary".into()
        }
        .is_retryable());
        assert!(!LlmError::Api {
            status: 401,
            message: "bad key".into()
        }
        .is_retryable());
        assert!(!LlmError::Api {
            status: 400,
            message: "invalid request".into()
        }
        .is_retryable());
        assert!(!LlmError::Parse("invalid wire format".into()).is_retryable());
    }
}

/// Audit regression tests for the OpenAI-compatible SSE path that the default
/// free routes (`kilo`, `openrouter`) use. Each test drives `OpenAiDriver::stream`
/// against a real local HTTP server so the wire behaviour, not a helper, is what
/// is verified.
#[cfg(test)]
mod openai_sse_audit_tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    fn req() -> CompletionRequest {
        CompletionRequest {
            model: "kilo-auto/free".to_string(),
            messages: vec![Message::user("hi")],
            system: None,
            tools: vec![],
            max_tokens: 256,
            temperature: 0.0,
            minimal_reasoning: false,
        }
    }

    #[test]
    fn minimal_reasoning_hint_per_dialect() {
        let mut r = req();
        let base = OpenAiDriver::build_body(&r, false, false, false, false);
        let mut b = base.clone();
        OpenAiDriver::apply_reasoning_hint(&mut b, &r, ReasoningDialect::OpenRouter);
        assert!(b.get("reasoning").is_none(), "off unless asked");
        r.minimal_reasoning = true;
        let mut b = base.clone();
        OpenAiDriver::apply_reasoning_hint(&mut b, &r, ReasoningDialect::OpenRouter);
        assert_eq!(b["reasoning"], serde_json::json!({"effort": "none"}));
        let mut b = base.clone();
        OpenAiDriver::apply_reasoning_hint(&mut b, &r, ReasoningDialect::None);
        assert_eq!(b, base, "OVHcloud / unknown hosts get no reasoning field");
        let mut b = base.clone();
        OpenAiDriver::apply_reasoning_hint(&mut b, &r, ReasoningDialect::OpenAi);
        assert!(b.get("reasoning_effort").is_none(), "not a reasoning model");
        r.model = "o4-mini".into();
        let mut b = base.clone();
        OpenAiDriver::apply_reasoning_hint(&mut b, &r, ReasoningDialect::OpenAi);
        assert_eq!(b["reasoning_effort"], "low");
    }

    #[test]
    fn empty_stream_detection() {
        assert!(stream_is_empty("", "", true, None));
        assert!(stream_is_empty("", "", true, Some("")));
        assert!(!stream_is_empty("", "", true, Some("stop")));
        assert!(!stream_is_empty("", "", true, Some("length")));
        assert!(!stream_is_empty("x", "", true, None));
        assert!(!stream_is_empty("", "thinking", true, None));
        assert!(!stream_is_empty("", "", false, None));
    }

    /// Serves one streaming response with the given raw SSE body, then closes.
    async fn serve_sse_bytes(body: Vec<u8>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 2048];
            loop {
                let count = socket.read(&mut chunk).await.unwrap();
                if count == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..count]);
                let text = String::from_utf8_lossy(&request);
                if let Some(header_end) = text.find("\r\n\r\n") {
                    let content_length = text[..header_end]
                        .lines()
                        .find_map(|line| {
                            line.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .and_then(|value| value.trim().parse::<usize>().ok())
                        })
                        .unwrap_or(0);
                    if request.len() >= header_end + 4 + content_length {
                        break;
                    }
                }
            }
            let mut wire =
                b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                    .to_vec();
            wire.extend_from_slice(&body);
            socket.write_all(&wire).await.unwrap();
            socket.shutdown().await.ok();
        });
        format!("http://{address}/v1")
    }

    async fn run(body: &'static str) -> (Result<CompletionResponse, LlmError>, Vec<StreamEvent>) {
        run_bytes(body.as_bytes().to_vec()).await
    }

    async fn run_bytes(body: Vec<u8>) -> (Result<CompletionResponse, LlmError>, Vec<StreamEvent>) {
        let base = serve_sse_bytes(body).await;
        let driver =
            OpenAiDriver::with_compat_options("0000000000".into(), Some(base), false, false)
                .with_streaming_support(true);
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let on_event = move |event: StreamEvent| sink.lock().unwrap().push(event);
        let result = driver.stream(&req(), &on_event).await;
        let events = events.lock().unwrap().clone();
        (result, events)
    }

    #[tokio::test]
    async fn multi_line_data_frame_is_joined_before_parsing() {
        // One SSE event whose JSON is folded over two `data:` lines. Per the SSE
        // spec the lines are joined with \n before parsing; per-line parsing drops it.
        let (result, _) = run("data: {\"choices\":[{\"delta\":\n\
             data: {\"content\":\"আমি বাংলায় কথা বলি\"}}]}\n\n\
             data: [DONE]\n\n")
        .await;
        assert_eq!(
            result.expect("stream must succeed").text(),
            "আমি বাংলায় কথা বলি"
        );
    }

    #[tokio::test]
    async fn mid_stream_error_frame_is_an_error_not_an_empty_answer() {
        // OpenRouter-style: HTTP 200, then an in-band error object mid-stream.
        let (result, _) = run(
            "data: {\"choices\":[{\"delta\":{\"content\":\"আংশিক\"}}]}\n\n\
             data: {\"error\":{\"message\":\"Provider returned error\",\"code\":503}}\n\n\
             data: [DONE]\n\n",
        )
        .await;
        assert!(
            result.is_err(),
            "an in-band error frame must fail the turn, got {result:?}"
        );
    }

    #[tokio::test]
    async fn malformed_json_frame_fails_loudly_instead_of_being_dropped() {
        let (result, _) = run("data: {\"choices\":[{\"delta\":{\"content\":\"হ্যাঁ\"}}]}\n\n\
             data: {\"choices\":[{\"delta\":{\"content\":\"broken\n\n")
        .await;
        assert!(matches!(result, Err(LlmError::Parse(_))), "got {result:?}");
    }

    #[tokio::test]
    async fn invalid_utf8_frame_error_carries_reported_usage() {
        // Usage was already reported (and billed) before the broken
        // frame: the parse error must carry it, like every other
        // mid-stream failure on this path.
        let mut body = b"data: {\"choices\":[],\"usage\":{\"prompt_tokens\":41,\"completion_tokens\":17,\"total_tokens\":58}}\n\n".to_vec();
        body.extend_from_slice(b"data: \xff\xfe\n\n");
        let (result, _) = run_bytes(body).await;
        let err = result.expect_err("invalid UTF-8 frame must fail");
        assert!(matches!(err.root(), LlmError::Parse(_)), "got {err:?}");
        let usage = err.usage().expect("error carries the billed usage");
        assert_eq!((usage.input_tokens, usage.output_tokens), (41, 17));
    }

    #[tokio::test]
    async fn final_frame_without_trailing_separator_is_not_lost() {
        let (result, _) = run("data: {\"choices\":[{\"delta\":{\"content\":\"শেষ বাক্য\"}}]}").await;
        assert_eq!(result.expect("stream must succeed").text(), "শেষ বাক্য");
    }

    #[tokio::test]
    async fn reasoning_fields_are_emitted_as_thinking_and_kept_out_of_the_answer() {
        let (result, events) = run(
            "data: {\"model\":\"nvidia/nemotron-3-ultra-550b-a55b:free\",\"choices\":[{\"delta\":{\"reasoning_content\":\"প্রথমে ভাবছি\"}}]}\n\n\
             data: {\"model\":\"nvidia/nemotron-3-ultra-550b-a55b:free\",\"choices\":[{\"delta\":{\"reasoning\":\" তারপর উত্তর\"}}]}\n\n\
             data: {\"model\":\"nvidia/nemotron-3-ultra-550b-a55b:free\",\"choices\":[{\"delta\":{\"content\":\"উত্তর\"}}]}\n\n\
             data: [DONE]\n\n",
        ).await;
        let response = result.expect("stream must succeed");
        assert_eq!(
            response.text(),
            "উত্তর",
            "reasoning must never leak into the final answer"
        );
        assert_eq!(
            response.model.as_deref(),
            Some("nvidia/nemotron-3-ultra-550b-a55b:free")
        );
        assert!(
            response.content.iter().any(|block| matches!(
                block, ContentBlock::Thinking { thinking } if thinking == "প্রথমে ভাবছি তারপর উত্তর"
            )),
            "provider reasoning must survive into the persisted response"
        );
        let thinking: String = events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ThinkingDelta(t) => Some(t.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(thinking, "প্রথমে ভাবছি তারপর উত্তর");
    }

    #[tokio::test]
    async fn content_as_array_of_text_parts_is_not_dropped() {
        let (result, _) = run(
            "data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"text\",\"text\":\"অংশ এক \"},{\"type\":\"text\",\"text\":\"অংশ দুই\"}]}}]}\n\n\
             data: [DONE]\n\n",
        ).await;
        assert_eq!(result.expect("stream must succeed").text(), "অংশ এক অংশ দুই");
    }

    // ── Tool argument deltas reach the app while the model writes them ──

    fn collect() -> (
        std::sync::Arc<std::sync::Mutex<Vec<StreamEvent>>>,
        impl Fn(StreamEvent) + Send + Sync,
    ) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        (seen, move |e: StreamEvent| sink.lock().unwrap().push(e))
    }

    fn deltas(events: &[StreamEvent]) -> Vec<(String, String, String)> {
        events
            .iter()
            .filter_map(|e| match e {
                StreamEvent::ToolInputDelta { id, name, delta } => {
                    Some((id.clone(), name.clone(), delta.clone()))
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn anthropic_input_json_deltas_stream_as_tool_input_deltas() {
        let (seen, on_event) = collect();
        let mut accum = StreamAccumulator::new();
        let events = [
            serde_json::json!({"type":"message_start","message":{"model":"claude","usage":{"input_tokens":1}}}),
            serde_json::json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"ui__show_widget","input":{}}}),
            serde_json::json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"spec\": {\"type\":"}}),
            serde_json::json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":""}}),
            serde_json::json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":" \"todo\", \"title\": \"পড়া\"}}"}}),
            serde_json::json!({"type":"content_block_stop","index":0}),
        ];
        for e in &events {
            accum.process_sse(e, &on_event).unwrap();
        }
        let got = seen.lock().unwrap();
        assert!(
            matches!(&got[0], StreamEvent::ToolUseStart { id, name } if id == "tu_1" && name == "ui__show_widget")
        );
        let d = deltas(&got);
        assert_eq!(d.len(), 2, "empty pieces are not sent");
        assert!(d
            .iter()
            .all(|(id, name, _)| id == "tu_1" && name == "ui__show_widget"));
        let joined: String = d.iter().map(|x| x.2.as_str()).collect();
        assert_eq!(
            joined,
            "{\"spec\": {\"type\": \"todo\", \"title\": \"পড়া\"}}"
        );
        let end = got
            .iter()
            .find_map(|e| match e {
                StreamEvent::ToolUseEnd { input, .. } => Some(input.clone()),
                _ => None,
            })
            .unwrap();
        assert_eq!(end["spec"]["title"], "পড়া");
        // Start, then deltas, then end.
        let order: Vec<&str> = got
            .iter()
            .map(|e| match e {
                StreamEvent::ToolUseStart { .. } => "start",
                StreamEvent::ToolInputDelta { .. } => "delta",
                StreamEvent::ToolUseEnd { .. } => "end",
                _ => "other",
            })
            .collect();
        assert_eq!(order, vec!["start", "delta", "delta", "end"]);
    }

    #[test]
    fn openai_tool_call_argument_deltas_stream_in_order_including_early_pieces() {
        let (seen, on_event) = collect();
        let mut state = OpenAiStreamState::default();
        // Some gateways send arguments before the id and name.
        let chunks = [
            serde_json::json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"ti"}}]}}]}),
            serde_json::json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_9","type":"function","function":{"name":"ui__present","arguments":"tle\": \"Pl"}}]}}]}),
            serde_json::json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"an\"}"}}]}}]}),
            serde_json::json!({"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
        ];
        for c in &chunks {
            state.apply_chunk(c, &on_event).unwrap();
        }
        let got = seen.lock().unwrap();
        let d = deltas(&got);
        let joined: String = d.iter().map(|x| x.2.as_str()).collect();
        assert_eq!(joined, "{\"title\": \"Plan\"}");
        assert!(d
            .iter()
            .all(|(id, name, _)| id == "call_9" && name == "ui__present"));
        let start = got
            .iter()
            .position(|e| matches!(e, StreamEvent::ToolUseStart { .. }))
            .unwrap();
        let first_delta = got
            .iter()
            .position(|e| matches!(e, StreamEvent::ToolInputDelta { .. }))
            .unwrap();
        assert!(start < first_delta, "the start comes before any delta");
    }
}
