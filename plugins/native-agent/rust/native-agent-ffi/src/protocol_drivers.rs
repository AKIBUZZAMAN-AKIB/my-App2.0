//! Native protocol adapters that cannot be represented as plain Chat Completions.
//!
//! OpenAI Responses, Google Gemini generateContent, and WebLLM do not share the
//! same tool-call lifecycle. Each adapter owns its wire-format translation and
//! validates tool arguments before they are handed to the agent loop.

use crate::llm_driver::{
    emit_buffered_response, find_frame_end_bytes, map_transport_error, parse_retry_after_ms,
    safe_excerpt, CompletionRequest, CompletionResponse, LlmDriver, LlmError, OpenAiDriver,
    StreamEvent, MAX_SSE_BUFFER_BYTES,
};
use crate::types::{ContentBlock, MessageContent, Role, StopReason, TokenUsage, ToolCall};
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

fn client() -> reqwest::Client {
    crate::runtime_config::provider_client_builder()
        .redirect(crate::runtime_config::credential_redirect_policy())
        .connect_timeout(Duration::from_secs(15))
        // R-04: idle timeout, not a total deadline (see llm_driver).
        .read_timeout(Duration::from_secs(180))
        .build()
        .unwrap_or_else(|_| {
            crate::runtime_config::provider_client_builder()
                .build()
                .unwrap_or_else(|_| reqwest::Client::new())
        })
}

fn endpoint(base_url: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base_url.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn api_error(status: u16, body: &str, retry_after: Option<u64>) -> LlmError {
    if status == 429 {
        return LlmError::RateLimited {
            retry_after_ms: retry_after.unwrap_or(5_000),
        };
    }
    if status == 529 || status == 503 {
        return LlmError::Overloaded {
            retry_after_ms: retry_after.unwrap_or(5_000),
        };
    }
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.pointer("/error"))
                .and_then(|e| {
                    e.as_str()
                        .map(str::to_string)
                        .or_else(|| Some(e.to_string()))
                })
        })
        .unwrap_or_else(|| safe_excerpt(body, 400).to_string());
    LlmError::Api { status, message }
}

fn parse_sse_frame(frame: &str) -> Result<Option<Value>, LlmError> {
    let mut data_lines = Vec::new();
    for raw in frame.lines() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(data) = line.strip_prefix("data:") {
            data_lines.push(data.strip_prefix(' ').unwrap_or(data));
        }
    }
    if data_lines.is_empty() {
        return Ok(None);
    }
    let data = data_lines.join("\n");
    if data.trim() == "[DONE]" {
        return Ok(None);
    }
    serde_json::from_str(&data)
        .map(Some)
        .map_err(|e| LlmError::Parse(format!("Invalid JSON in provider SSE frame: {e}")))
}

async fn for_each_sse_json<F>(response: reqwest::Response, mut on_json: F) -> Result<(), LlmError>
where
    F: FnMut(Value) -> Result<(), LlmError>,
{
    let mut stream = response.bytes_stream();
    let mut buf = Vec::<u8>::new();
    while let Some(chunk) = stream.next().await {
        buf.extend_from_slice(&chunk.map_err(map_transport_error)?);
        while let Some((pos, sep_len)) = find_frame_end_bytes(&buf) {
            let frame = String::from_utf8_lossy(&buf[..pos]).into_owned();
            buf.drain(..pos + sep_len);
            if let Some(json) = parse_sse_frame(&frame)? {
                on_json(json)?;
            }
        }
        if buf.len() > MAX_SSE_BUFFER_BYTES {
            return Err(LlmError::Http(format!(
                "SSE buffer exceeded {MAX_SSE_BUFFER_BYTES} bytes without a complete frame"
            )));
        }
    }
    if !buf.is_empty() {
        let frame = String::from_utf8_lossy(&buf).into_owned();
        if let Some(json) = parse_sse_frame(&frame)? {
            on_json(json)?;
        }
    }
    Ok(())
}

fn json_args(raw: &Value, provider: &str, tool_name: &str) -> Result<Value, LlmError> {
    let args = if let Some(encoded) = raw.as_str() {
        serde_json::from_str::<Value>(encoded).map_err(|e| {
            LlmError::Parse(format!(
                "Invalid {provider} JSON arguments for '{tool_name}': {e}"
            ))
        })?
    } else if raw.is_object() {
        raw.clone()
    } else {
        return Err(LlmError::Parse(format!(
            "{provider} arguments for '{tool_name}' must be a JSON object"
        )));
    };
    if !args.is_object() {
        return Err(LlmError::Parse(format!(
            "{provider} arguments for '{tool_name}' must decode to a JSON object"
        )));
    }
    Ok(args)
}

fn response_usage(value: &Value) -> TokenUsage {
    let input = crate::llm_driver::clamp_u32(
        value.get("input_tokens").and_then(Value::as_u64).unwrap_or(0),
    );
    let output = crate::llm_driver::clamp_u32(
        value.get("output_tokens").and_then(Value::as_u64).unwrap_or(0),
    );
    let total = value
        .get("total_tokens")
        .and_then(Value::as_u64)
        .map(crate::llm_driver::clamp_u32)
        .unwrap_or_else(|| input.saturating_add(output));
    // Responses API reports cache reads as
    // `input_tokens_details.cached_tokens` (a subset of input_tokens);
    // accept the Anthropic-shaped top-level names too, as in llm_driver.
    let details = value.get("input_tokens_details");
    let cache_read = details
        .and_then(|d| d.get("cached_tokens"))
        .and_then(Value::as_u64)
        .or_else(|| value.get("cache_read_input_tokens").and_then(Value::as_u64))
        .unwrap_or(0);
    let cache_write = details
        .and_then(|d| {
            d.get("cache_write_tokens")
                .or_else(|| d.get("cache_creation_tokens"))
        })
        .and_then(Value::as_u64)
        .or_else(|| {
            value
                .get("cache_creation_input_tokens")
                .and_then(Value::as_u64)
        })
        .unwrap_or(0);
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        cache_read_tokens: crate::llm_driver::clamp_u32(cache_read),
        cache_write_tokens: crate::llm_driver::clamp_u32(cache_write),
    }
}

// ── OpenAI Responses API ────────────────────────────────────────────────────

pub struct OpenAiResponsesDriver {
    api_key: String,
    base_url: String,
    client: reqwest::Client,
    streaming_supported: bool,
    // Some OpenAI-compatible Responses gateways reject this field outright.
    // Keep sequential calls where supported, but omit it for those gateways.
    parallel_tool_calls_supported: bool,
    extra_headers: Vec<(String, String)>,
    codex_backend: bool,
    forced_stream: bool,
}

impl OpenAiResponsesDriver {
    pub fn new(api_key: String, base_url: String) -> Self {
        Self {
            api_key,
            base_url,
            client: client(),
            streaming_supported: true,
            parallel_tool_calls_supported: true,
            extra_headers: Vec::new(),
            codex_backend: false,
            forced_stream: false,
        }
    }

    pub fn with_extra_headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.extra_headers = headers;
        self
    }

    /// ChatGPT Codex backend: stream-only, no max_output_tokens/store/
    /// temperature, instructions always present.
    pub fn with_codex_backend(mut self, enabled: bool) -> Self {
        self.codex_backend = enabled;
        self
    }

    pub fn with_streaming_support(mut self, supported: bool) -> Self {
        self.streaming_supported = supported;
        self
    }

    /// Stream-only gateways (GHE Copilot): complete() aggregates the
    /// stream instead of posting stream:false.
    pub fn with_forced_stream(mut self, forced: bool) -> Self {
        self.forced_stream = forced;
        self
    }

    pub fn without_parallel_tool_calls(mut self) -> Self {
        self.parallel_tool_calls_supported = false;
        self
    }

    fn input_items(req: &CompletionRequest) -> (Vec<Value>, String) {
        let mut input = Vec::new();
        let mut instructions = req.system.clone().unwrap_or_default();
        for message in &req.messages {
            if message.role == Role::System {
                let extra = match &message.content {
                    MessageContent::Text(text) => text.clone(),
                    MessageContent::Blocks(blocks) => blocks
                        .iter()
                        .filter_map(|b| match b {
                            ContentBlock::Text { text } => Some(text.as_str()),
                            _ => None,
                        })
                        .collect::<String>(),
                };
                if !extra.is_empty() {
                    if !instructions.is_empty() {
                        instructions.push('\n');
                    }
                    instructions.push_str(&extra);
                }
                continue;
            }
            match &message.content {
                MessageContent::Text(text) => {
                    input.push(json!({"type":"message","role":if message.role == Role::Assistant {"assistant"} else {"user"},"content":[{"type":if message.role == Role::Assistant {"output_text"} else {"input_text"},"text":text}]}));
                }
                MessageContent::Blocks(blocks) => {
                    let role = if message.role == Role::Assistant {
                        "assistant"
                    } else {
                        "user"
                    };
                    let mut text_parts = Vec::new();
                    let mut image_items = Vec::new();
                    let mut function_items = Vec::new();
                    for block in blocks {
                        match block {
                            ContentBlock::Text { text } => text_parts.push(text.clone()),
                            ContentBlock::Image { media_type, data } if role == "user" => {
                                image_items.push(json!({"type":"input_image","image_url":format!("data:{};base64,{}", media_type, data)}));
                            }
                            ContentBlock::Image { .. } => {}
                            ContentBlock::ToolUse {
                                id, name, input, ..
                            } if role == "assistant" => {
                                function_items.push(json!({"type":"function_call","call_id":id,"name":name,"arguments":input.to_string()}));
                            }
                            ContentBlock::ToolResult {
                                tool_use_id,
                                content,
                                ..
                            } => {
                                function_items.push(json!({"type":"function_call_output","call_id":tool_use_id,"output":content}));
                            }
                            ContentBlock::Thinking { .. }
                            | ContentBlock::ServerToolUse { .. }
                            | ContentBlock::WebSearchToolResult { .. }
                            | ContentBlock::ToolUse { .. } => {}
                        }
                    }
                    if !image_items.is_empty() {
                        input.extend(function_items);
                        let mut content = Vec::new();
                        if !text_parts.is_empty() {
                            content
                                .push(json!({"type":"input_text","text":text_parts.join("\n\n")}));
                        }
                        content.extend(image_items);
                        input.push(json!({"type":"message","role":"user","content":content}));
                        continue;
                    }
                    if !text_parts.is_empty() {
                        input.push(json!({"type":"message","role":role,"content":[{"type":if role == "assistant" {"output_text"} else {"input_text"},"text":text_parts.join("")}]}));
                    }
                    input.extend(function_items);
                }
            }
        }
        (input, instructions)
    }

    fn build_body(&self, req: &CompletionRequest, stream: bool) -> Value {
        let (input, instructions) = Self::input_items(req);
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "type":"function",
                    "name":tool.name,
                    "description":tool.description,
                    "parameters":tool.input_schema,
                    "strict":false,
                })
            })
            .collect();
        let mut body = json!({
            "model":req.model,
            "input":input,
            "max_output_tokens":req.max_tokens,
            "stream":stream,
            "store":false,
        });
        if self.parallel_tool_calls_supported { body["parallel_tool_calls"] = json!(false); }
        if !instructions.is_empty() {
            body["instructions"] = json!(instructions);
        }
        if !tools.is_empty() {
            body["tools"] = json!(tools);
            body["tool_choice"] = json!("auto");
        }
        if !self.codex_backend
            && !crate::llm_driver::OpenAiDriver::model_rejects_temperature(&req.model)
        {
            body["temperature"] = json!(req.temperature);
        }
        if self.codex_backend {
            if let Some(obj) = body.as_object_mut() {
                obj.remove("max_output_tokens");
                obj.remove("store");
                obj.remove("temperature");
            }
            body["stream"] = json!(true);
            if instructions.is_empty() {
                body["instructions"] =
                    json!("You are Codex, a coding agent. Follow the user's instructions and use tools when needed.");
            }
            body["reasoning"] = json!({"effort": if req.minimal_reasoning { "low" } else { "medium" }});
        }
        // Responses API `reasoning.effort` (OpenAI; gpt-oss on OVHcloud takes
        // low/medium/high). Sent only to reasoning models.
        if req.minimal_reasoning
            && (crate::llm_driver::OpenAiDriver::is_reasoning_model(&req.model)
                || req.model.to_ascii_lowercase().contains("gpt-oss"))
        {
            body["reasoning"] = json!({ "effort": "low" });
        }
        body
    }

    fn request(&self, req: &CompletionRequest, stream: bool) -> reqwest::RequestBuilder {
        let mut builder = self
            .client
            .post(endpoint(&self.base_url, "responses"))
            .header("content-type", "application/json");
        if !self.api_key.is_empty() {
            builder = builder.bearer_auth(&self.api_key);
        }
        for (key, value) in &self.extra_headers {
            builder = builder.header(key, value);
        }
        builder.json(&self.build_body(req, stream))
    }
}

