//! Chat/catalog execution for OAuth-connected providers.
//!
//! The OAuth sign-in catalog (`oauth_providers.rs`) only proves how an
//! account is connected. This module is the other half: every connected
//! OAuth account is also a chat provider. Providers with an
//! OpenAI/Anthropic/Gemini-shaped wire reuse the generic drivers with the
//! headers/body adjustments in [`headers_for`] and `agent_loop::create_driver`;
//! providers with a bespoke wire (Amazon Q/Kiro eventstream, Cursor and
//! Devin Connect-RPC protobuf, Qoder gateway, Zed hosted completions) are
//! executed here. Nothing in this module invents a price: subscription
//! routes report unknown cost unless their own catalog says otherwise.

use crate::auth::AccountIdentity;
use crate::llm_driver::{
    emit_buffered_response, map_transport_error, parse_retry_after_ms, read_body_capped,
    safe_excerpt, CompletionRequest, CompletionResponse, LlmDriver, LlmError, StreamEvent,
};
use crate::provider_catalog::ProviderModelInfo;
use crate::runtime_config::AgentRuntimeConfig;
use crate::types::{ContentBlock, MessageContent, Role, StopReason, TokenUsage, ToolCall};
use crate::NativeAgentError;
use async_trait::async_trait;
use futures::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::time::Duration;

pub const OAUTH_PROVIDER_IDS: &[&str] = &[
    "gemini-cli",
    "antigravity",
    "agy",
    "amazon-q",
    "kiro",
    "claude-code",
    "cline",
    "clinepass",
    "codebuddy-cn",
    "codex",
    "cursor",
    "devin-cli",
    "devin-desktop",
    "github-copilot",
    "ghe-copilot",
    "grok-build",
    "kimi-coding",
    "muse-code",
    "openference",
    "qoder",
    "xai-oauth",
    "zed-hosted",
];

pub fn is_oauth_provider(provider: &str) -> bool {
    OAUTH_PROVIDER_IDS.contains(&provider)
}

/// Providers whose chat wire is bespoke and executed by
/// [`OAuthSpecialDriver`] instead of a generic protocol driver.
/// Gateways that only answer streaming requests: a non-streaming
/// complete() must aggregate the stream instead of posting stream:false.
pub fn force_stream(provider: &str) -> bool {
    matches!(
        provider,
        "cline" | "clinepass" | "ghe-copilot" | "codebuddy-cn"
    )
}

/// Providers that cannot honestly run chat on this phone. Devin CLI needs
/// its local binary on a computer; Qoder's PAT/chat flow needs the desktop
/// WASM request signing. They stay listed with this plain reason instead of
/// being presented as chat-ready.
pub fn unsupported_reason(provider: &str) -> Option<&'static str> {
    match provider {
        "devin-cli" => Some(
            "Unsupported on mobile: Devin CLI needs the local Devin binary on a computer.",
        ),
        "qoder" => Some(
            "Unsupported on mobile: Qoder chat needs its desktop WASM request signing (PAT flow).",
        ),
        _ => None,
    }
}

pub fn is_special_driver(provider: &str) -> bool {
    matches!(
        provider,
        "amazon-q" | "kiro" | "cursor" | "devin-desktop" | "zed-hosted"
    )
}

#[derive(Debug, Clone, Copy)]
pub struct FallbackModel {
    pub id: &'static str,
    pub name: &'static str,
    pub context_length: u64,
    pub vision: bool,
    pub reasoning: bool,
}

const fn fm(
    id: &'static str,
    name: &'static str,
    context_length: u64,
    vision: bool,
    reasoning: bool,
) -> FallbackModel {
    FallbackModel {
        id,
        name,
        context_length,
        vision,
        reasoning,
    }
}

/// Gemini CLI has no fetchAvailableModels catalog; these are the models
/// the CLI itself defaults to on the Code Assist route.
const GOOGLE_CLI_MODELS: &[FallbackModel] = &[
    fm("gemini-2.5-flash", "Gemini 2.5 Flash", 1_048_576, true, true),
    fm("gemini-2.5-pro", "Gemini 2.5 Pro", 1_048_576, true, true),
    fm(
        "gemini-2.5-flash-lite",
        "Gemini 2.5 Flash-Lite",
        1_048_576,
        true,
        true,
    ),
];

/// Gemini CLI release reported in the Cloud Code user-agent.
pub const GEMINI_CLI_VERSION: &str = "0.71.1";
const ANTIGRAVITY_MODELS: &[FallbackModel] = &[
    fm("gemini-3.7-flash", "Gemini 3.7 Flash", 1_048_576, true, true),
    fm("gemini-3.6-flash", "Gemini 3.6 Flash", 1_048_576, true, true),
    fm("gemini-3.5-flash", "Gemini 3.5 Flash", 1_048_576, true, true),
    fm("gemini-3.1-pro", "Gemini 3.1 Pro", 1_048_576, true, true),
    fm("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000, true, true),
    fm("claude-opus-4-6", "Claude Opus 4.6", 200_000, true, true),
    fm("gpt-oss-120b", "GPT-OSS 120B", 131_072, false, true),
];
/// Exact CodeWhisperer model ids use dots, not Anthropic's dashes.
const AMAZON_MODELS: &[FallbackModel] = &[
    fm("claude-sonnet-4.5", "Claude Sonnet 4.5", 200_000, true, true),
    fm("claude-opus-4.5", "Claude Opus 4.5", 200_000, true, true),
    fm("claude-haiku-4.5", "Claude Haiku 4.5", 200_000, true, true),
    fm("auto", "Auto", 200_000, true, true),
];
const CLAUDE_MODELS: &[FallbackModel] = &[
    fm("claude-sonnet-5-5", "Claude Sonnet 5.5", 200_000, true, true),
    fm("claude-opus-5-5", "Claude Opus 5.5", 200_000, true, true),
    fm("claude-haiku-4-5", "Claude Haiku 4.5", 200_000, true, true),
];
const CLINE_MODELS: &[FallbackModel] = &[
    fm(
        "anthropic/claude-sonnet-4-6",
        "Claude Sonnet 4.6",
        200_000,
        true,
        true,
    ),
    fm("openai/gpt-5.5", "GPT-5.5", 272_000, true, true),
    fm(
        "google/gemini-3.7-flash",
        "Gemini 3.7 Flash",
        1_048_576,
        true,
        true,
    ),
    fm("x-ai/grok-4.3", "Grok 4.3", 256_000, true, true),
];
/// ClinePass serves its own `cline-pass/*` bucket (open-weight coding
/// models), not pass-prefixed copies of the Cline catalog.
const CLINEPASS_MODELS: &[FallbackModel] = &[
    fm("cline-pass/glm-5.2", "GLM-5.2 (ClinePass)", 200_000, false, true),
    fm(
        "cline-pass/kimi-k2.7-code",
        "Kimi K2.7 Code (ClinePass)",
        256_000,
        false,
        true,
    ),
    fm(
        "cline-pass/minimax-m2.7",
        "MiniMax M2.7 (ClinePass)",
        200_000,
        false,
        true,
    ),
];
const CODEBUDDY_MODELS: &[FallbackModel] = &[
    fm("glm-5.2", "GLM-5.2", 200_000, false, true),
    fm("kimi-k2.7", "Kimi K2.7", 256_000, false, true),
    fm("minimax-m2.7", "MiniMax M2.7", 200_000, false, true),
    fm("deepseek-v4-pro", "DeepSeek V4 Pro", 200_000, false, true),
    fm("hunyuan-chat", "Hunyuan Chat", 200_000, false, true),
];
const CODEX_MODELS: &[FallbackModel] = &[
    fm("gpt-5.5", "GPT-5.5 (Codex)", 272_000, true, true),
    fm("gpt-5.4", "GPT-5.4 (Codex)", 272_000, true, true),
    fm("gpt-5.3-codex", "GPT-5.3 Codex", 272_000, true, true),
    fm("gpt-5.2-codex", "GPT-5.2 Codex", 272_000, true, true),
];
const CURSOR_MODELS: &[FallbackModel] = &[
    fm("default", "Cursor Auto", 200_000, true, true),
    fm("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000, true, true),
    fm("gpt-5.5", "GPT-5.5", 272_000, true, true),
    fm("gemini-3.7-flash", "Gemini 3.7 Flash", 1_048_576, true, true),
    fm("grok-4.3", "Grok 4.3", 256_000, true, true),
];
const DEVIN_MODELS: &[FallbackModel] = &[
    fm("swe-1-6-fast", "SWE-1.6 Fast", 200_000, false, true),
    fm(
        "claude-sonnet-4-6-thinking",
        "Claude Sonnet 4.6 Thinking",
        200_000,
        true,
        true,
    ),
    fm("swe-2-high", "SWE-2 High", 200_000, false, true),
    fm("gpt-5.5", "GPT-5.5", 272_000, true, true),
];
const COPILOT_MODELS: &[FallbackModel] = &[
    fm("claude-sonnet-4-6", "Claude Sonnet 4.6", 200_000, true, true),
    fm("gpt-5.5", "GPT-5.5", 272_000, true, true),
    fm("gemini-3.7-flash", "Gemini 3.7 Flash", 1_048_576, true, true),
    fm("grok-4.3", "Grok 4.3", 256_000, true, true),
];
/// Grok Build (subscription CLI proxy) models. The live catalog replaces
/// these; ids/context are the CLI proxy's own, not api.x.ai's.
const GROK_BUILD_MODELS: &[FallbackModel] = &[
    fm("grok-4.7", "Grok 4.7", 500_000, true, true),
    fm("grok-4.6", "Grok 4.6", 500_000, true, true),
    fm("grok-4.5", "Grok 4.5", 500_000, true, true),
    fm("grok-build", "Grok Build", 500_000, true, true),
];
/// xAI developer API (api.x.ai) models — a separate route from Grok Build.
const GROK_MODELS: &[FallbackModel] = &[
    fm("grok-4.3", "Grok 4.3", 256_000, true, true),
    fm("grok-code-fast-1", "Grok Code Fast 1", 256_000, false, true),
    fm("grok-4.1-fast", "Grok 4.1 Fast", 256_000, true, true),
];

/// Grok CLI (grok-shell) release reported to the CLI chat proxy. The proxy
/// rejects clients below its floor, so this tracks a current CLI release.
pub const GROK_SHELL_VERSION: &str = "1.0.41";
/// Kimi Code plan model ids on the coding endpoint.
const KIMI_MODELS: &[FallbackModel] = &[
    fm("kimi-for-coding", "Kimi for Coding", 256_000, true, true),
    fm(
        "kimi-for-coding-highspeed",
        "Kimi for Coding Highspeed",
        256_000,
        true,
        true,
    ),
    fm("kimi-k3", "Kimi K3", 256_000, true, true),
];
const MUSE_MODELS: &[FallbackModel] = &[
    fm("muse-spark-1.3", "Muse Spark 1.3", 1_048_576, true, true),
    fm("muse-wonder-1.0", "Muse Wonder 1.0", 1_048_576, true, true),
];
/// Openference's seeded open-weight catalog, not frontier aliases.
const OPENFERENCE_MODELS: &[FallbackModel] = &[
    fm("glm-5.2", "GLM-5.2", 200_000, false, true),
    fm("qwen3.8-27b", "Qwen3.8 27B", 256_000, false, true),
    fm("llama-3.2-3b", "Llama 3.2 3B", 128_000, false, false),
];
/// Zed's live `/models` catalog is authoritative and account-scoped
/// (plan/organization decide what is served), so there is deliberately no
/// predefined fallback list: an unreachable catalog is an honest empty
/// result, never invented model ids.
const ZED_MODELS: &[FallbackModel] = &[];

/// Predefined, labelled fallback rows for an OAuth provider. These are the
/// models the provider's own client exposes; the live catalog replaces them
/// whenever it can be fetched.
pub fn fallback_models(provider: &str) -> &'static [FallbackModel] {
    match provider {
        "gemini-cli" => GOOGLE_CLI_MODELS,
        "antigravity" | "agy" => ANTIGRAVITY_MODELS,
        "amazon-q" | "kiro" => AMAZON_MODELS,
        "claude-code" => CLAUDE_MODELS,
        "cline" => CLINE_MODELS,
        "clinepass" => CLINEPASS_MODELS,
        "codebuddy-cn" => CODEBUDDY_MODELS,
        "codex" => CODEX_MODELS,
        "cursor" => CURSOR_MODELS,
        "devin-desktop" => DEVIN_MODELS,
        "github-copilot" | "ghe-copilot" => COPILOT_MODELS,
        "grok-build" => GROK_BUILD_MODELS,
        "xai-oauth" => GROK_MODELS,
        "kimi-coding" => KIMI_MODELS,
        "muse-code" => MUSE_MODELS,
        "openference" => OPENFERENCE_MODELS,
        // Unsupported on mobile: no fallback models are presented.
        "devin-cli" | "qoder" => &[],
        "zed-hosted" => ZED_MODELS,
        _ => &[],
    }
}

pub fn fallback_model(provider: &str, model: &str) -> Option<&'static FallbackModel> {
    fallback_models(provider)
        .iter()
        .find(|m| m.id.eq_ignore_ascii_case(model.trim()))
}

// ── Small encoding helpers ──────────────────────────────────────────────────

const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn b64_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

