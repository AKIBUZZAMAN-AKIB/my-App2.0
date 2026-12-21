//! Persisted, app-owned runtime tunables for the native agent.
//!
//! The file lives next to `.native-agent-config.json`, outside the agent's
//! workspace sandbox. Native Capacitor APIs validate and atomically write it;
//! this module re-validates on every load so malformed/manual edits fall back
//! to safe defaults instead of breaking the agent or widening permissions.

use crate::provider_catalog::{protocol_supported_for_provider, provider_ids, ProviderProtocol};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const FILE_NAME: &str = ".native-agent-runtime.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentRuntimeConfig {
    /// Sampling temperature accepted by the configured provider (0–2).
    pub temperature: f64,
    /// Maximum output tokens per completion request.
    pub max_tokens: u32,
    /// Default interactive turn count; a per-message/skill value takes priority.
    pub default_max_turns: u32,
    /// Approximate whole-request character budget. System/tools/output reserve
    /// is subtracted before transcript compaction.
    pub context_char_budget: usize,
    /// Whole-request budget in the active model's tokens. 0 (the default)
    /// means "the model's real context window" from provider metadata. A
    /// non-zero value caps that window. Replaces `contextCharBudget`, which is
    /// kept only as a fallback for models whose window is unknown.
    pub context_token_budget: u64,
    /// Maximum wait for a WebView-hosted MCP tool response.
    pub mcp_tool_timeout_ms: u64,
    /// Number of retries after the first LLM request attempt.
    pub max_retries: u32,
    /// Initial client-side exponential backoff (provider Retry-After is honoured).
    pub base_retry_delay_ms: u64,
    /// Ceiling for client-side exponential backoff.
    pub max_retry_delay_ms: u64,
    /// Default tool-loop limit for cron jobs without a skill override.
    pub default_cron_max_turns: u32,
    /// Default tool-loop limit for heartbeat runs without a skill override.
    pub default_heartbeat_max_turns: u32,
    /// Default wall-clock budget for an ordinary cron run.
    pub default_cron_timeout_ms: u64,
    /// Default wall-clock budget for a heartbeat run.
    pub default_heartbeat_timeout_ms: u64,
    /// Default provider for messages that do not select one explicitly.
    pub default_provider: String,
    /// Per-provider model defaults; per-message and skill values take priority.
    pub default_models: HashMap<String, String>,
    /// Per-provider API base URL overrides. Secrets are never stored here.
    pub provider_base_urls: HashMap<String, String>,
    /// Explicit protocol overrides for models whose gateway protocol is model-specific.
    pub provider_model_protocols: HashMap<String, HashMap<String, ProviderProtocol>>,
    /// Model-level tool capability confirmations/catalog metadata. Unknown is absent.
    pub provider_tool_capabilities: HashMap<String, HashMap<String, bool>>,
    /// Per-model authentication requirements from live catalogs (e.g. free-tier gateways).
    pub provider_model_auth_requirements: HashMap<String, HashMap<String, bool>>,
    /// Per-model streaming capability from the provider catalog. Absent uses provider defaults.
    pub provider_model_streaming_capabilities: HashMap<String, HashMap<String, bool>>,
    /// Explicit user-supplied context window (tokens) per provider/model, for
    /// custom OpenAI-compatible endpoints whose live catalog reports no
    /// context length. Absent means "catalog or unknown" — never inferred.
    /// An explicit value satisfies the verified-limit check for an explicitly
    /// selected route; it does NOT make a route verified-free (free-only
    /// routing still requires live catalog zero-cost evidence).
    pub provider_model_context_windows: HashMap<String, HashMap<String, u64>>,
    /// Free-only cross-provider order and transient-only fallback controls for
    /// `defaultProvider: auto`. Automatic routing rejects any model that is not
    /// a provider-documented free route, even if this list was manually edited.
    pub auto_routing: AutoRoutingConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AutoRoutingConfig {
    pub provider_order: Vec<String>,
    pub failover_on_transient: bool,
    pub max_fallbacks: u32,
}