fn response_tool_call(item: &Value) -> Result<ToolCall, LlmError> {
    let call_id = item
        .get("call_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| LlmError::Parse("Responses function_call is missing call_id".into()))?;
    let name = item
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            LlmError::Parse(format!("Responses function_call {call_id} is missing name"))
        })?;
    let raw = item.get("arguments").ok_or_else(|| {
        LlmError::Parse(format!(
            "Responses function_call {call_id} is missing arguments"
        ))
    })?;
    let input = json_args(raw, "OpenAI Responses", name)?;
    Ok(ToolCall {
        id: call_id.to_string(),
        name: name.to_string(),
        input,
    })
}

fn parse_responses_payload(value: &Value) -> Result<CompletionResponse, LlmError> {
    // The Responses object carries `"error": null` on success — only a
    // non-null error object is a failure.
    if let Some(error) = value.get("error").filter(|error| !error.is_null()) {
        return Err(LlmError::Api {
            status: 200,
            message: error
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Responses API returned an error object")
                .to_string(),
        });
    }
    let output = value
        .get("output")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut text = String::new();
    let mut calls = Vec::new();
    for item in output {
        match item.get("type").and_then(Value::as_str).unwrap_or("") {
            "message" => {
                if let Some(parts) = item.get("content").and_then(Value::as_array) {
                    for part in parts {
                        if matches!(
                            part.get("type").and_then(Value::as_str),
                            Some("output_text" | "text")
                        ) {
                            if let Some(piece) = part.get("text").and_then(Value::as_str) {
                                text.push_str(piece);
                            }
                        }
                    }
                }
            }
            "function_call" => calls.push(response_tool_call(&item)?),
            _ => {}
        }
    }
    if text.is_empty() {
        if let Some(output_text) = value.get("output_text").and_then(Value::as_str) {
            text = output_text.to_string();
        }
    }
    let status = value.get("status").and_then(Value::as_str).unwrap_or("");
    if status == "incomplete" && !calls.is_empty() {
        return Err(LlmError::Parse(
            "Responses API ended an incomplete function call".into(),
        )
        .with_usage(response_usage(value.get("usage").unwrap_or(&Value::Null))));
    }
    let stop = if !calls.is_empty() {
        StopReason::ToolUse
    } else if status == "incomplete"
        || value
            .pointer("/incomplete_details/reason")
            .and_then(Value::as_str)
            == Some("max_output_tokens")
    {
        StopReason::MaxTokens
    } else {
        StopReason::EndTurn
    };
    let usage = response_usage(value.get("usage").unwrap_or(&Value::Null));
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(ContentBlock::Text { text });
    }
    for call in &calls {
        content.push(ContentBlock::ToolUse {
            id: call.id.clone(),
            name: call.name.clone(),
            input: call.input.clone(),
            provider_metadata: None,
        });
    }
    let model = value
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 512)
        .map(str::to_string);
    Ok(CompletionResponse {
        content,
        stop_reason: stop,
        tool_calls: calls,
        usage,
        model,
    })
}

#[derive(Default)]
struct ResponseCallAccum {
    id: String,
    name: String,
    arguments: String,
    has_arguments: bool,
}

/// Streaming accumulator for the Responses protocol, split out of the
/// driver so terminal/error handling is unit-testable (R-01).
#[derive(Default)]
struct ResponsesStreamAccum {
    text: String,
    calls: BTreeMap<String, ResponseCallAccum>,
    final_response: Option<Value>,
    /// A terminal event (`response.completed` / `response.incomplete`)
    /// arrived. Tracked separately from `final_response`: some gateways
    /// send `response.completed` with no `response` payload, and that is
    /// still a terminated turn whose streamed calls are valid.
    saw_terminal: bool,
    /// `response.incomplete` arrived: the provider cut the turn short
    /// (e.g. max_output_tokens). Its tool calls must not execute.
    incomplete: bool,
}

impl ResponsesStreamAccum {
    fn usage(&self) -> TokenUsage {
        self.final_response
            .as_ref()
            .map(|v| response_usage(v.get("usage").unwrap_or(&Value::Null)))
            .unwrap_or_default()
    }

    fn on_json(
        &mut self,
        event: Value,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<(), LlmError> {
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "response.output_text.delta" => {
                let delta = event.get("delta").and_then(Value::as_str).unwrap_or("");
                if !delta.is_empty() {
                    if self.text.len() + delta.len()
                        > crate::llm_driver::MAX_ACCUMULATED_CHARS
                    {
                        return Err(LlmError::Http(
                            "provider stream exceeded the accumulated-text safety limit"
                                .into(),
                        ));
                    }
                    self.text.push_str(delta);
                    on_event(StreamEvent::TextDelta(delta.to_string()));
                }
            }
            "response.output_item.added" | "response.output_item.done" => {
                let item = event.get("item").unwrap_or(&Value::Null);
                if item.get("type").and_then(Value::as_str) == Some("function_call") {
                    let key = item
                        .get("id")
                        .and_then(Value::as_str)
                        .or_else(|| event.get("item_id").and_then(Value::as_str))
                        .unwrap_or("response-call")
                        .to_string();
                    let entry = self.calls.entry(key.clone()).or_default();
                    if let Some(id) = item.get("call_id").and_then(Value::as_str) {
                        entry.id = id.to_string();
                    }
                    if let Some(name) = item.get("name").and_then(Value::as_str) {
                        entry.name = name.to_string();
                    }
                    if let Some(args) = item.get("arguments") {
                        entry.arguments = args
                            .as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| args.to_string());
                        entry.has_arguments = true;
                    }
                    if kind == "response.output_item.added"
                        && !entry.id.is_empty()
                        && !entry.name.is_empty()
                    {
                        on_event(StreamEvent::ToolUseStart {
                            id: entry.id.clone(),
                            name: entry.name.clone(),
                        });
                    }
                }
            }
            "response.function_call_arguments.delta"
            | "response.function_call_arguments.done" => {
                let key = if let Some(item_id) = event.get("item_id").and_then(Value::as_str) {
                    item_id.to_string()
                } else if let Some(index) = event.get("output_index").and_then(Value::as_u64) {
                    format!("output-{index}")
                } else {
                    "response-call".to_string()
                };
                let entry = self.calls.entry(key).or_default();
                if let Some(id) = event.get("call_id").and_then(Value::as_str) {
                    entry.id = id.to_string();
                }
                if let Some(name) = event.get("name").and_then(Value::as_str) {
                    entry.name = name.to_string();
                }
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    if kind.ends_with(".delta") {
                        entry.arguments.push_str(delta);
                        entry.has_arguments = true;
                        if !delta.is_empty() && !entry.id.is_empty() && !entry.name.is_empty() {
                            on_event(StreamEvent::ToolInputDelta {
                                id: entry.id.clone(),
                                name: entry.name.clone(),
                                delta: delta.to_string(),
                            });
                        }
                    }
                }
                if kind.ends_with(".done") {
                    if let Some(args) = event.get("arguments").and_then(Value::as_str) {
                        entry.arguments = args.to_string();
                        entry.has_arguments = true;
                    }
                }
            }
            "response.completed" => {
                self.saw_terminal = true;
                self.final_response = event.get("response").filter(|v| !v.is_null()).cloned();
            }
            // R-01: incomplete is a terminal provider signal, not noise.
            // Keep the payload (usage, reason) for finish(); tool calls in
            // it must not execute.
            "response.incomplete" => {
                self.saw_terminal = true;
                self.incomplete = true;
                self.final_response = event.get("response").filter(|v| !v.is_null()).cloned();
            }
            "response.failed" | "error" => {
                let message = event
                    .pointer("/response/error/message")
                    .or_else(|| event.pointer("/error/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("Responses stream failed");
                let usage = event
                    .pointer("/response/usage")
                    .map(response_usage)
                    .unwrap_or_default();
                return Err(LlmError::Api {
                    status: 500,
                    message: message.to_string(),
                }
                .with_usage(usage));
            }
            _ => {}
        }
        Ok(())
    }