pub fn b64_decode(raw: &str) -> Option<Vec<u8>> {
    let mut vals = Vec::new();
    for ch in raw.trim().trim_end_matches('=').chars() {
        let v = match ch {
            'A'..='Z' => ch as u8 - b'A',
            'a'..='z' => ch as u8 - b'a' + 26,
            '0'..='9' => ch as u8 - b'0' + 52,
            '+' | '-' => 62,
            '/' | '_' => 63,
            '\n' | '\r' | ' ' | '\t' => continue,
            _ => return None,
        };
        vals.push(v);
    }
    let mut out = Vec::new();
    for chunk in vals.chunks(4) {
        if chunk.len() < 2 {
            return None;
        }
        let mut n: u32 = 0;
        for i in 0..4 {
            n = (n << 6) | (*chunk.get(i).unwrap_or(&0) as u32);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

fn hex_lower(data: &[u8]) -> String {
    data.iter().map(|b| format!("{b:02x}")).collect()
}

fn sha256_hex(text: &str) -> String {
    hex_lower(&Sha256::digest(text.as_bytes()))
}

/// Decode a JWT payload (no signature check — the token came from the
/// provider's own sign-in and is only read for account/workspace claims).
pub fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = b64_decode(payload)?;
    serde_json::from_slice(&bytes).ok()
}

fn claim_string(claims: &Value, pointers: &[&str]) -> Option<String> {
    pointers.iter().find_map(|p| {
        claims
            .pointer(p)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    })
}

/// ChatGPT account/workspace id for Codex backend headers: stored metadata
/// first, then the id/access token claims.
pub fn codex_account_id(token: &str, metadata: &HashMap<String, String>) -> Option<String> {
    for key in ["chatgpt_account_id", "account_id", "workspace_id"] {
        if let Some(v) = metadata.get(key).filter(|v| !v.trim().is_empty()) {
            return Some(v.clone());
        }
    }
    let mut candidates = vec![token.to_string()];
    if let Some(id_token) = metadata.get("id_token") {
        candidates.push(id_token.clone());
    }
    for candidate in candidates {
        if let Some(claims) = jwt_claims(&candidate) {
            if let Some(id) = claim_string(
                &claims,
                &[
                    "/https:~1~1api.openai.com~1auth/chatgpt_account_id",
                    "/chatgpt_account_id",
                    "/account_id",
                    "/workspace_id",
                    "/organization_id",
                ],
            ) {
                return Some(id);
            }
        }
    }
    None
}

// ── Provider headers ────────────────────────────────────────────────────────

fn device_id(identity: Option<&AccountIdentity>, token: &str) -> String {
    identity
        .map(|i| i.device_id.clone())
        .filter(|d| !d.trim().is_empty())
        .unwrap_or_else(|| {
            let hash = sha256_hex(token);
            format!(
                "{}-{}-{}-{}-{}",
                &hash[0..8],
                &hash[8..12],
                &hash[12..16],
                &hash[16..20],
                &hash[20..32]
            )
        })
}

/// Extra headers an OAuth provider's chat/catalog endpoint requires beyond
/// `Authorization: Bearer <token>` (which the generic drivers add). The
/// token itself is only used where the provider wants it in a second header
/// (CodeBuddy `X-API-Key`, Amazon `x-amz-sso-bearer`).
pub fn headers_for(
    provider: &str,
    token: &str,
    identity: Option<&AccountIdentity>,
    metadata: &HashMap<String, String>,
    model: Option<&str>,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut push = |k: &str, v: String| out.push((k.to_string(), v));
    match provider {
        "gemini-cli" => {
            push(
                "user-agent",
                format!(
                    "GeminiCLI/{GEMINI_CLI_VERSION}/{} (android; arm64)",
                    model.filter(|m| !m.trim().is_empty()).unwrap_or("gemini-2.5-flash")
                ),
            );
            push("x-goog-api-client", "gl-node/22.14.0".into());
        }
        "antigravity" | "agy" => {
            push(
                "user-agent",
                "antigravity/1.0.0 (linux; x86_64) google-api-nodejs-client/9.15.1".into(),
            );
            push("x-goog-api-client", "gl-node/22.14.0".into());
        }
        "amazon-q" | "kiro" => {
            push("content-type", "application/x-amz-json-1.0".into());
            push("accept", "application/vnd.amazon.eventstream".into());
            push(
                "x-amz-target",
                "AmazonCodeWhispererStreamingService.GenerateAssistantResponse".into(),
            );
            push("x-amz-sso-bearer", token.to_string());
            push(
                "x-amzn-codewhisperer-machine-id",
                device_id(identity, token),
            );
            if provider == "kiro" {
                push("x-amzn-kiro-agent-mode", "spec".into());
                push(
                    "user-agent",
                    "aws-sdk-js/3.0.0 KiroIDE-1.0.0".into(),
                );
            } else {
                push("user-agent", "aws-sdk-js/3.0.0 AmazonQ-1.0.0".into());
            }
            if let Some(arn) = metadata
                .get("profile_arn")
                .or_else(|| metadata.get("profileArn"))
                .filter(|v| !v.trim().is_empty())
            {
                push("x-amzn-codewhisperer-profile-arn", arn.clone());
            }
        }
        "claude-code" => {
            push(
                "anthropic-beta",
                "claude-code-20250219,oauth-2025-04-20,fine-grained-tool-streaming-2025-05-14"
                    .into(),
            );
            push("anthropic-version", "2023-06-01".into());
            push("user-agent", "claude-cli/2.1.75".into());
            push("x-app", "cli".into());
        }
        "cline" | "clinepass" => {
            push("user-agent", "Cline/3.0.0".into());
            push("x-cline-version", "3.0.0".into());
            push("http-referer", "https://cline.bot".into());
            push("x-title", "Cline".into());
        }
        "codebuddy-cn" => {
            // OAuth profile: Bearer (added by the driver) + X-Domain +
            // X-User-Id from the token's JWT subject. No x-api-key and no
            // x-no-* opt-outs contradicting that identity.
            push("x-product", "SaaS".into());
            push("x-domain", "copilot.tencent.com".into());
            let user_id = metadata
                .get("user_id")
                .filter(|v| !v.trim().is_empty())
                .cloned()
                .or_else(|| {
                    jwt_claims(token).and_then(|claims| {
                        claim_string(&claims, &["/sub", "/user_id", "/userId", "/uid"])
                    })
                });
            if let Some(user_id) = user_id {
                push("x-user-id", user_id);
            }
            push("user-agent", "CLI/2.108.1 CodeBuddy/2.108.1".into());
            push("origin", "https://www.codebuddy.cn".into());
            push("referer", "https://www.codebuddy.cn".into());
            push("x-machine-id", device_id(identity, token));
        }
        "codex" => {
            push("originator", "codex_cli_rs".into());
            push("user-agent", "codex_cli_rs/0.144.0".into());
            push("session_id", device_id(identity, token));
            if let Some(account) = codex_account_id(token, metadata) {
                push("chatgpt-account-id", account);
            }
        }
        "cursor" => {
            let session = device_id(identity, token);
            push("connect-protocol-version", "1".into());
            push("connect-accept-encoding", "gzip".into());
            push("user-agent", "connect-es/1.6.1".into());
            push("x-cursor-client-version", CURSOR_CLIENT_VERSION.into());
            push("x-cursor-client-type", "ide".into());
            push("x-cursor-client-os", "linux".into());
            push("x-cursor-client-arch", "x64".into());
            push("x-cursor-client-device-type", "desktop".into());
            push("x-cursor-config-version", uuid::Uuid::new_v4().to_string());
            push(
                "x-cursor-timezone",
                identity
                    .map(|_| "Asia/Dhaka".to_string())
                    .unwrap_or_else(|| "UTC".into()),
            );
            push("x-ghost-mode", "true".into());
            push("x-session-id", session);
            push("x-client-key", sha256_hex(token));
            push("x-cursor-checksum", cursor_checksum(token, identity));
            let request_id = uuid::Uuid::new_v4().to_string();
            push("x-amzn-trace-id", format!("Root={request_id}"));
            push("x-request-id", request_id);
        }
        "devin-cli" | "devin-desktop" => {
            push("connect-protocol-version", "1".into());
            push("connect-accept-encoding", "gzip".into());
            push("user-agent", "connect-es/1.6.1".into());
        }
        "github-copilot" | "ghe-copilot" => {
            push("copilot-integration-id", "vscode-chat".into());
            push("editor-version", "vscode/1.104.0".into());
            push("editor-plugin-version", "copilot-chat/0.26.7".into());
            push("user-agent", "GitHubCopilotChat/0.26.7".into());
            push("openai-intent", "conversation-panel".into());
            push("x-initiator", "user".into());
            push("x-request-id", uuid::Uuid::new_v4().to_string());
            push("x-vscode-user-agent-library-version", "electron-fetch".into());
        }
        "grok-build" => {
            // CLI chat proxy identity: without these the proxy treats the
            // subscription token as an unentitled API client. The model
            // override header (not just the body) routes the request.
            push(
                "user-agent",
                format!("grok-shell/{GROK_SHELL_VERSION} (android; arm64)"),
            );
            push("x-grok-client-version", GROK_SHELL_VERSION.into());
            push("x-grok-client-identifier", "grok-shell".into());
            push("x-grok-client-mode", "headless".into());
            push("x-xai-token-auth", "xai-grok-cli".into());
            if let Some(model) = model.filter(|m| !m.trim().is_empty()) {
                push("x-grok-model-override", model.to_string());
            }
        }
        "xai-oauth" => {
            // api.x.ai developer route: no CLI proxy identity headers.
            push("user-agent", "MyApp/1.0.0".into());
        }
        "kimi-coding" => {
            // Kimi Code CLI fingerprint: the coding endpoint gates on the
            // CLI platform identity, not a generic app name.
            push("user-agent", "kimi-code-cli/1.0.0".into());
            push("x-msh-platform", "kimi_code_cli".into());
            push("x-msh-version", "1.0.0".into());
            push("x-msh-device-name", "kimi-code-cli".into());
            push("x-msh-device-model", "android".into());
            push("x-msh-os-version", "android".into());
            push("x-msh-device-id", device_id(identity, token));
        }
        "muse-code" => {
            push("x-api-version", "1.0.0".into());
            push("user-agent", "muse-code/1.0.0".into());
        }
        "openference" => {
            push("user-agent", "openference-cli/1.0.0".into());
        }
        "qoder" => {
            push("cosy-clienttype", "10".into());
            push("cosy-version", "1.1.107-hotfix.5".into());
            push("cosy-machineid", device_id(identity, token));
            push("cosy-machineos", "linux".into());
            push("cosy-machinehostname", "myapp".into());
            push("cosy-paid-confirmed", "true".into());
            push("user-agent", "Qoder".into());
            let session = uuid::Uuid::new_v4().to_string();
            push("x-qoder-session-id", session.clone());
            push("x-session-id", session);
            push("x-request-set-id", uuid::Uuid::new_v4().to_string());
            if let Some(model) = model {
                push("x-qoder-model", model.to_string());
                push("x-model-key", model.to_string());
            }
        }
        "zed-hosted" => {
            push("user-agent", "Zed/1.30.2".into());
            push("x-zed-version", "1.30.2".into());
            // We parse the NDJSON status events (queued/started/failed/
            // stream_ended), so tell the cloud it may send them.
            push("x-zed-client-supports-status-messages", "true".into());
            push(
                "x-zed-client-supports-stream-ended-request-completion-status",
                "true".into(),
            );
            push("x-zed-system-id", device_id(identity, token));
            if let Some(uid) = metadata.get("user_id").filter(|v| !v.trim().is_empty()) {
                push("x-zed-user-id", uid.clone());
            }
        }
        _ => {}
    }
    out
}

/// Current Cursor client release reported on the legacy unified-chat wire.
pub const CURSOR_CLIENT_VERSION: &str = "3.36.4";

fn b64url_encode_nopad(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(T[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(T[n as usize & 63] as char);
        }
    }
    out
}

/// Cursor checksum for a fixed instant: `floor(now_ms / 1e6)` as a 6-byte
/// big-endian integer, ciphered byte-wise as `((b ^ prev) + i) & 0xff`
/// starting from `prev = 165` (each cipher byte becomes the next `prev`),
/// base64url without padding, followed by `<machine>/<mac>`.
fn cursor_checksum_at(now_ms: u64, machine: &str, mac: &str) -> String {
    let raw = (now_ms / 1_000_000).to_be_bytes();
    let mut prev: u8 = 165;
    let mut ciphered = [0u8; 6];
    for (i, byte) in raw[2..].iter().enumerate() {
        let cipher = (byte ^ prev).wrapping_add(i as u8);
        ciphered[i] = cipher;
        prev = cipher;
    }
    format!("{}{machine}/{mac}", b64url_encode_nopad(&ciphered))
}

/// Cursor's checksum: ciphered timestamp followed by the machine id (and
/// mac machine id) as 64-hex strings. The machine ids are derived from the
/// account's stable device identity so one account keeps one fingerprint
/// across requests.
fn cursor_checksum(token: &str, identity: Option<&AccountIdentity>) -> String {
    let machine = sha256_hex(&format!("cursor-machine:{}", device_id(identity, token)));
    let mac = sha256_hex(&format!("cursor-mac:{}", device_id(identity, token)));
    let now_ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
    cursor_checksum_at(now_ms, &machine, &mac)
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

fn http_client(http2: bool) -> reqwest::Client {
    let mut builder = crate::runtime_config::provider_client_builder()
        .redirect(crate::runtime_config::credential_redirect_policy())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(180));
    if http2 {
        builder = builder.http2_prior_knowledge();
    }
    builder.build().unwrap_or_else(|_| {
        crate::runtime_config::provider_client_builder()
            .build()
            .unwrap_or_else(|_| reqwest::Client::new())
    })
}

fn api_error(provider: &str, status: u16, body: &str, retry_after: Option<u64>) -> LlmError {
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
    let message = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.pointer("/message"))
                .or_else(|| v.pointer("/error"))
                .and_then(|e| {
                    e.as_str()
                        .map(str::to_string)
                        .or_else(|| Some(e.to_string()))
                })
        })
        .unwrap_or_else(|| safe_excerpt(body, 600).to_string());
    LlmError::Api {
        status,
        message: format!("{provider}: {message}"),
    }
}

async fn read_bytes_capped(resp: reqwest::Response) -> Result<Vec<u8>, LlmError> {
    const MAX: usize = 16 * 1024 * 1024;
    if let Some(len) = resp.content_length() {
        if len > MAX as u64 {
            return Err(LlmError::Http(format!(
                "provider response is {len} bytes, over the {MAX}-byte safety limit"
            )));
        }
    }
    let mut stream = resp.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(map_transport_error)?;
        if buf.len() + chunk.len() > MAX {
            return Err(LlmError::Http(format!(
                "provider response exceeded the {MAX}-byte safety limit"
            )));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn gunzip(data: &[u8]) -> Option<Vec<u8>> {
    let mut decoder = flate2::read::GzDecoder::new(data);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).ok()?;
    Some(out)
}

// ── Message conversion ──────────────────────────────────────────────────────

fn content_text(content: &MessageContent) -> String {
    match content {
        MessageContent::Text(text) => text.clone(),
        MessageContent::Blocks(blocks) => {
            let mut out = String::new();
            for block in blocks {
                match block {
                    ContentBlock::Text { text } => out.push_str(text),
                    ContentBlock::ToolUse { name, input, .. } => {
                        out.push_str(&format!("\n[tool call {name}: {input}]"));
                    }
                    ContentBlock::ToolResult { content, .. } => {
                        out.push_str(&format!("\n[tool result: {content}]"));
                    }
                    _ => {}
                }
            }
            out
        }
    }
}

fn system_text(req: &CompletionRequest) -> String {
    let mut system = req.system.clone().unwrap_or_default();
    for message in req.messages.iter().filter(|m| m.role == Role::System) {
        let extra = content_text(&message.content);
        if !extra.is_empty() {
            if !system.is_empty() {
                system.push('\n');
            }
            system.push_str(&extra);
        }
    }
    system
}

/// Tool protocol for bespoke wires that cannot carry native tool calls in a
/// shape we can encode: the model is told the tool list and must answer
/// with one JSON object when it wants a tool. This is a real executor
/// capability (the loop runs the calls), labelled as such in the catalog.
fn tool_protocol_prompt(req: &CompletionRequest) -> String {
    if req.tools.is_empty() {
        return String::new();
    }
    let tools: Vec<Value> = req
        .tools
        .iter()
        .map(|t| {
            json!({
                "name": t.name,
                "description": t.description,
                "parameters": t.input_schema,
            })
        })
        .collect();
    format!(
        "\n\nYou can call tools. Available tools (JSON): {}\n\
         When you need a tool, reply with ONLY one JSON object and no other text: \
         {{\"tool_calls\":[{{\"name\":\"<tool name>\",\"arguments\":{{<arguments object>}}}}]}}\n\
         You may include several tool_calls in that object. When you do not need a tool, reply normally.",
        Value::Array(tools)
    )
}

fn parse_tool_protocol(text: &str, req: &CompletionRequest) -> (String, Vec<ToolCall>) {
    if req.tools.is_empty() {
        return (text.to_string(), Vec::new());
    }
    let trimmed = text.trim();
    let candidate = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .map(|s| s.trim().trim_end_matches("```").trim())
        .unwrap_or(trimmed);
    let Ok(value) = serde_json::from_str::<Value>(candidate) else {
        return (text.to_string(), Vec::new());
    };
    let Some(calls) = value.get("tool_calls").and_then(Value::as_array) else {
        return (text.to_string(), Vec::new());
    };
    let mut out = Vec::new();
    for call in calls {
        let Some(name) = call.get("name").and_then(Value::as_str) else {
            continue;
        };
        if !req.tools.iter().any(|t| t.name == name) {
            continue;
        }
        let arguments = call
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| json!({}));
        let input = if let Some(encoded) = arguments.as_str() {
            serde_json::from_str::<Value>(encoded).unwrap_or_else(|_| json!({}))
        } else if arguments.is_object() {
            arguments
        } else {
            json!({})
        };
        out.push(ToolCall {
            id: format!("oauth-{}", uuid::Uuid::new_v4()),
            name: name.to_string(),
            input,
        });
    }
    if out.is_empty() {
        (text.to_string(), Vec::new())
    } else {
        (String::new(), out)
    }
}

fn build_response(
    text: String,
    calls: Vec<ToolCall>,
    usage: TokenUsage,
    model: Option<String>,
) -> CompletionResponse {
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
    CompletionResponse {
        content,
        stop_reason: if calls.is_empty() {
            StopReason::EndTurn
        } else {
            StopReason::ToolUse
        },
        tool_calls: calls,
        usage,
        model,
    }
}

fn openai_messages(req: &CompletionRequest, with_tool_protocol: bool) -> Vec<Value> {
    let mut out = Vec::new();
    let mut system = system_text(req);
    if with_tool_protocol {
        system.push_str(&tool_protocol_prompt(req));
    }
    if !system.is_empty() {
        out.push(json!({"role": "system", "content": system}));
    }
    for message in &req.messages {
        if message.role == Role::System {
            continue;
        }
        let role = if message.role == Role::Assistant {
            "assistant"
        } else {
            "user"
        };
        match &message.content {
            MessageContent::Text(text) => {
                out.push(json!({"role": role, "content": text}));
            }
            MessageContent::Blocks(blocks) => {
                let mut text_parts: Vec<String> = Vec::new();
                let mut image_parts: Vec<Value> = Vec::new();
                let mut tool_calls: Vec<Value> = Vec::new();
                let mut tool_messages: Vec<Value> = Vec::new();
                for block in blocks {
                    match block {
                        ContentBlock::Text { text } => text_parts.push(text.clone()),
                        ContentBlock::Image { media_type, data } if role == "user" => {
                            image_parts.push(json!({
                                "type": "image_url",
                                "image_url": {"url": format!("data:{media_type};base64,{data}")}
                            }));
                        }
                        ContentBlock::ToolUse { id, name, input, .. } => {
                            tool_calls.push(json!({
                                "id": id,
                                "type": "function",
                                "function": {"name": name, "arguments": input.to_string()}
                            }));
                        }
                        ContentBlock::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => {
                            tool_messages.push(json!({
                                "role": "tool",
                                "tool_call_id": tool_use_id,
                                "content": content
                            }));
                        }
                        _ => {}
                    }
                }
                if !image_parts.is_empty() {
                    out.extend(tool_messages);
                    let mut content = Vec::new();
                    if !text_parts.is_empty() {
                        content.push(json!({"type": "text", "text": text_parts.join("\n\n")}));
                    }
                    content.extend(image_parts);
                    out.push(json!({"role": role, "content": content}));
                    continue;
                }
                if !text_parts.is_empty() || !tool_calls.is_empty() {
                    let mut msg = serde_json::Map::new();
                    msg.insert("role".into(), json!(role));
                    msg.insert(
                        "content".into(),
                        if text_parts.is_empty() {
                            Value::Null
                        } else {
                            json!(text_parts.join(""))
                        },
                    );
                    if !tool_calls.is_empty() {
                        msg.insert("tool_calls".into(), json!(tool_calls));
                    }
                    out.push(Value::Object(msg));
                }
                out.extend(tool_messages);
            }
        }
    }
    out
}

