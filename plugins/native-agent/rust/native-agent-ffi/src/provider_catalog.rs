//! Provider registry, protocol selection, and live model discovery.
//!
//! This is deliberately provider-aware rather than treating every URL as an
//! OpenAI-compatible server. Model capability is tri-state: absent metadata is
//! `None`, never silently promoted to tool support.

use crate::runtime_config::AgentRuntimeConfig;
use crate::NativeAgentError;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderProtocol {
    AnthropicMessages,
    OpenAiChatCompletions,
    OpenAiResponses,
    GeminiGenerateContent,
    WebLlmChatCompletions,
}

impl ProviderProtocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::AnthropicMessages => "anthropic_messages",
            Self::OpenAiChatCompletions => "openai_chat_completions",
            Self::OpenAiResponses => "openai_responses",
            Self::GeminiGenerateContent => "gemini_generate_content",
            Self::WebLlmChatCompletions => "webllm_chat_completions",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "anthropic_messages" => Some(Self::AnthropicMessages),
            "openai_chat_completions" => Some(Self::OpenAiChatCompletions),
            "openai_responses" => Some(Self::OpenAiResponses),
            "gemini_generate_content" => Some(Self::GeminiGenerateContent),
            "webllm_chat_completions" => Some(Self::WebLlmChatCompletions),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AuthScheme {
    Bearer,
    AnthropicApiKey,
    GoogleApiKey,
    None,
}

#[derive(Debug, Clone, Copy)]
pub struct ProviderSpec {
    pub id: &'static str,
    pub name: &'static str,
    pub base_url: &'static str,
    pub default_protocol: ProviderProtocol,
    pub auth_scheme: AuthScheme,
    pub chat_requires_auth: bool,
    pub models_require_auth: bool,
    pub models_path: Option<&'static str>,
    /// `Some(false)` means the provider API itself has no tools field (AI Horde
    /// OpenAI shim); `None` means each model needs separate evidence.
    pub tools_supported_by_api: Option<bool>,
    pub default_model: Option<&'static str>,
}

const PROVIDERS: &[ProviderSpec] = &[
    ProviderSpec {
        id: "anthropic",
        name: "Anthropic",
        base_url: "https://api.anthropic.com",
        default_protocol: ProviderProtocol::AnthropicMessages,
        auth_scheme: AuthScheme::AnthropicApiKey,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-5-5"),
    },
    ProviderSpec {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("gpt-6.1-sol"),
    },
    ProviderSpec {
        id: "gemini",
        name: "Google Gemini",
        base_url: "https://generativelanguage.googleapis.com/v1beta",
        default_protocol: ProviderProtocol::GeminiGenerateContent,
        auth_scheme: AuthScheme::GoogleApiKey,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("gemini-3.8-flash"),
    },
    ProviderSpec {
        id: "openrouter",
        name: "OpenRouter",
        base_url: "https://openrouter.ai/api/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("anthropic/claude-sonnet-5.5"),
    },
    ProviderSpec {
        id: "ovhcloud",
        name: "OVHcloud AI Endpoints",
        base_url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: false,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        // The prior Mistral Nemo default is now marked unavailable in OVH's live
        // catalog. gpt-oss-20b is currently live. Although OVH exposes both
        // Responses and Chat Completions, agent tool turns deliberately use the
        // documented Chat Completions function-calling lifecycle (assistant
        // tool_calls followed by role:"tool" results).
        default_model: Some("gpt-oss-20b"),
    },
    ProviderSpec {
        id: "aihorde",
        name: "AI Horde (OpenAI API shim)",
        base_url: "https://oai.aihorde.net/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: false,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(false),
        default_model: None,
    },
    ProviderSpec {
        id: "llm7",
        name: "LLM7",
        base_url: "https://api.llm7.io/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: None,
    },
    ProviderSpec {
        id: "opencode_zen",
        name: "OpenCode Zen",
        base_url: "https://opencode.ai/zen/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-5-5"),
    },
    ProviderSpec {
        id: "kilo",
        name: "Kilo Gateway",
        base_url: "https://api.kilo.ai/api/gateway",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        // The default `kilo-auto/efficient` tier requires an account key. The
        // live catalog marks anonymous `isFree` entries, which are overridden
        // per-model through `providerModelAuthRequirements`.
        chat_requires_auth: true,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("kilo-auto/efficient"),
    },
    ProviderSpec {
        id: "pollinations",
        name: "Pollinations",
        // Current unified API root. OpenAiDriver appends `/chat/completions`
        // and the public model catalog appends `/models`.
        base_url: "https://gen.pollinations.ai/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: false,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: None,
    },
    ProviderSpec {
        // User-configured OpenAI-compatible endpoint (own gateway, proxy, or
        // self-hosted server). There is no built-in base URL: the endpoint
        // must come from `providerBaseUrls.custom` (or openclaw.json), and
        // `resolved_base_url` returns that override before the empty
        // built-in URL is consulted, so an unconfigured custom provider
        // resolves to no endpoint instead of a wrong default.
        id: "custom",
        name: "Custom",
        base_url: "",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: None,
    },
    ProviderSpec {
        id: "webllm",
        name: "WebLLM (local WebGPU)",
        base_url: "",
        default_protocol: ProviderProtocol::WebLlmChatCompletions,
        auth_scheme: AuthScheme::None,
        chat_requires_auth: false,
        models_require_auth: false,
        models_path: None,
        tools_supported_by_api: None,
        default_model: Some("Llama-3.2-1B-Instruct-q4f16_1-MLC"),
    },
    ProviderSpec {
        // Web-cookie provider: chat.deepseek.com web session (userToken),
        // executed natively incl. DeepSeekHashV1 proof-of-work. Protocol
        // field is the internal route shape; create_driver selects the
        // DeepSeek Web driver by provider id.
        id: "deepseek-web",
        name: "DeepSeek Web",
        base_url: "https://chat.deepseek.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("deepseek-web"),
    },
    ProviderSpec {
        // Web-cookie executors (web_cookie_exec.rs): the provider's own
        // web protocol with the user's pasted session credential.
        id: "claude-web",
        name: "Claude Web",
        base_url: "https://claude.ai",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("claude-sonnet-5-5"),
    },
    ProviderSpec {
        id: "kimi-web",
        name: "Kimi Web",
        base_url: "https://www.kimi.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("kimi-default"),
    },
    ProviderSpec {
        id: "huggingchat",
        name: "HuggingChat",
        base_url: "https://huggingface.co",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("baidu/ERNIE-4.5-VL-424B-A47B-Base-PT"),
    },
    ProviderSpec {
        id: "perplexity-web",
        name: "Perplexity Web",
        base_url: "https://www.perplexity.ai",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("turbo"),
    },
    ProviderSpec {
        id: "venice-web",
        name: "Venice Web",
        base_url: "https://venice.ai",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("venice-uncensored-1-2"),
    },
    ProviderSpec {
        id: "notion-web",
        name: "Notion AI Web",
        base_url: "https://app.notion.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("oatmeal-cookie"),
    },
    ProviderSpec {
        id: "gemini-web",
        name: "Gemini Web",
        base_url: "https://gemini.google.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("gemini-web-flash"),
    },
    ProviderSpec {
        id: "blackbox-web",
        name: "Blackbox Web",
        base_url: "https://www.blackbox.ai",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("blackboxai/blackbox-pro"),
    },
    ProviderSpec {
        id: "t3-web",
        name: "t3.chat",
        base_url: "https://t3.chat",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: Some("claude-fable-5"),
    },
    // OAuth-connected providers: the sign-in account is the credential and
    // the chat route is the provider's own client endpoint (generic driver
    // with OAuth headers, Cloud Code Assist wrapper, or the bespoke
    // executors in oauth_chat.rs). Protocol is the internal route shape.
    ProviderSpec {
        id: "gemini-cli",
        name: "Gemini CLI (OAuth)",
        base_url: "https://cloudcode-pa.googleapis.com",
        default_protocol: ProviderProtocol::GeminiGenerateContent,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        // Gemini CLI has no fetchAvailableModels route; the labelled
        // fallback list (gemini-2.5-flash/pro/...) is its catalog.
        models_path: None,
        tools_supported_by_api: Some(true),
        default_model: Some("gemini-2.5-flash"),
    },
    ProviderSpec {
        id: "antigravity",
        name: "Antigravity",
        base_url: "https://daily-cloudcode-pa.googleapis.com",
        default_protocol: ProviderProtocol::GeminiGenerateContent,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("v1internal:fetchAvailableModels"),
        tools_supported_by_api: Some(true),
        default_model: Some("gemini-3.7-flash"),
    },
    ProviderSpec {
        id: "agy",
        name: "Antigravity CLI",
        base_url: "https://daily-cloudcode-pa.googleapis.com",
        default_protocol: ProviderProtocol::GeminiGenerateContent,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("v1internal:fetchAvailableModels"),
        tools_supported_by_api: Some(true),
        default_model: Some("gemini-3.7-flash"),
    },
    ProviderSpec {
        id: "amazon-q",
        name: "Amazon Q",
        base_url: "https://q.us-east-1.amazonaws.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("ListAvailableModels?origin=AI_EDITOR"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-4.5"),
    },
    ProviderSpec {
        id: "kiro",
        name: "Kiro AI",
        base_url: "https://q.us-east-1.amazonaws.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("ListAvailableModels?origin=AI_EDITOR"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-4.5"),
    },
    ProviderSpec {
        id: "claude-code",
        name: "Claude Code",
        base_url: "https://api.anthropic.com",
        default_protocol: ProviderProtocol::AnthropicMessages,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("v1/models"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-5-5"),
    },
    ProviderSpec {
        id: "cline",
        name: "Cline",
        base_url: "https://api.cline.bot/api/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("ai/cline/models"),
        tools_supported_by_api: Some(true),
        default_model: Some("anthropic/claude-sonnet-4-6"),
    },
    ProviderSpec {
        id: "clinepass",
        name: "ClinePass",
        base_url: "https://api.cline.bot/api/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("ai/cline/models"),
        tools_supported_by_api: Some(true),
        default_model: Some("cline-pass/glm-5.2"),
    },
    ProviderSpec {
        id: "codebuddy-cn",
        name: "CodeBuddy CN",
        base_url: "https://copilot.tencent.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("v3/config"),
        tools_supported_by_api: Some(true),
        default_model: Some("glm-5.2"),
    },
    ProviderSpec {
        id: "codex",
        name: "OpenAI Codex",
        base_url: "https://chatgpt.com/backend-api/codex",
        default_protocol: ProviderProtocol::OpenAiResponses,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models?client_version=0.144.0"),
        tools_supported_by_api: Some(true),
        default_model: Some("gpt-5.5"),
    },
    ProviderSpec {
        id: "cursor",
        name: "Cursor",
        base_url: "https://api2.cursor.sh",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(true),
        default_model: Some("default"),
    },
    ProviderSpec {
        id: "devin-cli",
        name: "Devin CLI",
        base_url: "https://server.codeium.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: None,
    },
    ProviderSpec {
        id: "devin-desktop",
        name: "Devin Desktop",
        base_url: "https://server.codeium.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(true),
        default_model: Some("swe-1-6-fast"),
    },
    ProviderSpec {
        id: "github-copilot",
        name: "GitHub Copilot",
        base_url: "https://api.githubcopilot.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-4-6"),
    },
    ProviderSpec {
        id: "ghe-copilot",
        name: "GitHub Enterprise Copilot",
        base_url: "https://api.githubcopilot.com",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("claude-sonnet-4-6"),
    },
    ProviderSpec {
        // Subscription route: the Grok CLI chat proxy, Responses only.
        // The developer API (api.x.ai) is the separate xai-oauth entry.
        id: "grok-build",
        name: "Grok Build",
        base_url: "https://cli-chat-proxy.grok.com/v1",
        default_protocol: ProviderProtocol::OpenAiResponses,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("grok-4.7"),
    },
    ProviderSpec {
        id: "kimi-coding",
        name: "Kimi Code",
        base_url: "https://api.kimi.com/coding/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("kimi-for-coding"),
    },
    ProviderSpec {
        id: "muse-code",
        name: "Muse Code",
        base_url: "https://api.meta.ai/v1",
        default_protocol: ProviderProtocol::OpenAiResponses,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("muse-spark-1.3"),
    },
    ProviderSpec {
        id: "openference",
        name: "Openference",
        base_url: "https://api.openference.com/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("glm-5.2"),
    },
    ProviderSpec {
        id: "qoder",
        name: "Qoder",
        base_url: "https://api3.qoder.sh",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(false),
        default_model: None,
    },
    ProviderSpec {
        id: "xai-oauth",
        name: "xAI (Grok)",
        base_url: "https://api.x.ai/v1",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: Some("models"),
        tools_supported_by_api: Some(true),
        default_model: Some("grok-4.3"),
    },
    ProviderSpec {
        id: "zed-hosted",
        name: "Zed Hosted Models",
        base_url: "https://cloud.zed.dev",
        default_protocol: ProviderProtocol::OpenAiChatCompletions,
        auth_scheme: AuthScheme::Bearer,
        chat_requires_auth: true,
        models_require_auth: true,
        models_path: None,
        tools_supported_by_api: Some(true),
        // No fabricated default: the account's live /models catalog is
        // authoritative (plan/organization decide what is served).
        default_model: None,
    },
];

pub fn provider_ids() -> &'static [&'static str] {
    &[
        "anthropic",
        "openai",
        "gemini",
        "openrouter",
        "ovhcloud",
        "aihorde",
        "llm7",
        "opencode_zen",
        "kilo",
        "pollinations",
        "custom",
        "webllm",
        "deepseek-web",
        "claude-web",
        "kimi-web",
        "huggingchat",
        "perplexity-web",
        "venice-web",
        "notion-web",
        "gemini-web",
        "blackbox-web",
        "t3-web",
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
    ]
}

pub fn protocol_supported_for_provider(provider: &str, protocol: ProviderProtocol) -> bool {
    match provider {
        "anthropic" => protocol == ProviderProtocol::AnthropicMessages,
        "openai" => matches!(
            protocol,
            ProviderProtocol::OpenAiChatCompletions | ProviderProtocol::OpenAiResponses
        ),
        "gemini" => protocol == ProviderProtocol::GeminiGenerateContent,
        "openrouter" | "aihorde" | "llm7" | "kilo" | "pollinations" | "custom" | "deepseek-web"
        | "claude-web" | "kimi-web" | "huggingchat" | "perplexity-web" | "venice-web"
        | "notion-web" | "gemini-web" | "blackbox-web" | "t3-web" => {
            protocol == ProviderProtocol::OpenAiChatCompletions
        }
        "ovhcloud" => matches!(
            protocol,
            ProviderProtocol::OpenAiChatCompletions | ProviderProtocol::OpenAiResponses
        ),
        "opencode_zen" => matches!(
            protocol,
            ProviderProtocol::AnthropicMessages
                | ProviderProtocol::OpenAiChatCompletions
                | ProviderProtocol::OpenAiResponses
                | ProviderProtocol::GeminiGenerateContent
        ),
        "webllm" => protocol == ProviderProtocol::WebLlmChatCompletions,
        "gemini-cli" | "antigravity" | "agy" => {
            protocol == ProviderProtocol::GeminiGenerateContent
        }
        "claude-code" => protocol == ProviderProtocol::AnthropicMessages,
        "codex" => protocol == ProviderProtocol::OpenAiResponses,
        "grok-build" => protocol == ProviderProtocol::OpenAiResponses,
        "github-copilot" | "ghe-copilot" | "xai-oauth" => matches!(
            protocol,
            ProviderProtocol::OpenAiChatCompletions | ProviderProtocol::OpenAiResponses
        ),
        "muse-code" | "openference" => matches!(
            protocol,
            ProviderProtocol::OpenAiResponses
                | ProviderProtocol::OpenAiChatCompletions
                | ProviderProtocol::AnthropicMessages
        ),
        "amazon-q" | "kiro" | "cline" | "clinepass" | "codebuddy-cn" | "cursor"
        | "devin-desktop" | "kimi-coding" | "zed-hosted" => {
            protocol == ProviderProtocol::OpenAiChatCompletions
        }
        _ => false,
    }
}