    fn finish(
        self,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        let usage = self.usage();
        self.finish_inner(on_event)
            .map_err(|e| e.with_usage(usage))
    }

    fn finish_inner(
        mut self,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        // R-01: a cut-short turn's tool calls never execute, and neither do
        // calls from a stream that ended with no terminal event at all.
        // (Text-only EOF keeps the gateway tolerance below.)
        if self.incomplete && !self.calls.is_empty() {
            return Err(LlmError::Parse(
                "Responses API ended an incomplete turn with a function call; refusing to execute it".into(),
            ));
        }
        if !self.saw_terminal && !self.calls.is_empty() {
            return Err(LlmError::Parse(
                "Responses stream ended without a terminal event; refusing to execute its function calls".into(),
            ));
        }
        let mut completion = if let Some(value) = self.final_response.take() {
            parse_responses_payload(&value)?
        } else {
            let mut tool_calls = Vec::new();
            for (_, partial) in std::mem::take(&mut self.calls) {
                if partial.id.is_empty() || partial.name.is_empty() || !partial.has_arguments {
                    return Err(LlmError::Parse(
                        "Responses stream ended with an incomplete function_call".into(),
                    ));
                }
                let input = json_args(
                    &Value::String(partial.arguments),
                    "OpenAI Responses",
                    &partial.name,
                )?;
                tool_calls.push(ToolCall {
                    id: partial.id,
                    name: partial.name,
                    input,
                });
            }
            let stop = if !tool_calls.is_empty() {
                StopReason::ToolUse
            } else if self.incomplete {
                StopReason::MaxTokens
            } else {
                StopReason::EndTurn
            };
            let mut content = Vec::new();
            if !self.text.is_empty() {
                content.push(ContentBlock::Text { text: self.text.clone() });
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
                content,
                stop_reason: stop,
                tool_calls,
                usage: TokenUsage::default(),
                model: None,
            }
        };
        // The call may exist only in the incomplete payload (no streamed item
        // events, and a payload status that parse_responses_payload does not
        // itself reject) — the streamed-call check above cannot see it.
        if self.incomplete && !completion.tool_calls.is_empty() {
            return Err(LlmError::Parse(
                "Responses API ended an incomplete turn with a function call; refusing to execute it".into(),
            ));
        }
        // The final response is authoritative, but text deltas remain the user
        // visible stream. If a gateway omitted text from the completed object,
        // preserve exactly what was streamed.
        if completion.text().is_empty() && !self.text.is_empty() {
            completion.content.insert(0, ContentBlock::Text { text: std::mem::take(&mut self.text) });
        }
        for call in &completion.tool_calls {
            on_event(StreamEvent::ToolUseEnd {
                id: call.id.clone(),
                name: call.name.clone(),
                input: call.input.clone(),
            });
        }
        on_event(StreamEvent::MessageDone(completion.clone()));
        Ok(completion)
    }
}

#[async_trait]
impl LlmDriver for OpenAiResponsesDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        if self.codex_backend || self.forced_stream {
            return self.stream(req, &|_| {}).await;
        }
        let response = self
            .request(req, false)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = response.status().as_u16();
        let retry_after = parse_retry_after_ms(response.headers());
        let body = crate::llm_driver::read_body_capped(response).await?;
        if status != 200 {
            return Err(api_error(status, &body, retry_after));
        }
        let json: Value = serde_json::from_str(&body).map_err(|e| {
            LlmError::Parse(format!(
                "Invalid Responses JSON: {e}: {}",
                safe_excerpt(&body, 200)
            ))
        })?;
        parse_responses_payload(&json)
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        if !self.streaming_supported && !self.codex_backend && !self.forced_stream {
            let response = self.complete(req).await?;
            emit_buffered_response(&response, on_event);
            return Ok(response);
        }
        let response = self
            .request(req, true)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = response.status().as_u16();
        if status != 200 {
            let retry_after = parse_retry_after_ms(response.headers());
            let body = crate::llm_driver::read_body_capped(response).await?;
            return Err(api_error(status, &body, retry_after));
        }
        let mut accum = ResponsesStreamAccum::default();
        if let Err(e) = for_each_sse_json(response, |event| accum.on_json(event, on_event)).await {
            return Err(e.with_usage(accum.usage()));
        }
        accum.finish(on_event)
    }
}

// ── Google Gemini generateContent ───────────────────────────────────────────

/// Which Cloud Code Assist client an OAuth account belongs to. The two
/// kinds share the v1internal host family but not the wire: Gemini CLI
/// uses the `{model, project, user_prompt_id, request}` envelope and its
/// own load/onboard entitlement flow; Antigravity keeps the
/// `{requestId, userAgent, requestType}` envelope and always streams.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloudCodeKind {
    GeminiCli,
    Antigravity,
}

impl CloudCodeKind {
    pub fn from_provider(provider: &str) -> Option<Self> {
        match provider {
            "gemini-cli" => Some(Self::GeminiCli),
            "antigravity" | "agy" => Some(Self::Antigravity),
            _ => None,
        }
    }
}

/// Plain, non-retryable explanation for a Gemini CLI entitlement refusal.
/// Personal free / Google AI Pro / Ultra access moved to Antigravity on
/// 18 June 2026; what still works is Antigravity/agy, a paid Gemini API
/// key, or a Code Assist Standard/Enterprise license plus a project.
pub const GEMINI_CLI_ENTITLEMENT_MESSAGE: &str = "Gemini CLI is not available for this account: \
    personal free, Google AI Pro and Ultra access moved to Antigravity on 18 June 2026. \
    Use Antigravity/agy, a paid Gemini API key, or a Gemini Code Assist \
    Standard/Enterprise license with a Google Cloud project.";