impl Default for AutoRoutingConfig {
    fn default() -> Self {
        Self {
            // `auto` is the Free Router. Keep its order deliberately short and
            // model-specific: both virtual routers are provider-maintained
            // free-only sets, so a stale paid catalog default can never leak
            // into an automatic fallback.
            provider_order: vec!["kilo".into(), "openrouter".into()],
            failover_on_transient: true,
            max_fallbacks: 3,
        }
    }
}

impl Default for AgentRuntimeConfig {
    fn default() -> Self {
        Self {
            temperature: 0.0,
            max_tokens: 8_192,
            default_max_turns: 25,
            context_char_budget: 1_000_000,
            context_token_budget: 0,
            mcp_tool_timeout_ms: 30_000,
            max_retries: 2,
            base_retry_delay_ms: 2_000,
            max_retry_delay_ms: 30_000,
            default_cron_max_turns: 10,
            default_heartbeat_max_turns: 5,
            default_cron_timeout_ms: 25_000,
            default_heartbeat_timeout_ms: 25_000,
            // A new workspace starts on the no-cost router. Paid providers are
            // still available only when the user selects one explicitly.
            default_provider: "auto".into(),
            default_models: HashMap::from([
                ("kilo".into(), "kilo-auto/free".into()),
                ("openrouter".into(), "openrouter/free".into()),
            ]),
            provider_base_urls: HashMap::new(),
            provider_model_protocols: HashMap::new(),
            provider_tool_capabilities: HashMap::new(),
            provider_model_auth_requirements: HashMap::new(),
            provider_model_streaming_capabilities: HashMap::new(),
            provider_model_context_windows: HashMap::new(),
            auto_routing: AutoRoutingConfig::default(),
        }
    }
}