pub fn provider_spec(provider: &str) -> Option<&'static ProviderSpec> {
    PROVIDERS.iter().find(|profile| profile.id == provider)
}

pub fn default_model(provider: &str) -> Option<&'static str> {
    provider_spec(provider).and_then(|profile| profile.default_model)
}

pub fn resolved_base_url(
    provider: &str,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
) -> Option<String> {
    let spec = provider_spec(provider)?;
    if let Some(url) = runtime.provider_base_urls.get(provider) {
        if let Some(url) = crate::runtime_config::normalize_provider_base_url(url) {
            return Some(url);
        }
    }
    if let Some(url) = crate::workspace::provider_base_url(workspace_path, provider) {
        return Some(url);
    }
    if spec.base_url.is_empty() {
        None
    } else {
        Some(spec.base_url.to_string())
    }
}

pub fn protocol_for_model(
    provider: &str,
    model: &str,
    runtime: &AgentRuntimeConfig,
) -> Option<ProviderProtocol> {
    // OVH's Responses implementation documents message `content` as a plain
    // string. Our generic Responses driver correctly uses the richer OpenAI
    // item-array shape (`input_text`, `function_call_output`, ...), but that
    // shape is rejected by OVH as `ResponseInput` (HTTP 422). More importantly,
    // OVH documents function tools on Chat Completions with assistant
    // `tool_calls` and follow-up `role: "tool"` messages — exactly the wire
    // lifecycle our OpenAiDriver implements. This compatibility rule takes
    // precedence over old persisted model-protocol mappings so upgrading the
    // app repairs existing gpt-oss sessions instead of replaying the broken
    // Responses route.
    if provider == "ovhcloud" && is_ovh_gpt_oss_model(model) {
        return Some(ProviderProtocol::OpenAiChatCompletions);
    }
    // Grok Build's CLI chat proxy serves Responses only; a stale persisted
    // chat-completions mapping must not replay the broken route.
    if provider == "grok-build" {
        return Some(ProviderProtocol::OpenAiResponses);
    }
    if let Some(protocol) = runtime
        .provider_model_protocols
        .get(provider)
        .and_then(|models| models.get(model))
    {
        return Some(*protocol);
    }
    if crate::oauth_chat::is_oauth_provider(provider) {
        let id = model
            .rsplit('/')
            .next()
            .unwrap_or(model)
            .to_ascii_lowercase();
        return Some(match provider {
            "gemini-cli" | "antigravity" | "agy" => ProviderProtocol::GeminiGenerateContent,
            "claude-code" => ProviderProtocol::AnthropicMessages,
            "codex" | "muse-code" => ProviderProtocol::OpenAiResponses,
            // Copilot serves GPT/Grok families on Responses and the rest on
            // Chat Completions; the live catalog's supported_endpoints
            // overrides this in parse_model_catalog when present.
            "github-copilot" | "ghe-copilot"
                if id.starts_with("gpt-5")
                    || id.starts_with("gpt-6")
                    || id.starts_with("grok-")
                    || id.starts_with("o1")
                    || id.starts_with("o3")
                    || id.starts_with("o4") =>
            {
                ProviderProtocol::OpenAiResponses
            }
            _ => ProviderProtocol::OpenAiChatCompletions,
        });
    }
    match provider {
        "opencode_zen" => zen_protocol_for_model(model),
        "openai" if is_openai_responses_model(model) => Some(ProviderProtocol::OpenAiResponses),
        "webllm" => Some(ProviderProtocol::WebLlmChatCompletions),
        _ => provider_spec(provider).map(|profile| profile.default_protocol),
    }
}

pub fn zen_protocol_for_model(model: &str) -> Option<ProviderProtocol> {
    let id = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    if id.starts_with("claude-")
        || matches!(
            id.as_str(),
            "qwen3.8-flash" | "qwen3.7-max" | "qwen3.7-plus" | "qwen3.6-plus" | "qwen3.5-plus"
        )
    {
        return Some(ProviderProtocol::AnthropicMessages);
    }
    if id.starts_with("gemini-") {
        return Some(ProviderProtocol::GeminiGenerateContent);
    }
    if id.starts_with("gpt-") || id.starts_with("grok-") || id.starts_with("muse-spark-") {
        return Some(ProviderProtocol::OpenAiResponses);
    }
    if matches!(
        id.as_str(),
        "qwen3.8-max"
            | "big-pickle"
            | "exo-free"
            | "mimo-v2.6-flash-free"
            | "space-bunny-free"
            | "longcat-2.5-preview-free"
            | "ling-3.0-flash-fin-free"
            | "ling-3.1-flash-free"
            | "nemotron-3-ultra-free"
            | "nemotron-3.5-lightning-free"
            | "fledge-alpha-free"
    ) || id.starts_with("deepseek-")
        || id.starts_with("minimax-")
        || id.starts_with("mistral-")
        || id.starts_with("glm-")
        || id.starts_with("kimi-")
    {
        return Some(ProviderProtocol::OpenAiChatCompletions);
    }
    // Jev is documented as a separate System One decision protocol, not chat
    // completions. Deliberately return None until a dedicated adapter exists.
    None
}

fn is_openai_responses_model(model: &str) -> bool {
    let id = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    id.starts_with("gpt-5")
        || id.starts_with("gpt-6")
        || id.starts_with("o1")
        || id.starts_with("o3")
        || id.starts_with("o4")
}

fn is_ovh_gpt_oss_model(model: &str) -> bool {
    let id = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    id.starts_with("gpt-oss-")
}

pub fn tool_capability(
    provider: &str,
    model: &str,
    runtime: &AgentRuntimeConfig,
) -> (Option<bool>, &'static str) {
    // Both first-choice virtual free routers explicitly select only models that
    // support the request's features, including tool calling. Treat this as
    // vendor documentation rather than an unverified provider-wide default.
    if matches!(
        (provider, model),
        ("kilo", "kilo-auto/free") | ("openrouter", "openrouter/free")
    ) {
        return (Some(true), "vendor_documentation");
    }
    if let Some(value) = runtime
        .provider_tool_capabilities
        .get(provider)
        .and_then(|models| models.get(model))
    {
        return (Some(*value), "user_or_catalog_config");
    }
    let spec = match provider_spec(provider) {
        Some(spec) => spec,
        None => return (None, "unknown_provider"),
    };
    if spec.tools_supported_by_api == Some(false) {
        return (Some(false), "provider_api_schema");
    }
    if provider == "custom" {
        // The endpoint is the user's own OpenAI-compatible server, chosen and
        // configured by them; its /models catalog usually reports no tool
        // metadata, so "unknown" would make every custom route unusable for
        // tool turns. Assume the OpenAI tools field works — an explicit
        // per-model `providerToolCapabilities.custom` entry above still wins,
        // so a model known not to support tools can be marked false.
        return (Some(true), "user_configured_endpoint");
    }
    let id = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    if crate::oauth_chat::is_oauth_provider(provider) {
        // The OAuth executors carry tools for the provider's documented
        // client models. An unknown catalog id is not evidence: unknown
        // stays unknown instead of an invented tool=true.
        if crate::oauth_chat::fallback_model(provider, model).is_some() {
            return (Some(true), "oauth_executor");
        }
        return (None, "not_reported");
    }
    let documented = match provider {
        "anthropic" => id.starts_with("claude-"),
        "openai" => is_openai_tool_model(&id),
        "gemini" => is_gemini_tool_model(&id),
        "ovhcloud" => is_ovh_tool_model(&id),
        // Zen's listed Claude, Gemini, and OpenAI families use their vendor's
        // native tool-call protocol. Keep the rest unknown until the gateway
        // exposes per-model tool metadata or the user confirms it.
        "opencode_zen" if id.starts_with("claude-") => true,
        "opencode_zen" if id.starts_with("gemini-") => is_gemini_tool_model(&id),
        "opencode_zen" if is_openai_tool_model(&id) => true,
        _ => false,
    };
    if documented {
        (Some(true), "vendor_documentation")
    } else {
        (None, "not_reported")
    }
}

fn is_openai_tool_model(id: &str) -> bool {
    ["gpt-4o", "gpt-4.1", "gpt-5", "gpt-6", "o1", "o3", "o4"]
        .iter()
        .any(|prefix| id == *prefix || id.starts_with(&format!("{}-", prefix)))
}

fn is_gemini_tool_model(id: &str) -> bool {
    // The official model guide documents function calling for Gemini content
    // generation models. Exclude media, embedding, and live-only variants; a
    // `generateContent` listing alone is not enough for an arbitrary family.
    let supported_family = ["gemini-2.5-", "gemini-3."]
        .iter()
        .any(|prefix| id.starts_with(prefix));
    supported_family
        && !["-image", "-tts", "-live", "-embedding", "-audio"]
            .iter()
            .any(|suffix| id.contains(suffix))
}