/// Classify a Cloud Code error body. Entitlement refusals on the Gemini
/// CLI route (HTTP 403, or a license/ineligible refusal) become the plain
/// message above instead of a raw server error the user cannot act on.
fn cloud_api_error(
    kind: Option<CloudCodeKind>,
    status: u16,
    body: &str,
    retry_after: Option<u64>,
) -> LlmError {
    if kind == Some(CloudCodeKind::GeminiCli) && matches!(status, 400 | 401 | 403) {
        let lower = body.to_ascii_lowercase();
        if status == 403
            || lower.contains("ineligible")
            || lower.contains("not eligible")
            || lower.contains("license")
            || lower.contains("entitlement")
        {
            let detail = serde_json::from_str::<Value>(body)
                .ok()
                .and_then(|v| {
                    v.pointer("/error/message")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .unwrap_or_else(|| safe_excerpt(body, 240).to_string());
            let message = if detail.trim().is_empty() {
                GEMINI_CLI_ENTITLEMENT_MESSAGE.to_string()
            } else {
                format!("{GEMINI_CLI_ENTITLEMENT_MESSAGE} (server said: {detail})")
            };
            return LlmError::Api { status, message };
        }
    }
    api_error(status, body, retry_after)
}

fn cloud_metadata(kind: CloudCodeKind, configured_project: Option<&str>) -> Value {
    let mut metadata = match kind {
        CloudCodeKind::GeminiCli => json!({
            "ideType": "IDE_UNSPECIFIED",
            "platform": "PLATFORM_UNSPECIFIED",
            "pluginType": "GEMINI"
        }),
        CloudCodeKind::Antigravity => json!({
            "ideType": "ANTIGRAVITY",
            "platform": "PLATFORM_UNSPECIFIED",
            "pluginType": "ANTIGRAVITY"
        }),
    };
    if let Some(project) = configured_project.filter(|p| !p.trim().is_empty()) {
        metadata["duetProject"] = json!(project);
    }
    metadata
}

fn load_code_assist_body(kind: CloudCodeKind, configured_project: Option<&str>) -> Value {
    let mut body = json!({ "metadata": cloud_metadata(kind, configured_project) });
    if let Some(project) = configured_project.filter(|p| !p.trim().is_empty()) {
        body["cloudaicompanionProject"] = json!(project);
    }
    body
}

fn onboard_user_body(
    kind: CloudCodeKind,
    tier_id: &str,
    configured_project: Option<&str>,
) -> Value {
    let mut body = json!({
        "tierId": tier_id,
        "metadata": cloud_metadata(kind, configured_project)
    });
    if let Some(project) = configured_project.filter(|p| !p.trim().is_empty()) {
        body["cloudaicompanionProject"] = json!(project);
    }
    body
}

/// Project id out of a `cloudaicompanionProject` value, which the server
/// sends either as a bare string or as an `{id}` object.
fn companion_project(value: Option<&Value>) -> Option<String> {
    match value {
        Some(Value::String(text)) if !text.trim().is_empty() => Some(text.clone()),
        Some(Value::Object(map)) => map
            .get("id")
            .and_then(Value::as_str)
            .filter(|p| !p.trim().is_empty())
            .map(str::to_string),
        _ => None,
    }
}

/// What a `loadCodeAssist` response tells us to do next.
#[derive(Debug, PartialEq, Eq)]
enum LoadBranch {
    /// Account is onboarded and this project must be used.
    Ready(String),
    /// Account is not onboarded yet; call `onboardUser` with this tier
    /// (the allowed tier marked default, else the legacy tier).
    Onboard { tier_id: String },
    /// Account has a tier but no project anywhere: a Google Cloud
    /// project is required before any generate call.
    NeedsProject,
}

fn load_branch(response: &Value, configured_project: Option<&str>) -> LoadBranch {
    let configured = configured_project.filter(|p| !p.trim().is_empty());
    let has_tier = match response.get("currentTier") {
        Some(Value::Object(map)) => !map.is_empty(),
        Some(Value::String(text)) => !text.trim().is_empty(),
        _ => false,
    };
    if has_tier {
        if let Some(project) = companion_project(response.get("cloudaicompanionProject"))
            .or_else(|| {
                response
                    .get("project")
                    .and_then(Value::as_str)
                    .filter(|p| !p.trim().is_empty())
                    .map(str::to_string)
            })
            .or_else(|| configured.map(str::to_string))
        {
            return LoadBranch::Ready(project);
        }
        return LoadBranch::NeedsProject;
    }
    let tier_id = response
        .get("allowedTiers")
        .and_then(Value::as_array)
        .and_then(|tiers| {
            tiers.iter().find(|tier| {
                tier.get("isDefault").and_then(Value::as_bool) == Some(true)
            })
        })
        .and_then(|tier| tier.get("id").and_then(Value::as_str))
        .filter(|id| !id.trim().is_empty())
        .unwrap_or("legacy-tier")
        .to_string();
    LoadBranch::Onboard { tier_id }
}

/// Project id out of a finished onboard operation, if it carried one.
fn operation_project(operation: &Value) -> Option<String> {
    companion_project(
        operation
            .pointer("/response/cloudaicompanionProject")
            .or_else(|| operation.get("cloudaicompanionProject")),
    )
}

fn operation_error(operation: &Value) -> Option<String> {
    let error = operation.get("error").filter(|e| !e.is_null())?;
    Some(
        error
            .get("message")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| error.to_string()),
    )
}

/// The v1internal generate envelope for each kind. Gemini CLI carries no
/// `requestId`/`userAgent`/`requestType`; Antigravity keeps all three.
fn cloud_envelope(
    kind: CloudCodeKind,
    model: &str,
    project: &str,
    prompt_id: &str,
    session_id: &str,
    mut request: Value,
) -> Value {
    if let Some(object) = request.as_object_mut() {
        object.insert("sessionId".into(), json!(session_id));
    }
    match kind {
        CloudCodeKind::GeminiCli => json!({
            "model": model,
            "project": project,
            "user_prompt_id": prompt_id,
            "request": request
        }),
        CloudCodeKind::Antigravity => json!({
            "model": model,
            "requestId": format!("agent-{prompt_id}"),
            "userAgent": "antigravity",
            "requestType": "agent",
            "project": project,
            "request": request
        }),
    }
}

/// Deterministic uuid-shaped id from a seed string, so one chat session
/// (or, failing that, one account) keeps one `sessionId` across turns
/// instead of minting a fresh one per request.
fn stable_session_id(seed: &str) -> String {
    let mut state: u64 = 0xcbf2_9ce4_8422_2325;
    let mut bytes = [0u8; 16];
    for (index, slot) in bytes.iter_mut().enumerate() {
        for byte in seed.bytes().chain(std::iter::once(index as u8)) {
            state ^= byte as u64;
            state = state.wrapping_mul(0x0000_0100_0000_01b3);
            state ^= state >> 29;
        }
        *slot = (state >> 32) as u8;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
    )
}

pub struct GeminiDriver {
    api_key: String,
    base_url: String,
    client: reqwest::Client,
    streaming_supported: bool,
    /// Cloud Code Assist (Gemini CLI / Antigravity OAuth): Bearer token,
    /// load/onboard project discovery, v1internal envelope instead of
    /// x-goog-api-key.
    cloud_code: Option<CloudCodeKind>,
    extra_headers: Vec<(String, String)>,
    project: std::sync::Mutex<Option<String>>,
    configured_project: Option<String>,
    session_id: String,
}

impl GeminiDriver {
    pub fn new(api_key: String, base_url: String) -> Self {
        let session_id = stable_session_id(&api_key);
        Self {
            api_key,
            base_url,
            client: client(),
            streaming_supported: true,
            cloud_code: None,
            extra_headers: Vec::new(),
            project: std::sync::Mutex::new(None),
            configured_project: None,
            session_id,
        }
    }

    pub fn with_streaming_support(mut self, supported: bool) -> Self {
        self.streaming_supported = supported;
        self
    }

    pub fn with_cloud_code(mut self, kind: CloudCodeKind) -> Self {
        self.cloud_code = Some(kind);
        self
    }

    /// Google Cloud project from account metadata, when the user set one
    /// (enterprise license route). Falls back to the CLI's env vars.
    pub fn with_configured_project(mut self, project: Option<String>) -> Self {
        self.configured_project = project
            .filter(|p| !p.trim().is_empty())
            .or_else(|| {
                std::env::var("GOOGLE_CLOUD_PROJECT")
                    .ok()
                    .filter(|p| !p.trim().is_empty())
            })
            .or_else(|| {
                std::env::var("GOOGLE_CLOUD_PROJECT_ID")
                    .ok()
                    .filter(|p| !p.trim().is_empty())
            });
        self
    }

    /// Pin `sessionId` to the chat session so it is stable across turns.
    pub fn with_session_key(mut self, session_key: &str) -> Self {
        if !session_key.trim().is_empty() {
            self.session_id = stable_session_id(session_key);
        }
        self
    }

    pub fn with_extra_headers(mut self, headers: Vec<(String, String)>) -> Self {
        self.extra_headers = headers;
        self
    }

    fn cloud_builder(&self, method: &str) -> reqwest::RequestBuilder {
        let mut builder = self
            .client
            .post(endpoint(&self.base_url, method))
            .bearer_auth(&self.api_key)
            .header("content-type", "application/json");
        for (key, value) in &self.extra_headers {
            builder = builder.header(key, value);
        }
        builder
    }

    async fn cloud_post_json(&self, method: &str, body: &Value) -> Result<Value, LlmError> {
        let resp = self
            .cloud_builder(method)
            .json(body)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let text = crate::llm_driver::read_body_capped(resp).await?;
        if status != 200 {
            return Err(cloud_api_error(self.cloud_code, status, &text, retry_after));
        }
        serde_json::from_str(&text).map_err(|e| {
            LlmError::Parse(format!(
                "Invalid Cloud Code Assist JSON from {method}: {e}: {}",
                safe_excerpt(&text, 200)
            ))
        })
    }

    fn needs_project_error(&self) -> LlmError {
        let message = match self.cloud_code {
            Some(CloudCodeKind::GeminiCli) => format!(
                "Gemini CLI needs a Google Cloud project for this account \
                 (Gemini Code Assist Standard/Enterprise license). Set \
                 GOOGLE_CLOUD_PROJECT or add a project_id to the account. \
                 {GEMINI_CLI_ENTITLEMENT_MESSAGE}"
            ),
            _ => "Antigravity needs a Google Cloud project for this account; \
                  set GOOGLE_CLOUD_PROJECT or add a project_id to the account."
                .to_string(),
        };
        LlmError::Api {
            status: 400,
            message,
        }
    }

    /// Resolve (and cache) the Cloud Code project, running the full
    /// loadCodeAssist branch: ready tier, onboardUser with the default
    /// or legacy tier plus bounded long-running-operation polling, or a
    /// plain project-required error. Generate is never attempted
    /// without a project.
    async fn cloud_project(&self) -> Result<String, LlmError> {
        if let Ok(guard) = self.project.lock() {
            if let Some(project) = guard.clone() {
                return Ok(project);
            }
        }
        let kind = self.cloud_code.unwrap_or(CloudCodeKind::GeminiCli);
        let configured = self.configured_project.as_deref();
        let loaded = self
            .cloud_post_json(
                "v1internal:loadCodeAssist",
                &load_code_assist_body(kind, configured),
            )
            .await?;
        let project = match load_branch(&loaded, configured) {
            LoadBranch::Ready(project) => project,
            LoadBranch::NeedsProject => return Err(self.needs_project_error()),
            LoadBranch::Onboard { tier_id } => {
                let mut operation = self
                    .cloud_post_json(
                        "v1internal:onboardUser",
                        &onboard_user_body(kind, &tier_id, configured),
                    )
                    .await?;
                // Bounded LRO poll: at most ~60s of 2s-interval checks.
                for _ in 0..30 {
                    if operation.get("done").and_then(Value::as_bool) == Some(true) {
                        break;
                    }
                    let Some(name) = operation
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|n| !n.trim().is_empty())
                        .map(str::to_string)
                    else {
                        break;
                    };
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    let path = if name.starts_with("v1internal/") {
                        name.clone()
                    } else {
                        format!("v1internal/{name}")
                    };
                    let mut builder = self
                        .client
                        .get(endpoint(&self.base_url, &path))
                        .bearer_auth(&self.api_key)
                        .header("content-type", "application/json");
                    for (key, value) in &self.extra_headers {
                        builder = builder.header(key, value);
                    }
                    let resp = builder.send().await.map_err(map_transport_error)?;
                    let status = resp.status().as_u16();
                    let retry_after = parse_retry_after_ms(resp.headers());
                    let text = crate::llm_driver::read_body_capped(resp).await?;
                    if status != 200 {
                        return Err(cloud_api_error(
                            self.cloud_code,
                            status,
                            &text,
                            retry_after,
                        ));
                    }
                    operation = serde_json::from_str(&text).map_err(|e| {
                        LlmError::Parse(format!(
                            "Invalid Cloud Code Assist operation JSON: {e}"
                        ))
                    })?;
                }
                if let Some(error) = operation_error(&operation) {
                    return Err(cloud_api_error(
                        self.cloud_code,
                        403,
                        &json!({ "error": { "message": error } }).to_string(),
                        None,
                    ));
                }
                if operation.get("done").and_then(Value::as_bool) != Some(true)
                    && operation_project(&operation).is_none()
                    && configured.is_none()
                {
                    return Err(LlmError::Timeout(
                        "Cloud Code Assist onboarding did not finish within 60 seconds"
                            .into(),
                    ));
                }
                match operation_project(&operation)
                    .or_else(|| configured.map(str::to_string))
                {
                    Some(project) => project,
                    None => return Err(self.needs_project_error()),
                }
            }
        };
        if let Ok(mut guard) = self.project.lock() {
            *guard = Some(project.clone());
        }
        Ok(project)
    }

    async fn cloud_request(
        &self,
        req: &CompletionRequest,
        stream: bool,
    ) -> Result<reqwest::RequestBuilder, LlmError> {
        let kind = self.cloud_code.unwrap_or(CloudCodeKind::GeminiCli);
        // Antigravity always streams; complete() aggregates that stream.
        let stream = stream || kind == CloudCodeKind::Antigravity;
        let project = self.cloud_project().await?;
        let method = if stream {
            "v1internal:streamGenerateContent?alt=sse"
        } else {
            "v1internal:generateContent"
        };
        let envelope = cloud_envelope(
            kind,
            &req.model,
            &project,
            &uuid::Uuid::new_v4().to_string(),
            &self.session_id,
            Self::build_body(req),
        );
        let mut builder = self
            .client
            .post(endpoint(&self.base_url, method))
            .bearer_auth(&self.api_key)
            .header("content-type", "application/json")
            .header(
                "accept",
                if stream {
                    "text/event-stream"
                } else {
                    "application/json"
                },
            );
        for (key, value) in &self.extra_headers {
            builder = builder.header(key, value);
        }
        Ok(builder.json(&envelope))
    }

    fn model_url(&self, model: &str, stream: bool) -> String {
        let model = model.strip_prefix("models/").unwrap_or(model);
        let safe_model: String = model
            .bytes()
            .map(|byte| {
                if byte.is_ascii_alphanumeric() || b"-._".contains(&byte) {
                    (byte as char).to_string()
                } else {
                    format!("%{byte:02X}")
                }
            })
            .collect();
        let method = if stream {
            "streamGenerateContent?alt=sse"
        } else {
            "generateContent"
        };
        endpoint(&self.base_url, &format!("models/{safe_model}:{method}"))
    }

    fn request(&self, req: &CompletionRequest, stream: bool) -> reqwest::RequestBuilder {
        self.client
            .post(self.model_url(&req.model, stream))
            .header("x-goog-api-key", &self.api_key)
            .header("content-type", "application/json")
            .json(&Self::build_body(req))
    }

    fn build_body(req: &CompletionRequest) -> Value {
        let mut system = req.system.clone().unwrap_or_default();
        let mut contents = Vec::new();
        let mut call_names: std::collections::HashMap<String, (String, Option<String>)> =
            std::collections::HashMap::new();
        for message in &req.messages {
            if message.role == Role::System {
                let extra = content_text(&message.content);
                if !extra.is_empty() {
                    if !system.is_empty() {
                        system.push('\n');
                    }
                    system.push_str(&extra);
                }
                continue;
            }
            let role = if message.role == Role::Assistant {
                "model"
            } else {
                "user"
            };
            let mut parts = Vec::new();
            match &message.content {
                MessageContent::Text(text) if !text.is_empty() => parts.push(json!({"text":text})),
                MessageContent::Text(_) => {}
                MessageContent::Blocks(blocks) => {
                    for block in blocks {
                        match block {
                            ContentBlock::Text { text } if !text.is_empty() => {
                                parts.push(json!({"text":text}))
                            }
                            ContentBlock::Text { .. } => {}
                            ContentBlock::Image { media_type, data } if role == "user" => {
                                parts.push(
                                    json!({"inlineData":{"mimeType":media_type,"data":data}}),
                                );
                            }
                            ContentBlock::Image { .. } => {}
                            ContentBlock::ToolUse {
                                id,
                                name,
                                input,
                                provider_metadata,
                            } if role == "model" => {
                                let metadata = provider_metadata.as_ref();
                                let provider_call_id = metadata
                                    .and_then(|m| m.get("functionCallId"))
                                    .and_then(Value::as_str)
                                    .map(str::to_string);
                                call_names
                                    .insert(id.clone(), (name.clone(), provider_call_id.clone()));
                                let mut part = json!({"functionCall":{"name":name,"args":if input.is_object(){input.clone()}else{json!({})}}});
                                if let Some(call_id) = provider_call_id {
                                    part["functionCall"]["id"] = json!(call_id);
                                }
                                if let Some(signature) = metadata
                                    .and_then(|m| m.get("thoughtSignature"))
                                    .and_then(Value::as_str)
                                {
                                    part["thoughtSignature"] = json!(signature);
                                }
                                parts.push(part);
                            }
                            ContentBlock::ToolResult {
                                tool_use_id,
                                content,
                                is_error,
                            } => {
                                let (name, provider_id) = call_names
                                    .get(tool_use_id)
                                    .cloned()
                                    .unwrap_or_else(|| ("unknown_tool".to_string(), None));
                                let mut response = if !*is_error {
                                    serde_json::from_str::<Value>(content)
                                        .ok()
                                        .filter(Value::is_object)
                                        .unwrap_or_else(|| json!({"result":content}))
                                } else {
                                    json!({"error":content})
                                };
                                if !response.is_object() {
                                    response = json!({"result":response});
                                }
                                let mut function_response =
                                    json!({"name":name,"response":response});
                                if let Some(provider_id) = provider_id {
                                    function_response["id"] = json!(provider_id);
                                }
                                parts.push(json!({"functionResponse":function_response}));
                            }
                            ContentBlock::Thinking { .. }
                            | ContentBlock::ServerToolUse { .. }
                            | ContentBlock::WebSearchToolResult { .. }
                            | ContentBlock::ToolUse { .. } => {}
                        }
                    }
                }
            }
            if !parts.is_empty() {
                contents.push(json!({"role":role,"parts":parts}));
            }
        }
        let declarations: Vec<Value> = req
            .tools
            .iter()
            .map(|tool| {
                json!({
                    "name":tool.name,
                    "description":tool.description,
                    "parameters":sanitize_gemini_schema(&tool.input_schema, 0),
                })
            })
            .collect();
        let mut body = json!({"contents":contents,"generationConfig":{"maxOutputTokens":req.max_tokens,"temperature":req.temperature}});
        if req.minimal_reasoning {
            if let Some(thinking) = gemini_minimal_thinking(&req.model) {
                body["generationConfig"]["thinkingConfig"] = thinking;
            }
        }
        if !system.is_empty() {
            body["systemInstruction"] = json!({"parts":[{"text":system}]});
        }
        if !declarations.is_empty() {
            body["tools"] = json!([{"functionDeclarations":declarations}]);
            body["toolConfig"] = json!({"functionCallingConfig":{"mode":"AUTO"}});
        }
        body
    }
}