impl AgentRuntimeConfig {
    /// Validate the complete stored settings object, including values written
    /// outside the Capacitor setter (e.g. an interrupted/manual file edit).
    pub fn validate(mut self) -> Result<Self, String> {
        if !self.temperature.is_finite() || !(0.0..=2.0).contains(&self.temperature) {
            return Err("temperature must be finite and between 0 and 2".into());
        }
        if !(1..=200_000).contains(&self.max_tokens) {
            return Err("maxTokens must be between 1 and 200000".into());
        }
        if !(1..=100).contains(&self.default_max_turns) {
            return Err("defaultMaxTurns must be between 1 and 100".into());
        }
        if !(10_000..=1_000_000).contains(&self.context_char_budget) {
            return Err("contextCharBudget must be between 10000 and 1000000".into());
        }
        if self.context_token_budget != 0
            && !(4_096..=10_000_000).contains(&self.context_token_budget)
        {
            return Err(
                "contextTokenBudget must be 0 (model window) or between 4096 and 10000000".into(),
            );
        }
        if !(1_000..=300_000).contains(&self.mcp_tool_timeout_ms) {
            return Err("mcpToolTimeoutMs must be between 1000 and 300000".into());
        }
        if self.max_retries > 5 {
            return Err("maxRetries must be between 0 and 5".into());
        }
        if self.base_retry_delay_ms > 30_000 {
            return Err("baseRetryDelayMs must be between 0 and 30000".into());
        }
        if self.max_retry_delay_ms < self.base_retry_delay_ms || self.max_retry_delay_ms > 120_000 {
            return Err(
                "maxRetryDelayMs must be at least baseRetryDelayMs and at most 120000".into(),
            );
        }
        if !(1..=100).contains(&self.default_cron_max_turns) {
            return Err("defaultCronMaxTurns must be between 1 and 100".into());
        }
        if !(1..=100).contains(&self.default_heartbeat_max_turns) {
            return Err("defaultHeartbeatMaxTurns must be between 1 and 100".into());
        }
        if !(1_000..=120_000).contains(&self.default_cron_timeout_ms) {
            return Err("defaultCronTimeoutMs must be between 1000 and 120000".into());
        }
        if !(1_000..=120_000).contains(&self.default_heartbeat_timeout_ms) {
            return Err("defaultHeartbeatTimeoutMs must be between 1000 and 120000".into());
        }
        let providers = provider_ids();
        if self.default_provider != "auto" && !providers.contains(&self.default_provider.as_str()) {
            return Err(
                "defaultProvider must be auto or one of the configured provider ids".into(),
            );
        }
        if self.default_models.len() > providers.len() {
            return Err("defaultModels accepts at most the configured provider count".into());
        }
        for (provider, model) in &mut self.default_models {
            if !providers.contains(&provider.as_str()) {
                return Err(format!("unsupported defaultModels key '{provider}'"));
            }
            let normalized_model = model.trim();
            if normalized_model.is_empty() || normalized_model.len() > 512 {
                return Err(format!("defaultModels.{provider} must contain 1–512 bytes"));
            }
            *model = normalized_model.to_string();
        }
        if self.provider_base_urls.len() > providers.len() {
            return Err("providerBaseUrls accepts at most the configured provider count".into());
        }
        for (provider, raw_url) in &self.provider_base_urls {
            if !providers.contains(&provider.as_str()) || provider == "webllm" {
                return Err(format!("unsupported providerBaseUrls key '{provider}'"));
            }
            let url = normalize_provider_base_url(raw_url).ok_or_else(|| {
                format!(
                    "providerBaseUrls.{provider} must be a credential-free https URL with a host (http only for a local endpoint)"
                )
            })?;
            if url.len() > 2_048 {
                return Err(format!(
                    "providerBaseUrls.{provider} exceeds the 2048 byte limit"
                ));
            }
        }

        if self.auto_routing.provider_order.len() > providers.len() {
            return Err("autoRouting.providerOrder has too many providers".into());
        }
        if self.default_provider == "auto" && self.auto_routing.provider_order.is_empty() {
            return Err(
                "autoRouting.providerOrder cannot be empty when defaultProvider is auto".into(),
            );
        }
        if self.auto_routing.max_fallbacks > 10 {
            return Err("autoRouting.maxFallbacks must be between 0 and 10".into());
        }
        let mut seen = std::collections::HashSet::new();
        for provider in &self.auto_routing.provider_order {
            if !providers.contains(&provider.as_str()) {
                return Err(format!("unsupported autoRouting provider '{provider}'"));
            }
            if !seen.insert(provider.as_str()) {
                return Err(format!(
                    "autoRouting.providerOrder contains duplicate '{provider}'"
                ));
            }
        }

        validate_model_map(
            &self.provider_model_protocols,
            "providerModelProtocols",
            providers,
            |provider, model, protocol| {
                if !protocol_supported_for_provider(provider, *protocol) {
                    return Err(format!("providerModelProtocols.{provider}.{model} uses an incompatible protocol '{}'", protocol.as_str()));
                }
                Ok(())
            },
        )?;
        validate_model_map(
            &self.provider_tool_capabilities,
            "providerToolCapabilities",
            providers,
            |provider, model, supported| {
                if provider == "aihorde" && *supported {
                    return Err(format!("providerToolCapabilities.{provider}.{model}: AI Horde's published OpenAI shim schema has no tools field"));
                }
                Ok(())
            },
        )?;
        validate_model_map(
            &self.provider_model_auth_requirements,
            "providerModelAuthRequirements",
            providers,
            |_, _, _| Ok(()),
        )?;
        validate_model_map(
            &self.provider_model_streaming_capabilities,
            "providerModelStreamingCapabilities",
            providers,
            |_, _, _| Ok(()),
        )?;
        validate_model_map(
            &self.provider_model_context_windows,
            "providerModelContextWindows",
            providers,
            |provider, model, window| {
                if !(4_096..=10_000_000).contains(window) {
                    return Err(format!(
                        "providerModelContextWindows.{provider}.{model} must be between 4096 and 10000000 tokens"
                    ));
                }
                Ok(())
            },
        )?;
        Ok(self)
    }
}