fn usage_from(value: &Value) -> TokenUsage {
    let input = value
        .get("input_tokens")
        .or_else(|| value.get("prompt_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let output = value
        .get("output_tokens")
        .or_else(|| value.get("completion_tokens"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    TokenUsage {
        input_tokens: input.min(u32::MAX as u64) as u32,
        output_tokens: output.min(u32::MAX as u64) as u32,
        total_tokens: value
            .get("total_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(input + output)
            .min(u32::MAX as u64) as u32,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
    }
}

// ── Protobuf (minimal, for Cursor / Devin Connect-RPC) ─────────────────────

fn proto_varint(mut value: u64, out: &mut Vec<u8>) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            break;
        }
        out.push(byte | 0x80);
    }
}

fn proto_tag(field: u32, wire: u32, out: &mut Vec<u8>) {
    proto_varint(((field as u64) << 3) | wire as u64, out);
}

fn proto_string(field: u32, value: &str, out: &mut Vec<u8>) {
    proto_tag(field, 2, out);
    proto_varint(value.len() as u64, out);
    out.extend_from_slice(value.as_bytes());
}

fn proto_bytes(field: u32, value: &[u8], out: &mut Vec<u8>) {
    proto_tag(field, 2, out);
    proto_varint(value.len() as u64, out);
    out.extend_from_slice(value);
}

fn proto_var(field: u32, value: u64, out: &mut Vec<u8>) {
    proto_tag(field, 0, out);
    proto_varint(value, out);
}

fn read_varint(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut value: u64 = 0;
    let mut shift = 0;
    loop {
        let byte = *data.get(*pos)?;
        *pos += 1;
        value |= ((byte & 0x7f) as u64) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
        shift += 7;
        if shift > 63 {
            return None;
        }
    }
}

/// Every length-delimited field that decodes as printable UTF-8, recursively
/// (bounded). Connect-RPC responses carry text/model ids in nested messages
/// whose exact schema shifts between client releases; extracting strings is
/// the resilient read path, with JSON/tool-protocol parsing on top.
fn proto_strings(data: &[u8], depth: usize, out: &mut Vec<String>) {
    if depth > 6 || out.len() > 4096 {
        return;
    }
    let mut pos = 0usize;
    while pos < data.len() {
        let Some(tag) = read_varint(data, &mut pos) else {
            return;
        };
        let wire = tag & 7;
        match wire {
            0 => {
                if read_varint(data, &mut pos).is_none() {
                    return;
                }
            }
            1 => pos += 8,
            5 => pos += 4,
            2 => {
                let Some(len) = read_varint(data, &mut pos) else {
                    return;
                };
                let len = len as usize;
                if pos + len > data.len() {
                    return;
                }
                let slice = &data[pos..pos + len];
                pos += len;
                if let Ok(text) = std::str::from_utf8(slice) {
                    if !text.is_empty()
                        && text
                            .chars()
                            .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
                    {
                        out.push(text.to_string());
                    }
                }
                proto_strings(slice, depth + 1, out);
            }
            _ => return,
        }
        if pos > data.len() {
            return;
        }
    }
}


/// One decoded protobuf field (typed read path for Cursor responses and
/// catalogs; `proto_strings` remains only for the Devin wire).
enum ProtoValue<'a> {
    #[allow(dead_code)]
    Varint(u64),
    Bytes(&'a [u8]),
    Fixed64,
    Fixed32,
}

fn proto_fields(data: &[u8]) -> Option<Vec<(u32, ProtoValue<'_>)>> {
    let mut fields = Vec::new();
    let mut pos = 0usize;
    while pos < data.len() {
        let tag = read_varint(data, &mut pos)?;
        let field = (tag >> 3) as u32;
        if field == 0 {
            return None;
        }
        match tag & 7 {
            0 => fields.push((field, ProtoValue::Varint(read_varint(data, &mut pos)?))),
            1 => {
                pos = pos.checked_add(8)?;
                if pos > data.len() {
                    return None;
                }
                fields.push((field, ProtoValue::Fixed64));
            }
            2 => {
                let len = usize::try_from(read_varint(data, &mut pos)?).ok()?;
                let end = pos.checked_add(len)?;
                if end > data.len() {
                    return None;
                }
                fields.push((field, ProtoValue::Bytes(&data[pos..end])));
                pos = end;
            }
            5 => {
                pos = pos.checked_add(4)?;
                if pos > data.len() {
                    return None;
                }
                fields.push((field, ProtoValue::Fixed32));
            }
            _ => return None,
        }
    }
    Some(fields)
}

fn cursor_model_name(model: &str) -> &str {
    let model = model.trim();
    if model.is_empty() || model.eq_ignore_ascii_case("auto") {
        "default"
    } else {
        model
    }
}

/// Field 15: the pinned CursorSetting block of the legacy schema.
fn cursor_setting() -> Vec<u8> {
    let mut unknown6 = Vec::new();
    proto_bytes(1, &[], &mut unknown6);
    proto_bytes(2, &[], &mut unknown6);
    let mut setting = Vec::new();
    proto_string(1, r"cursor\aisettings", &mut setting);
    proto_bytes(3, &[], &mut setting);
    proto_bytes(6, &unknown6, &mut setting);
    proto_var(8, 1, &mut setting);
    proto_var(9, 1, &mut setting);
    setting
}

/// Field 26: process-shape metadata (platform/arch/version/cwd/timestamp).
fn cursor_metadata(timestamp: &str) -> Vec<u8> {
    let mut metadata = Vec::new();
    proto_string(1, "linux", &mut metadata);
    proto_string(2, "x64", &mut metadata);
    proto_string(3, "v20.0.0", &mut metadata);
    proto_string(4, "/", &mut metadata);
    proto_string(5, timestamp, &mut metadata);
    metadata
}

/// Legacy StreamUnifiedChatWithTools request: outer field 1 wraps the
/// inner request. `messages` is (content, role varint 1=user/2=assistant,
/// message uuid). Ask mode (non-agentic): the tool protocol, when tools
/// exist, rides in the field-3 instruction text and the reply is parsed
/// back by `parse_tool_protocol`.
fn cursor_request_payload(
    messages: &[(String, u64, String)],
    instruction: &str,
    model: &str,
    conversation_id: &str,
    timestamp: &str,
) -> Vec<u8> {
    let mut inner = Vec::new();
    for (content, role, message_id) in messages {
        let mut entry = Vec::new();
        proto_string(1, content, &mut entry);
        proto_var(2, *role, &mut entry);
        proto_string(13, message_id, &mut entry);
        proto_var(29, 0, &mut entry); // is_agentic
        proto_var(47, 1, &mut entry); // unified mode: chat
        proto_bytes(1, &entry, &mut inner);
    }
    proto_var(2, 1, &mut inner);
    if instruction.is_empty() {
        proto_bytes(3, &[], &mut inner);
    } else {
        let mut block = Vec::new();
        proto_string(1, instruction, &mut block);
        proto_bytes(3, &block, &mut inner);
    }
    proto_var(4, 1, &mut inner);
    let mut model_block = Vec::new();
    proto_string(1, cursor_model_name(model), &mut model_block);
    proto_bytes(4, &[], &mut model_block);
    proto_bytes(5, &model_block, &mut inner);
    proto_bytes(8, &[], &mut inner);
    proto_var(13, 1, &mut inner);
    proto_bytes(15, &cursor_setting(), &mut inner);
    proto_var(19, 1, &mut inner);
    proto_string(23, conversation_id, &mut inner);
    proto_bytes(26, &cursor_metadata(timestamp), &mut inner);
    proto_var(27, 0, &mut inner); // is_agentic
    for (_, role, message_id) in messages {
        let mut entry = Vec::new();
        proto_string(1, message_id, &mut entry);
        proto_var(3, *role, &mut entry);
        proto_bytes(30, &entry, &mut inner);
    }
    proto_var(35, 0, &mut inner); // large context
    proto_var(38, 0, &mut inner);
    proto_var(46, 1, &mut inner); // unified mode: chat
    proto_bytes(47, &[], &mut inner);
    proto_var(48, 1, &mut inner); // should_disable_tools (Ask mode)
    proto_var(49, 0, &mut inner); // thinking level: unspecified
    proto_var(51, 0, &mut inner);
    proto_var(53, 1, &mut inner);
    proto_string(54, "Ask", &mut inner);
    let mut outer = Vec::new();
    proto_bytes(1, &inner, &mut outer);
    outer
}

/// Typed StreamUnifiedChatWithTools response read: text deltas are
/// field 2.1 and append in frame order; thinking (2.25), the
/// conversation summary (field 3), and every other field are ignored.
/// A Connect trailer error surfaces as an API error.
fn parse_cursor_response(frames: &[(u8, Vec<u8>)]) -> Result<String, LlmError> {
    if let Some(error) = connect_trailer_error(frames) {
        return Err(LlmError::Api {
            status: 400,
            message: format!("cursor: {error}"),
        });
    }
    let mut text = String::new();
    for (flag, payload) in frames {
        if flag & 2 == 2 {
            continue;
        }
        let Some(fields) = proto_fields(payload) else {
            continue;
        };
        for (field, value) in fields {
            if field != 2 {
                continue;
            }
            let ProtoValue::Bytes(delta) = value else {
                continue;
            };
            let Some(inner) = proto_fields(delta) else {
                continue;
            };
            for (inner_field, inner_value) in inner {
                if inner_field == 1 {
                    if let ProtoValue::Bytes(bytes) = inner_value {
                        if let Ok(piece) = std::str::from_utf8(bytes) {
                            text.push_str(piece);
                        }
                    }
                }
            }
        }
    }
    Ok(text)
}

/// Typed AvailableModels read: field 1 is the repeated modelNames list,
/// field 2 the repeated model entries whose field 1 is the entry name.
/// Names are de-duplicated in first-seen order.
fn parse_cursor_catalog(data: &[u8]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let push = |name: &str, ids: &mut Vec<String>| {
        let name = name.trim().to_string();
        if looks_like_model_id(&name) && !ids.contains(&name) {
            ids.push(name);
        }
    };
    let Some(fields) = proto_fields(data) else {
        return ids;
    };
    for (field, value) in &fields {
        if *field == 1 {
            if let ProtoValue::Bytes(bytes) = value {
                if let Ok(name) = std::str::from_utf8(bytes) {
                    push(name, &mut ids);
                }
            }
        }
    }
    for (field, value) in &fields {
        if *field == 2 {
            if let ProtoValue::Bytes(entry) = value {
                if let Some(entry_fields) = proto_fields(entry) {
                    for (entry_field, entry_value) in entry_fields {
                        if entry_field == 1 {
                            if let ProtoValue::Bytes(bytes) = entry_value {
                                if let Ok(name) = std::str::from_utf8(bytes) {
                                    push(name, &mut ids);
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    ids
}

fn connect_wrap(payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(payload.len() + 5);
    out.push(0u8);
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

/// Split a Connect-RPC stream into (flag, payload) frames, gunzipping
/// compressed frames. A body that is not framed is returned as one frame.
fn connect_frames(data: &[u8]) -> Vec<(u8, Vec<u8>)> {
    let mut frames = Vec::new();
    let mut pos = 0usize;
    while pos + 5 <= data.len() {
        let flag = data[pos];
        let len = u32::from_be_bytes([data[pos + 1], data[pos + 2], data[pos + 3], data[pos + 4]])
            as usize;
        if pos + 5 + len > data.len() {
            break;
        }
        let payload = &data[pos + 5..pos + 5 + len];
        let payload = if flag & 1 == 1 {
            gunzip(payload).unwrap_or_else(|| payload.to_vec())
        } else {
            payload.to_vec()
        };
        frames.push((flag, payload));
        pos += 5 + len;
    }
    if frames.is_empty() && !data.is_empty() {
        frames.push((0, data.to_vec()));
    }
    frames
}

fn connect_trailer_error(frames: &[(u8, Vec<u8>)]) -> Option<String> {
    for (flag, payload) in frames {
        if flag & 2 == 2 {
            if let Ok(value) = serde_json::from_slice::<Value>(payload) {
                if let Some(error) = value.get("error").filter(|e| !e.is_null()) {
                    return Some(
                        error
                            .get("message")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| error.to_string()),
                    );
                }
            }
        }
    }
    None
}

// ── Special driver ──────────────────────────────────────────────────────────

pub struct OAuthSpecialDriver {
    provider: String,
    token: String,
    base_url: String,
    identity: AccountIdentity,
    metadata: HashMap<String, String>,
}

impl OAuthSpecialDriver {
    pub fn new(
        provider: String,
        token: String,
        base_url: String,
        identity: AccountIdentity,
        metadata: HashMap<String, String>,
    ) -> Self {
        Self {
            provider,
            token,
            base_url: base_url.trim_end_matches('/').to_string(),
            identity,
            metadata,
        }
    }

    fn headers(&self, model: Option<&str>) -> Vec<(String, String)> {
        headers_for(
            &self.provider,
            &self.token,
            Some(&self.identity),
            &self.metadata,
            model,
        )
    }

    async fn run(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        if let Some(reason) = unsupported_reason(&self.provider) {
            return Err(LlmError::Api {
                status: 400,
                message: reason.to_string(),
            });
        }
        match self.provider.as_str() {
            "amazon-q" | "kiro" => self.amazon(req).await,
            "cursor" => self.cursor(req).await,
            "devin-desktop" => self.devin(req).await,
            "zed-hosted" => self.zed(req).await,
            other => Err(LlmError::Api {
                status: 400,
                message: format!("{other} has no bespoke OAuth executor"),
            }),
        }
    }

    // Amazon Q / Kiro: JSON request, AWS eventstream response.
    async fn amazon(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let profile_arn = match self
            .metadata
            .get("profile_arn")
            .or_else(|| self.metadata.get("profileArn"))
            .filter(|v| !v.trim().is_empty())
            .cloned()
        {
            Some(arn) => Some(arn),
            None => self.amazon_profile_arn().await,
        };
        let body = amazon_request_body(req, profile_arn.as_deref());
        let client = http_client(false);
        // With a profile ARN the configured Q host serves the request;
        // without one, fall back across the CodeWhisperer/runtime hosts,
        // which accept Builder ID tokens the Q host refuses.
        let hosts = amazon_hosts(&self.base_url, profile_arn.is_some());
        let mut last_error: Option<LlmError> = None;
        for (index, host) in hosts.iter().enumerate() {
            let mut builder = client
                .post(format!("{host}/generateAssistantResponse"))
                .bearer_auth(&self.token)
                .header("content-type", "application/x-amz-json-1.0");
            for (k, v) in self.headers(Some(&req.model)) {
                if k != "content-type" {
                    builder = builder.header(k, v);
                }
            }
            let resp = builder
                .json(&body)
                .send()
                .await
                .map_err(map_transport_error)?;
            let status = resp.status().as_u16();
            let retry_after = parse_retry_after_ms(resp.headers());
            let bytes = read_bytes_capped(resp).await?;
            if status == 200 {
                return parse_amazon_eventstream(&bytes, req);
            }
            let error = api_error(
                &self.provider,
                status,
                &String::from_utf8_lossy(&bytes),
                retry_after,
            );
            // Only host/auth-shaped refusals move to the next host; a
            // rate limit or overload is the answer, not a routing hint.
            let try_next = index + 1 < hosts.len() && matches!(status, 400 | 401 | 403 | 404);
            last_error = Some(error);
            if !try_next {
                break;
            }
        }
        Err(last_error.unwrap_or_else(|| LlmError::Parse("Amazon Q/Kiro request failed".into())))
    }

    async fn amazon_profile_arn(&self) -> Option<String> {
        let client = http_client(false);
        let mut builder = client
            .get(format!(
                "{}/ListAvailableProfiles?origin=AI_EDITOR",
                self.base_url
            ))
            .bearer_auth(&self.token);
        for (k, v) in self.headers(None) {
            if k != "content-type" && k != "x-amz-target" {
                builder = builder.header(k, v);
            }
        }
        let resp = builder.send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let body = read_body_capped(resp).await.ok()?;
        let value: Value = serde_json::from_str(&body).ok()?;
        find_string_field(&value, &["arn", "profileArn", "profile_arn"])
    }

    // Cursor: HTTP/2 Connect-RPC protobuf chat (legacy unified-chat
    // schema; see `cursor_request_payload`).
    async fn cursor(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let instruction = format!("{}{}", system_text(req), tool_protocol_prompt(req));
        let messages: Vec<(String, u64, String)> = req
            .messages
            .iter()
            .filter(|m| m.role != Role::System)
            .map(|m| {
                (
                    content_text(&m.content),
                    if m.role == Role::Assistant { 2 } else { 1 },
                    uuid::Uuid::new_v4().to_string(),
                )
            })
            .collect();
        let timestamp = chrono::Utc::now()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let payload = cursor_request_payload(
            &messages,
            &instruction,
            &req.model,
            &uuid::Uuid::new_v4().to_string(),
            &timestamp,
        );

        let client = http_client(true);
        let mut builder = client
            .post(format!(
                "{}/aiserver.v1.ChatService/StreamUnifiedChatWithTools",
                self.base_url
            ))
            .bearer_auth(&self.token)
            .header("content-type", "application/connect+proto");
        for (k, v) in self.headers(Some(&req.model)) {
            builder = builder.header(k, v);
        }
        let resp = builder
            .body(connect_wrap(&payload))
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let bytes = read_bytes_capped(resp).await?;
        if status != 200 {
            return Err(api_error(
                &self.provider,
                status,
                &String::from_utf8_lossy(&bytes),
                retry_after,
            ));
        }
        let frames = connect_frames(&bytes);
        let text = parse_cursor_response(&frames)?;
        if text.trim().is_empty() {
            return Err(LlmError::Parse(
                "Cursor stream returned no assistant text".into(),
            ));
        }
        let (text, calls) = parse_tool_protocol(&text, req);
        Ok(build_response(
            text,
            calls,
            TokenUsage::default(),
            Some(req.model.clone()),
        ))
    }

    // Devin / Codeium: Connect-RPC GetChatMessage.
    async fn devin(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let session_token = if self.token.starts_with("devin-session-token$") {
            self.token.clone()
        } else {
            format!("devin-session-token${}", self.token)
        };
        let payload = devin_request(&session_token, &self.identity, req);
        let client = http_client(false);
        let mut builder = client
            .post(format!(
                "{}/exa.api_server_pb.ApiServerService/GetChatMessage",
                self.base_url
            ))
            .header(
                "authorization",
                format!(
                    "Basic {}",
                    b64_encode(format!("{session_token}:{session_token}").as_bytes())
                ),
            )
            .header("content-type", "application/connect+proto");
        for (k, v) in self.headers(Some(&req.model)) {
            builder = builder.header(k, v);
        }
        let resp = builder
            .body(connect_wrap(&payload))
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let bytes = read_bytes_capped(resp).await?;
        if status != 200 {
            return Err(api_error(
                &self.provider,
                status,
                &String::from_utf8_lossy(&bytes),
                retry_after,
            ));
        }
        let frames = connect_frames(&bytes);
        if let Some(error) = connect_trailer_error(&frames) {
            return Err(LlmError::Api {
                status: 400,
                message: format!("devin: {error}"),
            });
        }
        let transcript = Value::Array(openai_messages(req, true)).to_string();
        let text = extract_proto_text(&frames, &transcript);
        if text.trim().is_empty() {
            return Err(LlmError::Parse(
                "Devin stream returned no assistant text".into(),
            ));
        }
        let (text, calls) = parse_tool_protocol(&text, req);
        Ok(build_response(
            text,
            calls,
            TokenUsage::default(),
            Some(req.model.clone()),
        ))
    }

    // Qoder: job-token exchange, then the gateway Responses API.
    #[allow(dead_code)]
    async fn qoder(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let job_token = qoder_job_token(&self.token).await;
        let body = qoder_responses_body(req);
        let client = http_client(false);
        let mut builder = client
            .post(format!(
                "{}/qsvr/api/v1/responses?AgentId=agent_common",
                self.base_url
            ))
            .bearer_auth(&job_token)
            .header("accept", "text/event-stream")
            .header("content-type", "application/json");
        for (k, v) in self.headers(Some(&req.model)) {
            builder = builder.header(k, v);
        }
        let resp = builder
            .json(&body)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let text_body = read_body_capped(resp).await?;
        if status != 200 {
            return Err(api_error(&self.provider, status, &text_body, retry_after));
        }
        parse_responses_sse(&text_body, req)
    }

    // Zed hosted: account token -> short-lived LLM token -> /completions
    // envelope {provider, model, provider_request}, NDJSON response lines.
    async fn zed(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        let session = zed_session(&self.base_url, &self.token, &self.metadata).await?;
        let (provider_name, provider_request) = zed_provider_request(req);
        let body = json!({
            "provider": provider_name,
            "model": req.model,
            "provider_request": provider_request,
            "thread_id": device_id(Some(&self.identity), &self.token),
            "prompt_id": uuid::Uuid::new_v4().to_string()
        });
        let client = http_client(false);
        let mut builder = client
            .post(format!("{}/completions", self.base_url))
            .bearer_auth(&session.llm_token)
            .header("content-type", "application/json")
            .header("accept", "application/x-ndjson");
        if let Some(uid) = &session.user_id {
            builder = builder.header("x-zed-user-id", uid);
        }
        if let Some(org) = &session.organization_id {
            builder = builder.header("x-zed-organization-id", org);
        }
        for (k, v) in self.headers(Some(&req.model)) {
            builder = builder.header(k, v);
        }
        let resp = builder
            .json(&body)
            .send()
            .await
            .map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let text_body = read_body_capped(resp).await?;
        if status != 200 {
            return Err(api_error(&self.provider, status, &text_body, retry_after));
        }
        parse_zed_ndjson(&text_body, req)
    }
}

#[async_trait]
impl LlmDriver for OAuthSpecialDriver {
    async fn complete(&self, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
        self.run(req).await
    }

    async fn stream(
        &self,
        req: &CompletionRequest,
        on_event: &(dyn Fn(StreamEvent) + Send + Sync),
    ) -> Result<CompletionResponse, LlmError> {
        let response = self.run(req).await?;
        emit_buffered_response(&response, on_event);
        Ok(response)
    }
}

fn find_string_field(value: &Value, keys: &[&str]) -> Option<String> {
    match value {
        Value::Object(map) => {
            for key in keys {
                if let Some(text) = map
                    .get(*key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    return Some(text.to_string());
                }
            }
            map.values().find_map(|v| find_string_field(v, keys))
        }
        Value::Array(items) => items.iter().find_map(|v| find_string_field(v, keys)),
        _ => None,
    }
}

/// Hosts to try for generateAssistantResponse. A profile ARN pins the
/// configured host; without one the CodeWhisperer and runtime hosts are
/// the fallbacks for Builder ID tokens.
fn amazon_hosts(base_url: &str, has_profile_arn: bool) -> Vec<String> {
    let base = base_url.trim_end_matches('/').to_string();
    if has_profile_arn {
        return vec![base];
    }
    let mut hosts = vec![base];
    for host in [
        "https://codewhisperer.us-east-1.amazonaws.com",
        "https://runtime.us-east-1.amazonaws.com",
    ] {
        if !hosts.iter().any(|h| h == host) {
            hosts.push(host.to_string());
        }
    }
    hosts
}

/// Stable per-conversation id: derived from the first non-system message,
/// so appended turns of one conversation keep it and a new conversation
/// gets a new one. (The request carries no conversation id of its own.)
fn amazon_conversation_id(req: &CompletionRequest) -> String {
    let seed = req
        .messages
        .iter()
        .find(|m| m.role != Role::System)
        .map(|m| content_text(&m.content))
        .filter(|text| !text.trim().is_empty());
    match seed {
        Some(seed) => {
            let hash = sha256_hex(&format!("amazon-conversation:{seed}"));
            format!(
                "{}-{}-4{}-{}-{}",
                &hash[0..8],
                &hash[8..12],
                &hash[13..16],
                &hash[16..20],
                &hash[20..32]
            )
        }
        None => uuid::Uuid::new_v4().to_string(),
    }
}

fn amazon_user_message(
    req: &CompletionRequest,
    message: &crate::types::Message,
    system_prefix: &str,
    with_tools: bool,
) -> Value {
    let mut content = content_text(&message.content);
    if !system_prefix.is_empty() {
        content = if content.is_empty() {
            system_prefix.to_string()
        } else {
            format!("{system_prefix}\n\n{content}")
        };
    }
    let mut user = json!({
        "content": content,
        "modelId": req.model,
        "origin": "AI_EDITOR"
    });
    let mut tool_results = Vec::new();
    if let MessageContent::Blocks(blocks) = &message.content {
        for block in blocks {
            if let ContentBlock::ToolResult {
                tool_use_id,
                content,
                is_error,
            } = block
            {
                tool_results.push(json!({
                    "toolUseId": tool_use_id,
                    "content": [{"text": content}],
                    "status": if *is_error { "error" } else { "success" }
                }));
            }
        }
    }
    if !tool_results.is_empty() || (with_tools && !req.tools.is_empty()) {
        let mut context = serde_json::Map::new();
        if !tool_results.is_empty() {
            context.insert("toolResults".into(), json!(tool_results));
        }
        if with_tools && !req.tools.is_empty() {
            context.insert(
                "tools".into(),
                json!(req
                    .tools
                    .iter()
                    .map(|t| json!({
                        "toolSpecification": {
                            "name": t.name,
                            "description": t.description,
                            "inputSchema": {"json": t.input_schema}
                        }
                    }))
                    .collect::<Vec<_>>()),
            );
        }
        user["userInputMessageContext"] = Value::Object(context);
    }
    json!({ "userInputMessage": user })
}

fn amazon_assistant_message(message: &crate::types::Message) -> Value {
    let mut tool_uses = Vec::new();
    if let MessageContent::Blocks(blocks) = &message.content {
        for block in blocks {
            if let ContentBlock::ToolUse { id, name, input, .. } = block {
                tool_uses.push(json!({
                    "toolUseId": id,
                    "name": name,
                    "input": input
                }));
            }
        }
    }
    let mut assistant = json!({ "content": content_text(&message.content) });
    if !tool_uses.is_empty() {
        assistant["toolUses"] = json!(tool_uses);
    }
    json!({ "assistantResponseMessage": assistant })
}

/// Merge a same-role neighbour into the previous history entry so the
/// history strictly alternates user/assistant as the wire requires.
fn amazon_merge_history(history: &mut Vec<Value>, entry: Value) {
    let key = if entry.get("userInputMessage").is_some() {
        "userInputMessage"
    } else {
        "assistantResponseMessage"
    };
    if let Some(last) = history.last_mut() {
        if last.get(key).is_some() {
            let last_content = last[key]
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let next_content = entry[key]
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("");
            let merged = [last_content.as_str(), next_content]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n");
            last[key]["content"] = json!(merged);
            for field in ["toolUses"] {
                if let Some(extra) = entry[key].get(field).and_then(Value::as_array) {
                    let existing = last[key]
                        .get_mut(field)
                        .and_then(Value::as_array_mut);
                    match existing {
                        Some(existing) => existing.extend(extra.iter().cloned()),
                        None => last[key][field] = json!(extra),
                    }
                }
            }
            if let Some(context) = entry[key].get("userInputMessageContext") {
                if last[key].get("userInputMessageContext").is_none() {
                    last[key]["userInputMessageContext"] = context.clone();
                }
            }
            return;
        }
    }
    history.push(entry);
}

/// Full generateAssistantResponse body. There is no top-level
/// `systemPrompt` on this wire: the system text folds into the first
/// user message. Every earlier turn is preserved in alternating history;
/// the last user message is the current message.
fn amazon_request_body(req: &CompletionRequest, profile_arn: Option<&str>) -> Value {
    let system = system_text(req);
    let messages: Vec<&crate::types::Message> = req
        .messages
        .iter()
        .filter(|m| m.role != Role::System)
        .collect();
    let last_user = messages
        .iter()
        .rposition(|m| m.role != Role::Assistant);
    let mut history: Vec<Value> = Vec::new();
    let mut system_pending = system.as_str();
    let mut current: Option<Value> = None;
    for (index, message) in messages.iter().enumerate() {
        if Some(index) == last_user {
            current = Some(amazon_user_message(req, message, system_pending, true));
            system_pending = "";
        } else if message.role == Role::Assistant {
            amazon_merge_history(&mut history, amazon_assistant_message(message));
        } else {
            let entry = amazon_user_message(req, message, system_pending, false);
            system_pending = "";
            amazon_merge_history(&mut history, entry);
        }
    }
    let current = current.unwrap_or_else(|| {
        json!({"userInputMessage": {
            "content": system,
            "modelId": req.model,
            "origin": "AI_EDITOR"
        }})
    });
    // History must open with a user turn; a leading assistant turn gets an
    // empty user turn in front of it rather than being dropped.
    if history
        .first()
        .is_some_and(|entry| entry.get("assistantResponseMessage").is_some())
    {
        history.insert(
            0,
            json!({"userInputMessage": {
                "content": "",
                "modelId": req.model,
                "origin": "AI_EDITOR"
            }}),
        );
    }
    let mut body = json!({
        "conversationState": {
            "chatTriggerType": "MANUAL",
            "conversationId": amazon_conversation_id(req),
            "currentMessage": current,
            "history": history
        }
    });
    if let Some(arn) = profile_arn.filter(|arn| !arn.trim().is_empty()) {
        body["profileArn"] = json!(arn);
    }
    body
}

/// AWS eventstream: [total_len u32][headers_len u32][prelude_crc u32]
/// [headers][payload][message_crc u32]. Headers are name/value pairs with
/// a type byte; string values are type 7.
fn parse_amazon_eventstream(
    bytes: &[u8],
    req: &CompletionRequest,
) -> Result<CompletionResponse, LlmError> {
    let mut pos = 0usize;
    let mut text = String::new();
    let mut calls: Vec<ToolCall> = Vec::new();
    // Tool events arrive as fragments keyed by toolUseId (name first,
    // input JSON in pieces); buffer per id and emit once, in order.
    let mut pending_tools: Vec<(String, String, String)> = Vec::new();
    let mut usage = TokenUsage::default();
    let mut finish: Option<String> = None;
    while pos + 12 <= bytes.len() {
        let total = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let headers_len =
            u32::from_be_bytes([bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]])
                as usize;
        if total < 16 || pos + total > bytes.len() {
            break;
        }
        let frame = &bytes[pos..pos + total];
        pos += total;
        let headers_start = 12usize;
        let headers_end = headers_start.saturating_add(headers_len).min(frame.len());
        let mut event_type = String::new();
        let mut message_type = String::new();
        let mut exception_type = String::new();
        let mut hp = headers_start;
        while hp < headers_end {
            let name_len = frame[hp] as usize;
            hp += 1;
            if hp + name_len > headers_end {
                break;
            }
            let name = String::from_utf8_lossy(&frame[hp..hp + name_len]).to_string();
            hp += name_len;
            if hp >= headers_end {
                break;
            }
            let value_type = frame[hp];
            hp += 1;
            match value_type {
                0 | 1 => {}
                2 => hp += 1,
                3 => hp += 2,
                4 => hp += 4,
                5 => hp += 8,
                6 | 7 => {
                    if hp + 2 > headers_end {
                        break;
                    }
                    let value_len =
                        u16::from_be_bytes([frame[hp], frame[hp + 1]]) as usize;
                    hp += 2;
                    if hp + value_len > headers_end {
                        break;
                    }
                    let header_value =
                        String::from_utf8_lossy(&frame[hp..hp + value_len]).to_string();
                    match name.as_str() {
                        ":event-type" => event_type = header_value,
                        ":message-type" => message_type = header_value,
                        ":exception-type" | ":error-code" => {
                            exception_type = header_value
                        }
                        _ => {}
                    }
                    hp += value_len;
                }
                8 => hp += 8,
                9 => hp += 16,
                _ => break,
            }
        }
        let payload_end = frame.len().saturating_sub(4);
        if headers_end > payload_end {
            continue;
        }
        let payload = &frame[headers_end..payload_end];
        let value = serde_json::from_slice::<Value>(payload).unwrap_or(Value::Null);
        // Exception/error frames are failures, never assistant text.
        if message_type == "exception"
            || message_type == "error"
            || event_type.ends_with("Exception")
            || !exception_type.is_empty()
        {
            let message = value
                .get("message")
                .or_else(|| value.get("Message"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| safe_excerpt(&String::from_utf8_lossy(payload), 300).to_string());
            let kind = if !exception_type.is_empty() {
                exception_type.clone()
            } else if !event_type.is_empty() {
                event_type.clone()
            } else {
                "exception".to_string()
            };
            return Err(LlmError::Api {
                status: 400,
                message: format!("amazon-q/kiro {kind}: {message}"),
            });
        }
        if value.is_null() {
            continue;
        }
        match event_type.as_str() {
            "assistantResponseEvent" => {
                if let Some(piece) = value.get("content").and_then(Value::as_str) {
                    text.push_str(piece);
                }
            }
            "toolUseEvent" => {
                let id = value
                    .get("toolUseId")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("amazon-{}", uuid::Uuid::new_v4()));
                let name = value
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                // Input fragments: a JSON string piece, or a whole object
                // (sent once). Append pieces; an object replaces nothing
                // already buffered unless the buffer is still empty.
                let fragment = match value.get("input") {
                    Some(Value::String(piece)) => piece.clone(),
                    Some(object) if object.is_object() => {
                        if object.as_object().is_some_and(|o| o.is_empty()) {
                            String::new()
                        } else {
                            object.to_string()
                        }
                    }
                    _ => String::new(),
                };
                match pending_tools.iter_mut().find(|(existing, ..)| *existing == id) {
                    Some(entry) => {
                        if entry.1.is_empty() && !name.is_empty() {
                            entry.1 = name;
                        }
                        if fragment.starts_with('{') && entry.2.trim().is_empty() {
                            entry.2 = fragment;
                        } else if !fragment.is_empty()
                            && !(fragment.starts_with('{') && entry.2 == fragment)
                        {
                            entry.2.push_str(&fragment);
                        }
                    }
                    None => pending_tools.push((id, name, fragment)),
                }
            }
            "metadataEvent" => {
                if let Some(reason) = value
                    .pointer("/stopReason")
                    .or_else(|| value.pointer("/finishReason"))
                    .and_then(Value::as_str)
                {
                    finish = Some(reason.to_string());
                }
            }
            "meteringEvent" => {
                if let Some(u) = value.get("usage") {
                    usage = usage_from(u);
                }
            }
            _ => {
                if let Some(piece) = value
                    .pointer("/assistantResponseEvent/content")
                    .and_then(Value::as_str)
                {
                    text.push_str(piece);
                }
            }
        }
    }
    for (id, name, args) in pending_tools {
        if name.is_empty() {
            continue;
        }
        let input = if args.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str::<Value>(&args).map_err(|e| {
                LlmError::Parse(format!(
                    "Amazon Q/Kiro tool '{name}' arguments are not valid JSON: {e}"
                ))
            })?
        };
        if !input.is_object() {
            return Err(LlmError::Parse(format!(
                "Amazon Q/Kiro tool '{name}' arguments must be a JSON object"
            )));
        }
        calls.push(ToolCall { id, name, input });
    }
    if text.is_empty() && calls.is_empty() {
        // Some gateways answer plain JSON instead of eventstream.
        if let Ok(value) = serde_json::from_str::<Value>(&String::from_utf8_lossy(bytes)) {
            if let Some(piece) = find_string_field(&value, &["content", "text", "message"]) {
                text = piece;
            }
        }
    }
    if text.is_empty() && calls.is_empty() {
        return Err(LlmError::Parse(
            "Amazon Q/Kiro stream returned no assistant text or tool call".into(),
        ));
    }
    let (text, protocol_calls) = if calls.is_empty() {
        parse_tool_protocol(&text, req)
    } else {
        (text, Vec::new())
    };
    calls.extend(protocol_calls);
    let mut response = build_response(text, calls, usage, Some(req.model.clone()));
    if matches!(finish.as_deref(), Some("MAX_TOKENS")) && response.tool_calls.is_empty() {
        response.stop_reason = StopReason::MaxTokens;
    }
    Ok(response)
}

/// Pick the assistant text out of Connect-RPC protobuf frames: the longest
/// plausible text string that is not part of the request transcript, with
/// cumulative-snapshot de-duplication.
fn extract_proto_text(frames: &[(u8, Vec<u8>)], transcript: &str) -> String {
    let mut pieces: Vec<String> = Vec::new();
    for (flag, payload) in frames {
        if flag & 2 == 2 {
            continue;
        }
        if let Ok(value) = serde_json::from_slice::<Value>(payload) {
            collect_json_text(&value, &mut pieces);
            continue;
        }
        let mut strings = Vec::new();
        proto_strings(payload, 0, &mut strings);
        for s in strings {
            let trimmed = s.trim();
            if trimmed.len() < 2 {
                continue;
            }
            if transcript.contains(trimmed) {
                continue;
            }
            // Skip ids, model names, and other short metadata tokens when a
            // longer candidate exists; keep them only as a last resort.
            pieces.push(s);
        }
    }
    // Cumulative snapshots: keep the longest piece that contains the others.
    if let Some(longest) = pieces.iter().max_by_key(|p| p.len()).cloned() {
        let contained = pieces
            .iter()
            .filter(|p| p.len() > 24)
            .all(|p| longest.contains(p.trim()));
        if contained && longest.len() > 24 {
            return longest;
        }
    }
    let mut out = String::new();
    for piece in pieces {
        if piece.len() <= 24 && out.len() > 24 {
            continue;
        }
        if out.ends_with(&piece) || out.contains(&piece) {
            continue;
        }
        out.push_str(&piece);
    }
    out
}

fn collect_json_text(value: &Value, out: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, v) in map {
                if matches!(
                    key.as_str(),
                    "text" | "content" | "delta" | "message" | "output_text"
                ) {
                    if let Some(text) = v.as_str() {
                        if !text.is_empty() {
                            out.push(text.to_string());
                        }
                        continue;
                    }
                }
                collect_json_text(v, out);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_json_text(item, out);
            }
        }
        _ => {}
    }
}

fn devin_metadata(session_token: &str, identity: &AccountIdentity) -> Vec<u8> {
    let mut metadata = Vec::new();
    proto_string(1, "devin", &mut metadata); // ide name
    proto_string(2, "1.0.0", &mut metadata); // ide version
    proto_string(3, session_token, &mut metadata); // api_key
    proto_string(4, "en", &mut metadata); // locale
    proto_string(5, "linux", &mut metadata); // os
    proto_string(7, "1.0.0", &mut metadata); // extension version
    proto_string(
        10,
        &device_id(Some(identity), session_token),
        &mut metadata,
    ); // session id
    // Field 31: 732-hex device fingerprint the client always sends.
    let seed = format!(
        "devin-fingerprint:{}:{}",
        device_id(Some(identity), session_token),
        session_token
    );
    let mut fingerprint = String::new();
    let mut counter = 0u32;
    while fingerprint.len() < 732 {
        fingerprint.push_str(&sha256_hex(&format!("{seed}:{counter}")));
        counter += 1;
    }
    fingerprint.truncate(732);
    proto_string(31, &fingerprint, &mut metadata);
    metadata
}

fn devin_request(
    session_token: &str,
    identity: &AccountIdentity,
    req: &CompletionRequest,
) -> Vec<u8> {
    let mut payload = Vec::new();
    proto_bytes(1, &devin_metadata(session_token, identity), &mut payload);
    let system = format!("{}{}", system_text(req), tool_protocol_prompt(req));
    if !system.is_empty() {
        proto_string(2, &system, &mut payload);
    }
    for message in &req.messages {
        if message.role == Role::System {
            continue;
        }
        let mut prompt = Vec::new();
        // ChatMessagePrompt: source enum (1=user, 2=assistant), prompt text.
        proto_var(
            1,
            if message.role == Role::Assistant { 2 } else { 1 },
            &mut prompt,
        );
        proto_string(2, &content_text(&message.content), &mut prompt);
        proto_bytes(3, &prompt, &mut payload);
    }
    proto_var(7, 1, &mut payload); // request_type
    let mut config = Vec::new();
    proto_var(1, req.max_tokens as u64, &mut config);
    proto_bytes(8, &config, &mut payload);
    for tool in &req.tools {
        let mut entry = Vec::new();
        proto_string(1, &tool.name, &mut entry);
        proto_string(2, &tool.description, &mut entry);
        proto_string(3, &tool.input_schema.to_string(), &mut entry);
        proto_bytes(10, &entry, &mut payload);
    }
    let cascade = device_id(Some(identity), session_token);
    let mut context = Vec::new();
    proto_string(1, &cascade, &mut context);
    proto_var(3, 4, &mut context);
    proto_var(4, 14, &mut context);
    proto_bytes(15, &context, &mut payload);
    proto_string(16, &cascade, &mut payload);
    proto_var(20, 1, &mut payload); // client_flag
    proto_string(21, &req.model, &mut payload); // chat_model_uid
    payload
}

#[allow(dead_code)]
async fn qoder_job_token(token: &str) -> String {
    if token.starts_with("jt-") {
        return token.to_string();
    }
    let client = http_client(false);
    for url in [
        "https://openapi.qoder.sh/api/v1/jobToken/exchange",
        "https://api3.qoder.sh/api/v1/jobToken/exchange",
    ] {
        let resp = client
            .post(url)
            .bearer_auth(token)
            .header("content-type", "application/json")
            .header("user-agent", "Go-http-client/2.0")
            .json(&json!({}))
            .send()
            .await;
        if let Ok(resp) = resp {
            if resp.status().is_success() {
                if let Ok(body) = read_body_capped(resp).await {
                    if let Ok(value) = serde_json::from_str::<Value>(&body) {
                        if let Some(job) = find_string_field(
                            &value,
                            &["jobToken", "job_token", "token", "access_token", "accessToken"],
                        ) {
                            return job;
                        }
                    }
                }
            }
        }
    }
    token.to_string()
}

fn qoder_responses_body(req: &CompletionRequest) -> Value {
    let mut input = Vec::new();
    for message in &req.messages {
        if message.role == Role::System {
            continue;
        }
        let role = if message.role == Role::Assistant {
            "assistant"
        } else {
            "user"
        };
        match &message.content {
            MessageContent::Text(text) => {
                input.push(json!({
                    "type": "message",
                    "role": role,
                    "content": [{"type": if role == "assistant" { "output_text" } else { "input_text" }, "text": text}]
                }));
            }
            MessageContent::Blocks(blocks) => {
                let mut text_parts = Vec::new();
                let mut image_parts = Vec::new();
                for block in blocks {
                    match block {
                        ContentBlock::Text { text } => text_parts.push(text.clone()),
                        ContentBlock::Image { media_type, data } if role == "user" => {
                            image_parts.push(json!({
                                "type": "input_image",
                                "image_url": format!("data:{media_type};base64,{data}")
                            }));
                        }
                        ContentBlock::ToolUse {
                            id,
                            name,
                            input: tool_input,
                            ..
                        } => {
                            input.push(json!({
                                "type": "function_call",
                                "call_id": id,
                                "name": name,
                                "arguments": tool_input.to_string()
                            }));
                        }
                        ContentBlock::ToolResult {
                            tool_use_id,
                            content,
                            ..
                        } => {
                            input.push(json!({
                                "type": "function_call_output",
                                "call_id": tool_use_id,
                                "output": content
                            }));
                        }
                        _ => {}
                    }
                }
                if !text_parts.is_empty() || !image_parts.is_empty() {
                    let mut content = Vec::new();
                    if !text_parts.is_empty() {
                        content.push(json!({
                            "type": if role == "assistant" { "output_text" } else { "input_text" },
                            "text": text_parts.join("")
                        }));
                    }
                    content.extend(image_parts);
                    input.push(json!({"type": "message", "role": role, "content": content}));
                }
            }
        }
    }
    let mut body = json!({
        "model": req.model,
        "input": input,
        "stream": true,
        "store": false,
        "max_output_tokens": req.max_tokens,
        "metadata": {"session_type": "qcode"}
    });
    let system = system_text(req);
    if !system.is_empty() {
        body["instructions"] = json!(system);
    }
    if !req.tools.is_empty() {
        body["tools"] = json!(req
            .tools
            .iter()
            .map(|t| json!({
                "type": "function",
                "name": t.name,
                "description": t.description,
                "parameters": t.input_schema
            }))
            .collect::<Vec<_>>());
        body["tool_choice"] = json!("auto");
        body["parallel_tool_calls"] = json!(false);
    }
    body
}

fn parse_responses_sse(body: &str, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
    let mut text = String::new();
    let mut calls: Vec<ToolCall> = Vec::new();
    let mut usage = TokenUsage::default();
    let mut final_text = String::new();
    for line in body.lines() {
        let Some(data) = line.trim().strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(data) else {
            continue;
        };
        // Qoder legacy frames wrap the chunk: {"statusCodeValue":200,"body":"..."}
        let event = match event.get("body") {
            Some(Value::String(inner)) => {
                serde_json::from_str::<Value>(inner).unwrap_or(event.clone())
            }
            Some(inner) if inner.is_object() => inner.clone(),
            _ => event,
        };
        match event.get("type").and_then(Value::as_str).unwrap_or("") {
            "response.output_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    text.push_str(delta);
                }
            }
            "response.output_item.done" => {
                if let Some(item) = event.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        if let Some(call) = responses_tool_call(item) {
                            calls.push(call);
                        }
                    }
                }
            }
            "response.completed" => {
                if let Some(response) = event.get("response") {
                    if let Some(u) = response.get("usage") {
                        usage = usage_from(u);
                    }
                    if let Some(output) = response.get("output").and_then(Value::as_array) {
                        for item in output {
                            match item.get("type").and_then(Value::as_str) {
                                Some("message") => {
                                    if let Some(parts) =
                                        item.get("content").and_then(Value::as_array)
                                    {
                                        for part in parts {
                                            if let Some(piece) =
                                                part.get("text").and_then(Value::as_str)
                                            {
                                                final_text.push_str(piece);
                                            }
                                        }
                                    }
                                }
                                Some("function_call") => {
                                    if let Some(call) = responses_tool_call(item) {
                                        if !calls.iter().any(|c| c.id == call.id) {
                                            calls.push(call);
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
            "response.failed" | "error" => {
                let message = event
                    .pointer("/response/error/message")
                    .or_else(|| event.pointer("/error/message"))
                    .and_then(Value::as_str)
                    .unwrap_or("Qoder stream failed");
                return Err(LlmError::Api {
                    status: 400,
                    message: format!("qoder: {message}"),
                });
            }
            _ => {
                // OpenAI chat-chunk shape inside legacy frames.
                if let Some(choices) = event.get("choices").and_then(Value::as_array) {
                    for choice in choices {
                        if let Some(piece) = choice
                            .pointer("/delta/content")
                            .or_else(|| choice.pointer("/message/content"))
                            .and_then(Value::as_str)
                        {
                            text.push_str(piece);
                        }
                        if let Some(tool_calls) = choice
                            .pointer("/delta/tool_calls")
                            .or_else(|| choice.pointer("/message/tool_calls"))
                            .and_then(Value::as_array)
                        {
                            for call in tool_calls {
                                if let Some(parsed) = openai_tool_call(call) {
                                    calls.push(parsed);
                                }
                            }
                        }
                    }
                }
                if let Some(u) = event.get("usage") {
                    usage = usage_from(u);
                }
            }
        }
    }
    if text.is_empty() {
        text = final_text;
    }
    if text.is_empty() && calls.is_empty() {
        return Err(LlmError::Parse(
            "Qoder stream returned no assistant text or tool call".into(),
        ));
    }
    let (text, protocol_calls) = if calls.is_empty() {
        parse_tool_protocol(&text, req)
    } else {
        (text, Vec::new())
    };
    calls.extend(protocol_calls);
    Ok(build_response(
        text,
        calls,
        usage,
        Some(req.model.clone()),
    ))
}

fn responses_tool_call(item: &Value) -> Option<ToolCall> {
    let name = item.get("name").and_then(Value::as_str)?.to_string();
    let raw = item.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let input = if let Some(encoded) = raw.as_str() {
        serde_json::from_str::<Value>(encoded).ok()?
    } else if raw.is_object() {
        raw
    } else {
        return None;
    };
    Some(ToolCall {
        id: item
            .get("call_id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("oauth-{}", uuid::Uuid::new_v4())),
        name,
        input,
    })
}

fn openai_tool_call(call: &Value) -> Option<ToolCall> {
    let function = call.get("function")?;
    let name = function.get("name").and_then(Value::as_str)?.to_string();
    let raw = function
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let input = if let Some(encoded) = raw.as_str() {
        serde_json::from_str::<Value>(encoded).ok()?
    } else if raw.is_object() {
        raw
    } else {
        return None;
    };
    Some(ToolCall {
        id: call
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("oauth-{}", uuid::Uuid::new_v4())),
        name,
        input,
    })
}

pub struct ZedSession {
    pub llm_token: String,
    pub user_id: Option<String>,
    pub organization_id: Option<String>,
}

/// Zed account credential parts. Sign-in stores the user id in account
/// metadata and the decrypted access token as the credential; some imports
/// carry both inside the credential itself (JSON object or `[id, token]`).
fn zed_account_auth(
    token: &str,
    metadata: &HashMap<String, String>,
) -> (Option<String>, String) {
    let mut user_id = metadata
        .get("user_id")
        .or_else(|| metadata.get("userId"))
        .filter(|v| !v.trim().is_empty())
        .cloned();
    let mut access_token = token.trim().to_string();
    if let Ok(value) = serde_json::from_str::<Value>(&access_token) {
        match &value {
            Value::Object(_) => {
                if user_id.is_none() {
                    user_id = find_string_field(&value, &["user_id", "userId", "id"]);
                }
                if let Some(inner) =
                    find_string_field(&value, &["access_token", "accessToken", "token"])
                {
                    access_token = inner;
                }
            }
            Value::Array(items) => {
                if let (Some(id), Some(inner)) = (
                    items.first().and_then(Value::as_str),
                    items.get(1).and_then(Value::as_str),
                ) {
                    if user_id.is_none() {
                        user_id = Some(id.to_string());
                    }
                    access_token = inner.to_string();
                }
            }
            _ => {}
        }
    }
    (user_id, access_token)
}

/// `Authorization: <user_id> <access_token>` — Zed's account header is not
/// a Bearer token.
fn zed_auth_header(user_id: &str, access_token: &str) -> String {
    format!("{} {}", user_id.trim(), access_token.trim())
}

/// LLM token out of the `/client/llm_tokens` answer, whatever shape it
/// takes: a bare string, an array wrapping one, or an object whose token
/// field is itself a string/array/object.
fn zed_llm_token(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.trim().is_empty() => Some(text.trim().to_string()),
        Value::Array(items) => items.iter().find_map(zed_llm_token),
        Value::Object(map) => ["token", "llm_token", "access_token", "accessToken", "data"]
            .iter()
            .find_map(|key| map.get(*key).and_then(zed_llm_token)),
        _ => None,
    }
}

/// Exchange the Zed account token for a short-lived hosted-model token.
/// The organization is required: stored choice first, then the account's
/// default organization, then its personal one, then the first listed —
/// discovered from `/client/users/me` whenever it was not stored.
pub async fn zed_session(
    base_url: &str,
    token: &str,
    metadata: &HashMap<String, String>,
) -> Result<ZedSession, LlmError> {
    let base = base_url.trim_end_matches('/');
    let client = http_client(false);
    let (mut user_id, access_token) = zed_account_auth(token, metadata);
    let mut organization_id = metadata
        .get("organization_id")
        .or_else(|| metadata.get("organizationId"))
        .filter(|v| !v.trim().is_empty())
        .cloned();
    let Some(uid) = user_id.clone() else {
        return Err(LlmError::Api {
            status: 401,
            message: "zed-hosted: this account has no stored Zed user id, so the \
                      sign-in header cannot be formed. Reconnect Zed Hosted Models."
                .into(),
        });
    };
    let auth = zed_auth_header(&uid, &access_token);
    if organization_id.is_none() {
        let mut builder = client
            .get(format!("{base}/client/users/me"))
            .header("authorization", &auth)
            .header("accept", "application/json");
        for (k, v) in headers_for("zed-hosted", &access_token, None, metadata, None) {
            builder = builder.header(k, v);
        }
        let resp = builder.send().await.map_err(map_transport_error)?;
        let status = resp.status().as_u16();
        let retry_after = parse_retry_after_ms(resp.headers());
        let body = read_body_capped(resp).await?;
        if status != 200 {
            return Err(api_error("zed-hosted", status, &body, retry_after));
        }
        let value: Value = serde_json::from_str(&body).map_err(|e| {
            LlmError::Parse(format!("Zed users/me response is not JSON: {e}"))
        })?;
        if let Some(id) = find_string_field(&value, &["user_id", "userId"]) {
            user_id = Some(id);
        }
        organization_id = zed_organization_id(&value);
    }
    let Some(organization_id) = organization_id else {
        return Err(LlmError::Api {
            status: 400,
            message: "zed-hosted: no organization on this Zed account; hosted \
                      models are called per organization."
                .into(),
        });
    };
    let body = json!({ "organization_id": organization_id });
    let mut builder = client
        .post(format!("{base}/client/llm_tokens"))
        .header("authorization", &auth)
        .header("content-type", "application/json");
    for (k, v) in headers_for("zed-hosted", &access_token, None, metadata, None) {
        if k != "content-type" {
            builder = builder.header(k, v);
        }
    }
    let resp = builder
        .json(&body)
        .send()
        .await
        .map_err(map_transport_error)?;
    let status = resp.status().as_u16();
    let retry_after = parse_retry_after_ms(resp.headers());
    let text_body = read_body_capped(resp).await?;
    if status != 200 {
        return Err(api_error("zed-hosted", status, &text_body, retry_after));
    }
    let value: Value = serde_json::from_str(&text_body).map_err(|e| {
        LlmError::Parse(format!("Zed LLM token response is not JSON: {e}"))
    })?;
    let llm_token = zed_llm_token(&value)
        .ok_or_else(|| LlmError::Parse("Zed LLM token response carried no token".into()))?;
    Ok(ZedSession {
        llm_token,
        user_id,
        organization_id: Some(organization_id),
    })
}

fn zed_organization_id(value: &Value) -> Option<String> {
    // An explicit default organization id on the account wins.
    for pointer in [
        "/default_organization_id",
        "/user/default_organization_id",
        "/defaultOrganizationId",
        "/organization_id",
    ] {
        if let Some(id) = value
            .pointer(pointer)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            return Some(id.to_string());
        }
    }
    let orgs = value
        .pointer("/organizations")
        .or_else(|| value.pointer("/user/organizations"))
        .and_then(Value::as_array)?;
    let org_id = |org: &Value| {
        org.get("id")
            .or_else(|| org.get("organization_id"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string)
    };
    // Default-flagged, then personal, then first listed.
    for org in orgs {
        let is_default = org
            .get("is_default")
            .or_else(|| org.get("default"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_default {
            if let Some(id) = org_id(org) {
                return Some(id);
            }
        }
    }
    for org in orgs {
        let personal = org
            .get("is_personal")
            .or_else(|| org.get("personal"))
            .and_then(Value::as_bool)
            .unwrap_or(false)
            || matches!(
                org.get("type").and_then(Value::as_str),
                Some("personal" | "Personal")
            )
            || org
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|name| name.eq_ignore_ascii_case("personal"));
        if personal {
            if let Some(id) = org_id(org) {
                return Some(id);
            }
        }
    }
    orgs.iter().find_map(org_id)
}

fn zed_provider_request(req: &CompletionRequest) -> (&'static str, Value) {
    let model = req.model.to_ascii_lowercase();
    if model.starts_with("claude-") {
        // Anthropic Messages shape.
        let mut messages = Vec::new();
        for message in &req.messages {
            if message.role == Role::System {
                continue;
            }
            let role = if message.role == Role::Assistant {
                "assistant"
            } else {
                "user"
            };
            let mut blocks: Vec<Value> = Vec::new();
            match &message.content {
                MessageContent::Text(text) => {
                    blocks.push(json!({"type": "text", "text": text}));
                }
                MessageContent::Blocks(items) => {
                    for block in items {
                        match block {
                            ContentBlock::Text { text } => {
                                blocks.push(json!({"type": "text", "text": text}));
                            }
                            ContentBlock::Image { media_type, data } if role == "user" => {
                                blocks.push(json!({
                                    "type": "image",
                                    "source": {"type": "base64", "media_type": media_type, "data": data}
                                }));
                            }
                            ContentBlock::ToolUse { id, name, input, .. } => {
                                blocks.push(json!({
                                    "type": "tool_use", "id": id, "name": name, "input": input
                                }));
                            }
                            ContentBlock::ToolResult {
                                tool_use_id,
                                content,
                                is_error,
                            } => {
                                blocks.push(json!({
                                    "type": "tool_result",
                                    "tool_use_id": tool_use_id,
                                    "content": content,
                                    "is_error": is_error
                                }));
                            }
                            _ => {}
                        }
                    }
                }
            }
            if !blocks.is_empty() {
                messages.push(json!({"role": role, "content": blocks}));
            }
        }
        let mut body = json!({
            "model": req.model,
            "max_tokens": req.max_tokens,
            "messages": messages
        });
        let system = system_text(req);
        if !system.is_empty() {
            body["system"] = json!(system);
        }
        if !req.tools.is_empty() {
            body["tools"] = json!(req
                .tools
                .iter()
                .map(|t| json!({
                    "name": t.name,
                    "description": t.description,
                    "input_schema": t.input_schema
                }))
                .collect::<Vec<_>>());
        }
        ("anthropic", body)
    } else if model.starts_with("gemini-") {
        let mut contents = Vec::new();
        for message in &req.messages {
            if message.role == Role::System {
                continue;
            }
            let role = if message.role == Role::Assistant {
                "model"
            } else {
                "user"
            };
            contents.push(json!({
                "role": role,
                "parts": [{"text": content_text(&message.content)}]
            }));
        }
        let mut body = json!({
            "model": format!("models/{}", req.model),
            "contents": contents,
            "generationConfig": {"maxOutputTokens": req.max_tokens}
        });
        let system = format!("{}{}", system_text(req), tool_protocol_prompt(req));
        if !system.is_empty() {
            body["systemInstruction"] = json!({"parts": [{"text": system}]});
        }
        ("google", body)
    } else if model.starts_with("grok-") {
        let mut body = json!({
            "model": req.model,
            "messages": openai_messages(req, false),
            "max_completion_tokens": req.max_tokens,
            "stream": true
        });
        if !req.tools.is_empty() {
            body["tools"] = json!(req
                .tools
                .iter()
                .map(|t| json!({
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema
                    }
                }))
                .collect::<Vec<_>>());
            body["tool_choice"] = json!("auto");
        }
        ("x_ai", body)
    } else {
        // OpenAI Responses shape.
        let mut body = qoder_responses_body(req);
        body.as_object_mut().map(|obj| obj.remove("metadata"));
        ("open_ai", body)
    }
}

/// A Zed status failure carried in-band: `{"status":"failed",...}`,
/// `{"status":{"failed":{...}}}`, `{"failed":{...}}`, or the same nested
/// under an `event` wrapper. Returns the human message.
fn zed_status_failure(value: &Value) -> Option<String> {
    let message_of = |v: &Value| {
        v.get("message")
            .or_else(|| v.pointer("/error/message"))
            .or_else(|| v.get("error"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| "Zed hosted request failed".to_string())
    };
    match value {
        Value::Object(map) => {
            if let Some(status) = map.get("status") {
                match status {
                    Value::String(kind) if kind == "failed" => {
                        return Some(message_of(value));
                    }
                    Value::Object(inner) => {
                        if let Some(failed) = inner.get("failed") {
                            return Some(message_of(failed));
                        }
                        if inner.get("type").and_then(Value::as_str) == Some("failed")
                            || inner.get("kind").and_then(Value::as_str) == Some("failed")
                        {
                            return Some(message_of(status));
                        }
                    }
                    _ => {}
                }
            }
            if let Some(failed) = map.get("failed") {
                return Some(message_of(failed));
            }
            // Event/status wrappers around the real chunk.
            for key in ["event", "provider_response", "response", "data"] {
                if let Some(inner) = map.get(key) {
                    if let Some(message) = zed_status_failure(inner) {
                        return Some(message);
                    }
                }
            }
            None
        }
        _ => None,
    }
}

/// Unwrap one NDJSON line to the provider chunk inside it. Lines are
/// either the chunk itself or `{event|status|provider_response|response|
/// data: <chunk>}`; pure status lines (queued/started/stream_ended)
/// unwrap to `None`.
fn zed_unwrap_event(value: Value) -> Option<Value> {
    let Value::Object(map) = &value else {
        return Some(value);
    };
    for key in ["event", "provider_response", "response", "data"] {
        if let Some(inner) = map.get(key) {
            return zed_unwrap_event(inner.clone());
        }
    }
    if let Some(status) = map.get("status") {
        match status {
            // {"status":"stream_ended"} and friends: no provider chunk.
            Value::String(_) => return None,
            Value::Object(inner) => {
                // {"status":{...chunk...}} only when it looks like a chunk.
                if inner.contains_key("type") || inner.contains_key("choices") {
                    return zed_unwrap_event(status.clone());
                }
                return None;
            }
            _ => return None,
        }
    }
    Some(value)
}

fn parse_zed_ndjson(body: &str, req: &CompletionRequest) -> Result<CompletionResponse, LlmError> {
    let mut text = String::new();
    let mut calls: Vec<ToolCall> = Vec::new();
    let mut usage = TokenUsage::default();
    // Anthropic tool blocks stream their arguments as input_json_delta
    // fragments keyed by content-block index; accumulate until the block
    // stops (or the stream ends) instead of emitting an empty input.
    let mut pending_tools: Vec<(u64, String, String, String)> = Vec::new();
    let finish_tool = |pending: &mut Vec<(u64, String, String, String)>,
                           index: Option<u64>,
                           calls: &mut Vec<ToolCall>|
     -> Result<(), LlmError> {
        let mut done = Vec::new();
        pending.retain(|(i, id, name, args)| {
            if index.is_none() || index == Some(*i) {
                done.push((id.clone(), name.clone(), args.clone()));
                false
            } else {
                true
            }
        });
        for (id, name, args) in done {
            let input = if args.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str::<Value>(&args).map_err(|e| {
                    LlmError::Parse(format!(
                        "Zed tool '{name}' arguments are not valid JSON: {e}"
                    ))
                })?
            };
            if !input.is_object() {
                return Err(LlmError::Parse(format!(
                    "Zed tool '{name}' arguments must be a JSON object"
                )));
            }
            calls.push(ToolCall { id, name, input });
        }
        Ok(())
    };
    for line in body.lines() {
        let line = line.trim().trim_start_matches("data:").trim();
        if line.is_empty() || line == "[DONE]" {
            continue;
        }
        let Ok(raw) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if let Some(message) = zed_status_failure(&raw) {
            return Err(LlmError::Api {
                status: 400,
                message: format!("zed-hosted: {message}"),
            });
        }
        let Some(event) = zed_unwrap_event(raw) else {
            continue;
        };
        match event.get("type").and_then(Value::as_str).unwrap_or("") {
            "content_block_delta" => {
                let delta = event.get("delta");
                match delta
                    .and_then(|d| d.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                {
                    "input_json_delta" => {
                        if let Some(partial) =
                            delta.and_then(|d| d.get("partial_json")).and_then(Value::as_str)
                        {
                            let index = event.get("index").and_then(Value::as_u64).unwrap_or(0);
                            if let Some(entry) =
                                pending_tools.iter_mut().find(|(i, ..)| *i == index)
                            {
                                entry.3.push_str(partial);
                            }
                        }
                    }
                    _ => {
                        if let Some(piece) =
                            event.pointer("/delta/text").and_then(Value::as_str)
                        {
                            text.push_str(piece);
                        }
                    }
                }
            }
            "content_block_start" => {
                if let Some(block) = event.get("content_block") {
                    if block.get("type").and_then(Value::as_str) == Some("tool_use") {
                        if let Some(name) = block.get("name").and_then(Value::as_str) {
                            let index =
                                event.get("index").and_then(Value::as_u64).unwrap_or(0);
                            let initial = block
                                .get("input")
                                .cloned()
                                .filter(|v| v.is_object() && !v.as_object().unwrap().is_empty())
                                .map(|v| v.to_string())
                                .unwrap_or_default();
                            pending_tools.push((
                                index,
                                block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                                    .unwrap_or_else(|| {
                                        format!("zed-{}", uuid::Uuid::new_v4())
                                    }),
                                name.to_string(),
                                initial,
                            ));
                        }
                    }
                }
            }
            "content_block_stop" => {
                let index = event.get("index").and_then(Value::as_u64);
                finish_tool(&mut pending_tools, index, &mut calls)?;
            }
            "message_delta" => {
                if let Some(u) = event.get("usage") {
                    usage = usage_from(u);
                }
            }
            "response.output_text.delta" => {
                if let Some(delta) = event.get("delta").and_then(Value::as_str) {
                    text.push_str(delta);
                }
            }
            "response.output_item.done" => {
                if let Some(item) = event.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        if let Some(call) = responses_tool_call(item) {
                            calls.push(call);
                        }
                    }
                }
            }
            "error" => {
                let message = event
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("Zed hosted stream failed");
                return Err(LlmError::Api {
                    status: 400,
                    message: format!("zed-hosted: {message}"),
                });
            }
            _ => {
                if let Some(choices) = event.get("choices").and_then(Value::as_array) {
                    for choice in choices {
                        if let Some(piece) = choice
                            .pointer("/delta/content")
                            .or_else(|| choice.pointer("/message/content"))
                            .and_then(Value::as_str)
                        {
                            text.push_str(piece);
                        }
                        if let Some(tool_calls) = choice
                            .pointer("/delta/tool_calls")
                            .or_else(|| choice.pointer("/message/tool_calls"))
                            .and_then(Value::as_array)
                        {
                            for call in tool_calls {
                                if let Some(parsed) = openai_tool_call(call) {
                                    calls.push(parsed);
                                }
                            }
                        }
                    }
                }
                if let Some(candidates) = event.get("candidates").and_then(Value::as_array) {
                    for candidate in candidates {
                        if let Some(parts) =
                            candidate.pointer("/content/parts").and_then(Value::as_array)
                        {
                            for part in parts {
                                if let Some(piece) = part.get("text").and_then(Value::as_str) {
                                    text.push_str(piece);
                                }
                                if let Some(call) = part.get("functionCall") {
                                    if let Some(name) =
                                        call.get("name").and_then(Value::as_str)
                                    {
                                        calls.push(ToolCall {
                                            id: format!("zed-{}", uuid::Uuid::new_v4()),
                                            name: name.to_string(),
                                            input: call
                                                .get("args")
                                                .cloned()
                                                .filter(Value::is_object)
                                                .unwrap_or_else(|| json!({})),
                                        });
                                    }
                                }
                            }
                        }
                    }
                }
                if let Some(u) = event.get("usage") {
                    usage = usage_from(u);
                }
            }
        }
    }
    finish_tool(&mut pending_tools, None, &mut calls)?;
    if text.is_empty() && calls.is_empty() {
        return Err(LlmError::Parse(
            "Zed hosted stream returned no assistant text or tool call".into(),
        ));
    }
    let (text, protocol_calls) = if calls.is_empty() {
        parse_tool_protocol(&text, req)
    } else {
        (text, Vec::new())
    };
    calls.extend(protocol_calls);
    Ok(build_response(
        text,
        calls,
        usage,
        Some(req.model.clone()),
    ))
}

// ── Dynamic catalogs for bespoke wires ─────────────────────────────────────

/// Fetch a live catalog for providers whose catalog is not a plain JSON GET.
/// `None` means the generic catalog path in `provider_catalog` applies.
pub async fn fetch_catalog(
    provider: &str,
    base_url: &str,
    token: &str,
    metadata: &HashMap<String, String>,
    runtime: &AgentRuntimeConfig,
) -> Option<Result<Vec<ProviderModelInfo>, NativeAgentError>> {
    if let Some(reason) = unsupported_reason(provider) {
        return Some(Err(NativeAgentError::Agent {
            msg: reason.to_string(),
        }));
    }
    match provider {
        "cursor" => Some(cursor_catalog(base_url, token, runtime).await),
        "devin-desktop" => Some(devin_catalog(base_url, token, runtime).await),
        "zed-hosted" => Some(zed_catalog(base_url, token, metadata, runtime).await),
        _ => None,
    }
}

fn catalog_error(provider: &str, status: u16, body: &str) -> NativeAgentError {
    NativeAgentError::Llm {
        msg: format!(
            "{provider} model catalog returned HTTP {status}: {}",
            safe_excerpt(body, 240)
        ),
    }
}

fn looks_like_model_id(text: &str) -> bool {
    let text = text.trim();
    (3..=120).contains(&text.len())
        && !text.contains(char::is_whitespace)
        && text
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':'))
        && text.chars().any(|c| c.is_ascii_alphabetic())
}

async fn cursor_catalog(
    base_url: &str,
    token: &str,
    runtime: &AgentRuntimeConfig,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let client = http_client(true);
    let mut builder = client
        .post(format!(
            "{}/aiserver.v1.AiService/AvailableModels",
            base_url.trim_end_matches('/')
        ))
        .bearer_auth(token)
        .header("content-type", "application/proto");
    for (k, v) in headers_for("cursor", token, None, &HashMap::new(), None) {
        builder = builder.header(k, v);
    }
    let resp = builder
        .body(Vec::<u8>::new())
        .send()
        .await
        .map_err(|_| NativeAgentError::Llm {
            msg: "Cursor model catalog request failed (network or timeout)".into(),
        })?;
    let status = resp.status().as_u16();
    let bytes = read_bytes_capped(resp).await.map_err(|e| NativeAgentError::Llm {
        msg: e.to_string(),
    })?;
    if status != 200 {
        return Err(catalog_error(
            "cursor",
            status,
            &String::from_utf8_lossy(&bytes),
        ));
    }
    // Unary AvailableModels answers raw protobuf; tolerate a Connect
    // frame wrapper around it as well.
    let mut ids = parse_cursor_catalog(&bytes);
    if ids.is_empty() {
        for (flag, payload) in connect_frames(&bytes) {
            if flag & 2 == 2 {
                continue;
            }
            for id in parse_cursor_catalog(&payload) {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    if ids.is_empty() {
        return Err(NativeAgentError::Llm {
            msg: "Cursor catalog returned no model ids".into(),
        });
    }
    Ok(crate::provider_catalog::oauth_model_rows(
        "cursor", &ids, runtime,
    ))
}

async fn devin_catalog(
    base_url: &str,
    token: &str,
    runtime: &AgentRuntimeConfig,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let session_token = if token.starts_with("devin-session-token$") {
        token.to_string()
    } else {
        format!("devin-session-token${token}")
    };
    let identity = AccountIdentity::default();
    let mut payload = Vec::new();
    proto_bytes(1, &devin_metadata(&session_token, &identity), &mut payload);
    proto_string(2, "windsurf", &mut payload);
    let client = http_client(false);
    let mut builder = client
        .post(format!(
            "{}/exa.api_server_pb.ApiServerService/GetCliModelConfigs",
            base_url.trim_end_matches('/')
        ))
        .header(
            "authorization",
            format!(
                "Basic {}",
                b64_encode(format!("{session_token}:{session_token}").as_bytes())
            ),
        )
        .header("content-type", "application/connect+proto");
    for (k, v) in headers_for("devin-cli", token, None, &HashMap::new(), None) {
        builder = builder.header(k, v);
    }
    let resp = builder
        .body(connect_wrap(&payload))
        .send()
        .await
        .map_err(|_| NativeAgentError::Llm {
            msg: "Devin model catalog request failed (network or timeout)".into(),
        })?;
    let status = resp.status().as_u16();
    let bytes = read_bytes_capped(resp).await.map_err(|e| NativeAgentError::Llm {
        msg: e.to_string(),
    })?;
    if status != 200 {
        return Err(catalog_error(
            "devin",
            status,
            &String::from_utf8_lossy(&bytes),
        ));
    }
    let frames = connect_frames(&bytes);
    if let Some(error) = connect_trailer_error(&frames) {
        return Err(NativeAgentError::Llm {
            msg: format!("Devin model catalog failed: {error}"),
        });
    }
    let mut strings = Vec::new();
    for (_, payload) in &frames {
        proto_strings(payload, 0, &mut strings);
    }
    let mut ids: Vec<String> = Vec::new();
    for s in strings {
        let s = s.trim().to_string();
        if looks_like_model_id(&s)
            && (s.contains('-') || s.contains('/'))
            && !ids.contains(&s)
        {
            ids.push(s);
        }
    }
    if ids.is_empty() {
        return Err(NativeAgentError::Llm {
            msg: "Devin catalog returned no model ids".into(),
        });
    }
    Ok(crate::provider_catalog::oauth_model_rows(
        "devin-cli", &ids, runtime,
    ))
}

#[allow(dead_code)]
async fn qoder_catalog(
    base_url: &str,
    token: &str,
    runtime: &AgentRuntimeConfig,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let job_token = qoder_job_token(token).await;
    let client = http_client(false);
    let mut last_error = String::new();
    for path in [
        "/qsvr/api/v3/model/list?categories=qcode",
        "/qsvr/api/v3/model/list",
        "/algo/api/v2/model/list?Encode=1",
    ] {
        let mut builder = client
            .get(format!("{}{path}", base_url.trim_end_matches('/')))
            .bearer_auth(&job_token)
            .header("accept", "application/json");
        for (k, v) in headers_for("qoder", &job_token, None, &HashMap::new(), None) {
            builder = builder.header(k, v);
        }
        let resp = match builder.send().await {
            Ok(resp) => resp,
            Err(_) => continue,
        };
        let status = resp.status().as_u16();
        let body = match read_body_capped(resp).await {
            Ok(body) => body,
            Err(_) => continue,
        };
        if status != 200 {
            last_error = format!("HTTP {status}: {}", safe_excerpt(&body, 200));
            continue;
        }
        let Ok(value) = serde_json::from_str::<Value>(&body) else {
            last_error = "catalog was not JSON".into();
            continue;
        };
        let models = crate::provider_catalog::parse_model_catalog("qoder", &value, runtime);
        if !models.is_empty() {
            return Ok(models);
        }
        last_error = "catalog carried no models".into();
    }
    Err(NativeAgentError::Llm {
        msg: format!("Qoder model catalog failed ({last_error})"),
    })
}

async fn zed_catalog(
    base_url: &str,
    token: &str,
    metadata: &HashMap<String, String>,
    runtime: &AgentRuntimeConfig,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let session = zed_session(base_url, token, metadata)
        .await
        .map_err(|e| NativeAgentError::Llm {
            msg: e.to_string(),
        })?;
    let client = http_client(false);
    let mut builder = client
        .get(format!("{}/models", base_url.trim_end_matches('/')))
        .bearer_auth(&session.llm_token)
        .header("accept", "application/json");
    if let Some(uid) = &session.user_id {
        builder = builder.header("x-zed-user-id", uid);
    }
    if let Some(org) = &session.organization_id {
        builder = builder.header("x-zed-organization-id", org);
    }
    for (k, v) in headers_for("zed-hosted", token, None, metadata, None) {
        builder = builder.header(k, v);
    }
    let resp = builder.send().await.map_err(|_| NativeAgentError::Llm {
        msg: "Zed model catalog request failed (network or timeout)".into(),
    })?;
    let status = resp.status().as_u16();
    let body = read_body_capped(resp).await.map_err(|e| NativeAgentError::Llm {
        msg: e.to_string(),
    })?;
    if status != 200 {
        return Err(catalog_error("zed-hosted", status, &body));
    }
    let value: Value = serde_json::from_str(&body).map_err(|e| NativeAgentError::Llm {
        msg: format!("Zed model catalog JSON is invalid: {e}"),
    })?;
    let models = crate::provider_catalog::parse_model_catalog("zed-hosted", &value, runtime);
    if models.is_empty() {
        return Err(NativeAgentError::Llm {
            msg: "Zed catalog returned no models".into(),
        });
    }
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_oauth_provider_has_fallback_models() {
        assert_eq!(OAUTH_PROVIDER_IDS.len(), 22);
        for provider in OAUTH_PROVIDER_IDS {
            // Zed's live catalog is authoritative; Devin CLI/Qoder are
            // unsupported on mobile. No fabricated fallback for any of them.
            if matches!(*provider, "zed-hosted" | "devin-cli" | "qoder") {
                assert!(fallback_models(provider).is_empty());
                continue;
            }
            assert!(
                !fallback_models(provider).is_empty(),
                "{provider} has no fallback models"
            );
            for model in fallback_models(provider) {
                assert!(model.context_length >= 64_000, "{provider}/{}", model.id);
            }
        }
    }

    #[test]
    fn codex_account_id_reads_jwt_claims() {
        let payload = b64_encode(
            json!({"https://api.openai.com/auth": {"chatgpt_account_id": "acct-123"}})
                .to_string()
                .as_bytes(),
        )
        .replace('+', "-")
        .replace('/', "_")
        .trim_end_matches('=')
        .to_string();
        let token = format!("header.{payload}.sig");
        assert_eq!(
            codex_account_id(&token, &HashMap::new()).as_deref(),
            Some("acct-123")
        );
    }

    #[test]
    fn tool_protocol_parses_only_known_tools() {
        let req = CompletionRequest {
            model: "m".into(),
            messages: vec![],
            tools: vec![crate::types::ToolDefinition {
                name: "read_file".into(),
                description: "read".into(),
                input_schema: json!({"type": "object"}),
                webview_only: false,
                approval_policy: None,
            }],
            max_tokens: 100,
            temperature: 0.0,
            system: None,
            minimal_reasoning: false,
        };
        let (text, calls) = parse_tool_protocol(
            "{\"tool_calls\":[{\"name\":\"read_file\",\"arguments\":{\"path\":\"a\"}},{\"name\":\"nope\",\"arguments\":{}}]}",
            &req,
        );
        assert!(text.is_empty());
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].input["path"], "a");
        let (text, calls) = parse_tool_protocol("hello", &req);
        assert_eq!(text, "hello");
        assert!(calls.is_empty());
    }

    #[test]
    fn cursor_request_payload_matches_legacy_fixture_byte_for_byte() {
        let payload = cursor_request_payload(
            &[(
                "hi".to_string(),
                1,
                "11111111-1111-4111-8111-111111111111".to_string(),
            )],
            "",
            "gemini-3.5-flash",
            "22222222-2222-4222-8222-222222222222",
            "2026-12-27T00:00:00.000Z",
        );
        let hex: String = payload.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(
            hex,
            "0aa0020a320a02686910016a2431313131313131312d313131312d343131312d383131312d313131313131313131313131e80100f8020110011a0020012a140a1067656d696e692d332e352d666c6173682200420068017a1f0a11637572736f725c616973657474696e67731a0032040a00120040014801980101ba012432323232323232322d323232322d343232322d383232322d323232323232323232323232d201320a056c696e757812037836341a077632302e302e3022012f2a18323032362d31322d32375430303a30303a30302e3030305ad80100f201280a2431313131313131312d313131312d343131312d383131312d3131313131313131313131311801980200b00200f00201fa0200800301880300980300a80301b2030341736b"
        );
        // Outer field 1 wraps the inner request in the pinned field order.
        let outer = proto_fields(&payload).unwrap();
        assert_eq!(outer.len(), 1);
        let ProtoValue::Bytes(inner) = outer[0].1 else {
            panic!("outer field 1 must be length-delimited");
        };
        let order: Vec<u32> = proto_fields(inner)
            .unwrap()
            .iter()
            .map(|(field, _)| *field)
            .collect();
        assert_eq!(
            order,
            vec![1, 2, 3, 4, 5, 8, 13, 15, 19, 23, 26, 27, 30, 35, 38, 46, 47, 48, 49, 51, 53, 54]
        );
    }

    #[test]
    fn cursor_auto_model_and_instruction_block() {
        assert_eq!(cursor_model_name("Auto"), "default");
        assert_eq!(cursor_model_name("auto"), "default");
        assert_eq!(cursor_model_name(""), "default");
        assert_eq!(cursor_model_name("gpt-5.5"), "gpt-5.5");
        let payload = cursor_request_payload(
            &[("hi".into(), 1, "m1".into()), ("yo".into(), 2, "m2".into())],
            "be brief",
            "Auto",
            "conv",
            "2026-12-27T00:00:00.000Z",
        );
        let outer = proto_fields(&payload).unwrap();
        let ProtoValue::Bytes(inner) = outer[0].1 else {
            panic!("outer");
        };
        let fields = proto_fields(inner).unwrap();
        let instruction = fields
            .iter()
            .find(|(f, _)| *f == 3)
            .and_then(|(_, v)| match v {
                ProtoValue::Bytes(b) => Some(*b),
                _ => None,
            })
            .unwrap();
        let block = proto_fields(instruction).unwrap();
        assert_eq!(block.len(), 1);
        assert_eq!(block[0].0, 1);
        let ProtoValue::Bytes(text) = block[0].1 else {
            panic!("instruction text");
        };
        assert_eq!(text, b"be brief");
        // Both messages and both messageIds are present, roles 1 then 2.
        assert_eq!(fields.iter().filter(|(f, _)| *f == 1).count(), 2);
        assert_eq!(fields.iter().filter(|(f, _)| *f == 30).count(), 2);
    }

    #[test]
    fn cursor_checksum_fixture() {
        // floor(1700000000000 / 1e6) = 1700000 = 00 00 00 19 f0 a0, ciphered
        // from prev=165 gives a5 a6 a8 b4 48 ed -> base64url "paaotEjt".
        let machine = "a".repeat(64);
        let mac = "b".repeat(64);
        assert_eq!(
            cursor_checksum_at(1_700_000_000_000, &machine, &mac),
            format!("paaotEjt{machine}/{mac}")
        );
        assert_eq!(CURSOR_CLIENT_VERSION, "3.36.4");
    }

    #[test]
    fn cursor_response_appends_text_deltas_and_ignores_thinking_and_summary() {
        let delta = |text: &str, thinking: &str| {
            let mut inner = Vec::new();
            proto_string(1, text, &mut inner);
            if !thinking.is_empty() {
                proto_string(25, thinking, &mut inner);
            }
            let mut frame = Vec::new();
            proto_bytes(2, &inner, &mut frame);
            frame
        };
        let mut summary = Vec::new();
        proto_string(3, "summary text", &mut summary);
        let frames = vec![
            (0u8, delta("Hel", "secret thought")),
            (0u8, summary),
            (0u8, delta("lo", "")),
        ];
        assert_eq!(parse_cursor_response(&frames).unwrap(), "Hello");
        // Trailer error wins over any text already received.
        let mut trailer = connect_wrap(br#"{"error":{"message":"quota"}}"#);
        trailer[0] = 2;
        let mut frames = frames;
        frames.extend(connect_frames(&trailer));
        let err = parse_cursor_response(&frames).unwrap_err();
        assert!(err.to_string().contains("quota"), "{err}");
        assert!(!err.is_retryable(), "{err}");
    }

    #[test]
    fn cursor_catalog_reads_model_names_and_entry_names() {
        let mut payload = Vec::new();
        proto_string(1, "default", &mut payload);
        proto_string(1, "gemini-3.5-flash", &mut payload);
        for name in ["gemini-3.5-flash", "claude-sonnet-4-6"] {
            let mut entry = Vec::new();
            proto_string(1, name, &mut entry);
            proto_string(2, "Display Name With Spaces", &mut entry);
            proto_bytes(2, &entry, &mut payload);
        }
        assert_eq!(
            parse_cursor_catalog(&payload),
            vec!["default", "gemini-3.5-flash", "claude-sonnet-4-6"]
        );
        assert!(parse_cursor_catalog(b"\xff\xff").is_empty());
    }

    #[test]
    fn grok_build_headers_and_fallback_are_cli_proxy_shaped() {
        let headers = headers_for(
            "grok-build",
            "tok",
            None,
            &HashMap::new(),
            Some("grok-4.7"),
        );
        let get = |k: &str| {
            headers
                .iter()
                .find(|(name, _)| name == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("x-xai-token-auth"), Some("xai-grok-cli"));
        assert_eq!(get("x-grok-client-identifier"), Some("grok-shell"));
        assert_eq!(get("x-grok-client-mode"), Some("headless"));
        assert_eq!(get("x-grok-client-version"), Some(GROK_SHELL_VERSION));
        assert_eq!(get("x-grok-model-override"), Some("grok-4.7"));
        assert!(get("user-agent").unwrap().starts_with("grok-shell/"));
        // No model known (catalog fetch): no override header invented.
        let bare = headers_for("grok-build", "tok", None, &HashMap::new(), None);
        assert!(!bare.iter().any(|(k, _)| k == "x-grok-model-override"));
        // xAI developer route carries none of the CLI identity.
        let xai = headers_for("xai-oauth", "tok", None, &HashMap::new(), Some("grok-4.3"));
        assert!(!xai.iter().any(|(k, _)| k.starts_with("x-grok") || k == "x-xai-token-auth"));
        assert_eq!(fallback_models("grok-build")[0].id, "grok-4.7");
        assert_eq!(fallback_models("xai-oauth")[0].id, "grok-4.3");
    }

    #[test]
    fn zed_auth_org_and_token_shapes() {
        let mut metadata = HashMap::new();
        metadata.insert("user_id".to_string(), "42".to_string());
        let (uid, token) = zed_account_auth("secret", &metadata);
        assert_eq!(uid.as_deref(), Some("42"));
        assert_eq!(zed_auth_header("42", &token), "42 secret");
        // Credential carrying both parts, object and array shapes.
        let (uid, token) =
            zed_account_auth(r#"{"user_id":"7","access_token":"abc"}"#, &HashMap::new());
        assert_eq!((uid.as_deref(), token.as_str()), (Some("7"), "abc"));
        let (uid, token) = zed_account_auth(r#"["9","xyz"]"#, &HashMap::new());
        assert_eq!((uid.as_deref(), token.as_str()), (Some("9"), "xyz"));
        // Organization: explicit default, default flag, personal, first.
        assert_eq!(
            zed_organization_id(&json!({"default_organization_id":"d","organizations":[{"id":"a"}]}))
                .as_deref(),
            Some("d")
        );
        assert_eq!(
            zed_organization_id(&json!({"organizations":[{"id":"a"},{"id":"b","is_default":true}]}))
                .as_deref(),
            Some("b")
        );
        assert_eq!(
            zed_organization_id(&json!({"organizations":[{"id":"a"},{"id":"p","is_personal":true}]}))
                .as_deref(),
            Some("p")
        );
        assert_eq!(
            zed_organization_id(&json!({"organizations":[{"id":"a"},{"id":"b"}]})).as_deref(),
            Some("a")
        );
        assert_eq!(zed_organization_id(&json!({"organizations":[]})), None);
        // Token shapes: string, array, nested object.
        assert_eq!(zed_llm_token(&json!("t1")).as_deref(), Some("t1"));
        assert_eq!(zed_llm_token(&json!(["t2"])).as_deref(), Some("t2"));
        assert_eq!(
            zed_llm_token(&json!({"token":{"token":"t3"}})).as_deref(),
            Some("t3")
        );
        assert_eq!(
            zed_llm_token(&json!({"data":[{"llm_token":"t4"}]})).as_deref(),
            Some("t4")
        );
        // Supports-status headers ride along.
        let headers = headers_for("zed-hosted", "tok", None, &metadata, None);
        assert!(headers
            .iter()
            .any(|(k, v)| k == "x-zed-client-supports-status-messages" && v == "true"));
    }

    #[test]
    fn zed_ndjson_unwrap_status_and_tool_json_deltas() {
        let req = CompletionRequest {
            model: "claude-x".into(),
            messages: vec![],
            tools: vec![],
            max_tokens: 100,
            temperature: 0.0,
            system: None,
            minimal_reasoning: false,
        };
        let body = [
            r#"{"status":"started"}"#,
            r#"{"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi "}}}"#,
            r#"{"event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"read_file","input":{}}}}"#,
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}"#,
            r#"{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\"a.txt\"}"}}"#,
            r#"{"type":"content_block_stop","index":1}"#,
            r#"{"status":"stream_ended"}"#,
        ]
        .join("\n");
        let resp = parse_zed_ndjson(&body, &req).unwrap();
        assert_eq!(resp.text(), "hi ");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].input["path"], "a.txt");
        // Failed status is an error, never assistant text.
        for line in [
            r#"{"status":"failed","message":"quota gone"}"#,
            r#"{"status":{"failed":{"message":"quota gone"}}}"#,
            r#"{"event":{"status":"failed","message":"quota gone"}}"#,
        ] {
            let err = parse_zed_ndjson(line, &req).unwrap_err();
            assert!(err.to_string().contains("quota gone"), "{err}");
        }
    }

    #[test]
    fn amazon_body_folds_system_and_preserves_alternating_history() {
        let msg = |role: Role, text: &str| crate::types::Message {
            role,
            content: MessageContent::Text(text.to_string()),
        };
        let req = CompletionRequest {
            model: "claude-sonnet-4.5".into(),
            messages: vec![
                msg(Role::User, "first question"),
                msg(Role::Assistant, "first answer"),
                msg(Role::User, "second question"),
                msg(Role::User, "second part"),
                msg(Role::Assistant, "second answer"),
                msg(Role::User, "third question"),
            ],
            tools: vec![],
            max_tokens: 100,
            temperature: 0.0,
            system: Some("be brief".into()),
            minimal_reasoning: false,
        };
        let body = amazon_request_body(&req, None);
        assert!(body.get("systemPrompt").is_none(), "{body}");
        assert!(body.get("profileArn").is_none());
        let state = &body["conversationState"];
        assert_eq!(
            state["currentMessage"]["userInputMessage"]["content"],
            "third question"
        );
        assert_eq!(
            state["currentMessage"]["userInputMessage"]["origin"],
            "AI_EDITOR"
        );
        let history = state["history"].as_array().unwrap();
        // user, assistant, user (merged), assistant — nothing dropped.
        assert_eq!(history.len(), 4, "{history:?}");
        assert!(history[0]["userInputMessage"]["content"]
            .as_str()
            .unwrap()
            .starts_with("be brief\n\nfirst question"));
        assert_eq!(
            history[1]["assistantResponseMessage"]["content"],
            "first answer"
        );
        assert_eq!(
            history[2]["userInputMessage"]["content"],
            "second question\n\nsecond part"
        );
        // Conversation id: stable when turns append, new for a new chat.
        let mut longer = req.clone();
        longer.messages.push(msg(Role::Assistant, "third answer"));
        longer.messages.push(msg(Role::User, "fourth"));
        assert_eq!(
            amazon_conversation_id(&req),
            amazon_conversation_id(&longer)
        );
        let other = CompletionRequest {
            messages: vec![msg(Role::User, "different start")],
            ..req.clone()
        };
        assert_ne!(amazon_conversation_id(&req), amazon_conversation_id(&other));
        // Host fallback only without a profile ARN.
        assert_eq!(
            amazon_hosts("https://q.us-east-1.amazonaws.com", true).len(),
            1
        );
        let hosts = amazon_hosts("https://q.us-east-1.amazonaws.com", false);
        assert!(hosts.iter().any(|h| h.contains("codewhisperer")));
        assert!(hosts.iter().any(|h| h.contains("runtime")));
        assert_eq!(fallback_models("kiro")[0].id, "claude-sonnet-4.5");
    }

    #[test]
    fn amazon_eventstream_buffers_tools_and_surfaces_exceptions() {
        fn frame(headers: &[(&str, &str)], payload: &str) -> Vec<u8> {
            let mut header_bytes = Vec::new();
            for (name, value) in headers {
                header_bytes.push(name.len() as u8);
                header_bytes.extend_from_slice(name.as_bytes());
                header_bytes.push(7u8);
                header_bytes.extend_from_slice(&(value.len() as u16).to_be_bytes());
                header_bytes.extend_from_slice(value.as_bytes());
            }
            let total = 12 + header_bytes.len() + payload.len() + 4;
            let mut out = Vec::new();
            out.extend_from_slice(&(total as u32).to_be_bytes());
            out.extend_from_slice(&(header_bytes.len() as u32).to_be_bytes());
            out.extend_from_slice(&[0u8; 4]);
            out.extend_from_slice(&header_bytes);
            out.extend_from_slice(payload.as_bytes());
            out.extend_from_slice(&[0u8; 4]);
            out
        }
        let req = CompletionRequest {
            model: "claude-sonnet-4.5".into(),
            messages: vec![],
            tools: vec![],
            max_tokens: 100,
            temperature: 0.0,
            system: None,
            minimal_reasoning: false,
        };
        let mut bytes = Vec::new();
        bytes.extend(frame(
            &[(":message-type", "event"), (":event-type", "assistantResponseEvent")],
            r#"{"content":"working"}"#,
        ));
        bytes.extend(frame(
            &[(":message-type", "event"), (":event-type", "toolUseEvent")],
            r#"{"toolUseId":"t1","name":"read_file","input":"{\"path\":"}"#,
        ));
        bytes.extend(frame(
            &[(":message-type", "event"), (":event-type", "toolUseEvent")],
            r#"{"toolUseId":"t1","input":"\"a.txt\"}"}"#,
        ));
        let resp = parse_amazon_eventstream(&bytes, &req).unwrap();
        assert_eq!(resp.text(), "working");
        assert_eq!(resp.tool_calls.len(), 1);
        assert_eq!(resp.tool_calls[0].input["path"], "a.txt");
        // Exception frame: surfaced as an error with its type + message.
        let bytes = frame(
            &[
                (":message-type", "exception"),
                (":exception-type", "ThrottlingException"),
            ],
            r#"{"message":"slow down"}"#,
        );
        let err = parse_amazon_eventstream(&bytes, &req).unwrap_err();
        assert!(err.to_string().contains("ThrottlingException"), "{err}");
        assert!(err.to_string().contains("slow down"), "{err}");
    }

    #[test]
    fn force_stream_covers_stream_only_gateways() {
        for provider in ["cline", "clinepass", "ghe-copilot", "codebuddy-cn"] {
            assert!(force_stream(provider), "{provider}");
        }
        for provider in ["github-copilot", "grok-build", "claude-code"] {
            assert!(!force_stream(provider), "{provider}");
        }
        assert_eq!(fallback_models("clinepass")[0].id, "cline-pass/glm-5.2");
        assert!(fallback_models("clinepass")
            .iter()
            .all(|m| m.id.starts_with("cline-pass/")));
    }

    #[test]
    fn codebuddy_headers_are_bearer_domain_and_jwt_user() {
        let payload = b64_encode(json!({"sub": "user-123"}).to_string().as_bytes())
            .replace('+', "-")
            .replace('/', "_")
            .trim_end_matches('=')
            .to_string();
        let token = format!("header.{payload}.sig");
        let headers = headers_for("codebuddy-cn", &token, None, &HashMap::new(), None);
        let get = |k: &str| {
            headers
                .iter()
                .find(|(name, _)| name == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("x-domain"), Some("copilot.tencent.com"));
        assert_eq!(get("x-user-id"), Some("user-123"));
        assert_eq!(get("x-api-key"), None);
        assert_eq!(get("x-no-authorization"), None);
        assert_eq!(get("x-no-user-id"), None);
        let ids: Vec<&str> = fallback_models("codebuddy-cn")
            .iter()
            .map(|m| m.id)
            .collect();
        assert!(ids.contains(&"kimi-k2.7"), "{ids:?}");
        assert!(ids.contains(&"hunyuan-chat"), "{ids:?}");
    }

    #[test]
    fn kimi_code_fingerprint_and_models() {
        let headers = headers_for("kimi-coding", "tok", None, &HashMap::new(), None);
        let get = |k: &str| {
            headers
                .iter()
                .find(|(name, _)| name == k)
                .map(|(_, v)| v.as_str())
        };
        assert_eq!(get("x-msh-platform"), Some("kimi_code_cli"));
        assert!(get("user-agent").unwrap().starts_with("kimi-code-cli/"));
        assert!(get("x-msh-device-id").is_some_and(|v| !v.is_empty()));
        let ids: Vec<&str> = fallback_models("kimi-coding")
            .iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(
            ids,
            vec!["kimi-for-coding", "kimi-for-coding-highspeed", "kimi-k3"]
        );
    }

    #[test]
    fn openference_seed_models() {
        let ids: Vec<&str> = fallback_models("openference")
            .iter()
            .map(|m| m.id)
            .collect();
        assert_eq!(ids, vec!["glm-5.2", "qwen3.8-27b", "llama-3.2-3b"]);
    }

    #[test]
    fn devin_cli_and_qoder_are_unsupported_on_mobile() {
        for provider in ["devin-cli", "qoder"] {
            assert!(unsupported_reason(provider).is_some(), "{provider}");
            assert!(!is_special_driver(provider), "{provider}");
            assert!(fallback_models(provider).is_empty(), "{provider}");
        }
        assert!(unsupported_reason("devin-cli").unwrap().contains("local Devin binary"));
        assert!(unsupported_reason("qoder").unwrap().contains("WASM"));
        // Devin Desktop stays available (labelled unverified in the UI).
        assert_eq!(unsupported_reason("devin-desktop"), None);
        assert!(is_special_driver("devin-desktop"));
        assert!(!fallback_models("devin-desktop").is_empty());
    }

    #[test]
    fn connect_frames_round_trip_and_trailer_error() {
        let frames = connect_frames(&connect_wrap(b"hello"));
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].1, b"hello");
        let trailer = connect_wrap(br#"{"error":{"message":"nope"}}"#);
        let mut flagged = trailer.clone();
        flagged[0] = 2;
        assert_eq!(
            connect_trailer_error(&connect_frames(&flagged)).as_deref(),
            Some("nope")
        );
    }
}