/// The smallest thinking setting each Gemini family accepts
/// (https://ai.google.dev/gemini-api/docs/thinking): 2.5 Flash / Flash-Lite
/// turn thinking off with `thinkingBudget: 0`; 2.5 Pro cannot turn it off and
/// takes at least 128; Gemini 3 uses `thinkingLevel` ("low" is the lowest
/// level every Gemini 3 model takes). Unknown families get nothing.
pub(crate) fn gemini_minimal_thinking(model: &str) -> Option<Value> {
    let m = model.to_ascii_lowercase();
    if m.contains("gemini-3") {
        Some(json!({ "thinkingLevel": "low" }))
    } else if m.contains("2.5-pro") {
        Some(json!({ "thinkingBudget": 128 }))
    } else if m.contains("2.5-flash") {
        Some(json!({ "thinkingBudget": 0 }))
    } else {
        None
    }
}

fn content_text(content: &MessageContent) -> String {
    match content {
        MessageContent::Text(text) => text.clone(),
        MessageContent::Blocks(blocks) => blocks
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect(),
    }
}

fn sanitize_gemini_schema(schema: &Value, depth: usize) -> Value {
    if depth > 24 || !schema.is_object() {
        return json!({"type":"object"});
    }
    let mut out = Map::new();
    for key in [
        "type",
        "description",
        "format",
        "nullable",
        "enum",
        "required",
        "minimum",
        "maximum",
        "minLength",
        "maxLength",
        "minItems",
        "maxItems",
    ] {
        if let Some(value) = schema.get(key) {
            out.insert(key.to_string(), value.clone());
        }
    }
    if let Some(properties) = schema.get("properties").and_then(Value::as_object) {
        let mut safe = Map::new();
        for (key, value) in properties {
            safe.insert(key.clone(), sanitize_gemini_schema(value, depth + 1));
        }
        out.insert("properties".into(), Value::Object(safe));
    }
    if let Some(items) = schema.get("items") {
        out.insert("items".into(), sanitize_gemini_schema(items, depth + 1));
    }
    if !out.contains_key("type") {
        out.insert("type".into(), json!("object"));
    }
    Value::Object(out)
}

fn merge_json(target: &mut Value, source: &Value) {
    match (target, source) {
        (Value::Object(target), Value::Object(source)) => {
            for (key, value) in source {
                merge_json(target.entry(key.clone()).or_insert(Value::Null), value);
            }
        }
        (target, source) => *target = source.clone(),
    }
}

#[derive(Default)]
struct GeminiCallAccum {
    id: String,
    provider_id: Option<String>,
    name: String,
    args: Value,
    thought_signature: Option<String>,
}