fn validate_model_map<T, F>(
    map: &HashMap<String, HashMap<String, T>>,
    field: &str,
    providers: &[&str],
    mut validate_value: F,
) -> Result<(), String>
where
    F: FnMut(&str, &str, &T) -> Result<(), String>,
{
    if map.len() > providers.len() {
        return Err(format!(
            "{field} accepts at most the configured provider count"
        ));
    }
    for (provider, models) in map {
        if !providers.contains(&provider.as_str()) {
            return Err(format!("unsupported {field} key '{provider}'"));
        }
        if models.len() > 256 {
            return Err(format!("{field}.{provider} accepts at most 256 models"));
        }
        for (model, value) in models {
            if model.trim().is_empty() || model.len() > 512 {
                return Err(format!(
                    "{field}.{provider} model id must contain 1–512 bytes"
                ));
            }
            validate_value(provider, model, value)?;
        }
    }
    Ok(())
}

/// Whether an http (cleartext) provider endpoint is a local one: loopback,
/// a private LAN address, or a local name. A local LLM (Ollama-style) has no
/// TLS and usually no real provider key; a public http endpoint would send
/// the key and the whole conversation in cleartext, so it is refused.
/// Link-local (169.254.0.0/16, cloud metadata), CGNAT and 0.0.0.0 are not
/// local for this purpose.
pub fn is_local_http_host(host: &str) -> bool {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private(),
        Ok(std::net::IpAddr::V6(ip)) => {
            ip.is_loopback() || (ip.segments()[0] & 0xfe00) == 0xfc00 // unique-local fc00::/7
        }
        Err(_) => false,
    }
}

/// Whether a redirect may be followed by a client that carries credentials.
/// Same origin only (host AND port), never https -> http: reqwest strips
/// Authorization on a cross-host hop but not custom key headers (x-api-key,
/// x-goog-api-key), a port change is another origin on the same host, and a
/// downgrade would put every header on the wire in cleartext. The one safe
/// port change is the http:80 -> https:443 upgrade.
pub fn redirect_allowed(previous: &reqwest::Url, next: &reqwest::Url) -> bool {
    let port_ok = previous.port_or_known_default() == next.port_or_known_default()
        || (previous.scheme() == "http"
            && previous.port_or_known_default() == Some(80)
            && next.scheme() == "https"
            && next.port_or_known_default() == Some(443));
    matches!(next.scheme(), "http" | "https")
        && previous.host_str() == next.host_str()
        && port_ok
        && !(previous.scheme() == "https" && next.scheme() == "http")
}

/// User-Agent sent on every provider HTTP request. Cloudflare-fronted
/// OpenAI-compatible gateways (e.g. Litol) reject requests with no
/// User-Agent (HTTP 403, error 1010); reqwest sends none by default.
pub const PROVIDER_USER_AGENT: &str = "MyApp/1.0 (native-agent)";

tokio::task_local! {
    /// Per-account User-Agent for the request currently running, so each
    /// account presents a stable, distinct device profile.
    pub static ACCOUNT_USER_AGENT: String;
}

/// Base builder for every provider HTTP client: User-Agent plus any extra
/// CA bundle named by the standard `SSL_CERT_FILE` environment variable
/// (the same variable curl/OpenSSL/Python honour). Corporate and sandbox
/// egress proxies terminate TLS with a private CA and publish it there;
/// reqwest's bundled webpki roots alone reject those certificates
/// (UnknownIssuer) and the request never leaves the machine. On mobile
/// the variable is unset, so behaviour is unchanged. A missing or
/// unparsable file is ignored rather than failing every request.
pub fn provider_client_builder() -> reqwest::ClientBuilder {
    use std::sync::OnceLock;
    static EXTRA_ROOTS: OnceLock<Vec<reqwest::Certificate>> = OnceLock::new();
    let roots = EXTRA_ROOTS.get_or_init(|| {
        std::env::var_os("SSL_CERT_FILE")
            .and_then(|path| std::fs::read(path).ok())
            .and_then(|pem| reqwest::Certificate::from_pem_bundle(&pem).ok())
            .unwrap_or_default()
    });
    let ua = ACCOUNT_USER_AGENT.try_with(|u| u.clone()).unwrap_or_else(|_| PROVIDER_USER_AGENT.to_string());
    let mut builder = reqwest::Client::builder().user_agent(ua);
    for root in roots {
        builder = builder.add_root_certificate(root.clone());
    }
    builder
}