fn is_ovh_tool_model(id: &str) -> bool {
    matches!(
        id,
        "mistral-nemo-instruct-2407"
            | "meta-llama-3_3-70b-instruct"
            | "gpt-oss-20b"
            | "gpt-oss-120b"
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModelInfo {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub is_default: bool,
    /// `None` means the live catalog/vendor documentation does not say.
    pub tool_calling: Option<bool>,
    pub tool_calling_source: String,
    /// Catalog tier-specific key requirement; provider defaults are conservative.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_required: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_requirement_source: Option<String>,
    /// Model/provider streaming capability; false routes through a buffered completion.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streaming_supported: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub streaming_capability_source: Option<String>,
    /// Explicit zero-cost eligibility from the live provider catalog. `None`
    /// is deliberately unknown, not a free-price guess.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_free: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub free_price_source: Option<String>,
    /// Kilo catalog flag; true means prompts may be logged or used for training.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub may_train_on_your_prompts: Option<bool>,
    /// Zen is model-specific; unknown Zen models intentionally have no route.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol: Option<ProviderProtocol>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_source: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_length: Option<u64>,
    /// Provider/catalog-reported maximum completion tokens, when present.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<String>,
    /// USD price per 1M input tokens: server/catalog-reported when present,
    /// otherwise a labelled public list price (see `price_source`).
    /// `None` with a subscription/web-cookie/local source means included
    /// in plan / no per-token price, not unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_price_per_million_usd: Option<f64>,
    /// Server-reported USD price per 1M output tokens.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_price_per_million_usd: Option<f64>,
    /// Where the price came from: `server` (the provider's own /models
    /// response), `list:<vendor> <date>` (public list price checked on
    /// that date), `subscription` / `web_cookie` / `local` (included in
    /// plan, no per-token price). Absent only when truly unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub price_source: Option<String>,
    /// Image input support when the catalog states it; `None` = unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vision: Option<bool>,
    /// Reasoning/thinking support when the catalog states it; `None` = unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    /// Provenance of this row: `server` (live /models), `catalog` (separate
    /// public catalog) or `fallback` (predefined list, not server-verified).
    #[serde(default = "default_metadata_source")]
    pub metadata_source: String,
}

fn default_metadata_source() -> String {
    "server".to_string()
}

/// Resolve chat authentication at model granularity where a provider's catalog
/// exposes tiers (Kilo `isFree`, LLM7 `tier`). Unknown models retain the
/// provider's conservative default rather than accidentally attempting a paid
/// endpoint without credentials.
pub fn model_auth_required(provider: &str, model: &str, runtime: &AgentRuntimeConfig) -> bool {
    // Kilo documents all `:free` variants and `kilo-auto/free` as anonymous
    // free routes. This must work before a user has refreshed the catalog and
    // persisted any catalog metadata.
    if provider == "kilo" && is_verified_free_route(provider, model) {
        return false;
    }
    runtime
        .provider_model_auth_requirements
        .get(provider)
        .and_then(|models| models.get(model))
        .copied()
        .or_else(|| provider_spec(provider).map(|spec| spec.chat_requires_auth))
        .unwrap_or(true)
}

/// Resolve model streaming support from saved per-model metadata, falling back
/// to the provider API contract (AI Horde's published shim has no SSE).
pub fn model_streaming_supported(
    provider: &str,
    model: &str,
    runtime: &AgentRuntimeConfig,
) -> bool {
    runtime
        .provider_model_streaming_capabilities
        .get(provider)
        .and_then(|models| models.get(model))
        .copied()
        .unwrap_or(provider != "aihorde")
}

fn catalog_auth_requirement(provider: &str, entry: &Value) -> Option<bool> {
    match provider {
        "kilo" => entry
            .get("isFree")
            .and_then(Value::as_bool)
            .map(|is_free| !is_free),
        "llm7" => match entry.get("tier").and_then(Value::as_str) {
            Some("turbo") => Some(false),
            Some("pro") => Some(true),
            _ => None,
        },
        _ => None,
    }
}

/// Whether a live catalog entry is explicitly priced at zero. Unknown pricing
/// stays `None`; a missing field is never converted into a free claim.
fn catalog_free_price(provider: &str, entry: &Value) -> Option<bool> {
    match provider {
        "kilo" => entry.get("isFree").and_then(Value::as_bool),
        "openrouter" => {
            let pricing = entry.get("pricing")?;
            let is_zero = |key: &str| -> Option<bool> {
                let value = pricing.get(key)?;
                value
                    .as_str()
                    .and_then(|raw| raw.trim().parse::<f64>().ok())
                    .or_else(|| value.as_f64())
                    .map(|number| number == 0.0)
            };
            // R-12: free means EVERY priced dimension is zero — a model
            // with zero prompt/completion but a per-request, image or
            // search charge is not free.
            let mut any_nonzero = false;
            let mut any_unknown = false;
            if let Some(obj) = pricing.as_object() {
                for (key, value) in obj {
                    if key == "prompt" || key == "completion" {
                        continue;
                    }
                    match value
                        .as_str()
                        .and_then(|raw| raw.trim().parse::<f64>().ok())
                        .or_else(|| value.as_f64())
                    {
                        Some(number) if number != 0.0 => any_nonzero = true,
                        Some(_) => {}
                        None => any_unknown = true,
                    }
                }
            }
            match (is_zero("prompt"), is_zero("completion")) {
                (Some(true), Some(true)) if any_nonzero => Some(false),
                (Some(true), Some(true)) if any_unknown => None,
                (Some(true), Some(true)) => Some(true),
                (Some(_), Some(_)) => Some(false),
                _ => None,
            }
        }
        _ => None,
    }
}

/// A model ID is eligible for the Free Router only when its provider documents
/// the ID as a no-cost virtual router or a `:free` catalog variant. This is a
/// deny-by-default execution boundary: unknown, ordinary, and paid defaults
/// cannot enter automatic routing.
pub fn is_verified_free_route(provider: &str, model: &str) -> bool {
    match provider {
        "kilo" => model == "kilo-auto/free" || model.ends_with(":free"),
        "openrouter" => model == "openrouter/free" || model.ends_with(":free"),
        _ => false,
    }
}

fn catalog_stream_requirement(provider: &str, entry: &Value) -> Option<bool> {
    match provider {
        "llm7" => entry.get("stream").and_then(Value::as_bool),
        // Gemini's model catalog advertises `generateContent`; streaming is the
        // same generation method with the documented `streamGenerateContent`
        // transport. Live-only models are filtered from this driver.
        "gemini" => entry
            .get("supportedGenerationMethods")
            .and_then(Value::as_array)
            .map(|methods| {
                methods
                    .iter()
                    .any(|method| method.as_str() == Some("streamGenerateContent"))
                    || methods
                        .iter()
                        .any(|method| method.as_str() == Some("generateContent"))
            }),
        "aihorde" => Some(false),
        "ovhcloud" => entry
            .pointer("/metadata/model_specs/capabilities/streaming")
            .and_then(Value::as_bool),
        _ => None,
    }
}

fn model_may_train_on_your_prompts(provider: &str, model: &str, entry: &Value) -> Option<bool> {
    if let Some(value) = entry.get("mayTrainOnYourPrompts").and_then(Value::as_bool) {
        return Some(value);
    }
    if provider != "opencode_zen" {
        return None;
    }
    // OpenCode Zen's privacy page identifies these limited-time/free tiers as
    // allowing prompt collection or use to improve/train models. The model API
    // itself returns IDs only, so preserve this vendor-documented warning here.
    let id = model
        .rsplit('/')
        .next()
        .unwrap_or(model)
        .to_ascii_lowercase();
    const ZEN_PROMPT_DATA_USE_EXCEPTIONS: &[&str] = &[
        "big-pickle",
        "exo-free",
        "fledge-alpha-free",
        "mimo-v2.5-free",
        "mimo-v2.6-flash-free",
        "ling-3.0-flash-fin-free",
        "ling-3.1-flash-free",
        "nemotron-3-ultra-free",
        "nemotron-3.5-lightning-free",
        "muse-spark-1.3-contributor-free",
    ];
    if ZEN_PROMPT_DATA_USE_EXCEPTIONS.contains(&id.as_str()) {
        return Some(true);
    }
    // These tiers are explicitly described as zero-retention/no-training in
    // the same vendor policy. Retention for other upstream providers may differ.
    const ZEN_NO_TRAINING_CONFIRMED: &[&str] = &[
        "space-bunny-free",
        "longcat-2.5-preview-free",
        "jev-1.13-free",
    ];
    ZEN_NO_TRAINING_CONFIRMED
        .contains(&id.as_str())
        .then_some(false)
}

fn model_entries(root: &Value) -> Vec<Value> {
    fn collect(value: &Value, out: &mut Vec<Value>, depth: usize) {
        if depth > 4 || out.len() > 2048 {
            return;
        }
        match value {
            Value::Array(items) => {
                for item in items {
                    if item.is_object() {
                        out.push(item.clone());
                    } else if let Some(id) = item.as_str() {
                        out.push(serde_json::json!({"id": id}));
                    }
                }
            }
            Value::Object(map) => {
                for key in [
                    "data",
                    "models",
                    "items",
                    "result",
                    "qcode",
                    "chat",
                    "app",
                    "availableModels",
                    "available_models",
                ] {
                    if let Some(child) = map.get(key) {
                        let before = out.len();
                        collect(child, out, depth + 1);
                        if out.len() > before {
                            return;
                        }
                    }
                }
                // Map-shaped catalogs (Cloud Code Assist fetchAvailableModels,
                // Cline): {models: {id: {...}}} — inject the key as the id.
                for key in ["models", "data"] {
                    if let Some(entries) = map.get(key).and_then(Value::as_object) {
                        for (id, entry) in entries {
                            let mut entry = if entry.is_object() {
                                entry.clone()
                            } else {
                                serde_json::json!({})
                            };
                            if entry.get("id").is_none() {
                                entry["id"] = Value::String(id.clone());
                            }
                            out.push(entry);
                        }
                        if !out.is_empty() {
                            return;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    collect(root, &mut out, 0);
    out
}

fn model_id(entry: &Value) -> Option<String> {
    let raw = [
        "id",
        "modelId",
        "model_id",
        "uid",
        "slug",
        "key",
        "model",
        "name",
    ]
    .iter()
    .find_map(|key| entry.get(key).and_then(Value::as_str))?
    .trim();
    if raw.is_empty() {
        return None;
    }
    Some(raw.strip_prefix("models/").unwrap_or(raw).to_string())
}

fn explicit_tools(entry: &Value) -> Option<bool> {
    if let Some(value) = entry
        .pointer("/metadata/model_specs/capabilities/function_calling")
        .and_then(Value::as_bool)
    {
        return Some(value);
    }
    for field in ["tools_calling", "tools", "function_calling"] {
        if let Some(value) = entry.get(field).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    for field in ["capabilities", "supported_features"] {
        let Some(capabilities) = entry.get(field) else {
            continue;
        };
        if let Some(value) = capabilities.get("tools").and_then(Value::as_bool) {
            return Some(value);
        }
        if let Some(value) = capabilities.get("tool_calling").and_then(Value::as_bool) {
            return Some(value);
        }
        if let Some(items) = capabilities.as_array() {
            if items.iter().any(|v| {
                matches!(
                    v.as_str(),
                    Some("tool_calling" | "function_calling" | "tools")
                )
            }) {
                return Some(true);
            }
        }
    }
    for pointer in [
        "/capabilities/supports/tool_calls",
        "/capabilities/supports/tools",
        "/supports/tool_calls",
        "/supportsTools",
        "/toolCalling",
        "/tool_calling",
    ] {
        if let Some(value) = entry.pointer(pointer).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    if let Some(parameters) = entry.get("supported_parameters").and_then(Value::as_array) {
        return Some(parameters.iter().any(|v| v.as_str() == Some("tools")));
    }
    None
}

fn is_text_model(provider: &str, entry: &Value) -> bool {
    if provider == "ovhcloud" {
        // The runtime `/v1/models` response contains canonical API IDs but no
        // category metadata. It is cross-checked against the public OVH Catalog
        // API in `enrich_ovh_model_capabilities` before being returned. When
        // parsing the Catalog API itself, apply its availability/capabilities.
        if entry.get("available").is_none()
            && entry
                .pointer("/metadata/model_specs/capabilities")
                .is_none()
        {
            return true;
        }
        if entry.get("available").and_then(Value::as_bool) != Some(true) {
            return false;
        }
        let category = entry
            .get("category")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let category_v2 = entry
            .get("category_v2")
            .and_then(Value::as_str)
            .unwrap_or("");
        let capabilities = entry.pointer("/metadata/model_specs/capabilities");
        let input_text = capabilities
            .and_then(|value| value.get("input_modality"))
            .and_then(Value::as_array)
            .map(|items| items.iter().any(|item| item.as_str() == Some("text")))
            .unwrap_or(false);
        let output_text = capabilities
            .and_then(|value| value.get("output_modality"))
            .and_then(Value::as_array)
            .map(|items| items.iter().any(|item| item.as_str() == Some("text")))
            .unwrap_or(false);
        return output_text
            && input_text
            && (category.contains("llm") || category_v2 == "Text Generation");
    }
    if provider == "openai" {
        let id = model_id(entry).unwrap_or_default().to_ascii_lowercase();
        // OpenAI's /models resource also contains embeddings, moderation,
        // audio, images, and realtime models. This agent currently issues
        // text-only chat/Responses requests, so never present those as routes.
        let non_chat_prefixes = [
            "text-embedding-",
            "whisper-",
            "tts-",
            "dall-e",
            "gpt-image",
            "omni-moderation",
            "text-moderation",
            "audio-",
            "transcribe-",
        ];
        if non_chat_prefixes
            .iter()
            .any(|prefix| id.starts_with(prefix))
            || id.contains("moderation")
            || id.contains("realtime")
            || id.contains("transcribe")
            || id.starts_with("gpt-4o-audio")
            || id.starts_with("gpt-audio")
        {
            return false;
        }
    }
    if provider == "gemini" {
        return entry
            .get("supportedGenerationMethods")
            .and_then(Value::as_array)
            .map(|items| items.iter().any(|v| v.as_str() == Some("generateContent")))
            .unwrap_or(false);
    }
    if provider == "llm7" {
        // This adapter sends OpenAI Chat Completions. The live LLM7 catalog can
        // list Anthropic-only schema routes as well, so do not expose those to
        // an OpenAI-wire driver.
        if let Some(endpoints) = entry.get("schema_endpoints").and_then(Value::as_array) {
            if !endpoints
                .iter()
                .any(|value| value.as_str() == Some("openai"))
            {
                return false;
            }
        }
    }
    if let Some(kind) = entry
        .pointer("/capabilities/type")
        .or_else(|| entry.get("type"))
        .and_then(Value::as_str)
    {
        if matches!(provider, "github-copilot" | "ghe-copilot")
            && kind != "chat"
            && kind != "responses"
        {
            return false;
        }
    }
    if let Some(category) = entry.get("category").and_then(Value::as_str) {
        if category != "text" && category != "chat" {
            return false;
        }
    }
    if let Some(model_type) = entry.get("model_type").and_then(Value::as_str) {
        if model_type != "chat" {
            return false;
        }
    }
    let input_modalities = entry
        .pointer("/architecture/input_modalities")
        .and_then(Value::as_array)
        .or_else(|| entry.pointer("/modalities/input").and_then(Value::as_array));
    if let Some(modalities) = input_modalities {
        if !modalities
            .iter()
            .any(|value| value.as_str() == Some("text"))
        {
            return false;
        }
    }
    let output_modalities = entry
        .pointer("/architecture/output_modalities")
        .and_then(Value::as_array)
        .or_else(|| {
            entry
                .pointer("/modalities/output")
                .and_then(Value::as_array)
        });
    if let Some(modalities) = output_modalities {
        if !modalities
            .iter()
            .any(|value| value.as_str() == Some("text"))
        {
            return false;
        }
    }
    if let Some(modality) = entry
        .pointer("/architecture/modality")
        .and_then(Value::as_str)
    {
        if let Some((inputs, outputs)) = modality.split_once("->") {
            if !inputs.to_ascii_lowercase().contains("text")
                || !outputs.to_ascii_lowercase().contains("text")
            {
                return false;
            }
        }
    }
    true
}

fn protocol_source(
    provider: &str,
    model: &str,
    protocol: Option<ProviderProtocol>,
    runtime: &AgentRuntimeConfig,
) -> Option<String> {
    protocol?;
    // Keep the diagnostics truthful when a legacy runtime mapping says
    // "responses": gpt-oss is intentionally pinned to the documented OVH Chat
    // Completions tool loop above.
    if provider == "ovhcloud" && is_ovh_gpt_oss_model(model) {
        return Some("vendor_documentation".into());
    }
    if runtime
        .provider_model_protocols
        .get(provider)
        .and_then(|m| m.get(model))
        .is_some()
    {
        return Some("runtime_config".into());
    }
    if provider == "opencode_zen" || (provider == "openai" && is_openai_responses_model(model)) {
        return Some("vendor_documentation".into());
    }
    Some("provider_default".into())
}

fn model_context_length(entry: &Value) -> Option<u64> {
    // R-12: the routed provider may cap below the model's headline
    // context; budgeting against the larger number overflows. Take the
    // smallest positive limit the catalog states.
    [
        entry.get("context_length").and_then(Value::as_u64),
        entry.pointer("/context_window/tokens").and_then(Value::as_u64),
        entry.get("context_window").and_then(Value::as_u64),
        entry
            .pointer("/top_provider/context_length")
            .and_then(Value::as_u64),
        entry.get("inputTokenLimit").and_then(Value::as_u64),
        // Anthropic /models: max_input_tokens; vLLM-style gateways:
        // max_model_len; assorted OpenAI-compatible servers: the rest.
        entry.get("max_input_tokens").and_then(Value::as_u64),
        entry.get("max_model_len").and_then(Value::as_u64),
        entry.get("max_context_length").and_then(Value::as_u64),
        entry.get("input_token_limit").and_then(Value::as_u64),
        entry.get("maxInputTokens").and_then(Value::as_u64),
        entry
            .pointer("/tokenLimits/maxInputTokens")
            .and_then(Value::as_u64),
        entry
            .pointer("/capabilities/limits/max_prompt_tokens")
            .and_then(Value::as_u64),
        entry
            .pointer("/limits/max_prompt_tokens")
            .and_then(Value::as_u64),
        entry.get("max_context_tokens").and_then(Value::as_u64),
        entry.get("contextWindow").and_then(Value::as_u64),
        entry.get("context_length_tokens").and_then(Value::as_u64),
    ]
    .into_iter()
    .flatten()
    .filter(|value| *value > 0)
    .min()
}

fn model_max_output_tokens(entry: &Value) -> Option<u64> {
    entry
        .pointer("/top_provider/max_completion_tokens")
        .and_then(Value::as_u64)
        .or_else(|| entry.get("max_completion_tokens").and_then(Value::as_u64))
        .or_else(|| entry.get("max_output_tokens").and_then(Value::as_u64))
        .or_else(|| entry.get("outputTokenLimit").and_then(Value::as_u64))
        .or_else(|| entry.get("max_tokens").and_then(Value::as_u64))
        .or_else(|| {
            entry
                .pointer("/capabilities/limits/max_output_tokens")
                .and_then(Value::as_u64)
        })
        .or_else(|| {
            entry
                .pointer("/tokenLimits/maxOutputTokens")
                .and_then(Value::as_u64)
        })
        .or_else(|| entry.get("maxOutputTokens").and_then(Value::as_u64))
}

fn price_number(value: Option<&Value>) -> Option<f64> {
    let raw = value.and_then(|v| {
        v.as_f64()
            .or_else(|| v.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
    })?;
    if !raw.is_finite() || raw < 0.0 {
        return None;
    }
    // Gateways disagree on units: OpenRouter/Kilo report USD per token
    // (~1e-6..1e-4), catalog APIs report USD per 1M tokens (>= ~0.01 for any
    // real model). Normalize both to per-1M; a value in between is taken as
    // already per-1M rather than multiplied into absurdity.
    Some(if raw > 0.0 && raw < 0.01 {
        raw * 1_000_000.0
    } else {
        raw
    })
}

/// (input, output) USD per 1M tokens from a catalog entry, when the server
/// reports pricing. Shapes covered: OpenRouter/Kilo `pricing.prompt` /
/// `pricing.completion` (per-token strings), `pricing.input`/`pricing.output`,
/// and flat `input_price`/`output_price`-style fields. Absent stays absent.
fn catalog_pricing(entry: &Value) -> (Option<f64>, Option<f64>) {
    let pricing = entry.get("pricing");
    let cost = entry.get("cost");
    let pick = |keys: &[&str]| -> Option<f64> {
        for key in keys {
            if let Some(v) = price_number(pricing.and_then(|p| p.get(*key)))
                .or_else(|| price_number(cost.and_then(|c| c.get(*key))))
                .or_else(|| price_number(entry.get(*key)))
            {
                return Some(v);
            }
        }
        None
    };
    let input = pick(&[
        "prompt", "input", "input_tokens", "prompt_tokens",
        "input_price_per_million", "input_cost_per_million",
        "input_price_per_1m", "input_cost", "input_price", "inputPrice",
        "prompt_price", "prompt_cost",
    ]);
    let output = pick(&[
        "completion", "output", "output_tokens", "completion_tokens",
        "output_price_per_million", "output_cost_per_million",
        "output_price_per_1m", "output_cost", "output_price", "outputPrice",
        "completion_price", "completion_cost",
    ]);
    (input, output)
}

/// Date the public list prices below were checked against vendor pricing
/// pages (via dated summaries of those pages). List prices are a labelled
/// estimate for cost display; a server/catalog price always wins.
pub const LIST_PRICE_CHECKED: &str = "2026-12-27";

fn normalize_model_id(model: &str) -> String {
    let mut id = model.trim().to_ascii_lowercase();
    if let Some((_, tail)) = id.rsplit_once('/') {
        id = tail.to_string();
    }
    for suffix in [":free", ":batch", ":nitro", ":floor"] {
        if let Some(stripped) = id.strip_suffix(suffix) {
            id = stripped.to_string();
        }
    }
    id = id.replace(['.', '_'], "-");
    for suffix in ["-preview", "-latest"] {
        if let Some(stripped) = id.strip_suffix(suffix) {
            id = stripped.to_string();
        }
    }
    // Dated snapshots: claude-sonnet-4-5-20250929 / gpt-5-5-2026-04-23.
    let parts: Vec<&str> = id.split('-').collect();
    if parts.len() > 2 {
        let tail = parts[parts.len() - 1];
        if tail.len() == 8 && tail.chars().all(|c| c.is_ascii_digit()) {
            id = parts[..parts.len() - 1].join("-");
        } else if parts.len() > 4 {
            let (y, m, d) = (
                parts[parts.len() - 3],
                parts[parts.len() - 2],
                parts[parts.len() - 1],
            );
            if y.len() == 4 && m.len() == 2 && d.len() == 2
                && [y, m, d].iter().all(|s| s.chars().all(|c| c.is_ascii_digit()))
            {
                id = parts[..parts.len() - 3].join("-");
            }
        }
    }
    id
}

/// Public list price (USD per 1M input/output, standard tier, short
/// context, peak where a vendor splits peak/off-peak) for major models.
/// `None` = no verified list price recorded; stays unknown.
pub fn list_price(model: &str) -> Option<(f64, f64, &'static str)> {
    let id = normalize_model_id(model);
    let hit = match id.as_str() {
        // OpenAI
        "gpt-5-5" => (5.0, 30.0, "OpenAI"),
        "gpt-5-5-pro" => (30.0, 180.0, "OpenAI"),
        "gpt-4o" => (2.5, 10.0, "OpenAI"),
        "gpt-oss-120b" => (0.15, 0.60, "OpenAI"),
        "gpt-oss-20b" => (0.07, 0.35, "OpenAI"),
        // Anthropic
        "claude-opus-5-5" => (4.0, 20.0, "Anthropic"),
        "claude-sonnet-5-5" | "claude-sonnet-5" => (2.0, 10.0, "Anthropic"),
        "claude-haiku-5-5" => (0.10, 0.50, "Anthropic"),
        "claude-opus-5" | "claude-opus-4-6" | "claude-opus-4-5" => (5.0, 25.0, "Anthropic"),
        "claude-sonnet-4-6" | "claude-sonnet-4-5" => (3.0, 15.0, "Anthropic"),
        "claude-haiku-4-5" => (1.0, 5.0, "Anthropic"),
        // Google Gemini (3.6/3.7/3.8 Flash intro rate through 2026)
        "gemini-3-8-flash" | "gemini-3-7-flash" | "gemini-3-6-flash" => (0.75, 3.75, "Google"),
        "gemini-3-1-pro" => (2.0, 12.0, "Google"),
        "gemini-3-flash" => (0.50, 3.0, "Google"),
        "gemini-3-5-flash-lite" => (0.30, 2.50, "Google"),
        "gemini-3-1-flash-lite" => (0.25, 1.50, "Google"),
        "gemini-2-5-flash" => (0.30, 2.50, "Google"),
        "gemini-2-5-pro" => (1.25, 10.0, "Google"),
        "gemini-2-5-flash-lite" => (0.10, 0.40, "Google"),
        // xAI (short context)
        "grok-4-3" => (1.25, 2.50, "xAI"),
        // DeepSeek (peak)
        "deepseek-v4-pro" => (1.32, 3.96, "DeepSeek"),
        "deepseek-flash" | "deepseek-v4-flash" | "deepseek-v4-1-flash" => (0.30, 1.20, "DeepSeek"),
        // Z.ai GLM
        "glm-5-4" | "glm-5-3" | "glm-5-2" | "glm-5-1" => (1.40, 4.40, "Z.ai"),
        "glm-5-3-flash" => (0.15, 0.50, "Z.ai"),
        // Moonshot Kimi
        "kimi-k3" => (3.0, 15.0, "Moonshot"),
        "kimi-k3-1-pro" => (2.0, 10.0, "Moonshot"),
        "kimi-k2-7-code" => (0.95, 4.0, "Moonshot"),
        // Alibaba Qwen
        "qwen4-max" => (1.50, 4.50, "Alibaba"),
        "qwen3-8-max" => (2.0, 6.0, "Alibaba"),
        "qwen3-7-plus" => (0.276, 1.101, "Alibaba"),
        // MiniMax
        "minimax-m3" => (0.30, 1.20, "MiniMax"),
        _ => {
            if id.starts_with("grok-4-20") {
                (1.25, 2.50, "xAI")
            } else {
                return None;
            }
        }
    };
    Some(hit)
}

/// Providers billed through a plan/session rather than per token.
pub fn included_plan_source(provider: &str) -> Option<&'static str> {
    if crate::oauth_chat::is_oauth_provider(provider) {
        Some("subscription")
    } else if provider == "deepseek-web" || crate::web_cookie_exec::is_executor_ready(provider) {
        Some("web_cookie")
    } else if provider == "webllm" {
        Some("local")
    } else {
        None
    }
}

pub fn is_included_plan_source(source: Option<&str>) -> bool {
    matches!(source, Some("subscription" | "web_cookie" | "local"))
}

/// Fill a model row's pricing: server/catalog price first, then verified
/// free, then included-in-plan for subscription/OAuth/web-cookie/local,
/// then labelled public list price. Unknown only when none apply.
pub fn apply_pricing(provider: &str, info: &mut ProviderModelInfo) {
    if info.is_free == Some(true) || is_verified_free_route(provider, &info.id) {
        info.input_price_per_million_usd.get_or_insert(0.0);
        info.output_price_per_million_usd.get_or_insert(0.0);
        if info.price_source.is_none() {
            info.price_source = Some("server".into());
        }
        return;
    }
    if info.input_price_per_million_usd.is_some()
        && info.output_price_per_million_usd.is_some()
    {
        if info.price_source.is_none() {
            info.price_source = Some("server".into());
        }
        return;
    }
    if let Some(source) = included_plan_source(provider) {
        info.price_source = Some(source.into());
        return;
    }
    if let Some((input, output, vendor)) = list_price(&info.id) {
        let had_partial = info.input_price_per_million_usd.is_some()
            || info.output_price_per_million_usd.is_some();
        info.input_price_per_million_usd.get_or_insert(input);
        info.output_price_per_million_usd.get_or_insert(output);
        info.price_source = Some(if had_partial {
            format!("server+list:{vendor} {LIST_PRICE_CHECKED}")
        } else {
            format!("list:{vendor} {LIST_PRICE_CHECKED}")
        });
    }
}

pub fn apply_pricing_all(provider: &str, models: &mut [ProviderModelInfo]) {
    for model in models.iter_mut() {
        apply_pricing(provider, model);
    }
}

/// Pricing for a route, whether or not catalog metadata was resolved:
/// catalog info when present, else subscription/list/free by provider+model.
pub fn resolve_pricing(
    provider: &str,
    model: &str,
    info: Option<&ProviderModelInfo>,
) -> (Option<f64>, Option<f64>, Option<String>) {
    let mut row = info.cloned().unwrap_or_else(|| ProviderModelInfo {
        id: model.to_string(),
        name: model.to_string(),
        description: None,
        is_default: false,
        tool_calling: None,
        tool_calling_source: String::new(),
        auth_required: None,
        auth_requirement_source: None,
        streaming_supported: None,
        streaming_capability_source: None,
        is_free: None,
        free_price_source: None,
        may_train_on_your_prompts: None,
        protocol: None,
        protocol_source: None,
        context_length: None,
        max_output_tokens: None,
        health: None,
        input_price_per_million_usd: None,
        output_price_per_million_usd: None,
        price_source: None,
        vision: None,
        reasoning: None,
        metadata_source: "fallback".into(),
    });
    if row.id.is_empty() {
        row.id = model.to_string();
    }
    apply_pricing(provider, &mut row);
    (
        row.input_price_per_million_usd,
        row.output_price_per_million_usd,
        row.price_source,
    )
}

fn modality_list(entry: &Value) -> Option<&Vec<Value>> {
    entry
        .pointer("/architecture/input_modalities")
        .and_then(Value::as_array)
        .or_else(|| entry.pointer("/modalities/input").and_then(Value::as_array))
        .or_else(|| entry.get("input_modalities").and_then(Value::as_array))
}

/// Image-input support exactly as the catalog states it; unknown stays `None`.
fn catalog_vision(entry: &Value) -> Option<bool> {
    if let Some(modalities) = modality_list(entry) {
        return Some(
            modalities
                .iter()
                .any(|m| m.as_str().is_some_and(|s| s.eq_ignore_ascii_case("image"))),
        );
    }
    for pointer in [
        "/capabilities/vision",
        "/capabilities/image_input/supported",
        "/capabilities/image/supported",
    ] {
        if let Some(value) = entry.pointer(pointer).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    for pointer in [
        "/capabilities/supports/vision",
        "/supports/vision",
        "/supportsImages",
        "/is_vl",
        "/vision",
    ] {
        if let Some(value) = entry.pointer(pointer).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    None
}

/// Reasoning/thinking support exactly as the catalog states it.
fn catalog_reasoning(entry: &Value) -> Option<bool> {
    if let Some(parameters) = entry.get("supported_parameters").and_then(Value::as_array) {
        // OpenRouter lists every accepted parameter; absence of `reasoning`
        // in a present list is evidence the model does not take it.
        return Some(
            parameters
                .iter()
                .any(|p| matches!(p.as_str(), Some("reasoning" | "include_reasoning"))),
        );
    }
    for pointer in [
        "/capabilities/reasoning",
        "/capabilities/reasoning/supported",
        "/capabilities/thinking/supported",
        "/capabilities/extended_thinking/supported",
    ] {
        if let Some(value) = entry.pointer(pointer).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    for pointer in [
        "/capabilities/supports/reasoning",
        "/capabilities/supports/thinking",
        "/supports/reasoning",
        "/supportsThinking",
        "/is_reasoning",
        "/reasoning",
    ] {
        if let Some(value) = entry.pointer(pointer).and_then(Value::as_bool) {
            return Some(value);
        }
    }
    if let Some(tags) = entry.get("tags").and_then(Value::as_array) {
        if tags.iter().any(|t| {
            matches!(
                t.as_str(),
                Some("reasoning" | "thinking" | "deep-thinking")
            )
        }) {
            return Some(true);
        }
    }
    None
}

/// Entries of the Cline catalog's recommended-models bucket, wherever it
/// nests (`recommended`, `recommendedModels`, under `data`, ...). Falls
/// back to the whole catalog; the `cline-pass/*` filter still applies.
fn clinepass_entries(root: &Value) -> Vec<Value> {
    fn find_bucket(value: &Value, depth: usize) -> Option<Vec<Value>> {
        if depth > 3 {
            return None;
        }
        let Value::Object(map) = value else {
            return None;
        };
        for key in ["recommended", "recommendedModels", "recommended_models"] {
            if let Some(bucket) = map.get(key) {
                let entries = model_entries(&serde_json::json!({ "data": bucket }));
                if !entries.is_empty() {
                    return Some(entries);
                }
            }
        }
        for key in ["data", "models", "result"] {
            if let Some(child) = map.get(key) {
                if let Some(entries) = find_bucket(child, depth + 1) {
                    return Some(entries);
                }
            }
        }
        None
    }
    find_bucket(root, 0).unwrap_or_else(|| model_entries(root))
}

pub fn parse_model_catalog(
    provider: &str,
    root: &Value,
    runtime: &AgentRuntimeConfig,
) -> Vec<ProviderModelInfo> {
    let spec = match provider_spec(provider) {
        Some(s) => s,
        None => return Vec::new(),
    };
    let mut result = Vec::new();
    // ClinePass models live in the catalog's recommended bucket under
    // `cline-pass/*` ids; the rest of the shared Cline catalog is not
    // served on a Pass plan. Plain Cline conversely never serves the
    // pass bucket.
    let entries = if provider == "clinepass" {
        clinepass_entries(root)
    } else {
        model_entries(root)
    };
    for entry in entries {
        let entry = &entry;
        if !is_text_model(provider, entry) {
            continue;
        }
        let Some(id) = model_id(entry) else {
            continue;
        };
        if provider == "clinepass" && !id.starts_with("cline-pass/") {
            continue;
        }
        if provider == "cline" && id.starts_with("cline-pass/") {
            continue;
        }
        let capability = explicit_tools(entry)
            .map(|value| (Some(value), "provider_catalog".to_string()))
            .unwrap_or_else(|| {
                let (value, source) = tool_capability(provider, &id, runtime);
                (value, source.to_string())
            });
        let mut protocol = protocol_for_model(provider, &id, runtime);
        if let Some(endpoints) = entry
            .get("supported_endpoints")
            .or_else(|| entry.get("supportedEndpoints"))
            .and_then(Value::as_array)
        {
            let has = |name: &str| {
                endpoints
                    .iter()
                    .any(|e| e.as_str().is_some_and(|v| v.contains(name)))
            };
            if has("responses") && !has("chat/completions") {
                protocol = Some(ProviderProtocol::OpenAiResponses);
            } else if has("chat/completions") && !has("responses") {
                protocol = Some(ProviderProtocol::OpenAiChatCompletions);
            } else if has("messages") && !has("chat/completions") && !has("responses") {
                protocol = Some(ProviderProtocol::AnthropicMessages);
            }
        }
        let auth_requirement = catalog_auth_requirement(provider, entry)
            .map(|value| (value, "provider_catalog".to_string()))
            .or_else(|| {
                runtime
                    .provider_model_auth_requirements
                    .get(provider)
                    .and_then(|models| models.get(&id))
                    .copied()
                    .map(|value| (value, "runtime_config".to_string()))
            })
            .unwrap_or((spec.chat_requires_auth, "provider_default".to_string()));
        let streaming_requirement = catalog_stream_requirement(provider, entry)
            .map(|value| (value, "provider_catalog".to_string()))
            .or_else(|| {
                runtime
                    .provider_model_streaming_capabilities
                    .get(provider)
                    .and_then(|models| models.get(&id))
                    .copied()
                    .map(|value| (value, "runtime_config".to_string()))
            })
            .unwrap_or((provider != "aihorde", "provider_default".to_string()));
        let free_price = catalog_free_price(provider, entry);
        let may_train_on_your_prompts = model_may_train_on_your_prompts(provider, &id, entry);
        let name = entry
            .get("display_name")
            .and_then(Value::as_str)
            .or_else(|| entry.get("displayName").and_then(Value::as_str))
            .or_else(|| entry.get("modelName").and_then(Value::as_str))
            .or_else(|| entry.get("title").and_then(Value::as_str))
            .or_else(|| {
                entry
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| *name != id)
            })
            .unwrap_or(&id)
            .to_string();
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .filter(|text| !text.is_empty())
            .map(|text| text.to_string());
        let health = entry
            .pointer("/health/status")
            .and_then(Value::as_str)
            .or_else(|| entry.get("status").and_then(Value::as_str))
            .map(str::to_string);
        let (mut input_price, mut output_price) = catalog_pricing(entry);
        if free_price == Some(true) {
            // A catalog-verified free route costs zero even when the entry
            // carries no numeric pricing block (Kilo `isFree`).
            input_price.get_or_insert(0.0);
            output_price.get_or_insert(0.0);
        }
        let price_source =
            (input_price.is_some() || output_price.is_some()).then(|| "server".to_string());
        result.push(ProviderModelInfo {
            is_default: runtime
                .default_models
                .get(provider)
                .map(|m| m == &id)
                .unwrap_or_else(|| spec.default_model == Some(id.as_str())),
            id: id.clone(),
            name,
            description,
            tool_calling: capability.0,
            tool_calling_source: capability.1,
            auth_required: Some(auth_requirement.0),
            auth_requirement_source: Some(auth_requirement.1),
            streaming_supported: Some(streaming_requirement.0),
            streaming_capability_source: Some(streaming_requirement.1),
            is_free: free_price,
            free_price_source: free_price.map(|_| "provider_catalog".to_string()),
            may_train_on_your_prompts,
            protocol_source: protocol_source(provider, &id, protocol, runtime),
            protocol,
            context_length: model_context_length(entry),
            max_output_tokens: model_max_output_tokens(entry),
            health,
            input_price_per_million_usd: input_price,
            output_price_per_million_usd: output_price,
            price_source,
            vision: catalog_vision(entry),
            reasoning: catalog_reasoning(entry),
            metadata_source: "server".to_string(),
        });
    }
    if crate::oauth_chat::is_oauth_provider(provider) {
        enrich_oauth_models(provider, &mut result);
    }
    apply_pricing_all(provider, &mut result);
    result.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    result
}

/// Fill capability/context gaps in a live OAuth catalog row from the
/// provider's documented client models. The row stays `server`-sourced;
/// only missing fields are filled (pricing is applied separately as
/// included-in-plan for OAuth), and a model
/// the catalog explicitly marks tool-less keeps that verdict.
pub fn enrich_oauth_models(provider: &str, models: &mut [ProviderModelInfo]) {
    for model in models.iter_mut() {
        let fallback = crate::oauth_chat::fallback_model(provider, &model.id);
        // Only documented fallback metadata fills gaps. Unknown catalog
        // models keep unknown tool/context/reasoning — never invented
        // tool=true or a made-up 200k context.
        if model.tool_calling.is_none() && fallback.is_some() {
            model.tool_calling = Some(true);
            model.tool_calling_source = "oauth_executor".into();
        }
        if model.context_length.is_none() {
            model.context_length = fallback.map(|m| m.context_length);
        }
        if model.vision.is_none() {
            model.vision = fallback.map(|m| m.vision);
        }
        if model.reasoning.is_none() {
            model.reasoning = fallback.map(|m| m.reasoning);
        }
        if model.protocol.is_none() {
            model.protocol = protocol_for_model(
                provider,
                &model.id,
                &AgentRuntimeConfig::default(),
            );
            model.protocol_source = Some("oauth_provider".into());
        }
    }
}

/// Server-sourced rows for catalogs that return bare model ids (Cursor /
/// Devin protobuf): capability/context come from the documented fallback
/// table, price is included-in-plan (OAuth subscription).
pub fn oauth_model_rows(
    provider: &str,
    ids: &[String],
    runtime: &AgentRuntimeConfig,
) -> Vec<ProviderModelInfo> {
    let spec = provider_spec(provider);
    let mut rows: Vec<ProviderModelInfo> = ids
        .iter()
        .map(|id| {
            let fallback = crate::oauth_chat::fallback_model(provider, id);
            ProviderModelInfo {
                id: id.clone(),
                name: fallback.map(|m| m.name.to_string()).unwrap_or_else(|| id.clone()),
                description: None,
                is_default: runtime
                    .default_models
                    .get(provider)
                    .map(|m| m == id)
                    .unwrap_or_else(|| {
                        spec.and_then(|s| s.default_model) == Some(id.as_str())
                    }),
                tool_calling: fallback.map(|_| true),
                tool_calling_source: if fallback.is_some() {
                    "oauth_executor".into()
                } else {
                    "not_reported".into()
                },
                auth_required: Some(true),
                auth_requirement_source: Some("provider_default".into()),
                streaming_supported: Some(true),
                streaming_capability_source: Some("provider_default".into()),
                is_free: None,
                free_price_source: None,
                may_train_on_your_prompts: None,
                protocol: protocol_for_model(provider, id, runtime),
                protocol_source: Some("oauth_provider".into()),
                context_length: fallback.map(|m| m.context_length),
                max_output_tokens: None,
                health: None,
                input_price_per_million_usd: None,
                output_price_per_million_usd: None,
                price_source: None,
                vision: fallback.map(|m| m.vision),
                reasoning: fallback.map(|m| m.reasoning),
                metadata_source: "server".into(),
            }
        })
        .collect();
    apply_pricing_all(provider, &mut rows);
    rows.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    rows
}

fn webllm_models(runtime: &AgentRuntimeConfig) -> Vec<ProviderModelInfo> {
    let ids = [
        "SmolLM2-360M-Instruct-q4f16_1-MLC",
        "Qwen2.5-0.5B-Instruct-q4f16_1-MLC",
        "Llama-3.2-1B-Instruct-q4f16_1-MLC",
        "Qwen2.5-1.5B-Instruct-q4f16_1-MLC",
        "gemma-2-2b-it-q4f16_1-MLC",
        "Phi-3.5-mini-instruct-q4f16_1-MLC",
        "Llama-3.2-3B-Instruct-q4f16_1-MLC",
    ];
    ids.iter()
        .map(|id| {
            let (tools, source) = tool_capability("webllm", id, runtime);
            ProviderModelInfo {
                id: (*id).to_string(),
                name: (*id).to_string(),
                description: Some(
                    "Local WebGPU model; model weights download on first use.".into(),
                ),
                is_default: runtime
                    .default_models
                    .get("webllm")
                    .map(|m| m == id)
                    .unwrap_or(Some(*id) == default_model("webllm")),
                tool_calling: tools,
                tool_calling_source: source.to_string(),
                auth_required: Some(false),
                auth_requirement_source: Some("provider_default".into()),
                streaming_supported: Some(true),
                streaming_capability_source: Some("provider_default".into()),
                // Local WebGPU has no provider-metered request price, but it is
                // intentionally not a Free Router fallback because it needs a
                // foreground WebView and downloaded device resources.
                is_free: None,
                free_price_source: None,
                may_train_on_your_prompts: None,
                protocol: Some(ProviderProtocol::WebLlmChatCompletions),
                protocol_source: Some("webllm_runtime".into()),
                context_length: None,
                max_output_tokens: None,
                health: None,
                input_price_per_million_usd: None,
                output_price_per_million_usd: None,
                price_source: None,
                vision: None,
                reasoning: None,
                metadata_source: "fallback".to_string(),
            }
        })
        .collect()
}

fn provider_url(base: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn deepseek_web_models() -> Vec<ProviderModelInfo> {
    // Web options encoded in the model id (OmniRoute mapping): pro/expert,
    // think, search. Context is the web chat window, conservatively 128k;
    // the endpoint reports no usage, so nothing here claims billed tokens.
    [
        ("deepseek-web", "DeepSeek Web (default)"),
        ("deepseek-web-think", "DeepSeek Web (DeepThink)"),
        ("deepseek-web-search", "DeepSeek Web (Search)"),
        ("deepseek-web-pro-think-search", "DeepSeek Web (Expert + DeepThink + Search)"),
    ]
    .iter()
    .map(|(id, name)| ProviderModelInfo {
        id: (*id).to_string(),
        name: (*name).to_string(),
        description: Some("chat.deepseek.com web session; no native tool calling, usage unreported.".into()),
        is_default: *id == "deepseek-web",
        tool_calling: Some(false),
        tool_calling_source: "web_endpoint_no_tools".into(),
        auth_required: Some(true),
        auth_requirement_source: Some("provider_default".into()),
        streaming_supported: Some(true),
        streaming_capability_source: Some("provider_default".into()),
        is_free: None,
        free_price_source: None,
        may_train_on_your_prompts: None,
        protocol: Some(ProviderProtocol::OpenAiChatCompletions),
        protocol_source: Some("deepseek_web_executor".into()),
        context_length: Some(131_072),
        max_output_tokens: None,
        health: None,
        input_price_per_million_usd: None,
        output_price_per_million_usd: None,
        price_source: None,
        vision: None,
        reasoning: None,
        metadata_source: "fallback".to_string(),
    })
    .collect()
}

fn web_cookie_models(provider: &str) -> Vec<ProviderModelInfo> {
    let default = crate::web_cookie_exec::default_model(provider);
    crate::web_cookie_exec::models_for(provider)
        .unwrap_or_default()
        .into_iter()
        .map(|(id, name, context)| ProviderModelInfo {
            id: id.to_string(),
            name: name.to_string(),
            description: Some(
                "Web session route; no native tool calling, usage unreported.".into(),
            ),
            is_default: Some(id) == default,
            tool_calling: Some(false),
            tool_calling_source: "web_endpoint_no_tools".into(),
            auth_required: Some(true),
            auth_requirement_source: Some("provider_default".into()),
            streaming_supported: Some(true),
            streaming_capability_source: Some("provider_default".into()),
            is_free: None,
            free_price_source: None,
            may_train_on_your_prompts: None,
            protocol: Some(ProviderProtocol::OpenAiChatCompletions),
            protocol_source: Some("web_cookie_executor".into()),
            context_length: Some(context),
            max_output_tokens: None,
            health: None,
            input_price_per_million_usd: None,
            output_price_per_million_usd: None,
            price_source: None,
            vision: None,
            reasoning: None,
            metadata_source: "fallback".to_string(),
        })
        .collect()
}

fn models_url(provider: &str, base: &str, spec: &ProviderSpec) -> Option<String> {
    let path = spec.models_path?;
    if provider == "anthropic" && !base.trim_end_matches('/').ends_with("/v1") {
        Some(provider_url(base, &format!("v1/{path}")))
    } else {
        Some(provider_url(base, path))
    }
}

fn apply_auth(
    builder: reqwest::RequestBuilder,
    spec: &ProviderSpec,
    api_key: Option<&str>,
) -> reqwest::RequestBuilder {
    let key = match (spec.id, api_key.filter(|value| !value.trim().is_empty())) {
        ("aihorde", None) => Some("0000000000"),
        (_, value) => value,
    };
    match (spec.auth_scheme, key) {
        (AuthScheme::Bearer, Some(key)) => builder.bearer_auth(key),
        (AuthScheme::AnthropicApiKey, Some(key)) => builder
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01"),
        (AuthScheme::GoogleApiKey, Some(key)) => builder.header("x-goog-api-key", key),
        _ => builder,
    }
}

async fn enrich_ovh_model_capabilities(
    mut models: Vec<ProviderModelInfo>,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    // OVHcloud's OpenAI-compatible /v1/models endpoint carries exact model
    // IDs but not tool-capability flags. Their separate public Catalog API is
    // the source of truth for availability and function_calling metadata.
    let client = crate::runtime_config::provider_client_builder()
        .redirect(crate::runtime_config::credential_redirect_policy())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| NativeAgentError::Llm {
            msg: format!("Could not create OVHcloud catalog client: {e}"),
        })?;
    let response = client
        .get("https://catalog.endpoints.ai.ovh.net/rest/v1/models_v2")
        .send()
        .await
        .map_err(|_| NativeAgentError::Llm {
            msg: "OVHcloud capability catalog request failed (network or timeout)".into(),
        })?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        return Err(NativeAgentError::Llm {
            msg: format!("OVHcloud capability catalog returned HTTP {status}"),
        });
    }
    let bytes = response.bytes().await.map_err(|_| NativeAgentError::Llm {
        msg: "OVHcloud capability catalog response could not be read".into(),
    })?;
    if bytes.len() > 16 * 1024 * 1024 {
        return Err(NativeAgentError::Llm {
            msg: "OVHcloud capability catalog exceeded the 16 MiB safety limit".into(),
        });
    }
    let catalog: Value = serde_json::from_slice(&bytes).map_err(|e| NativeAgentError::Llm {
        msg: format!("OVHcloud capability catalog JSON is invalid: {e}"),
    })?;
    let entries = catalog.as_array().ok_or_else(|| NativeAgentError::Llm {
        msg: "OVHcloud capability catalog did not return a model array".into(),
    })?;
    let mut enriched = Vec::with_capacity(models.len());
    for mut model in models.drain(..) {
        let matched = entries.iter().find(|entry| {
            let id_matches = entry
                .get("id")
                .and_then(Value::as_str)
                .map(|id| id.eq_ignore_ascii_case(&model.id))
                .unwrap_or(false);
            let alias_matches = entry
                .pointer("/metadata/aliases")
                .and_then(Value::as_array)
                .map(|aliases| {
                    aliases
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|alias| alias.eq_ignore_ascii_case(&model.id))
                })
                .unwrap_or(false);
            (id_matches || alias_matches)
                && entry.get("available").and_then(Value::as_bool) == Some(true)
        });
        if let Some(entry) = matched {
            if let Some(capability) = explicit_tools(entry) {
                model.tool_calling = Some(capability);
                model.tool_calling_source = "ovhcloud_catalog_api".into();
            }
            if let Some(streaming) = catalog_stream_requirement("ovhcloud", entry) {
                model.streaming_supported = Some(streaming);
                model.streaming_capability_source = Some("ovhcloud_catalog_api".into());
            }
            model.description = entry
                .get("description")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
                .or_else(|| model.description.clone());
            enriched.push(model);
        }
        // Models absent from the current catalog or marked unavailable are
        // dropped; `/v1/models` alone is not enough to verify deployability.
    }
    Ok(enriched)
}

/// Fetch a provider's current text/chat model catalog. API keys are read from
/// the native auth store by the FFI facade; this module never persists secrets.
pub async fn list_models(
    provider: &str,
    api_key: Option<&str>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    list_models_with_metadata(
        provider,
        api_key,
        &std::collections::HashMap::new(),
        runtime,
        workspace_path,
    )
    .await
}

/// `list_models` with the connected account's non-secret metadata (Zed
/// user/organization, GHE host, profile ARN, CodeBuddy user id...), so
/// account-scoped catalogs and fingerprint headers resolve correctly.
pub async fn list_models_with_metadata(
    provider: &str,
    api_key: Option<&str>,
    metadata: &std::collections::HashMap<String, String>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let spec = provider_spec(provider).ok_or_else(|| NativeAgentError::Agent {
        msg: format!("Unsupported provider '{provider}'"),
    })?;
    if let Some(reason) = crate::oauth_chat::unsupported_reason(provider) {
        return Err(NativeAgentError::Agent {
            msg: reason.to_string(),
        });
    }
    if provider == "webllm" || provider == "deepseek-web"
        || crate::web_cookie_exec::is_executor_ready(provider)
    {
        return Ok(fallback_models(provider, runtime));
    }
    if spec.models_require_auth && api_key.filter(|key| !key.trim().is_empty()).is_none() {
        return Err(NativeAgentError::Auth {
            msg: format!("A {} key is required to list models", spec.name),
        });
    }
    let base = resolved_base_url(provider, runtime, workspace_path).ok_or_else(|| {
        NativeAgentError::Agent {
            msg: format!("No HTTP endpoint is configured for {}", spec.name),
        }
    })?;
    if provider == "gemini-cli" {
        // No server catalog exists for Gemini CLI; never call
        // fetchAvailableModels on this route.
        return Ok(fallback_models(provider, runtime));
    }
    // Bespoke OAuth catalogs (Cursor/Devin protobuf, Qoder job token, Zed
    // LLM-token exchange) are fetched by oauth_chat; a failure here is
    // reported so callers degrade to the labelled fallback list.
    if crate::oauth_chat::is_oauth_provider(provider) {
        if let Some(result) = crate::oauth_chat::fetch_catalog(
            provider,
            &base,
            api_key.unwrap_or_default(),
            metadata,
            runtime,
        )
        .await
        {
            return result;
        }
    }
    let url = models_url(provider, &base, spec).ok_or_else(|| NativeAgentError::Agent {
        msg: format!("{} does not expose a remote model catalog", spec.name),
    })?;
    let client = crate::runtime_config::provider_client_builder()
        .redirect(crate::runtime_config::credential_redirect_policy())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(45))
        .build()
        .map_err(|e| NativeAgentError::Llm {
            msg: format!("Could not create model-catalog client: {e}"),
        })?;
    let is_google_oauth = matches!(provider, "antigravity" | "agy");
    let request = if is_google_oauth {
        // Cloud Code Assist model discovery is a POST, not a GET /models.
        client
            .post(&url)
            .header("content-type", "application/json")
            .json(&serde_json::json!({}))
    } else {
        client.get(&url)
    };
    let mut request = apply_auth(request, spec, api_key);
    if crate::oauth_chat::is_oauth_provider(provider) {
        for (key, value) in crate::oauth_chat::headers_for(
            provider,
            api_key.unwrap_or_default(),
            None,
            metadata,
            None,
        ) {
            if key != "content-type" {
                request = request.header(key, value);
            }
        }
    }
    let response = request
        .send()
        .await
        .map_err(|_| NativeAgentError::Llm {
            msg: format!(
                "{} model catalog request failed (network or timeout)",
                spec.name
            ),
        })?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        let retry_after = response
            .headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("")
            .to_string();
        let body = crate::llm_driver::read_body_capped(response)
            .await
            .unwrap_or_default();
        let detail = serde_json::from_str::<Value>(&body)
            .ok()
            .and_then(|v| {
                v.pointer("/error/message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .unwrap_or_else(|| crate::llm_driver::safe_excerpt(&body, 240).to_string());
        return Err(NativeAgentError::Llm {
            msg: format!(
                "{} model catalog returned HTTP {status}: {}{}",
                spec.name,
                detail,
                if retry_after.is_empty() {
                    String::new()
                } else {
                    format!(" (Retry-After: {retry_after})")
                }
            ),
        });
    }
    // R-03: capped streaming read; the limit is enforced while reading,
    // not after the whole body is already in memory.
    let text = crate::llm_driver::read_body_capped(response)
        .await
        .map_err(|_| NativeAgentError::Llm {
            msg: format!(
                "{} model catalog response could not be read (or exceeded the 16 MiB safety limit)",
                spec.name
            ),
        })?;
    let body: Value = serde_json::from_str(&text).map_err(|e| NativeAgentError::Llm {
        msg: format!("{} model catalog JSON is invalid: {e}", spec.name),
    })?;
    let mut models = parse_model_catalog(provider, &body, runtime);
    if provider == "ovhcloud" {
        models = enrich_ovh_model_capabilities(models).await?;
    }
    if models.is_empty() {
        return Err(NativeAgentError::Llm {
            msg: format!(
                "{} returned no text-generation models in its current catalog",
                spec.name
            ),
        });
    }
    Ok(models)
}

/// How long a fetched /models catalog stays usable for routing decisions.
/// Routing must not refetch every provider catalog on every turn; the model
/// picker (`get_models`) still fetches fresh.
pub const MODEL_CATALOG_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
static MODEL_CATALOG_CACHE: OnceLock<Mutex<HashMap<String, (Instant, Vec<ProviderModelInfo>)>>> =
    OnceLock::new();

fn catalog_cache_key(
    provider: &str,
    api_key: Option<&str>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    api_key.hash(&mut h);
    let base = resolved_base_url(provider, runtime, workspace_path).unwrap_or_default();
    format!("{provider}|{base}|{:x}", h.finish())
}

/// `list_models` through the TTL cache. `force_refresh` bypasses (and then
/// replaces) the cached copy. A failed refresh returns the error; callers
/// that can degrade use [`list_models_or_fallback`].
pub async fn list_models_cached(
    provider: &str,
    api_key: Option<&str>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
    force_refresh: bool,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    list_models_cached_with_metadata(
        provider,
        api_key,
        &std::collections::HashMap::new(),
        runtime,
        workspace_path,
        force_refresh,
    )
    .await
}

pub async fn list_models_cached_with_metadata(
    provider: &str,
    api_key: Option<&str>,
    metadata: &std::collections::HashMap<String, String>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
    force_refresh: bool,
) -> Result<Vec<ProviderModelInfo>, NativeAgentError> {
    let mut key = catalog_cache_key(provider, api_key, runtime, workspace_path);
    if !metadata.is_empty() {
        // Account-scoped catalogs differ by metadata; fingerprint it into
        // the cache key (values themselves are not stored in the key).
        use std::hash::{Hash, Hasher};
        let mut pairs: Vec<(&String, &String)> = metadata.iter().collect();
        pairs.sort();
        let mut h = std::collections::hash_map::DefaultHasher::new();
        pairs.hash(&mut h);
        key = format!("{key}|{:x}", h.finish());
    }
    let cache = MODEL_CATALOG_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if !force_refresh {
        if let Ok(entries) = cache.lock() {
            if let Some((fetched_at, models)) = entries.get(&key) {
                if fetched_at.elapsed() < MODEL_CATALOG_CACHE_TTL {
                    return Ok(models.clone());
                }
            }
        }
    }
    let models =
        match list_models_with_metadata(provider, api_key, metadata, runtime, workspace_path)
            .await
        {
        Ok(models) => models,
        Err(error) => {
            if crate::oauth_chat::is_oauth_provider(provider) {
                // The labelled fallback context is documented client
                // metadata; using it keeps a connected OAuth route usable
                // when its catalog endpoint is unreachable.
                let fallback = fallback_models(provider, runtime);
                if fallback.is_empty() {
                    return Err(error);
                }
                fallback
            } else {
                return Err(error);
            }
        }
    };
    if let Ok(mut entries) = cache.lock() {
        entries.retain(|_, (fetched_at, _)| fetched_at.elapsed() < MODEL_CATALOG_CACHE_TTL);
        if entries.len() > 64 {
            entries.clear();
        }
        entries.insert(key, (Instant::now(), models.clone()));
    }
    Ok(models)
}

/// Predefined model rows for when no server catalog is reachable (or the
/// provider has none): the provider's documented default model, labelled
/// `fallback`; pricing is then applied (included-in-plan / list / free),
/// capabilities stay unknown rather than invented.
/// WebLLM and the web-cookie executors already ship predefined lists.
pub fn fallback_models(provider: &str, runtime: &AgentRuntimeConfig) -> Vec<ProviderModelInfo> {
    let mut models = fallback_models_unpriced(provider, runtime);
    apply_pricing_all(provider, &mut models);
    models
}

fn fallback_models_unpriced(
    provider: &str,
    runtime: &AgentRuntimeConfig,
) -> Vec<ProviderModelInfo> {
    if provider == "webllm" {
        return webllm_models(runtime);
    }
    if provider == "deepseek-web" {
        return deepseek_web_models();
    }
    if crate::web_cookie_exec::is_executor_ready(provider) {
        return web_cookie_models(provider);
    }
    if crate::oauth_chat::is_oauth_provider(provider) {
        return oauth_fallback_models(provider, runtime);
    }
    let Some(spec) = provider_spec(provider) else {
        return Vec::new();
    };
    let Some(model) = runtime
        .default_models
        .get(provider)
        .map(String::as_str)
        .or(spec.default_model)
    else {
        return Vec::new();
    };
    let (tools, tools_source) = tool_capability(provider, model, runtime);
    vec![ProviderModelInfo {
        id: model.to_string(),
        name: model.to_string(),
        description: Some(
            "Predefined fallback; the provider catalog was not fetched or reported no models."
                .into(),
        ),
        is_default: true,
        tool_calling: tools,
        tool_calling_source: tools_source.to_string(),
        auth_required: Some(model_auth_required(provider, model, runtime)),
        auth_requirement_source: Some("provider_default".into()),
        streaming_supported: Some(model_streaming_supported(provider, model, runtime)),
        streaming_capability_source: Some("provider_default".into()),
        // A `:free`-shaped id alone is not zero-cost evidence; only a live
        // catalog row verifies that. Fallback price stays unknown.
        is_free: None,
        free_price_source: None,
        may_train_on_your_prompts: None,
        protocol: protocol_for_model(provider, model, runtime),
        protocol_source: Some("provider_default".into()),
        context_length: explicit_context_window(provider, model, runtime),
        max_output_tokens: None,
        health: None,
        input_price_per_million_usd: None,
        output_price_per_million_usd: None,
        price_source: None,
        vision: None,
        reasoning: None,
        metadata_source: "fallback".to_string(),
    }]
}

/// Labelled fallback rows for an OAuth provider: the models its own
/// client exposes, with documented context/capabilities and unknown price.
fn oauth_fallback_models(
    provider: &str,
    runtime: &AgentRuntimeConfig,
) -> Vec<ProviderModelInfo> {
    let spec = provider_spec(provider);
    crate::oauth_chat::fallback_models(provider)
        .iter()
        .map(|model| ProviderModelInfo {
            id: model.id.to_string(),
            name: model.name.to_string(),
            description: Some(
                "Predefined fallback; the provider catalog was not fetched or reported no models."
                    .into(),
            ),
            is_default: runtime
                .default_models
                .get(provider)
                .map(|m| m == model.id)
                .unwrap_or_else(|| {
                    spec.and_then(|s| s.default_model) == Some(model.id)
                }),
            tool_calling: Some(true),
            tool_calling_source: "oauth_executor".into(),
            auth_required: Some(true),
            auth_requirement_source: Some("provider_default".into()),
            streaming_supported: Some(true),
            streaming_capability_source: Some("provider_default".into()),
            is_free: None,
            free_price_source: None,
            may_train_on_your_prompts: None,
            protocol: protocol_for_model(provider, model.id, runtime),
            protocol_source: Some("oauth_provider".into()),
            context_length: explicit_context_window(provider, model.id, runtime)
                .or(Some(model.context_length)),
            max_output_tokens: None,
            health: None,
            input_price_per_million_usd: None,
            output_price_per_million_usd: None,
            price_source: None,
            vision: Some(model.vision),
            reasoning: Some(model.reasoning),
            metadata_source: "fallback".into(),
        })
        .collect()
}

/// Dynamic catalog with honest degradation: server rows when the fetch
/// works, predefined `fallback` rows (plus the fetch error) when it does
/// not. Routing uses this so one unreachable provider cannot kill a group.
pub async fn list_models_or_fallback(
    provider: &str,
    api_key: Option<&str>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
    force_refresh: bool,
) -> (Vec<ProviderModelInfo>, Option<String>) {
    list_models_or_fallback_with_metadata(
        provider,
        api_key,
        &std::collections::HashMap::new(),
        runtime,
        workspace_path,
        force_refresh,
    )
    .await
}

pub async fn list_models_or_fallback_with_metadata(
    provider: &str,
    api_key: Option<&str>,
    metadata: &std::collections::HashMap<String, String>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
    force_refresh: bool,
) -> (Vec<ProviderModelInfo>, Option<String>) {
    match list_models_cached_with_metadata(
        provider,
        api_key,
        metadata,
        runtime,
        workspace_path,
        force_refresh,
    )
    .await
    {
        Ok(models) => (models, None),
        Err(error) => (fallback_models(provider, runtime), Some(error.to_string())),
    }
}

pub fn list_models_json(models: &[ProviderModelInfo]) -> String {
    serde_json::to_string(models).unwrap_or_else(|_| "[]".into())
}

/// Explicit user-supplied context window for a provider/model from runtime
/// config (`providerModelContextWindows`), if configured and sane.
pub fn explicit_context_window(
    provider: &str,
    model: &str,
    runtime: &AgentRuntimeConfig,
) -> Option<u64> {
    runtime
        .provider_model_context_windows
        .get(provider)
        .and_then(|models| models.get(model.trim()))
        .copied()
        .filter(|value| (4_096..=10_000_000).contains(value))
}

/// Choose the binding context limit from the available evidence. The
/// smallest reported window wins (an endpoint serving less than the
/// catalog claims must not be overfilled); the source names whichever
/// evidence bound the result. `None` only when no evidence exists.
pub fn choose_context_limit(
    catalog: Option<u64>,
    learned: Option<u64>,
    explicit: Option<u64>,
) -> (Option<u64>, &'static str) {
    let mut best: Option<(u64, &'static str)> = None;
    for (value, source) in [
        (catalog, "provider_catalog"),
        (explicit, "explicit_user_config"),
        (learned, "learned_from_provider_error"),
    ] {
        if let Some(value) = value.filter(|v| *v > 0) {
            if best.map(|(current, _)| value < current).unwrap_or(true) {
                best = Some((value, source));
            }
        }
    }
    match best {
        Some((value, source)) => (Some(value), source),
        None => (None, "not_reported"),
    }
}

/// A context/output limit read from the provider's current public model catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelContextInfo {
    pub context_length: Option<u64>,
    pub max_output_tokens: Option<u64>,
    /// Explicit zero-cost flag when the live catalog reports one.
    pub is_free: Option<bool>,
}

const MODEL_CONTEXT_CACHE_TTL: Duration = Duration::from_secs(10 * 60);
static MODEL_CONTEXT_CACHE: OnceLock<Mutex<HashMap<String, (Instant, ModelContextInfo)>>> =
    OnceLock::new();

/// Resolve model-specific limits from the live catalog, with a short in-process
/// cache. Virtual routers (for example `kilo-auto/free`) expose their own safe
/// catalog limit; after a completion returns the concrete routed model ID, the
/// same lookup can resolve that model's individual limit for session follow-ups.
pub async fn model_context_info(
    provider: &str,
    model: &str,
    api_key: Option<&str>,
    runtime: &AgentRuntimeConfig,
    workspace_path: &str,
) -> Result<Option<ModelContextInfo>, NativeAgentError> {
    let base = resolved_base_url(provider, runtime, workspace_path).ok_or_else(|| {
        NativeAgentError::Agent {
            msg: format!("No HTTP endpoint is configured for {provider}"),
        }
    })?;
    // Account-scoped: a different key may see a different catalog. Only a
    // fingerprint enters the key, never the key itself.
    let account = {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        api_key.hash(&mut h);
        h.finish()
    };
    let cache_key = format!("{provider}|{base}|{account:x}|{}", model.trim());
    let cache = MODEL_CONTEXT_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(entries) = cache.lock() {
        if let Some((checked_at, info)) = entries.get(&cache_key) {
            if checked_at.elapsed() < MODEL_CONTEXT_CACHE_TTL {
                return Ok(Some(*info));
            }
        }
    }

    let models = list_models(provider, api_key, runtime, workspace_path).await?;
    let checked_at = Instant::now();
    let mut resolved = None;
    if let Ok(mut entries) = cache.lock() {
        // Bounded cache: drop expired entries, then oldest beyond the cap.
        entries.retain(|_, (checked_at, _)| checked_at.elapsed() < MODEL_CONTEXT_CACHE_TTL);
        if entries.len() > 512 {
            let mut by_age: Vec<(std::time::Instant, String)> = entries
                .iter()
                .map(|(k, (checked_at, _))| (*checked_at, k.clone()))
                .collect();
            by_age.sort();
            for (_, key) in by_age.iter().take(entries.len() - 512) {
                entries.remove(key);
            }
        }
        // One catalog response contains limits for both the virtual router and
        // any concrete model it may resolve to. Cache every model from the same
        // provider/base URL, so the post-response lookup needs no second GET.
        for entry in &models {
            let info = ModelContextInfo {
                context_length: entry.context_length.filter(|value| *value > 0),
                max_output_tokens: entry.max_output_tokens.filter(|value| *value > 0),
                is_free: entry.is_free,
            };
            if info.context_length.is_some()
                || info.max_output_tokens.is_some()
                || info.is_free.is_some()
            {
                entries.insert(
                    format!("{provider}|{base}|{account:x}|{}", entry.id.trim()),
                    (checked_at, info),
                );
            }
            if entry.id == model.trim() {
                resolved = Some(info);
            }
        }
    } else {
        resolved = models
            .iter()
            .find(|entry| entry.id == model.trim())
            .map(|entry| ModelContextInfo {
                context_length: entry.context_length.filter(|value| *value > 0),
                max_output_tokens: entry.max_output_tokens.filter(|value| *value > 0),
                is_free: entry.is_free,
            });
    }
    // Exact IDs can be present but have no catalog metadata at all. Preserve
    // None so free routes fail closed rather than receiving an inferred value.
    if resolved.is_some() {
        Ok(resolved)
    } else {
        Ok(None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_context_window_and_limit_choice() {
        let mut runtime = AgentRuntimeConfig::default();
        assert_eq!(
            explicit_context_window("openrouter", "qwen/x:free", &runtime),
            None
        );
        runtime
            .provider_model_context_windows
            .entry("openrouter".into())
            .or_default()
            .insert("qwen/x:free".into(), 131_072);
        assert_eq!(
            explicit_context_window("openrouter", "qwen/x:free", &runtime),
            Some(131_072)
        );
        // No catalog (generic endpoint): explicit value is the limit.
        assert_eq!(
            choose_context_limit(None, None, Some(131_072)),
            (Some(131_072), "explicit_user_config")
        );
        // Smallest evidence wins; nothing reported stays unknown.
        assert_eq!(
            choose_context_limit(Some(262_144), None, Some(131_072)),
            (Some(131_072), "explicit_user_config")
        );
        assert_eq!(
            choose_context_limit(Some(262_144), Some(32_768), Some(131_072)),
            (Some(32_768), "learned_from_provider_error")
        );
        assert_eq!(choose_context_limit(None, None, None), (None, "not_reported"));
    }

    #[test]
    fn catalog_parsing_reads_pricing_vision_reasoning_and_context() {
        let runtime = AgentRuntimeConfig::default();
        // OpenRouter shape: per-token string pricing, modalities, parameters.
        let root = serde_json::json!({"data": [{
            "id": "vendor/model-x",
            "name": "Model X",
            "context_length": 200000,
            "top_provider": {"context_length": 128000, "max_completion_tokens": 8192},
            "pricing": {"prompt": "0.000003", "completion": "0.000015", "request": "0"},
            "architecture": {"input_modalities": ["text", "image"], "output_modalities": ["text"]},
            "supported_parameters": ["tools", "reasoning", "temperature"]
        }, {
            "id": "vendor/free-y:free",
            "context_length": 131072,
            "pricing": {"prompt": "0", "completion": "0"},
            "architecture": {"input_modalities": ["text"], "output_modalities": ["text"]},
            "supported_parameters": ["tools"]
        }]});
        let models = parse_model_catalog("openrouter", &root, &runtime);
        let x = models.iter().find(|m| m.id == "vendor/model-x").unwrap();
        assert_eq!(x.input_price_per_million_usd, Some(3.0));
        assert_eq!(x.output_price_per_million_usd, Some(15.0));
        assert_eq!(x.price_source.as_deref(), Some("server"));
        assert_eq!(x.metadata_source, "server");
        assert_eq!(x.vision, Some(true));
        assert_eq!(x.reasoning, Some(true));
        assert_eq!(x.tool_calling, Some(true));
        // Smallest stated context wins (top_provider cap).
        assert_eq!(x.context_length, Some(128_000));
        assert_eq!(x.max_output_tokens, Some(8192));
        assert_eq!(x.is_free, Some(false));
        let y = models.iter().find(|m| m.id == "vendor/free-y:free").unwrap();
        assert_eq!(y.input_price_per_million_usd, Some(0.0));
        assert_eq!(y.vision, Some(false));
        assert_eq!(y.reasoning, Some(false));
        assert_eq!(y.is_free, Some(true));

        // Kilo shape: isFree without numeric pricing still prices at zero,
        // labelled server; a paid entry without pricing stays unknown.
        let kilo = serde_json::json!({"data": [
            {"id": "vendor/free-z:free", "isFree": true, "context_length": 64000},
            {"id": "vendor/paid-z", "isFree": false, "context_length": 64000}
        ]});
        let models = parse_model_catalog("kilo", &kilo, &runtime);
        let free = models.iter().find(|m| m.id.ends_with(":free")).unwrap();
        assert_eq!(free.input_price_per_million_usd, Some(0.0));
        assert_eq!(free.price_source.as_deref(), Some("server"));
        let paid = models.iter().find(|m| m.id == "vendor/paid-z").unwrap();
        assert_eq!(paid.input_price_per_million_usd, None);
        assert_eq!(paid.price_source, None);
        assert_eq!(paid.vision, None);
        assert_eq!(paid.reasoning, None);

        // Anthropic shape: max_input_tokens + capabilities object, no pricing.
        let anthropic = serde_json::json!({"data": [{
            "id": "claude-sonnet-5-5", "display_name": "Claude Sonnet",
            "max_input_tokens": 1000000, "max_tokens": 64000,
            "capabilities": {"image_input": {"supported": true}, "thinking": {"supported": true}}
        }]});
        let models = parse_model_catalog("anthropic", &anthropic, &runtime);
        assert_eq!(models[0].context_length, Some(1_000_000));
        assert_eq!(models[0].max_output_tokens, Some(64_000));
        assert_eq!(models[0].vision, Some(true));
        assert_eq!(models[0].reasoning, Some(true));
        // No server pricing: labelled public list price fills in.
        assert_eq!(models[0].input_price_per_million_usd, Some(2.0));
        assert_eq!(models[0].output_price_per_million_usd, Some(10.0));
        assert!(models[0].price_source.as_deref().unwrap().starts_with("list:Anthropic"));

        // Gemini shape: models/ prefix + inputTokenLimit, no pricing/caps.
        let gemini = serde_json::json!({"models": [{
            "name": "models/gemini-3.8-flash", "displayName": "Gemini Flash",
            "inputTokenLimit": 1048576, "outputTokenLimit": 65536,
            "supportedGenerationMethods": ["generateContent", "streamGenerateContent"]
        }]});
        let models = parse_model_catalog("gemini", &gemini, &runtime);
        assert_eq!(models[0].id, "gemini-3.8-flash");
        assert_eq!(models[0].context_length, Some(1_048_576));
        assert_eq!(models[0].vision, None);
    }

    #[test]
    fn every_oauth_provider_is_a_supported_chat_provider() {
        let runtime = AgentRuntimeConfig::default();
        assert_eq!(crate::oauth_chat::OAUTH_PROVIDER_IDS.len(), 22);
        for provider in crate::oauth_chat::OAUTH_PROVIDER_IDS {
            let spec = provider_spec(provider)
                .unwrap_or_else(|| panic!("{provider} has no provider spec"));
            assert!(provider_ids().contains(provider), "{provider} not in provider_ids");
            // Zed: live catalog only. Devin CLI/Qoder: unsupported on
            // mobile. None of them gets a fabricated default/fallback.
            if matches!(*provider, "zed-hosted" | "devin-cli" | "qoder") {
                assert_eq!(spec.default_model, None, "{provider}");
                assert!(fallback_models(provider, &runtime).is_empty(), "{provider}");
                continue;
            }
            let default = spec.default_model.expect("oauth default model");
            let protocol = protocol_for_model(provider, default, &runtime)
                .unwrap_or_else(|| panic!("{provider} has no protocol"));
            assert!(
                protocol_supported_for_provider(provider, protocol),
                "{provider} protocol unsupported"
            );
            assert_eq!(
                tool_capability(provider, default, &runtime).0,
                Some(true),
                "{provider} tool capability"
            );
            let fallback = fallback_models(provider, &runtime);
            assert!(!fallback.is_empty(), "{provider} fallback empty");
            assert!(fallback.iter().all(|m| m.metadata_source == "fallback"));
            assert!(fallback.iter().all(|m| m.tool_calling == Some(true)
                && m.context_length.unwrap_or(0) >= 64_000));
            // At least the default model must pass the Coding group gate
            // (tools + reasoning + 64k context).
            let default_row = fallback
                .iter()
                .find(|m| m.id == default)
                .expect("default model in fallback list");
            assert_eq!(default_row.reasoning, Some(true), "{provider} default reasoning");
            // OAuth = subscription: no per-token price, labelled included.
            assert!(fallback.iter().all(|m| m.input_price_per_million_usd.is_none()
                && m.is_free.is_none()
                && m.price_source.as_deref() == Some("subscription")));
        }
        // Antigravity/Codex defaults specifically (the reported bug).
        assert_eq!(default_model("antigravity"), Some("gemini-3.7-flash"));
        assert_eq!(default_model("codex"), Some("gpt-5.5"));
        // Grok Build is the CLI chat proxy (Responses); xAI stays api.x.ai.
        let grok = provider_spec("grok-build").unwrap();
        assert_eq!(grok.base_url, "https://cli-chat-proxy.grok.com/v1");
        assert_eq!(grok.default_model, Some("grok-4.7"));
        assert_eq!(
            protocol_for_model("grok-build", "grok-4.7", &runtime),
            Some(ProviderProtocol::OpenAiResponses)
        );
        assert!(!protocol_supported_for_provider(
            "grok-build",
            ProviderProtocol::OpenAiChatCompletions
        ));
        assert_eq!(
            provider_spec("xai-oauth").unwrap().base_url,
            "https://api.x.ai/v1"
        );
    }

    #[test]
    fn oauth_catalog_shapes_parse_and_enrich() {
        let runtime = AgentRuntimeConfig::default();
        // Cloud Code Assist map shape.
        let root = serde_json::json!({"models": {
            "gemini-3.7-flash": {"displayName": "Gemini 3.7 Flash", "maxTokens": 1048576, "supportsImages": true, "supportsThinking": true}
        }});
        let models = parse_model_catalog("antigravity", &root, &runtime);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-3.7-flash");
        assert_eq!(models[0].tool_calling, Some(true));
        assert_eq!(models[0].vision, Some(true));
        assert_eq!(models[0].reasoning, Some(true));
        assert!(models[0].context_length.unwrap_or(0) >= 64_000);
        // Copilot supported_endpoints selects Responses for GPT rows.
        let root = serde_json::json!({"data": [
            {"id": "gpt-5.5", "supported_endpoints": ["/responses"],
             "capabilities": {"type": "chat", "limits": {"max_prompt_tokens": 272000, "max_output_tokens": 128000},
                              "supports": {"tool_calls": true, "vision": true}}},
            {"id": "claude-sonnet-4-6", "supported_endpoints": ["/chat/completions"],
             "capabilities": {"type": "chat", "supports": {"tool_calls": true}}}
        ]});
        let models = parse_model_catalog("github-copilot", &root, &runtime);
        let gpt = models.iter().find(|m| m.id == "gpt-5.5").unwrap();
        assert_eq!(gpt.protocol, Some(ProviderProtocol::OpenAiResponses));
        assert_eq!(gpt.context_length, Some(272_000));
        let claude = models.iter().find(|m| m.id == "claude-sonnet-4-6").unwrap();
        assert_eq!(claude.protocol, Some(ProviderProtocol::OpenAiChatCompletions));
        // Amazon Q modelId/tokenLimits shape.
        let root = serde_json::json!({"models": [
            {"modelId": "claude-sonnet-4.5", "modelName": "Claude Sonnet 4.5",
             "tokenLimits": {"maxInputTokens": 200000, "maxOutputTokens": 64000}}
        ]});
        let models = parse_model_catalog("amazon-q", &root, &runtime);
        assert_eq!(models[0].id, "claude-sonnet-4.5");
        assert_eq!(models[0].context_length, Some(200_000));
        assert_eq!(models[0].max_output_tokens, Some(64_000));
        // Unknown catalog model: capability/context/reasoning stay unknown,
        // never invented tool=true / 200k / reasoning=true.
        let root = serde_json::json!({"data": [{"id": "brand-new-unknown-model"}]});
        let models = parse_model_catalog("cline", &root, &runtime);
        assert_eq!(models[0].tool_calling, None);
        assert_eq!(models[0].context_length, None);
        assert_eq!(models[0].reasoning, None);
        assert_eq!(
            tool_capability("cline", "brand-new-unknown-model", &runtime).0,
            None
        );
        let rows = oauth_model_rows(
            "cursor",
            &["brand-new-unknown-model".to_string()],
            &runtime,
        );
        assert_eq!(rows[0].tool_calling, None);
        assert_eq!(rows[0].context_length, None);
        assert_eq!(rows[0].reasoning, None);
    }

    #[test]
    fn clinepass_catalog_uses_recommended_bucket_only() {
        let runtime = AgentRuntimeConfig::default();
        let root = serde_json::json!({"data": {
            "recommended": [
                {"id": "cline-pass/glm-5.2", "name": "GLM-5.2"},
                {"id": "anthropic/claude-sonnet-4-6"}
            ],
            "all": [
                {"id": "cline-pass/kimi-k2.7-code"},
                {"id": "openai/gpt-5.5"}
            ]
        }});
        let models = parse_model_catalog("clinepass", &root, &runtime);
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["cline-pass/glm-5.2"]
        );
        assert!(models[0].is_default);
        // No bucket: still only cline-pass/* rows.
        let root = serde_json::json!({"data": [
            {"id": "cline-pass/glm-5.2"}, {"id": "openai/gpt-5.5"}
        ]});
        let models = parse_model_catalog("clinepass", &root, &runtime);
        assert_eq!(models.len(), 1);
        // Plain Cline never lists the pass bucket.
        let models = parse_model_catalog("cline", &root, &runtime);
        assert_eq!(
            models.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            vec!["openai/gpt-5.5"]
        );
        assert_eq!(default_model("clinepass"), Some("cline-pass/glm-5.2"));
    }

    #[test]
    fn fallback_models_are_labelled_and_list_priced() {
        let runtime = AgentRuntimeConfig::default();
        let models = fallback_models("anthropic", &runtime);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].metadata_source, "fallback");
        assert_eq!(models[0].input_price_per_million_usd, Some(2.0));
        assert!(models[0].price_source.as_deref().unwrap().starts_with("list:"));
        assert_eq!(models[0].is_free, None);
        // No default model and no catalog: honestly empty, not invented.
        assert!(fallback_models("pollinations", &runtime).is_empty());
        assert!(fallback_models("nope", &runtime).is_empty());
    }

    #[test]
    fn pricing_free_subscription_server_list_and_unknown() {
        let runtime = AgentRuntimeConfig::default();
        // Server price wins over list price for the same model.
        let root = serde_json::json!({"data": [{
            "id": "claude-sonnet-5-5",
            "pricing": {"prompt": "0.000001", "completion": "0.000002"}
        }]});
        let models = parse_model_catalog("anthropic", &root, &runtime);
        assert_eq!(models[0].input_price_per_million_usd, Some(1.0));
        assert_eq!(models[0].price_source.as_deref(), Some("server"));
        // Extra catalog shapes: cost{input,output} per-1M.
        let root = serde_json::json!({"data": [{
            "id": "vendor/x", "cost": {"input": 0.5, "output": 1.5}
        }]});
        let models = parse_model_catalog("openrouter", &root, &runtime);
        assert_eq!(models[0].input_price_per_million_usd, Some(0.5));
        assert_eq!(models[0].output_price_per_million_usd, Some(1.5));
        // List price via vendor prefix + dotted version.
        let (i, o, s) = resolve_pricing("openrouter", "anthropic/claude-sonnet-5.5", None);
        assert_eq!((i, o), (Some(2.0), Some(10.0)));
        assert!(s.unwrap().starts_with("list:Anthropic 2026-"));
        // Dated snapshot maps to the base list price.
        assert_eq!(list_price("claude-haiku-4-5-20251001").map(|p| p.0), Some(1.0));
        // Subscription / web-cookie / local: included, not unknown.
        for (provider, source) in [
            ("codex", "subscription"),
            ("cursor", "subscription"),
            ("gemini-cli", "subscription"),
            ("claude-web", "web_cookie"),
            ("deepseek-web", "web_cookie"),
            ("webllm", "local"),
        ] {
            let (i, o, s) = resolve_pricing(provider, "whatever-model", None);
            assert_eq!((i, o), (None, None), "{provider}");
            assert_eq!(s.as_deref(), Some(source), "{provider}");
        }
        // Verified free route prices at $0.
        let (i, o, _) = resolve_pricing("openrouter", "vendor/x:free", None);
        assert_eq!((i, o), (Some(0.0), Some(0.0)));
        // Truly unknown stays unknown.
        let (i, o, s) = resolve_pricing("custom", "some-private-model", None);
        assert_eq!((i, o, s), (None, None, None));
    }

    #[test]
    fn first_party_and_gateway_defaults_match_current_api_model_ids() {
        assert_eq!(default_model("anthropic"), Some("claude-sonnet-5-5"));
        assert_eq!(default_model("openai"), Some("gpt-6.1-sol"));
        assert_eq!(default_model("gemini"), Some("gemini-3.8-flash"));
        assert_eq!(default_model("ovhcloud"), Some("gpt-oss-20b"));
        assert_eq!(
            default_model("openrouter"),
            Some("anthropic/claude-sonnet-5.5")
        );
        assert_eq!(default_model("opencode_zen"), Some("claude-sonnet-5-5"));
    }

    #[test]
    fn pollinations_model_catalog_uses_the_new_unified_v1_root() {
        let spec = provider_spec("pollinations").unwrap();
        assert_eq!(spec.base_url, "https://gen.pollinations.ai/v1");
        assert_eq!(
            models_url("pollinations", spec.base_url, spec).as_deref(),
            Some("https://gen.pollinations.ai/v1/models")
        );
    }

    #[test]
    fn custom_provider_is_a_user_configured_openai_compatible_endpoint() {
        let spec = provider_spec("custom").unwrap();
        assert_eq!(spec.name, "Custom");
        assert_eq!(spec.base_url, "");
        assert_eq!(
            spec.default_protocol,
            ProviderProtocol::OpenAiChatCompletions
        );
        assert_eq!(spec.auth_scheme, AuthScheme::Bearer);
        assert!(spec.chat_requires_auth);
        assert!(spec.models_require_auth);
        assert_eq!(spec.models_path, Some("models"));
        assert_eq!(spec.tools_supported_by_api, Some(true));
        assert_eq!(spec.default_model, None);
        assert_eq!(default_model("custom"), None);
        assert!(provider_ids().contains(&"custom"));
        // Every registered spec is reachable through provider_ids().
        assert_eq!(provider_ids().len(), PROVIDERS.len());
        for id in provider_ids() {
            assert!(provider_spec(id).is_some(), "missing spec for {id}");
        }

        assert!(protocol_supported_for_provider(
            "custom",
            ProviderProtocol::OpenAiChatCompletions
        ));
        for other in [
            ProviderProtocol::AnthropicMessages,
            ProviderProtocol::OpenAiResponses,
            ProviderProtocol::GeminiGenerateContent,
            ProviderProtocol::WebLlmChatCompletions,
        ] {
            assert!(!protocol_supported_for_provider("custom", other));
        }

        let runtime = AgentRuntimeConfig::default();
        assert_eq!(
            protocol_for_model("custom", "vendor/model", &runtime),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        // No built-in endpoint and no override: no base URL, never a guess.
        assert_eq!(resolved_base_url("custom", &runtime, "/nonexistent/ws"), None);
        // The providerBaseUrls.custom override is returned before the empty
        // built-in URL is consulted.
        let mut configured = runtime.clone();
        configured.provider_base_urls.insert(
            "custom".into(),
            "https://gateway.example/v1/".into(),
        );
        assert_eq!(
            resolved_base_url("custom", &configured, "/nonexistent/ws").as_deref(),
            Some("https://gateway.example/v1")
        );
        assert_eq!(
            models_url("custom", "https://gateway.example/v1", spec).as_deref(),
            Some("https://gateway.example/v1/models")
        );

        // Tool calling is assumed for the user's own endpoint, but an
        // explicit per-model false still wins.
        assert_eq!(
            tool_capability("custom", "vendor/model", &runtime),
            (Some(true), "user_configured_endpoint")
        );
        let mut no_tools = runtime.clone();
        no_tools
            .provider_tool_capabilities
            .entry("custom".into())
            .or_default()
            .insert("vendor/model".into(), false);
        assert_eq!(
            tool_capability("custom", "vendor/model", &no_tools).0,
            Some(false)
        );
        assert!(model_auth_required("custom", "vendor/model", &runtime));
        // Custom is never a verified free route, whatever the model id says.
        assert!(!is_verified_free_route("custom", "vendor/model:free"));
        assert!(!is_verified_free_route("custom", "openrouter/free"));

        // A plain OpenAI-shaped /models catalog parses, with the explicit
        // context window available when the catalog reports none.
        let catalog = serde_json::json!({"data":[
            {"id":"vendor/model","context_length":131072},
            {"id":"plain-model"}
        ]});
        let models = parse_model_catalog("custom", &catalog, &runtime);
        assert_eq!(models.len(), 2);
        let vendor = models.iter().find(|m| m.id == "vendor/model").unwrap();
        assert_eq!(vendor.context_length, Some(131_072));
        assert_eq!(vendor.tool_calling, Some(true));
        assert_eq!(vendor.auth_required, Some(true));
        assert_eq!(vendor.is_free, None);
        assert_eq!(
            vendor.protocol,
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        let plain = models.iter().find(|m| m.id == "plain-model").unwrap();
        assert_eq!(plain.context_length, None);
        let mut with_window = runtime.clone();
        with_window
            .provider_model_context_windows
            .entry("custom".into())
            .or_default()
            .insert("plain-model".into(), 65_536);
        assert_eq!(
            explicit_context_window("custom", "plain-model", &with_window),
            Some(65_536)
        );
    }

    #[test]
    fn zen_routes_known_model_families_to_the_documented_wire_protocol() {
        assert_eq!(
            zen_protocol_for_model("gpt-5.5"),
            Some(ProviderProtocol::OpenAiResponses)
        );
        assert_eq!(
            zen_protocol_for_model("claude-sonnet-4-6"),
            Some(ProviderProtocol::AnthropicMessages)
        );
        assert_eq!(
            zen_protocol_for_model("gemini-3.8-flash"),
            Some(ProviderProtocol::GeminiGenerateContent)
        );
        assert_eq!(
            zen_protocol_for_model("qwen3.8-max"),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        assert_eq!(
            zen_protocol_for_model("big-pickle"),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        assert_eq!(
            zen_protocol_for_model("space-bunny-free"),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        assert_eq!(
            zen_protocol_for_model("muse-spark-1.3-contributor-free"),
            Some(ProviderProtocol::OpenAiResponses)
        );
        assert_eq!(zen_protocol_for_model("jev-1.13-free"), None);
        assert_eq!(zen_protocol_for_model("a-new-unknown-model"), None);
    }

    #[test]
    fn tool_capability_is_model_specific_and_unknown_is_not_true() {
        let config = AgentRuntimeConfig::default();
        assert_eq!(
            tool_capability("anthropic", "claude-sonnet-4-6", &config).0,
            Some(true)
        );
        assert_eq!(
            tool_capability("ovhcloud", "gpt-oss-20b", &config).0,
            Some(true)
        );
        assert_eq!(
            protocol_for_model("ovhcloud", "gpt-oss-20b", &config),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        assert_eq!(tool_capability("aihorde", "llama", &config).0, Some(false));
        assert_eq!(
            tool_capability("opencode_zen", "claude-sonnet-5-5", &config).0,
            Some(true)
        );
        assert_eq!(
            tool_capability("opencode_zen", "gemini-3.8-flash", &config).0,
            Some(true)
        );
        assert_eq!(
            tool_capability("opencode_zen", "new-model", &config).0,
            None
        );
    }

    #[test]
    fn ovh_gpt_oss_ignores_legacy_responses_override_and_uses_chat_tools() {
        let mut config = AgentRuntimeConfig::default();
        config
            .provider_model_protocols
            .entry("ovhcloud".into())
            .or_default()
            .insert("gpt-oss-20b".into(), ProviderProtocol::OpenAiResponses);

        // A mapping persisted by an older app must not trap an upgraded user on
        // the Responses request shape that OVH rejects with ResponseInput 422.
        assert_eq!(
            protocol_for_model("ovhcloud", "gpt-oss-20b", &config),
            Some(ProviderProtocol::OpenAiChatCompletions)
        );
        assert_eq!(
            protocol_source(
                "ovhcloud",
                "gpt-oss-20b",
                protocol_for_model("ovhcloud", "gpt-oss-20b", &config),
                &config
            )
            .as_deref(),
            Some("vendor_documentation")
        );

        // Explicit protocol mappings remain useful for non-GPT-OSS OVH models.
        config
            .provider_model_protocols
            .entry("ovhcloud".into())
            .or_default()
            .insert(
                "another-compatible-model".into(),
                ProviderProtocol::OpenAiResponses,
            );
        assert_eq!(
            protocol_for_model("ovhcloud", "another-compatible-model", &config),
            Some(ProviderProtocol::OpenAiResponses)
        );
    }

    #[test]
    fn live_catalogs_preserve_model_auth_stream_tool_and_privacy_metadata() {
        let runtime = AgentRuntimeConfig::default();
        let llm7 = serde_json::json!([
            {"id":"llm7-pro","model_type":"chat","schema_endpoints":["openai"],"tier":"pro","stream":false,"tools_calling":false,"context_window":{"tokens":100000},"max_completion_tokens":16000},
            {"id":"llm7-turbo","model_type":"chat","schema_endpoints":["anthropic","openai"],"tier":"turbo","stream":true,"tools_calling":true},
            {"id":"llm7-anthropic-only","model_type":"chat","schema_endpoints":["anthropic"],"tier":"turbo","stream":true,"tools_calling":true},
            {"id":"llm7-audio","model_type":"audio_to_text","schema_endpoints":["openai"],"tier":"pro","stream":false}
        ]);
        let models = parse_model_catalog("llm7", &llm7, &runtime);
        assert_eq!(models.len(), 2);
        let pro = models.iter().find(|model| model.id == "llm7-pro").unwrap();
        assert_eq!(pro.auth_required, Some(true));
        assert_eq!(pro.streaming_supported, Some(false));
        assert_eq!(pro.tool_calling, Some(false));
        assert_eq!(pro.context_length, Some(100_000));
        assert_eq!(pro.max_output_tokens, Some(16_000));
        assert!(!models.iter().any(|model| model.id == "llm7-anthropic-only"));
        let turbo = models
            .iter()
            .find(|model| model.id == "llm7-turbo")
            .unwrap();
        assert_eq!(turbo.auth_required, Some(false));
        assert_eq!(turbo.streaming_supported, Some(true));
        assert_eq!(turbo.tool_calling, Some(true));
        assert!(model_auth_required("llm7", "llm7-pro", &runtime));

        let kilo = serde_json::json!([
            {"id":"kilo-auto/efficient","name":"Auto Efficient","isFree":false,"architecture":{"output_modalities":["text"]},"supported_parameters":["tools"]},
            {"id":"kilo-auto/free","name":"Auto Free","isFree":true,"mayTrainOnYourPrompts":true,"context_length":256000,"top_provider":{"context_length":256000,"max_completion_tokens":32768},"architecture":{"input_modalities":["text"],"output_modalities":["text"]},"supported_parameters":["tools"]},
            {"id":"nvidia/nemotron-3-ultra-550b-a55b:free","name":"NVIDIA Nemotron 3 Ultra (free)","isFree":true,"context_length":1000000,"top_provider":{"context_length":1000000,"max_completion_tokens":65536},"architecture":{"input_modalities":["text"],"output_modalities":["text"]},"supported_parameters":["tools"]},
            {"id":"inclusionai/ling-3.1-flash","name":"Ling 3.1 Flash","isFree":true,"context_length":262144,"top_provider":{"context_length":262144,"max_completion_tokens":32768},"architecture":{"input_modalities":["text"],"output_modalities":["text"]},"supported_parameters":["tools"]},
            {"id":"kilo-audio","name":"Audio transcription","isFree":false,"architecture":{"modality":"audio->text","input_modalities":["audio"],"output_modalities":["text"]},"supported_parameters":["tools"]}
        ]);
        let models = parse_model_catalog("kilo", &kilo, &runtime);
        assert_eq!(models.len(), 4);
        let efficient = models
            .iter()
            .find(|model| model.id == "kilo-auto/efficient")
            .unwrap();
        assert_eq!(efficient.auth_required, Some(true));
        assert_eq!(efficient.tool_calling, Some(true));
        let free = models
            .iter()
            .find(|model| model.id == "kilo-auto/free")
            .unwrap();
        assert_eq!(free.auth_required, Some(false));
        assert_eq!(free.tool_calling, Some(true));
        assert_eq!(free.is_free, Some(true));
        assert_eq!(free.free_price_source.as_deref(), Some("provider_catalog"));
        assert_eq!(free.may_train_on_your_prompts, Some(true));
        assert_eq!(free.context_length, Some(256_000));
        assert_eq!(free.max_output_tokens, Some(32_768));
        assert_eq!(free.is_free, Some(true));
        let resolved = models
            .iter()
            .find(|model| model.id == "nvidia/nemotron-3-ultra-550b-a55b:free")
            .unwrap();
        assert_eq!(resolved.context_length, Some(1_000_000));
        assert_eq!(resolved.max_output_tokens, Some(65_536));
        assert_eq!(resolved.is_free, Some(true));
        // Some Kilo free routes have no `:free` suffix; the live catalog's
        // explicit isFree flag is the evidence used to confirm those IDs.
        let no_suffix_free = models
            .iter()
            .find(|model| model.id == "inclusionai/ling-3.1-flash")
            .unwrap();
        assert_eq!(no_suffix_free.context_length, Some(262_144));
        assert_eq!(no_suffix_free.is_free, Some(true));

        let gemini = serde_json::json!([
            {"name":"models/gemini-3.8-flash","supportedGenerationMethods":["generateContent"]}
        ]);
        let models = parse_model_catalog("gemini", &gemini, &runtime);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gemini-3.8-flash");
        assert_eq!(models[0].streaming_supported, Some(true));
        assert_eq!(
            models[0].streaming_capability_source.as_deref(),
            Some("provider_catalog")
        );

        let mut configured = runtime.clone();
        configured
            .provider_model_auth_requirements
            .entry("kilo".into())
            .or_default()
            .insert("custom-model".into(), false);
        configured
            .provider_model_streaming_capabilities
            .entry("aihorde".into())
            .or_default()
            .insert("custom-model".into(), true);
        assert!(!model_auth_required("kilo", "custom-model", &configured));
        assert!(model_streaming_supported(
            "aihorde",
            "custom-model",
            &configured
        ));
        assert!(!model_streaming_supported(
            "aihorde",
            "other-model",
            &runtime
        ));
    }

    #[test]
    fn ovh_catalog_filters_unavailable_and_reads_function_calling_metadata() {
        let runtime = AgentRuntimeConfig::default();
        let root = serde_json::json!([
            {
                "id":"gpt-oss-20b",
                "name":"GPT-OSS 20B",
                "available":true,
                "category":"Reasoning LLM",
                "category_v2":"Text Generation",
                "metadata":{"model_specs":{"capabilities":{
                    "input_modality":["text"],"output_modality":["text"],"function_calling":true,"streaming":true
                }}}
            },
            {
                "id":"mistral-nemo-instruct-2407","name":"Mistral Nemo","available":false,
                "category":"Large Language Models (LLM)","category_v2":"Text Generation",
                "metadata":{"model_specs":{"capabilities":{
                    "input_modality":["text"],"output_modality":["text"],"function_calling":true,"streaming":true
                }}}
            },
            {
                "id":"not-ready","name":"Not ready","available":false,
                "category":"Large Language Models (LLM)","category_v2":"Text Generation"
            },
            {
                "id":"embedding","name":"Embedding","available":true,
                "category":"Embeddings","category_v2":"Embeddings"
            }
        ]);
        let models = parse_model_catalog("ovhcloud", &root, &runtime);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-oss-20b");
        assert_eq!(models[0].tool_calling, Some(true));
        assert_eq!(models[0].tool_calling_source, "provider_catalog");
        assert_eq!(models[0].streaming_supported, Some(true));
        assert_eq!(
            models[0].streaming_capability_source.as_deref(),
            Some("provider_catalog")
        );
    }

    #[test]
    fn free_price_is_explicit_and_unknown_pricing_is_not_promoted() {
        let runtime = AgentRuntimeConfig::default();
        let openrouter = serde_json::json!({"data": [
            {"id":"vendor/free:free","name":"Free","architecture":{"input_modalities":["text"],"output_modalities":["text"]},"pricing":{"prompt":"0","completion":"0"}},
            {"id":"vendor/paid","name":"Paid","architecture":{"input_modalities":["text"],"output_modalities":["text"]},"pricing":{"prompt":"0.000001","completion":"0.000002"}},
            {"id":"vendor/unknown","name":"Unknown","architecture":{"input_modalities":["text"],"output_modalities":["text"]}}
        ]});
        let models = parse_model_catalog("openrouter", &openrouter, &runtime);
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "vendor/free:free")
                .unwrap()
                .is_free,
            Some(true)
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "vendor/paid")
                .unwrap()
                .is_free,
            Some(false)
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "vendor/unknown")
                .unwrap()
                .is_free,
            None
        );
        assert!(is_verified_free_route("kilo", "kilo-auto/free"));
        assert!(is_verified_free_route("openrouter", "vendor/free:free"));
        assert!(!is_verified_free_route("openrouter", "vendor/paid"));
        assert!(!is_verified_free_route("anthropic", "claude-sonnet-5-5"));
    }

    #[test]
    fn zen_catalog_applies_documented_prompt_data_use_warning() {
        let runtime = AgentRuntimeConfig::default();
        let root = serde_json::json!({"data":[
            {"id":"muse-spark-1.3-contributor-free"},
            {"id":"muse-spark-1.2-contributor-free"},
            {"id":"space-bunny-free"},
            {"id":"claude-sonnet-5-5"},
            {"id":"some-future-model"}
        ]});
        let models = parse_model_catalog("opencode_zen", &root, &runtime);
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "muse-spark-1.3-contributor-free")
                .unwrap()
                .may_train_on_your_prompts,
            Some(true)
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "space-bunny-free")
                .unwrap()
                .may_train_on_your_prompts,
            Some(false)
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "muse-spark-1.2-contributor-free")
                .unwrap()
                .may_train_on_your_prompts,
            None
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "claude-sonnet-5-5")
                .unwrap()
                .may_train_on_your_prompts,
            None
        );
        assert_eq!(
            models
                .iter()
                .find(|model| model.id == "some-future-model")
                .unwrap()
                .may_train_on_your_prompts,
            None
        );
    }

    #[test]
    fn catalog_metadata_keeps_false_and_unknown_distinct() {
        let runtime = AgentRuntimeConfig::default();
        let root = serde_json::json!({"data":[
            {"id":"with-tools","tools_calling":true},
            {"id":"without-tools","tools_calling":false},
            {"id":"unreported"}
        ]});
        let models = parse_model_catalog("llm7", &root, &runtime);
        assert_eq!(
            models
                .iter()
                .find(|m| m.id == "with-tools")
                .unwrap()
                .tool_calling,
            Some(true)
        );
        assert_eq!(
            models
                .iter()
                .find(|m| m.id == "without-tools")
                .unwrap()
                .tool_calling,
            Some(false)
        );
        assert_eq!(
            models
                .iter()
                .find(|m| m.id == "unreported")
                .unwrap()
                .tool_calling,
            None
        );
    }
}