fn gemini_usage(value: &Value) -> TokenUsage {
    let input = crate::llm_driver::clamp_u32(
        value.get("promptTokenCount").and_then(Value::as_u64).unwrap_or(0),
    );
    // R-10: reasoning ("thoughts") tokens are billed output too.
    let output = crate::llm_driver::clamp_u32(
        value
            .get("candidatesTokenCount")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .saturating_add(
                value
                    .get("thoughtsTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            ),
    );
    let total = value
        .get("totalTokenCount")
        .and_then(Value::as_u64)
        .map(crate::llm_driver::clamp_u32)
        .unwrap_or_else(|| input.saturating_add(output));
    TokenUsage {
        input_tokens: input,
        output_tokens: output,
        total_tokens: total,
        // Gemini reports cached prompt tokens as a subset of
        // promptTokenCount; it does not report cache writes.
        cache_read_tokens: crate::llm_driver::clamp_u32(
            value
                .get("cachedContentTokenCount")
                .and_then(Value::as_u64)
                .unwrap_or(0),
        ),
        cache_write_tokens: 0,
    }
}

fn gemini_finish_reason(raw: Option<&str>, has_tools: bool) -> StopReason {
    match raw {
        Some("MAX_TOKENS") => StopReason::MaxTokens,
        Some("STOP") if has_tools => StopReason::ToolUse,
        Some("STOP")
        | Some("SAFETY")
        | Some("RECITATION")
        | Some("BLOCKLIST")
        | Some("PROHIBITED_CONTENT") => StopReason::EndTurn,
        _ if has_tools => StopReason::ToolUse,
        _ => StopReason::EndTurn,
    }
}

fn add_gemini_parts(
    value: &Value,
    text: &mut String,
    calls: &mut BTreeMap<String, GeminiCallAccum>,
    on_event: Option<&(dyn Fn(StreamEvent) + Send + Sync)>,
) -> Result<(), LlmError> {
    let candidates = value
        .get("candidates")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for (candidate_index, candidate) in candidates.iter().enumerate() {
        let parts = candidate
            .pointer("/content/parts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for (part_index, part) in parts.iter().enumerate() {
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                continue;
            }
            if let Some(piece) = part.get("text").and_then(Value::as_str) {
                if !piece.is_empty() {
                    text.push_str(piece);
                    if let Some(callback) = on_event {
                        callback(StreamEvent::TextDelta(piece.to_string()));
                    }
                }
            }
            if let Some(call) = part.get("functionCall") {
                let name = call
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .ok_or_else(|| {
                        LlmError::Parse("Gemini functionCall is missing its name".into())
                    })?
                    .to_string();
                let provider_id = call
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .map(str::to_string);
                let key = provider_id
                    .clone()
                    .unwrap_or_else(|| format!("{candidate_index}:{part_index}:{name}"));
                let entry = calls.entry(key).or_default();
                if entry.id.is_empty() {
                    entry.id = provider_id
                        .clone()
                        .unwrap_or_else(|| format!("gemini-{}", uuid::Uuid::new_v4()));
                }
                if entry.provider_id.is_none() {
                    entry.provider_id = provider_id;
                }
                entry.name = name;
                if let Some(args) = call.get("args") {
                    if !args.is_object() {
                        return Err(LlmError::Parse(format!(
                            "Gemini arguments for '{}' must be an object",
                            entry.name
                        )));
                    }
                    if !entry.args.is_object() {
                        entry.args = json!({});
                    }
                    merge_json(&mut entry.args, args);
                }
                if let Some(signature) = part.get("thoughtSignature").and_then(Value::as_str) {
                    entry.thought_signature = Some(signature.to_string());
                }
            }
        }
    }
    Ok(())
}

fn build_gemini_completion(
    text: String,
    calls: BTreeMap<String, GeminiCallAccum>,
    finish: Option<&str>,
    usage: TokenUsage,
) -> Result<CompletionResponse, LlmError> {
    let mut tool_calls = Vec::new();
    let mut content = Vec::new();
    if !text.is_empty() {
        content.push(ContentBlock::Text { text });
    }
    for (_, call) in calls {
        if call.id.is_empty() || call.name.is_empty() || !call.args.is_object() {
            return Err(LlmError::Parse(
                "Gemini stream ended with an incomplete functionCall".into(),
            )
            .with_usage(usage.clone()));
        }
        let mut metadata = Map::new();
        if let Some(id) = call.provider_id {
            metadata.insert("functionCallId".into(), json!(id));
        }
        if let Some(signature) = call.thought_signature {
            metadata.insert("thoughtSignature".into(), json!(signature));
        }
        content.push(ContentBlock::ToolUse {
            id: call.id.clone(),
            name: call.name.clone(),
            input: call.args.clone(),
            provider_metadata: if metadata.is_empty() {
                None
            } else {
                Some(Value::Object(metadata))
            },
        });
        tool_calls.push(ToolCall {
            id: call.id,
            name: call.name,
            input: call.args,
        });
    }
    if matches!(finish, Some("MAX_TOKENS")) && !tool_calls.is_empty() {
        return Err(LlmError::Parse(
            "Gemini ended with MAX_TOKENS while emitting a functionCall".into(),
        )
        .with_usage(usage.clone()));
    }
    let stop_reason = gemini_finish_reason(finish, !tool_calls.is_empty());
    Ok(CompletionResponse {
        content,
        stop_reason,
        tool_calls,
        usage,
        model: None,
    })
}

/// Cloud Code Assist wraps the generateContent payload in `response`.
fn unwrap_cloud_code(value: Value) -> Value {
    match value.get("response") {
        Some(inner) if inner.is_object() => inner.clone(),
        _ => value,
    }
}

#[async_trait]
impl LlmDriver for GeminiDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        // Antigravity only serves the streaming method; aggregate it.
        if self.cloud_code == Some(CloudCodeKind::Antigravity) {
            return self.stream(req, &|_| {}).await;
        }
        let request = if self.cloud_code.is_some() {
            self.cloud_request(req, false).await?
        } else {
            self.request(req, false)
        };
        let response = request.send().await.map_err(map_transport_error)?;
        let status = response.status().as_u16();
        let retry_after = parse_retry_after_ms(response.headers());
        let body = crate::llm_driver::read_body_capped(response).await?;
        if status != 200 {
            return Err(cloud_api_error(self.cloud_code, status, &body, retry_after));
        }
        let value: Value = serde_json::from_str(&body).map_err(|e| {
            LlmError::Parse(format!(
                "Invalid Gemini JSON: {e}: {}",
                safe_excerpt(&body, 200)
            ))
        })?;
        let value = unwrap_cloud_code(value);
        if let Some(prompt_block) = value
            .pointer("/promptFeedback/blockReason")
            .and_then(Value::as_str)
        {
            return Err(LlmError::Api {
                status: 400,
                message: format!("Gemini blocked the prompt: {prompt_block}"),
            });
        }
        let mut text = String::new();
        let mut calls = BTreeMap::new();
        let usage = gemini_usage(value.get("usageMetadata").unwrap_or(&Value::Null));
        add_gemini_parts(&value, &mut text, &mut calls, None)
            .map_err(|e| e.with_usage(usage.clone()))?;
        let finish = value
            .pointer("/candidates/0/finishReason")
            .and_then(Value::as_str);
        build_gemini_completion(text, calls, finish, usage)
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        if !self.streaming_supported
            && self.cloud_code != Some(CloudCodeKind::Antigravity)
        {
            let response = self.complete(req).await?;
            emit_buffered_response(&response, on_event);
            return Ok(response);
        }
        let request = if self.cloud_code.is_some() {
            self.cloud_request(req, true).await?
        } else {
            self.request(req, true)
        };
        let response = request.send().await.map_err(map_transport_error)?;
        let status = response.status().as_u16();
        if status != 200 {
            let retry_after = parse_retry_after_ms(response.headers());
            let body = crate::llm_driver::read_body_capped(response).await?;
            return Err(cloud_api_error(
                self.cloud_code,
                status,
                &body,
                retry_after,
            ));
        }
        let mut text = String::new();
        let mut calls = BTreeMap::new();
        let mut finish: Option<String> = None;
        let mut usage = TokenUsage::default();
        let stream_result = for_each_sse_json(response, |value| {
            let value = unwrap_cloud_code(value);
            if let Some(metadata) = value.get("usageMetadata") {
                usage = gemini_usage(metadata);
            }
            if let Some(block_reason) = value
                .pointer("/promptFeedback/blockReason")
                .and_then(Value::as_str)
            {
                return Err(LlmError::Api {
                    status: 400,
                    message: format!("Gemini blocked the prompt: {block_reason}"),
                });
            }
            add_gemini_parts(&value, &mut text, &mut calls, Some(on_event))?;
            if let Some(reason) = value
                .pointer("/candidates/0/finishReason")
                .and_then(Value::as_str)
            {
                finish = Some(reason.to_string());
            }
            Ok(())
        })
        .await;
        if let Err(e) = stream_result {
            return Err(e.with_usage(usage));
        }
        let response = build_gemini_completion(text, calls, finish.as_deref(), usage)?;
        for call in &response.tool_calls {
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

// ── WebLLM browser/WebGPU bridge ────────────────────────────────────────────

/// One message from the WebView-hosted WebLLM runtime to the native agent.
#[derive(Debug, Clone)]
pub struct WebLlmBridgeMessage {
    pub response_json: String,
    pub is_final: bool,
    pub is_error: bool,
}

/// Pending request channels shared by the native FFI handle and WebLLM driver.
pub type WebLlmPending =
    Arc<std::sync::Mutex<HashMap<String, mpsc::UnboundedSender<WebLlmBridgeMessage>>>>;

pub fn new_webllm_pending() -> WebLlmPending {
    Arc::new(std::sync::Mutex::new(HashMap::new()))
}

struct PendingWebLlmRequest {
    request_id: String,
    pending: WebLlmPending,
}

impl Drop for PendingWebLlmRequest {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.remove(&self.request_id);
        }
    }
}

pub struct WebLlmDriver {
    callback: Option<Arc<dyn crate::NativeEventCallback>>,
    pending: WebLlmPending,
    session_key: String,
}

impl WebLlmDriver {
    pub fn new(
        callback: Option<Arc<dyn crate::NativeEventCallback>>,
        pending: WebLlmPending,
        session_key: String,
    ) -> Self {
        Self {
            callback,
            pending,
            session_key,
        }
    }