/// Redirect policy for every client that sends a provider key.
pub fn credential_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        let previous = attempt.previous().last().cloned();
        match previous {
            Some(prev) if attempt.previous().len() < 5 && redirect_allowed(&prev, attempt.url()) => {
                attempt.follow()
            }
            _ => attempt.error("refusing a redirect that would carry credentials to another host or over cleartext"),
        }
    })
}

/// Match `workspace::provider_base_url`'s endpoint safety rules and strip a
/// trailing slash so provider paths are appended exactly once. https is
/// required, except http to a local endpoint (see `is_local_http_host`).
pub fn normalize_provider_base_url(raw: &str) -> Option<String> {
    let url = reqwest::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?;
    let scheme_ok = url.scheme() == "https"
        || (url.scheme() == "http" && is_local_http_host(host));
    if !scheme_ok
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    Some(url.as_str().trim_end_matches('/').to_string())
}

pub fn runtime_config_path(workspace_path: &str) -> PathBuf {
    let workspace = Path::new(workspace_path);
    workspace.parent().unwrap_or(workspace).join(FILE_NAME)
}

/// Read settings for a foreground or background run. Missing or invalid files
/// resolve to defaults; this file is tuning, not a prerequisite for startup.
pub fn load_agent_runtime_config(workspace_path: &str) -> AgentRuntimeConfig {
    let path = runtime_config_path(workspace_path);
    match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice::<AgentRuntimeConfig>(&bytes) {
            Ok(config) => match config.validate() {
                Ok(config) => config,
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "invalid native-agent runtime config; using defaults");
                    AgentRuntimeConfig::default()
                }
            },
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not parse native-agent runtime config; using defaults");
                AgentRuntimeConfig::default()
            }
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => AgentRuntimeConfig::default(),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "could not read native-agent runtime config; using defaults");
            AgentRuntimeConfig::default()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{normalize_provider_base_url, runtime_config_path, AgentRuntimeConfig};
    use std::path::Path;

    #[test]
    fn defaults_match_the_pinned_agent_generation() {
        let config = AgentRuntimeConfig::default();
        assert_eq!(config.temperature, 0.0);
        assert_eq!(config.max_tokens, 8_192);
        assert_eq!(config.default_max_turns, 25);
        assert_eq!(config.context_char_budget, 1_000_000);
        assert_eq!(config.context_token_budget, 0);
        assert_eq!(config.mcp_tool_timeout_ms, 30_000);
        assert_eq!(config.max_retries, 2);
        assert_eq!(config.base_retry_delay_ms, 2_000);
        assert_eq!(config.max_retry_delay_ms, 30_000);
        assert_eq!(config.default_cron_max_turns, 10);
        assert_eq!(config.default_heartbeat_max_turns, 5);
        // A new workspace starts on the no-cost "auto" router (Kilo-first free routing).
        assert_eq!(config.default_provider, "auto");
        assert_eq!(
            config.default_models.get("kilo").map(String::as_str),
            Some("kilo-auto/free")
        );
        assert_eq!(
            config.default_models.get("openrouter").map(String::as_str),
            Some("openrouter/free")
        );
        assert_eq!(
            config
                .auto_routing
                .provider_order
                .first()
                .map(String::as_str),
            Some("kilo")
        );
    }

    #[test]
    fn validates_and_normalizes_provider_and_model_defaults() {
        let mut config = AgentRuntimeConfig::default();
        config.default_provider = "openai".into();
        config
            .default_models
            .insert("openai".into(), "  gpt-example  ".into());
        let normalized = config.validate().unwrap();
        assert_eq!(normalized.default_provider, "openai");
        assert_eq!(
            normalized.default_models.get("openai").map(String::as_str),
            Some("gpt-example")
        );

        let mut config = AgentRuntimeConfig::default();
        config.default_provider = "unlisted-provider".into();
        assert!(config.validate().is_err());

        let mut config = AgentRuntimeConfig::default();
        config
            .default_models
            .insert("unlisted-provider".into(), "model".into());
        assert!(config.validate().is_err());
    }

    #[test]
    fn custom_provider_accepts_https_endpoint_and_context_window() {
        let mut config = AgentRuntimeConfig::default();
        config.default_provider = "custom".into();
        config
            .default_models
            .insert("custom".into(), "vendor/model".into());
        config.provider_base_urls.insert(
            "custom".into(),
            "https://gateway.example/v1".into(),
        );
        config
            .provider_model_context_windows
            .entry("custom".into())
            .or_default()
            .insert("vendor/model".into(), 131_072);
        config
            .provider_model_protocols
            .entry("custom".into())
            .or_default()
            .insert(
                "vendor/model".into(),
                crate::provider_catalog::ProviderProtocol::OpenAiChatCompletions,
            );
        assert!(config.clone().validate().is_ok());

        // A local http endpoint (Ollama-style) is allowed for custom too.
        config
            .provider_base_urls
            .insert("custom".into(), "http://localhost:11434/v1".into());
        assert!(config.clone().validate().is_ok());

        // Public http would send the custom key in cleartext: rejected.
        config
            .provider_base_urls
            .insert("custom".into(), "http://gateway.example/v1".into());
        assert!(config.clone().validate().is_err());

        // Only the OpenAI Chat Completions protocol is compatible.
        config
            .provider_base_urls
            .insert("custom".into(), "https://gateway.example/v1".into());
        config
            .provider_model_protocols
            .entry("custom".into())
            .or_default()
            .insert(
                "vendor/model".into(),
                crate::provider_catalog::ProviderProtocol::OpenAiResponses,
            );
        assert!(config.validate().is_err());
    }

    #[test]
    fn validates_model_auth_and_streaming_metadata_maps() {
        let mut config = AgentRuntimeConfig::default();
        config
            .provider_model_auth_requirements
            .entry("llm7".into())
            .or_default()
            .insert("model-pro".into(), true);
        config
            .provider_model_streaming_capabilities
            .entry("llm7".into())
            .or_default()
            .insert("model-pro".into(), false);
        assert!(config.clone().validate().is_ok());

        config
            .provider_model_auth_requirements
            .insert("unlisted".into(), Default::default());
        assert!(config.validate().is_err());
    }

    #[test]
    fn validates_explicit_model_context_windows() {
        let mut config = AgentRuntimeConfig::default();
        config
            .provider_model_context_windows
            .entry("openrouter".into())
            .or_default()
            .insert("qwen/qwen-3.8-27b:free".into(), 131_072);
        assert!(config.clone().validate().is_ok());
        // JSON round-trip uses the camelCase field the bench writes.
        let json = serde_json::to_string(&config).unwrap();
        assert!(json.contains("providerModelContextWindows"), "{json}");

        config
            .provider_model_context_windows
            .entry("openrouter".into())
            .or_default()
            .insert("tiny".into(), 100);
        assert!(config.validate().is_err());
    }

    #[test]
    fn rejects_out_of_range_or_non_finite_tunables() {
        let mut config = AgentRuntimeConfig::default();
        config.temperature = f64::NAN;
        assert!(config.validate().is_err());
        let mut config = AgentRuntimeConfig::default();
        config.max_tokens = 0;
        assert!(config.validate().is_err());
        let mut config = AgentRuntimeConfig::default();
        config.base_retry_delay_ms = 5_000;
        config.max_retry_delay_ms = 4_999;
        assert!(config.validate().is_err());
    }

    #[test]
    fn only_safe_provider_endpoint_forms_are_accepted() {
        assert_eq!(
            normalize_provider_base_url("https://gateway.example/v1/"),
            Some("https://gateway.example/v1".into())
        );
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user:secret@example.com",
            "https://example.com/?token=secret",
            "https://example.com/#fragment",
        ] {
            assert!(normalize_provider_base_url(bad).is_none(), "accepted {bad}");
        }
    }

    #[test]
    fn http_provider_urls_are_only_for_local_endpoints() {
        // Local LLM endpoints (Ollama-style) keep working over http.
        for ok in [
            "http://localhost:11434/v1",
            "http://127.0.0.1:11434",
            "http://192.168.1.20:11434/v1",
            "http://10.0.0.5:8080",
            "http://172.16.0.9:8080",
            "http://[::1]:11434",
            "http://my-pc.local:11434",
            "https://gateway.example/v1",
        ] {
            assert!(normalize_provider_base_url(ok).is_some(), "rejected {ok}");
        }
        // A public http endpoint would send the provider key in cleartext.
        for bad in [
            "http://gateway.example/v1",
            "http://8.8.8.8/v1",
            "http://169.254.169.254/latest/meta-data",
            "http://0.0.0.0:11434",
            "http://100.64.0.1:11434",
        ] {
            assert!(normalize_provider_base_url(bad).is_none(), "accepted {bad}");
        }
    }

    #[test]
    fn credential_redirects_never_downgrade_or_change_host() {
        use super::redirect_allowed;
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        assert!(redirect_allowed(&u("https://api.example/v1"), &u("https://api.example/v2")));
        assert!(redirect_allowed(&u("http://127.0.0.1:11434/v1"), &u("http://127.0.0.1:11434/v2")));
        // https -> http would carry Authorization/x-api-key in cleartext.
        assert!(!redirect_allowed(&u("https://api.example/v1"), &u("http://api.example/v1")));
        // Cross-host would carry custom key headers reqwest does not strip.
        assert!(!redirect_allowed(&u("https://api.example/v1"), &u("https://other.example/v1")));
        assert!(!redirect_allowed(&u("https://api.example/v1"), &u("file:///etc/passwd")));
        // A port change is another origin: x-api-key must not follow it.
        assert!(!redirect_allowed(&u("https://api.example/v1"), &u("https://api.example:8443/v1")));
        assert!(!redirect_allowed(&u("https://api.example:8443/v1"), &u("https://api.example/v1")));
        assert!(!redirect_allowed(&u("http://127.0.0.1:11434/v1"), &u("http://127.0.0.1:9999/v1")));
        // Explicit default port is the same origin; a non-default port kept
        // across the hop is too.
        assert!(redirect_allowed(&u("https://api.example/v1"), &u("https://api.example:443/v2")));
        assert!(redirect_allowed(&u("https://api.example:8443/v1"), &u("https://api.example:8443/v2")));
        // The one port change that is safe: http:80 -> https:443 upgrade.
        assert!(redirect_allowed(&u("http://api.example/v1"), &u("https://api.example/v1")));
        assert!(redirect_allowed(&u("http://api.example:80/v1"), &u("https://api.example:443/v1")));
        assert!(!redirect_allowed(&u("http://api.example:8080/v1"), &u("https://api.example/v1")));
        assert!(!redirect_allowed(&u("http://api.example/v1"), &u("https://api.example:8443/v1")));
    }

    #[test]
    fn config_file_is_outside_the_agent_workspace() {
        let path = runtime_config_path("/app/files/agent/workspace");
        assert_eq!(
            path,
            Path::new("/app/files/agent/.native-agent-runtime.json")
        );
    }
}