    async fn run(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        let request_id = uuid::Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel::<WebLlmBridgeMessage>();
        self.pending
            .lock()
            .map_err(|_| LlmError::Http("WebLLM bridge registry is unavailable".into()))?
            .insert(request_id.clone(), tx);
        let _guard = PendingWebLlmRequest {
            request_id: request_id.clone(),
            pending: self.pending.clone(),
        };

        // Reuse the OpenAI-shaped Chat Completions request body the WebLLM JS
        // API implements. It remains local to the app; it is never sent over
        // HTTP by this Rust adapter.
        let body = OpenAiDriver::build_body(req, true, false, false, false);
        crate::event_bus::emit(
            self.callback.as_deref(),
            "provider.request",
            &json!({
                "requestId": request_id,
                "provider": "webllm",
                "model": req.model,
                "request": body,
                "sessionKey": self.session_key,
            }),
        );

        let mut saw_delta = false;
        loop {
            let message = tokio::time::timeout(Duration::from_secs(600), rx.recv())
                .await
                .map_err(|_| {
                    LlmError::Timeout("Timed out waiting for the WebView/WebGPU bridge".into())
                })?
                .ok_or_else(|| LlmError::Http("WebLLM bridge closed the request channel".into()))?;
            if message.is_error {
                let detail = serde_json::from_str::<Value>(&message.response_json)
                    .ok()
                    .and_then(|value| {
                        value
                            .get("error")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_else(|| safe_excerpt(&message.response_json, 500).to_string());
                return Err(LlmError::Api {
                    status: 400,
                    message: detail,
                });
            }

            let payload: Value = serde_json::from_str(&message.response_json)
                .map_err(|error| LlmError::Parse(format!("Invalid WebLLM bridge JSON: {error}")))?;
            if message.is_final {
                let response = crate::llm_driver::parse_chat_completion(&payload)?;
                if !saw_delta {
                    for block in &response.content {
                        match block {
                            ContentBlock::Text { text } if !text.is_empty() => {
                                on_event(StreamEvent::TextDelta(text.clone()))
                            }
                            ContentBlock::ToolUse {
                                id, name, input, ..
                            } => {
                                on_event(StreamEvent::ToolUseStart {
                                    id: id.clone(),
                                    name: name.clone(),
                                });
                                on_event(StreamEvent::ToolUseEnd {
                                    id: id.clone(),
                                    name: name.clone(),
                                    input: input.clone(),
                                });
                            }
                            _ => {}
                        }
                    }
                }
                on_event(StreamEvent::MessageDone(response.clone()));
                return Ok(response);
            }

            match payload.get("type").and_then(Value::as_str).unwrap_or("") {
                "text_delta" => {
                    let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                    if !text.is_empty() {
                        saw_delta = true;
                        on_event(StreamEvent::TextDelta(text.to_string()));
                    }
                }
                "thinking_delta" => {
                    let text = payload.get("text").and_then(Value::as_str).unwrap_or("");
                    if !text.is_empty() {
                        saw_delta = true;
                        on_event(StreamEvent::ThinkingDelta(text.to_string()));
                    }
                }
                "tool_use_start" => {
                    let id = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| LlmError::Parse("WebLLM tool start is missing id".into()))?;
                    let name = payload
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            LlmError::Parse("WebLLM tool start is missing name".into())
                        })?;
                    saw_delta = true;
                    on_event(StreamEvent::ToolUseStart {
                        id: id.to_string(),
                        name: name.to_string(),
                    });
                }
                "tool_use_end" => {
                    let id = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| LlmError::Parse("WebLLM tool end is missing id".into()))?;
                    let name = payload
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| LlmError::Parse("WebLLM tool end is missing name".into()))?;
                    let input = payload
                        .get("input")
                        .filter(|value| value.is_object())
                        .cloned()
                        .ok_or_else(|| {
                            LlmError::Parse("WebLLM tool arguments must be a JSON object".into())
                        })?;
                    saw_delta = true;
                    on_event(StreamEvent::ToolUseEnd {
                        id: id.to_string(),
                        name: name.to_string(),
                        input,
                    });
                }
                other => {
                    return Err(LlmError::Parse(format!(
                        "Unknown WebLLM bridge event '{other}'"
                    )))
                }
            }
        }
    }
}

#[async_trait]
impl LlmDriver for WebLlmDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        self.run(req, &|_| {}).await
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        self.run(req, on_event).await
    }
}

#[cfg(test)]
mod protocol_tests {
    use super::*;
    use crate::types::{Message, ToolDefinition};

    fn request(model: &str) -> CompletionRequest {
        CompletionRequest {
            model: model.into(),
            messages: vec![Message::user("hi")],
            tools: vec![ToolDefinition {
                name: "lookup".into(),
                description: "lookup".into(),
                input_schema: json!({"type":"object","properties":{"q":{"type":"string"}},"required":["q"],"additionalProperties":false}),
                webview_only: false,
                approval_policy: None,
            }],
            max_tokens: 512,
            temperature: 0.2,
            system: Some("system".into()),
            minimal_reasoning: false,
        }
    }

    #[test]
    fn minimal_reasoning_maps_to_each_providers_documented_control() {
        // Gemini: 2.5 Flash off (0), 2.5 Pro minimum 128, Gemini 3 "low".
        for (model, expect) in [
            ("gemini-2.5-flash", Some(json!({"thinkingBudget": 0}))),
            ("gemini-2.5-flash-lite", Some(json!({"thinkingBudget": 0}))),
            ("gemini-2.5-pro", Some(json!({"thinkingBudget": 128}))),
            (
                "gemini-3-pro-preview",
                Some(json!({"thinkingLevel": "low"})),
            ),
            ("gemini-2.0-flash", None),
        ] {
            let mut r = request(model);
            r.minimal_reasoning = true;
            let body = GeminiDriver::build_body(&r);
            assert_eq!(
                body["generationConfig"].get("thinkingConfig").cloned(),
                expect,
                "{model}"
            );
            r.minimal_reasoning = false;
            assert!(GeminiDriver::build_body(&r)["generationConfig"]
                .get("thinkingConfig")
                .is_none());
        }
        // OpenAI Responses: reasoning.effort only for reasoning models.
        let d = OpenAiResponsesDriver::new("k".into(), "https://api.openai.com/v1".into());
        let mut r = request("o4-mini");
        r.minimal_reasoning = true;
        assert_eq!(
            d.build_body(&r, false)["reasoning"],
            json!({"effort": "low"})
        );
        let mut r = request("gpt-4.1");
        r.minimal_reasoning = true;
        assert!(d.build_body(&r, false).get("reasoning").is_none());
    }

    #[test]
    fn responses_driver_omits_authorization_for_anonymous_access() {
        let anonymous =
            OpenAiResponsesDriver::new(String::new(), "https://example.invalid/v1".into());
        let completion = request("gpt-5");
        let built = anonymous.request(&completion, false).build().unwrap();
        assert!(built.headers().get("authorization").is_none());
        assert_eq!(built.url().as_str(), "https://example.invalid/v1/responses");

        let authenticated =
            OpenAiResponsesDriver::new("secret".into(), "https://example.invalid/v1".into());
        let built = authenticated.request(&completion, false).build().unwrap();
        assert_eq!(
            built.headers().get("authorization").unwrap(),
            "Bearer secret"
        );
    }

    #[test]
    fn responses_function_tools_use_flat_schema_and_no_chat_shape() {
        let body = OpenAiResponsesDriver::new("key".into(), "https://example.invalid/v1".into())
            .build_body(&request("gpt-5"), false);
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["name"], "lookup");
        assert!(body["tools"][0].get("function").is_none());
        assert_eq!(body["max_output_tokens"], 512);
        assert_eq!(body["store"], false);
    }

    #[test]
    fn responses_gateway_can_omit_unsupported_parallel_tool_calls() {
        let body = OpenAiResponsesDriver::new("key".into(), "https://example.invalid/v1".into())
            .without_parallel_tool_calls()
            .build_body(&request("gpt-oss-20b"), false);
        assert!(body.get("parallel_tool_calls").is_none());
        assert_eq!(body["tools"][0]["type"], "function");
    }

    #[test]
    fn responses_tool_arguments_must_be_a_json_object() {
        assert!(response_tool_call(
            &json!({"type":"function_call","call_id":"c1","name":"x","arguments":"not-json"})
        )
        .is_err());
        assert!(response_tool_call(
            &json!({"type":"function_call","call_id":"c1","name":"x","arguments":"[]"})
        )
        .is_err());
        assert_eq!(
            response_tool_call(
                &json!({"type":"function_call","call_id":"c1","name":"x","arguments":"{}"})
            )
            .unwrap()
            .input,
            json!({})
        );
    }

    #[test]
    fn gemini_uses_function_declarations_and_native_function_response_parts() {
        let mut req = request("gemini-3.8-flash");
        let driver = GeminiDriver::new(
            "key".into(),
            "https://generativelanguage.googleapis.com/v1beta".into(),
        );
        let body = GeminiDriver::build_body(&req);
        assert!(body["tools"][0].get("functionDeclarations").is_some());
        assert_eq!(body["contents"][0]["role"], "user");
        assert!(body["contents"][0]["parts"][0].get("text").is_some());
        let _ = &driver;
        req.messages
            .push(Message::assistant_blocks(vec![ContentBlock::ToolUse {
                id: "internal".into(),
                name: "lookup".into(),
                input: json!({"q":"x"}),
                provider_metadata: Some(
                    json!({"functionCallId":"google-id","thoughtSignature":"sig"}),
                ),
            }]));
        req.messages
            .push(Message::tool_result("internal", "{\"found\":true}", false));
        let body = GeminiDriver::build_body(&req);
        assert_eq!(
            body["contents"][1]["parts"][0]["functionCall"]["id"],
            "google-id"
        );
        assert_eq!(body["contents"][1]["parts"][0]["thoughtSignature"], "sig");
        assert_eq!(
            body["contents"][2]["parts"][0]["functionResponse"]["id"],
            "google-id"
        );
    }

    fn responses_call_events() -> Vec<Value> {
        vec![
            json!({"type":"response.output_item.added","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"write_file","arguments":""}}),
            json!({"type":"response.function_call_arguments.done","item_id":"fc_1","arguments":"{\"path\":\"a.txt\"}"}),
            json!({"type":"response.output_item.done","item":{"type":"function_call","id":"fc_1","call_id":"call_1","name":"write_file","arguments":"{\"path\":\"a.txt\"}"}}),
        ]
    }

    fn feed_responses(events: Vec<Value>) -> (ResponsesStreamAccum, Vec<String>) {
        let seen = std::sync::Mutex::new(Vec::new());
        let on_event = |e: StreamEvent| {
            seen.lock().unwrap().push(match e {
                StreamEvent::ToolUseEnd { .. } => "tool_end".to_string(),
                StreamEvent::MessageDone(_) => "done".to_string(),
                _ => "other".to_string(),
            });
        };
        let mut accum = ResponsesStreamAccum::default();
        for event in events {
            accum.on_json(event, &on_event).unwrap();
        }
        let seen = seen.into_inner().unwrap();
        // finish() needs its own event sink; the caller re-checks via a
        // second accumulator when it cares about finish-time events.
        let _ = &seen;
        (accum, seen)
    }

    #[test]
    fn responses_and_gemini_cache_tokens_are_captured() {
        let usage = response_usage(&json!({
            "input_tokens": 10000, "output_tokens": 42, "total_tokens": 10042,
            "input_tokens_details": {"cached_tokens": 8192, "cache_write_tokens": 1024}
        }));
        assert_eq!(
            (usage.cache_read_tokens, usage.cache_write_tokens),
            (8192, 1024)
        );
        let usage = gemini_usage(&json!({
            "promptTokenCount": 10000, "candidatesTokenCount": 42,
            "totalTokenCount": 10042, "cachedContentTokenCount": 8192
        }));
        assert_eq!(
            (usage.cache_read_tokens, usage.cache_write_tokens),
            (8192, 0)
        );
        // Absent details parse as zeros.
        let usage = response_usage(&json!({"input_tokens": 10, "output_tokens": 2}));
        assert_eq!(
            (usage.cache_read_tokens, usage.cache_write_tokens),
            (0, 0)
        );
    }

    /// R-01: `response.incomplete` after a complete function call must not
    /// become a ToolUse turn (the non-streaming path already errors).
    #[test]
    fn responses_incomplete_with_tool_call_is_an_error() {
        let mut events = responses_call_events();
        events.push(json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"function_call","call_id":"call_1","name":"write_file","arguments":"{\"path\":\"a.txt\"}"}],"usage":{"input_tokens":10,"output_tokens":5}}}));
        let (accum, _) = feed_responses(events);
        let err = accum.finish(&|_| {}).unwrap_err();
        assert!(err.to_string().contains("incomplete"), "{err}");
        // Mandated C1: the incomplete turn's billed usage is not lost.
        let usage = err.usage().expect("incomplete error carries usage");
        assert_eq!((usage.input_tokens, usage.output_tokens), (10, 5));
    }

    /// R-01: EOF with no terminal event and a complete call is truncated,
    /// not a gateway-tolerated success.
    #[test]
    fn responses_eof_without_terminal_with_tool_call_is_an_error() {
        let (accum, _) = feed_responses(responses_call_events());
        assert!(accum.finish(&|_| {}).is_err());
    }

    /// Incomplete with only text: MaxTokens stop, usage from the payload.
    #[test]
    fn responses_incomplete_text_only_keeps_usage_and_max_tokens() {
        let (accum, _) = feed_responses(vec![
            json!({"type":"response.output_text.delta","delta":"partial"}),
            json!({"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[],"usage":{"input_tokens":10,"output_tokens":5}}}),
        ]);
        let done = accum.finish(&|_| {}).unwrap();
        assert_eq!(done.stop_reason, StopReason::MaxTokens);
        assert_eq!(done.usage.input_tokens, 10);
        assert_eq!(done.usage.output_tokens, 5);
        assert!(done.tool_calls.is_empty());
    }

    /// B1 review: some gateways send `response.completed` with no
    /// `response` payload at all. That is still a terminal event, so the
    /// fully streamed call is valid — terminal-ness is not the payload.
    #[test]
    fn responses_completed_without_payload_with_tool_call_succeeds() {
        let mut events = responses_call_events();
        events.push(json!({"type":"response.completed"}));
        let (accum, _) = feed_responses(events);
        let done = accum.finish(&|_| {}).unwrap();
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.tool_calls.len(), 1);
        assert_eq!(done.tool_calls[0].name, "write_file");
    }

    /// B1 review: the call may exist ONLY in the incomplete payload (no
    /// streamed item events). Rejecting only streamed calls leaked it.
    #[test]
    fn responses_incomplete_payload_only_tool_call_is_an_error() {
        let (accum, _) = feed_responses(vec![
            json!({"type":"response.incomplete","response":{"output":[{"type":"function_call","call_id":"call_1","name":"write_file","arguments":"{\"path\":\"a.txt\"}"}],"usage":{"input_tokens":10,"output_tokens":5}}}),
        ]);
        let err = accum.finish(&|_| {}).unwrap_err();
        assert!(err.to_string().contains("incomplete"), "{err}");
    }

    /// B1 review: the Responses object carries `"error": null` on success;
    /// that is not an error object.
    #[test]
    fn responses_completed_with_null_error_succeeds() {
        let mut events = responses_call_events();
        events.push(json!({"type":"response.completed","response":{"status":"completed","error":null,"output":[{"type":"function_call","call_id":"call_1","name":"write_file","arguments":"{\"path\":\"a.txt\"}"}],"usage":{"input_tokens":10,"output_tokens":5}}}));
        let (accum, _) = feed_responses(events);
        let done = accum.finish(&|_| {}).unwrap();
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.tool_calls.len(), 1);
    }

    /// The well-formed completed sequence still executes, usage intact.
    #[test]
    fn responses_completed_with_tool_call_succeeds() {
        let mut events = responses_call_events();
        events.push(json!({"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_1","name":"write_file","arguments":"{\"path\":\"a.txt\"}"}],"usage":{"input_tokens":10,"output_tokens":5}}}));
        let (accum, _) = feed_responses(events);
        let done = accum.finish(&|_| {}).unwrap();
        assert_eq!(done.stop_reason, StopReason::ToolUse);
        assert_eq!(done.tool_calls.len(), 1);
        assert_eq!(done.usage.total_tokens, 15);
    }
    #[test]
    fn cloud_code_load_branch_covers_ready_onboard_and_needs_project() {
        // Onboarded with a companion project (string and object shapes).
        assert_eq!(
            load_branch(
                &json!({"currentTier": {"id": "standard-tier"},
                        "cloudaicompanionProject": "proj-1"}),
                None
            ),
            LoadBranch::Ready("proj-1".into())
        );
        assert_eq!(
            load_branch(
                &json!({"currentTier": {"id": "standard-tier"},
                        "cloudaicompanionProject": {"id": "proj-2"}}),
                None
            ),
            LoadBranch::Ready("proj-2".into())
        );
        // Tier but no project: configured project wins, else required.
        assert_eq!(
            load_branch(
                &json!({"currentTier": {"id": "standard-tier"}}),
                Some("proj-3")
            ),
            LoadBranch::Ready("proj-3".into())
        );
        assert_eq!(
            load_branch(&json!({"currentTier": {"id": "standard-tier"}}), None),
            LoadBranch::NeedsProject
        );
        // Not onboarded: default allowed tier, else legacy tier.
        assert_eq!(
            load_branch(
                &json!({"allowedTiers": [
                    {"id": "free-tier", "isDefault": false},
                    {"id": "standard-tier", "isDefault": true}
                ]}),
                None
            ),
            LoadBranch::Onboard {
                tier_id: "standard-tier".into()
            }
        );
        assert_eq!(
            load_branch(&json!({"allowedTiers": []}), None),
            LoadBranch::Onboard {
                tier_id: "legacy-tier".into()
            }
        );
        assert_eq!(
            load_branch(&json!({}), Some("proj-4")),
            LoadBranch::Onboard {
                tier_id: "legacy-tier".into()
            }
        );
        // Finished onboard operation carries the project.
        assert_eq!(
            operation_project(&json!({
                "done": true,
                "response": {"cloudaicompanionProject": {"id": "proj-5"}}
            }))
            .as_deref(),
            Some("proj-5")
        );
        assert_eq!(
            operation_error(&json!({"done": true, "error": {"message": "nope"}}))
                .as_deref(),
            Some("nope")
        );
    }

    #[test]
    fn cloud_code_metadata_and_bodies_split_by_kind() {
        let gemini = load_code_assist_body(CloudCodeKind::GeminiCli, Some("proj"));
        assert_eq!(gemini["cloudaicompanionProject"], "proj");
        assert_eq!(gemini["metadata"]["pluginType"], "GEMINI");
        assert_eq!(gemini["metadata"]["duetProject"], "proj");
        let antigravity = load_code_assist_body(CloudCodeKind::Antigravity, None);
        assert_eq!(antigravity["metadata"]["ideType"], "ANTIGRAVITY");
        assert!(antigravity.get("cloudaicompanionProject").is_none());
        let onboard = onboard_user_body(CloudCodeKind::GeminiCli, "legacy-tier", None);
        assert_eq!(onboard["tierId"], "legacy-tier");
    }

    #[test]
    fn cloud_envelope_gemini_cli_has_no_antigravity_fields() {
        let body = json!({"contents": []});
        let gemini = cloud_envelope(
            CloudCodeKind::GeminiCli,
            "gemini-2.5-flash",
            "proj",
            "prompt-1",
            "session-1",
            body.clone(),
        );
        assert_eq!(gemini["model"], "gemini-2.5-flash");
        assert_eq!(gemini["project"], "proj");
        assert_eq!(gemini["user_prompt_id"], "prompt-1");
        assert_eq!(gemini["request"]["sessionId"], "session-1");
        assert!(gemini.get("requestId").is_none());
        assert!(gemini.get("userAgent").is_none());
        assert!(gemini.get("requestType").is_none());
        let antigravity = cloud_envelope(
            CloudCodeKind::Antigravity,
            "gemini-3.7-flash",
            "proj",
            "prompt-1",
            "session-1",
            body,
        );
        assert_eq!(antigravity["requestId"], "agent-prompt-1");
        assert_eq!(antigravity["userAgent"], "antigravity");
        assert_eq!(antigravity["requestType"], "agent");
        assert_eq!(antigravity["project"], "proj");
        // sessionId is stable for one seed and differs across seeds.
        assert_eq!(stable_session_id("chat-a"), stable_session_id("chat-a"));
        assert_ne!(stable_session_id("chat-a"), stable_session_id("chat-b"));
        assert_eq!(stable_session_id("chat-a").len(), 36);
    }

    #[test]
    fn gemini_cli_entitlement_errors_are_plain_and_non_retryable() {
        for (status, body) in [
            (403, r#"{"error":{"message":"Permission denied"}}"#),
            (400, r#"{"error":{"message":"User is ineligible for this tier"}}"#),
            (401, r#"{"error":{"message":"No valid license found"}}"#),
        ] {
            let err = cloud_api_error(
                Some(CloudCodeKind::GeminiCli),
                status,
                body,
                None,
            );
            assert!(!err.is_retryable(), "{err}");
            let text = err.to_string();
            assert!(text.contains("moved to Antigravity on 18 June 2026"), "{text}");
            assert!(text.contains("paid Gemini API key"), "{text}");
            assert!(text.contains("Enterprise license"), "{text}");
        }
        // Antigravity and plain Gemini API errors keep the server message.
        let err = cloud_api_error(
            Some(CloudCodeKind::Antigravity),
            403,
            r#"{"error":{"message":"Permission denied"}}"#,
            None,
        );
        assert!(err.to_string().contains("Permission denied"));
        assert!(!err.to_string().contains("18 June 2026"));
        // Rate limits stay rate limits even on the Gemini CLI route.
        let err = cloud_api_error(
            Some(CloudCodeKind::GeminiCli),
            429,
            r#"{"error":{"message":"license quota"}}"#,
            Some(1000),
        );
        assert!(err.is_retryable());
    }

}
