//! Auto-routing engine: routing groups (OmniRoute-style combos), dynamic
//! model candidates, algorithm ordering, and real-cost accounting.
//!
//! A *group* is a named, persisted routing policy: an algorithm, capability
//! requirements, and member targets (`provider` + optional `accountId` +
//! optional `model`). Empty members mean "every connected account's dynamic
//! catalog" — that is how the builtin groups (cheapest / strongest / coding /
//! long-context / fastest) work before the user customizes them.
//!
//! Honesty rules, same as the rest of the engine:
//! * Price, context and capabilities come from the provider's own catalog
//!   (`metadataSource: "server"`), a separate public catalog (`"catalog"`),
//!   or a predefined fallback list (`"fallback"`). Unknown stays unknown:
//!   an unpriced model is never treated as free, and a model whose tool /
//!   vision / reasoning support is unreported does not satisfy a requirement
//!   for it.
//! * Ordering uses observed data only: server price, ledger latency /
//!   success / usage counts, account cooldowns. Cold-start candidates carry
//!   explicit unknown penalties, not invented scores.
//! * The Free Router (`provider: "auto"`) is untouched: groups are selected
//!   explicitly as `group:<id>`, a specific account+model as
//!   `pin:<provider>[@<accountId>]/<model>`.

use crate::auth::{self, AccountSnapshot};
use crate::context_tree::request_log::{self, RouteStats};
use crate::provider_catalog::{self, ProviderModelInfo};
use crate::runtime_config::AgentRuntimeConfig;
use crate::types::TokenUsage;
use crate::NativeAgentError;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;

const FILE_NAME: &str = ".native-agent-routing.json";
pub const MAX_GROUPS: usize = 32;
pub const MAX_MEMBERS: usize = 64;
/// Bounds on dynamic expansion so one huge catalog cannot flood a turn.
pub const MAX_CANDIDATES: usize = 96;
const MAX_MODELS_PER_MEMBER: usize = 48;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoutingAlgorithm {
    Cheapest,
    Fastest,
    RoundRobin,
    LeastUsed,
    FillFirst,
    Priority,
}

impl RoutingAlgorithm {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cheapest => "cheapest",
            Self::Fastest => "fastest",
            Self::RoundRobin => "round-robin",
            Self::LeastUsed => "least-used",
            Self::FillFirst => "fill-first",
            Self::Priority => "priority",
        }
    }
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "cheapest" => Some(Self::Cheapest),
            "fastest" => Some(Self::Fastest),
            "round-robin" => Some(Self::RoundRobin),
            "least-used" => Some(Self::LeastUsed),
            "fill-first" => Some(Self::FillFirst),
            "priority" => Some(Self::Priority),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CapabilityRequirements {
    pub tools: bool,
    pub vision: bool,
    pub reasoning: bool,
    /// Minimum catalog-reported context window. Unknown context never
    /// satisfies a minimum.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_context_tokens: Option<u64>,
}

/// One member of a group: a provider, optionally one specific account,
/// optionally one specific model. Provider-only = every enabled account x
/// every dynamic-catalog model of that provider.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RouteTarget {
    pub provider: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Lower wins under priority/fill-first ordering; member order breaks ties.
    pub priority: i64,
}

impl Default for RouteTarget {
    fn default() -> Self {
        Self {
            provider: String::new(),
            account_id: None,
            model: None,
            priority: 0,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RoutingGroup {
    pub id: String,
    pub name: String,
    pub builtin: bool,
    pub algorithm: RoutingAlgorithm,
    /// Empty = dynamic pool of every connected/anonymous provider.
    pub members: Vec<RouteTarget>,
    pub requirements: CapabilityRequirements,
    pub enabled: bool,
}

impl Default for RoutingGroup {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            builtin: false,
            algorithm: RoutingAlgorithm::Priority,
            members: Vec::new(),
            requirements: CapabilityRequirements::default(),
            enabled: true,
        }
    }
}

fn builtin(
    id: &str,
    name: &str,
    algorithm: RoutingAlgorithm,
    requirements: CapabilityRequirements,
) -> RoutingGroup {
    RoutingGroup {
        id: id.into(),
        name: name.into(),
        builtin: true,
        algorithm,
        members: Vec::new(),
        requirements,
        enabled: true,
    }
}

/// The five builtin groups. Requirements are defaults the user can edit;
/// members start empty (dynamic pool) and can be pinned down per group.
pub fn builtin_groups() -> Vec<RoutingGroup> {
    vec![
        builtin(
            "cheapest",
            "Cheapest",
            RoutingAlgorithm::Cheapest,
            CapabilityRequirements {
                tools: true,
                ..Default::default()
            },
        ),
        builtin(
            "strongest",
            "Strongest",
            RoutingAlgorithm::Priority,
            CapabilityRequirements {
                tools: true,
                reasoning: true,
                min_context_tokens: Some(128_000),
                ..Default::default()
            },
        ),
        builtin(
            "coding",
            "Coding",
            RoutingAlgorithm::Priority,
            CapabilityRequirements {
                tools: true,
                reasoning: true,
                min_context_tokens: Some(64_000),
                ..Default::default()
            },
        ),
        builtin(
            "long-context",
            "Long Context",
            RoutingAlgorithm::Priority,
            CapabilityRequirements {
                tools: true,
                min_context_tokens: Some(200_000),
                ..Default::default()
            },
        ),
        builtin(
            "fastest",
            "Fastest",
            RoutingAlgorithm::Fastest,
            CapabilityRequirements {
                tools: true,
                ..Default::default()
            },
        ),
    ]
}

pub fn is_builtin_id(id: &str) -> bool {
    builtin_groups().iter().any(|g| g.id == id)
}

// ── Persistence ─────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RoutingFile {
    version: u32,
    /// Stored groups: custom groups plus user-edited builtin overrides.
    groups: Vec<RoutingGroup>,
    /// Round-robin cursor per group id (advanced on each real selection).
    round_robin: HashMap<String, u64>,
    /// Last candidate that succeeded per group id, `provider|account|model`.
    last_known_good: HashMap<String, String>,
}

pub fn routing_path(workspace_path: &str) -> PathBuf {
    crate::config_store::default_config_path(workspace_path).with_file_name(FILE_NAME)
}

fn load_file(workspace_path: &str) -> RoutingFile {
    crate::json_store::read_json(&routing_path(workspace_path)).unwrap_or_default()
}

fn save_file(workspace_path: &str, file: &RoutingFile) -> Result<(), NativeAgentError> {
    let raw = serde_json::to_string_pretty(file)
        .map_err(|e| NativeAgentError::Agent { msg: e.to_string() })?;
    crate::json_store::write_atomic(&routing_path(workspace_path), raw.as_bytes())?;
    Ok(())
}

/// All groups: builtins (with stored overrides applied) then custom groups.
pub fn list_groups(workspace_path: &str) -> Vec<RoutingGroup> {
    let file = load_file(workspace_path);
    let mut out: Vec<RoutingGroup> = builtin_groups()
        .into_iter()
        .map(|builtin| {
            file.groups
                .iter()
                .find(|g| g.id == builtin.id)
                .cloned()
                .map(|mut stored| {
                    stored.builtin = true;
                    stored
                })
                .unwrap_or(builtin)
        })
        .collect();
    for group in file.groups {
        if !is_builtin_id(&group.id) {
            out.push(group);
        }
    }
    out
}

pub fn get_group(workspace_path: &str, id: &str) -> Option<RoutingGroup> {
    list_groups(workspace_path).into_iter().find(|g| g.id == id)
}

fn valid_group_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
}

pub fn validate_group(group: &RoutingGroup) -> Result<(), String> {
    if !valid_group_id(&group.id) {
        return Err("group id must be 1-64 chars of a-z, 0-9, '-' or '_'".into());
    }
    if group.name.trim().is_empty() || group.name.len() > 128 {
        return Err("group name must contain 1-128 bytes".into());
    }
    if group.members.len() > MAX_MEMBERS {
        return Err(format!("a group accepts at most {MAX_MEMBERS} members"));
    }
    if let Some(min) = group.requirements.min_context_tokens {
        if !(1_024..=10_000_000).contains(&min) {
            return Err("minContextTokens must be between 1024 and 10000000".into());
        }
    }
    for member in &group.members {
        if let Some(reason) = crate::oauth_chat::unsupported_reason(&member.provider) {
            return Err(format!("{}: {reason}", member.provider));
        }
        if provider_catalog::provider_spec(&member.provider).is_none() {
            return Err(format!(
                "unsupported member provider '{}' (routing members must be chat-routable providers)",
                member.provider
            ));
        }
        if let Some(account) = &member.account_id {
            if account.trim().is_empty() || account.len() > 256 {
                return Err("member accountId must contain 1-256 bytes".into());
            }
        }
        if let Some(model) = &member.model {
            if model.trim().is_empty() || model.len() > 512 {
                return Err("member model must contain 1-512 bytes".into());
            }
        }
    }
    Ok(())
}

/// Create (`create_only`) or replace a group. Builtins may be edited but
/// keep `builtin: true`; use [`reset_group`] to restore defaults.
pub fn upsert_group(
    workspace_path: &str,
    mut group: RoutingGroup,
    create_only: bool,
) -> Result<Vec<RoutingGroup>, NativeAgentError> {
    validate_group(&group).map_err(|msg| NativeAgentError::Agent { msg })?;
    group.builtin = is_builtin_id(&group.id);
    let path = routing_path(workspace_path);
    crate::json_store::with_path_lock(&path, || {
        let mut file = load_file(workspace_path);
        let exists = list_groups(workspace_path).iter().any(|g| g.id == group.id);
        if create_only && exists {
            return Err(NativeAgentError::Agent {
                msg: format!("routing group '{}' already exists", group.id),
            });
        }
        if !exists && list_groups(workspace_path).len() >= MAX_GROUPS {
            return Err(NativeAgentError::Agent {
                msg: format!("at most {MAX_GROUPS} routing groups"),
            });
        }
        file.groups.retain(|g| g.id != group.id);
        file.groups.push(group);
        save_file(workspace_path, &file)?;
        Ok(list_groups(workspace_path))
    })
}

pub fn delete_group(workspace_path: &str, id: &str) -> Result<Vec<RoutingGroup>, NativeAgentError> {
    if is_builtin_id(id) {
        return Err(NativeAgentError::Agent {
            msg: format!("builtin group '{id}' cannot be deleted; disable or reset it instead"),
        });
    }
    let path = routing_path(workspace_path);
    crate::json_store::with_path_lock(&path, || {
        let mut file = load_file(workspace_path);
        let before = file.groups.len();
        file.groups.retain(|g| g.id != id);
        if file.groups.len() == before {
            return Err(NativeAgentError::Agent {
                msg: format!("routing group '{id}' not found"),
            });
        }
        file.round_robin.remove(id);
        file.last_known_good.remove(id);
        save_file(workspace_path, &file)?;
        Ok(list_groups(workspace_path))
    })
}

/// Drop a stored builtin override, restoring the shipped defaults.
pub fn reset_group(workspace_path: &str, id: &str) -> Result<Vec<RoutingGroup>, NativeAgentError> {
    if !is_builtin_id(id) {
        return Err(NativeAgentError::Agent {
            msg: format!("'{id}' is not a builtin group"),
        });
    }
    let path = routing_path(workspace_path);
    crate::json_store::with_path_lock(&path, || {
        let mut file = load_file(workspace_path);
        file.groups.retain(|g| g.id != id);
        save_file(workspace_path, &file)?;
        Ok(list_groups(workspace_path))
    })
}

pub fn round_robin_cursor(workspace_path: &str, group_id: &str) -> u64 {
    load_file(workspace_path)
        .round_robin
        .get(group_id)
        .copied()
        .unwrap_or(0)
}

/// Advance and return the cursor. Called once per real (non-preview)
/// round-robin selection so consecutive turns rotate.
pub fn advance_round_robin(workspace_path: &str, group_id: &str) -> u64 {
    let path = routing_path(workspace_path);
    crate::json_store::with_path_lock(&path, || {
        let mut file = load_file(workspace_path);
        let cursor = file.round_robin.entry(group_id.to_string()).or_insert(0);
        let current = *cursor;
        *cursor = cursor.wrapping_add(1);
        let _ = save_file(workspace_path, &file);
        current
    })
}

pub fn last_known_good(workspace_path: &str, group_id: &str) -> Option<String> {
    load_file(workspace_path)
        .last_known_good
        .get(group_id)
        .cloned()
}

pub fn record_last_known_good(workspace_path: &str, group_id: &str, candidate_key: &str) {
    let path = routing_path(workspace_path);
    crate::json_store::with_path_lock(&path, || {
        let mut file = load_file(workspace_path);
        if file.last_known_good.get(group_id).map(String::as_str) != Some(candidate_key) {
            file.last_known_good
                .insert(group_id.to_string(), candidate_key.to_string());
            let _ = save_file(workspace_path, &file);
        }
    })
}

// ── Provider-string forms ───────────────────────────────────────────────────

/// `group:<id>` selects a routing group as the message provider.
pub fn parse_group_provider(raw: &str) -> Option<&str> {
    raw.strip_prefix("group:").filter(|id| valid_group_id(id))
}

/// `pin:<provider>[@<accountId>]/<model>` pins one account+model. The model
/// may itself contain slashes; the account id may not contain `@` or `/`
/// (stored account ids never do).
pub fn parse_pin_provider(raw: &str) -> Option<RouteTarget> {
    let rest = raw.strip_prefix("pin:")?;
    let (head, model) = rest.split_once('/')?;
    if model.trim().is_empty() || model.len() > 512 {
        return None;
    }
    let (provider, account_id) = match head.split_once('@') {
        Some((provider, account)) if !account.is_empty() => {
            (provider, Some(account.to_string()))
        }
        _ => (head, None),
    };
    if provider_catalog::provider_spec(provider).is_none() {
        return None;
    }
    Some(RouteTarget {
        provider: provider.to_string(),
        account_id,
        model: Some(model.to_string()),
        priority: 0,
    })
}

pub fn pin_provider_string(target: &RouteTarget) -> String {
    match (&target.account_id, &target.model) {
        (Some(account), Some(model)) => format!("pin:{}@{}/{}", target.provider, account, model),
        (None, Some(model)) => format!("pin:{}/{}", target.provider, model),
        _ => format!("pin:{}", target.provider),
    }
}

// ── Cost ────────────────────────────────────────────────────────────────────

/// Blended price for ordering: input-heavy agent traffic, 3:1 in:out.
/// Included-in-plan / local routes have no per-token charge, so they
/// order as zero; `None` only when the price is truly unknown.
pub fn blended_price(info: &ProviderModelInfo) -> Option<f64> {
    if crate::provider_catalog::is_included_plan_source(info.price_source.as_deref()) {
        return Some(0.0);
    }
    match (
        info.input_price_per_million_usd,
        info.output_price_per_million_usd,
    ) {
        (Some(input), Some(output)) => Some((3.0 * input + output) / 4.0),
        _ => None,
    }
}

/// Real cost of one request: reported usage x price (server/catalog
/// first, labelled public list price otherwise). Subscription/OAuth,
/// web-cookie and local routes are included in plan: known $0 per-token
/// charge, labelled by source, never "unknown" and never counted as a
/// free API model. A partial price cannot price a request, so cost stays
/// unknown and labelled. Cache tokens are priced at the plain input rate
/// (providers report cache splits inconsistently and catalogs rarely
/// price them), so this is an upper bound when cache reads are included
/// in input tokens.
pub fn compute_cost(
    input_price_per_million_usd: Option<f64>,
    output_price_per_million_usd: Option<f64>,
    price_source: Option<&str>,
    usage: &TokenUsage,
) -> (Option<f64>, String) {
    if crate::provider_catalog::is_included_plan_source(price_source) {
        return (Some(0.0), price_source.unwrap().to_string());
    }
    match (input_price_per_million_usd, output_price_per_million_usd) {
        (Some(input), Some(output)) => {
            let cost = usage.input_tokens as f64 * input / 1_000_000.0
                + usage.output_tokens as f64 * output / 1_000_000.0;
            (Some(cost), price_source.unwrap_or("server").to_string())
        }
        _ => (None, "unknown".to_string()),
    }
}

// ── Candidates ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct Candidate {
    pub provider: String,
    pub account_id: Option<String>,
    pub account_label: Option<String>,
    pub model: String,
    pub info: ProviderModelInfo,
    pub member_index: usize,
    pub priority: i64,
    /// Stored account use counter (0 for anonymous routes).
    pub account_use_count: i64,
    pub cooldown_until: i64,
    pub stats: Option<RouteStats>,
}

impl Candidate {
    pub fn key(&self) -> String {
        format!(
            "{}|{}|{}",
            self.provider,
            self.account_id.as_deref().unwrap_or(""),
            self.model
        )
    }
    pub fn cooling_down(&self, now_secs: i64) -> bool {
        self.cooldown_until > now_secs
    }
    fn attempts(&self) -> u64 {
        self.stats
            .as_ref()
            .map(|s| s.attempts)
            .unwrap_or_else(|| self.account_use_count.max(0) as u64)
    }
    fn success_rate(&self) -> Option<f64> {
        self.stats.as_ref().and_then(RouteStats::success_rate)
    }
    fn avg_latency_ms(&self) -> Option<f64> {
        self.stats.as_ref().and_then(|s| s.avg_latency_ms)
    }
    /// Repeatedly failing routes sink below healthy ones in every algorithm;
    /// they are demoted, not deleted, so a group of one still tries.
    fn health_tier(&self) -> u8 {
        match (self.attempts(), self.success_rate()) {
            (attempts, Some(rate)) if attempts >= 4 && rate < 0.5 => 1,
            _ => 0,
        }
    }
    pub fn to_json(&self, now_secs: i64) -> serde_json::Value {
        serde_json::json!({
            "provider": self.provider,
            "accountId": self.account_id,
            "accountLabel": self.account_label,
            "model": self.model,
            "name": self.info.name,
            "contextLength": self.info.context_length,
            "maxOutputTokens": self.info.max_output_tokens,
            "inputPricePerMillionUsd": self.info.input_price_per_million_usd,
            "outputPricePerMillionUsd": self.info.output_price_per_million_usd,
            "priceSource": self.info.price_source,
            "metadataSource": self.info.metadata_source,
            "toolCalling": self.info.tool_calling,
            "vision": self.info.vision,
            "reasoning": self.info.reasoning,
            "isFree": self.info.is_free,
            "authRequired": self.info.auth_required,
            "coolingDown": self.cooling_down(now_secs),
            "cooldownUntil": self.cooldown_until,
            "attempts": self.attempts(),
            "successRate": self.success_rate(),
            "avgLatencyMs": self.avg_latency_ms(),
            "pin": pin_provider_string(&RouteTarget {
                provider: self.provider.clone(),
                account_id: self.account_id.clone(),
                model: Some(self.model.clone()),
                priority: 0,
            }),
        })
    }
}

/// Capability gate. Unknown (`None`) never satisfies a requirement.
pub fn meets_requirements(
    info: &ProviderModelInfo,
    requirements: &CapabilityRequirements,
    runtime_tools_required: bool,
) -> Result<(), String> {
    if (requirements.tools || runtime_tools_required) && info.tool_calling != Some(true) {
        return Err(format!(
            "tool calling {}",
            if info.tool_calling == Some(false) {
                "unsupported"
            } else {
                "unreported by catalog"
            }
        ));
    }
    if requirements.vision && info.vision != Some(true) {
        return Err("vision unreported/unsupported".into());
    }
    if requirements.reasoning && info.reasoning != Some(true) {
        return Err("reasoning unreported/unsupported".into());
    }
    if let Some(min) = requirements.min_context_tokens {
        match info.context_length {
            Some(context) if context >= min => {}
            Some(context) => return Err(format!("context {context} < required {min}")),
            None => return Err("context length unreported".into()),
        }
    }
    Ok(())
}

/// Dynamic-pool ordering bias for the builtin priority groups, applied when
/// members are empty. This is a heuristic over catalog facts (reasoning,
/// context, price), labelled as such — not a benchmark claim.
fn pool_bias(group_id: &str, candidate: &Candidate) -> (i64, i64, i64) {
    let context = candidate.info.context_length.unwrap_or(0) as i64;
    let price_milli = blended_price(&candidate.info)
        .map(|p| (p * 1000.0) as i64)
        .unwrap_or(-1);
    let reasoning = i64::from(candidate.info.reasoning == Some(true));
    match group_id {
        // Strongest/coding: reasoning first, then context, then price
        // (pricier tiers are the vendor's stronger models; unknown last).
        "strongest" | "coding" => (-reasoning, -context, -price_milli),
        "long-context" => (-context, -reasoning, -price_milli),
        _ => (0, 0, 0),
    }
}

/// Order candidates by algorithm. Pure: same inputs, same order (round-robin
/// cursor and last-known-good are inputs, advanced/recorded by callers).
pub fn order_candidates(
    mut candidates: Vec<Candidate>,
    group: &RoutingGroup,
    round_robin_cursor: u64,
    last_known_good: Option<&str>,
    now_secs: i64,
) -> Vec<Candidate> {
    let dynamic_pool = group.members.is_empty();
    let bias = |c: &Candidate| {
        if dynamic_pool {
            pool_bias(&group.id, c)
        } else {
            (0, 0, 0)
        }
    };
    let tail = |c: &Candidate| {
        (
            c.priority,
            c.member_index,
            c.provider.clone(),
            c.model.clone(),
            c.account_id.clone().unwrap_or_default(),
        )
    };
    match group.algorithm {
        RoutingAlgorithm::Cheapest => candidates.sort_by(|a, b| {
            let key = |c: &Candidate| {
                (
                    c.cooling_down(now_secs),
                    c.health_tier(),
                    blended_price(&c.info).is_none(),
                )
            };
            key(a)
                .cmp(&key(b))
                .then_with(|| {
                    blended_price(&a.info)
                        .unwrap_or(f64::MAX)
                        .partial_cmp(&blended_price(&b.info).unwrap_or(f64::MAX))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    a.avg_latency_ms()
                        .unwrap_or(f64::MAX)
                        .partial_cmp(&b.avg_latency_ms().unwrap_or(f64::MAX))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| tail(a).cmp(&tail(b)))
        }),
        RoutingAlgorithm::Fastest => candidates.sort_by(|a, b| {
            // Unobserved latency is a 45s penalty: known-fast beats unknown,
            // unknown beats known-slow.
            let latency = |c: &Candidate| c.avg_latency_ms().unwrap_or(45_000.0);
            (a.cooling_down(now_secs), a.health_tier())
                .cmp(&(b.cooling_down(now_secs), b.health_tier()))
                .then_with(|| {
                    latency(a)
                        .partial_cmp(&latency(b))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| {
                    blended_price(&a.info)
                        .unwrap_or(f64::MAX)
                        .partial_cmp(&blended_price(&b.info).unwrap_or(f64::MAX))
                        .unwrap_or(std::cmp::Ordering::Equal)
                })
                .then_with(|| tail(a).cmp(&tail(b)))
        }),
        RoutingAlgorithm::LeastUsed => candidates.sort_by(|a, b| {
            (a.cooling_down(now_secs), a.health_tier(), a.attempts())
                .cmp(&(b.cooling_down(now_secs), b.health_tier(), b.attempts()))
                .then_with(|| {
                    a.stats
                        .as_ref()
                        .map(|s| s.last_at_ms)
                        .unwrap_or(0)
                        .cmp(&b.stats.as_ref().map(|s| s.last_at_ms).unwrap_or(0))
                })
                .then_with(|| tail(a).cmp(&tail(b)))
        }),
        RoutingAlgorithm::Priority | RoutingAlgorithm::FillFirst | RoutingAlgorithm::RoundRobin => {
            candidates.sort_by(|a, b| {
                (a.cooling_down(now_secs), a.health_tier(), a.priority, bias(a))
                    .cmp(&(b.cooling_down(now_secs), b.health_tier(), b.priority, bias(b)))
                    .then_with(|| tail(a).cmp(&tail(b)))
            });
            if group.algorithm == RoutingAlgorithm::RoundRobin && !candidates.is_empty() {
                // Rotate only among non-cooling candidates when any exist.
                let live = candidates
                    .iter()
                    .take_while(|c| !c.cooling_down(now_secs))
                    .count();
                let span = if live > 0 { live } else { candidates.len() };
                let shift = (round_robin_cursor % span as u64) as usize;
                candidates[..span].rotate_left(shift);
            }
        }
    }
    // Last-known-good stickiness: fill-first exhausts the working route, and
    // strongest/coding keep the model that just worked (cache/context
    // continuity) until it fails or cools down.
    let sticky = group.algorithm == RoutingAlgorithm::FillFirst
        || matches!(group.id.as_str(), "strongest" | "coding");
    if sticky {
        if let Some(lkg) = last_known_good {
            if let Some(pos) = candidates
                .iter()
                .position(|c| c.key() == lkg && !c.cooling_down(now_secs))
            {
                let chosen = candidates.remove(pos);
                candidates.insert(0, chosen);
            }
        }
    }
    candidates.truncate(MAX_CANDIDATES);
    candidates
}

/// Providers usable without a stored account: documented anonymous tiers.
/// Per-model `authRequired` from the catalog still filters paid models.
fn anonymous_capable(provider: &str) -> bool {
    match provider_catalog::provider_spec(provider) {
        Some(spec) => !spec.chat_requires_auth || matches!(provider, "kilo" | "llm7"),
        None => false,
    }
}

/// Expand a group into ordered candidates from connected accounts + dynamic
/// catalogs. Returns the candidates and human-readable skip reasons (capped)
/// so the UI can explain an empty group instead of showing nothing.
pub async fn resolve_candidates(
    workspace_path: &str,
    auth_profiles_path: &str,
    db_path: Option<&str>,
    runtime: &AgentRuntimeConfig,
    group: &RoutingGroup,
    runtime_tools_required: bool,
    force_refresh: bool,
) -> (Vec<Candidate>, Vec<String>) {
    let mut skipped: Vec<String> = Vec::new();
    let mut note = |reason: String| {
        if skipped.len() < 24 && !skipped.contains(&reason) {
            skipped.push(reason);
        }
    };
    if !group.enabled {
        note(format!("group '{}' is disabled", group.id));
        return (Vec::new(), skipped);
    }
    let members: Vec<RouteTarget> = if group.members.is_empty() {
        let mut providers = auth::connected_providers(auth_profiles_path);
        for id in provider_catalog::provider_ids() {
            if anonymous_capable(id) && !providers.iter().any(|p| p == id) {
                providers.push(id.to_string());
            }
        }
        providers
            .into_iter()
            .map(|provider| RouteTarget {
                provider,
                ..Default::default()
            })
            .collect()
    } else {
        group.members.clone()
    };

    let stats: Vec<RouteStats> = db_path
        .and_then(|path| crate::db::open_db(path).ok())
        .map(|conn| request_log::route_stats(&conn))
        .unwrap_or_default();
    let find_stats = |provider: &str, account: Option<&str>, model: &str| {
        stats
            .iter()
            .find(|s| {
                s.provider == provider
                    && s.model == model
                    && s.account_id.as_deref() == account
            })
            .cloned()
            .or_else(|| {
                // Pre-routing ledger rows have no account; still usable as
                // provider+model evidence.
                stats
                    .iter()
                    .find(|s| s.provider == provider && s.model == model && s.account_id.is_none())
                    .cloned()
            })
    };

    let mut candidates: Vec<Candidate> = Vec::new();
    // One catalog fetch per provider, shared across members/accounts.
    let mut catalogs: HashMap<String, Vec<ProviderModelInfo>> = HashMap::new();
    for (member_index, member) in members.iter().enumerate() {
        let provider = member.provider.as_str();
        if let Some(reason) = crate::oauth_chat::unsupported_reason(provider) {
            note(format!("{provider}: {reason}"));
            continue;
        }
        let accounts: Vec<Option<AccountSnapshot>> = match &member.account_id {
            Some(account_id) => {
                match auth::accounts_snapshot(auth_profiles_path, provider)
                    .into_iter()
                    .find(|a| &a.id == account_id)
                {
                    Some(account) if account.enabled => vec![Some(account)],
                    Some(_) => {
                        note(format!("{provider}: pinned account is disabled"));
                        continue;
                    }
                    None => {
                        note(format!("{provider}: pinned account not found"));
                        continue;
                    }
                }
            }
            None => {
                let enabled: Vec<AccountSnapshot> =
                    auth::accounts_snapshot(auth_profiles_path, provider)
                        .into_iter()
                        .filter(|a| a.enabled)
                        .collect();
                if enabled.is_empty() {
                    vec![None]
                } else {
                    enabled.into_iter().map(Some).collect()
                }
            }
        };

        if !catalogs.contains_key(provider) {
            // Peek (no use counted) with the first enabled account's key so
            // account-scoped catalogs resolve; anonymous when none exists.
            let peek_account = auth::accounts_snapshot(auth_profiles_path, provider)
                .into_iter()
                .find(|a| a.enabled);
            let peek_key = peek_account.as_ref().and_then(|account| {
                auth::select_account_token(auth_profiles_path, provider, &account.id, false)
                    .ok()
                    .flatten()
                    .map(|(key, _, _)| key)
            });
            let peek_metadata = auth::account_metadata(
                auth_profiles_path,
                provider,
                peek_account.as_ref().map(|a| a.id.as_str()),
            );
            let (models, error) = provider_catalog::list_models_or_fallback_with_metadata(
                provider,
                peek_key.as_deref(),
                &peek_metadata,
                runtime,
                workspace_path,
                force_refresh,
            )
            .await;
            if let Some(error) = error {
                note(format!(
                    "{provider}: catalog fetch failed, using labelled fallback ({error})"
                ));
            }
            catalogs.insert(provider.to_string(), models);
        }
        let catalog = catalogs.get(provider).cloned().unwrap_or_default();

        let models: Vec<ProviderModelInfo> = match &member.model {
            Some(model) => match catalog.iter().find(|m| &m.id == model) {
                Some(info) => vec![info.clone()],
                None => {
                    // Pinned model absent from the catalog: keep it routable
                    // with fallback-labelled, mostly-unknown metadata.
                    let (tools, tools_source) =
                        provider_catalog::tool_capability(provider, model, runtime);
                    let oauth_fallback = crate::oauth_chat::fallback_model(provider, model);
                    vec![ProviderModelInfo {
                        id: model.clone(),
                        name: oauth_fallback
                            .map(|m| m.name.to_string())
                            .unwrap_or_else(|| model.clone()),
                        description: None,
                        is_default: false,
                        tool_calling: tools,
                        tool_calling_source: tools_source.to_string(),
                        auth_required: Some(provider_catalog::model_auth_required(
                            provider, model, runtime,
                        )),
                        auth_requirement_source: Some("provider_default".into()),
                        streaming_supported: Some(provider_catalog::model_streaming_supported(
                            provider, model, runtime,
                        )),
                        streaming_capability_source: Some("provider_default".into()),
                        is_free: None,
                        free_price_source: None,
                        may_train_on_your_prompts: None,
                        protocol: provider_catalog::protocol_for_model(provider, model, runtime),
                        protocol_source: Some("provider_default".into()),
                        context_length: provider_catalog::explicit_context_window(
                            provider, model, runtime,
                        )
                        .or_else(|| oauth_fallback.map(|m| m.context_length)),
                        max_output_tokens: None,
                        health: None,
                        input_price_per_million_usd: None,
                        output_price_per_million_usd: None,
                        price_source: None,
                        vision: oauth_fallback.map(|m| m.vision),
                        reasoning: oauth_fallback.map(|m| m.reasoning),
                        metadata_source: "fallback".to_string(),
                    }]
                }
            },
            None => catalog,
        };

        let mut member_candidates: Vec<Candidate> = Vec::new();
        for info in models {
            if info.protocol.is_none() {
                note(format!(
                    "{provider}/{}: no verified protocol route",
                    info.id
                ));
                continue;
            }
            if let Err(reason) =
                meets_requirements(&info, &group.requirements, runtime_tools_required)
            {
                note(format!("{provider}/{}: {reason}", info.id));
                continue;
            }
            for account in &accounts {
                if info.auth_required == Some(true) && account.is_none() {
                    note(format!(
                        "{provider}/{}: needs a connected account",
                        info.id
                    ));
                    continue;
                }
                member_candidates.push(Candidate {
                    provider: provider.to_string(),
                    account_id: account.as_ref().map(|a| a.id.clone()),
                    account_label: account.as_ref().map(|a| a.label.clone()),
                    model: info.id.clone(),
                    info: info.clone(),
                    member_index,
                    priority: member.priority,
                    account_use_count: account.as_ref().map(|a| a.use_count).unwrap_or(0),
                    cooldown_until: account.as_ref().map(|a| a.cooldown_until).unwrap_or(0),
                    stats: find_stats(
                        provider,
                        account.as_ref().map(|a| a.id.as_str()),
                        &info.id,
                    ),
                });
            }
        }
        // Bound one member's expansion before the global ordering: keep the
        // algorithm-relevant head (cheapest/fastest/longest-context first).
        if member.model.is_none() && member_candidates.len() > MAX_MODELS_PER_MEMBER {
            let mut probe = group.clone();
            probe.members = vec![member.clone()];
            member_candidates = order_candidates(
                member_candidates,
                &probe,
                0,
                None,
                chrono::Utc::now().timestamp(),
            );
            member_candidates.truncate(MAX_MODELS_PER_MEMBER);
        }
        candidates.extend(member_candidates);
    }

    // Dedupe identical provider+account+model from overlapping members,
    // keeping the earliest member's priority.
    let mut seen: Vec<String> = Vec::new();
    candidates.retain(|c| {
        let key = c.key();
        if seen.contains(&key) {
            false
        } else {
            seen.push(key);
            true
        }
    });

    let now = chrono::Utc::now().timestamp();
    let ordered = order_candidates(
        candidates,
        group,
        round_robin_cursor(workspace_path, &group.id),
        last_known_good(workspace_path, &group.id).as_deref(),
        now,
    );
    (ordered, skipped)
}

// ── Bridge action channel ───────────────────────────────────────────────────

fn groups_json(workspace_path: &str) -> serde_json::Value {
    serde_json::json!({
        "success": true,
        "groups": list_groups(workspace_path),
        "algorithms": ["cheapest", "fastest", "round-robin", "least-used", "fill-first", "priority"],
    })
}

/// Routing command channel, riding the existing JSON bridge exactly like
/// `__account_action` (no FFI/ABI change):
/// `{__routing_action: {action, ...}}` with actions `list-groups`,
/// `create-group` / `update-group` (`group`), `delete-group` / `reset-group`
/// (`id`), `list-models` (`provider?`, `forceRefresh?` — dynamic catalogs
/// with pricing/capability metadata for connected + anonymous providers, or
/// one provider), `preview-route` (`groupId` or `target`, `toolsRequired?`,
/// `forceRefresh?` — ordered candidates, no state change) and
/// `select-route` (same, but advances round-robin and returns the choice).
/// Sending a message uses provider `group:<id>` or `pin:<provider>@<account>/<model>`.
pub async fn routing_action(
    workspace_path: &str,
    auth_profiles_path: &str,
    db_path: &str,
    cmd: &serde_json::Value,
) -> Result<serde_json::Value, NativeAgentError> {
    let action = cmd.get("action").and_then(|v| v.as_str()).unwrap_or("");
    let runtime = crate::runtime_config::load_agent_runtime_config(workspace_path);
    match action {
        "list-groups" => Ok(groups_json(workspace_path)),
        "create-group" | "update-group" => {
            let group: RoutingGroup = serde_json::from_value(
                cmd.get("group").cloned().unwrap_or(serde_json::Value::Null),
            )
            .map_err(|e| NativeAgentError::Agent {
                msg: format!("invalid routing group: {e}"),
            })?;
            upsert_group(workspace_path, group, action == "create-group")?;
            Ok(groups_json(workspace_path))
        }
        "delete-group" => {
            let id = cmd.get("id").and_then(|v| v.as_str()).unwrap_or("");
            delete_group(workspace_path, id)?;
            Ok(groups_json(workspace_path))
        }
        "reset-group" => {
            let id = cmd.get("id").and_then(|v| v.as_str()).unwrap_or("");
            reset_group(workspace_path, id)?;
            Ok(groups_json(workspace_path))
        }
        "list-models" => {
            let force = cmd
                .get("forceRefresh")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let providers: Vec<String> = match cmd.get("provider").and_then(|v| v.as_str()) {
                Some(provider) if !provider.is_empty() => {
                    if provider_catalog::provider_spec(provider).is_none() {
                        return Err(NativeAgentError::Agent {
                            msg: format!("unsupported provider '{provider}'"),
                        });
                    }
                    vec![provider.to_string()]
                }
                _ => {
                    let mut providers = auth::connected_providers(auth_profiles_path);
                    for id in provider_catalog::provider_ids() {
                        if anonymous_capable(id) && !providers.iter().any(|p| p == id) {
                            providers.push(id.to_string());
                        }
                    }
                    providers
                }
            };
            let mut out = Vec::new();
            for provider in providers {
                let accounts: Vec<serde_json::Value> =
                    auth::accounts_snapshot(auth_profiles_path, &provider)
                        .iter()
                        .map(|a| {
                            serde_json::json!({
                                "id": a.id, "label": a.label, "enabled": a.enabled,
                                "useCount": a.use_count, "cooldownUntil": a.cooldown_until,
                            })
                        })
                        .collect();
                let peek_account = auth::accounts_snapshot(auth_profiles_path, &provider)
                    .into_iter()
                    .find(|a| a.enabled);
                let peek_key = peek_account.as_ref().and_then(|account| {
                    auth::select_account_token(auth_profiles_path, &provider, &account.id, false)
                        .ok()
                        .flatten()
                        .map(|(key, _, _)| key)
                });
                let peek_metadata = auth::account_metadata(
                    auth_profiles_path,
                    &provider,
                    peek_account.as_ref().map(|a| a.id.as_str()),
                );
                let (models, error) = provider_catalog::list_models_or_fallback_with_metadata(
                    &provider,
                    peek_key.as_deref(),
                    &peek_metadata,
                    &runtime,
                    workspace_path,
                    force,
                )
                .await;
                out.push(serde_json::json!({
                    "provider": provider,
                    "accounts": accounts,
                    "models": models,
                    "catalogError": error,
                }));
            }
            Ok(serde_json::json!({"success": true, "providers": out}))
        }
        "preview-route" | "select-route" => {
            let group = match cmd.get("groupId").and_then(|v| v.as_str()) {
                Some(id) => get_group(workspace_path, id).ok_or_else(|| {
                    NativeAgentError::Agent {
                        msg: format!("routing group '{id}' not found"),
                    }
                })?,
                None => {
                    // Ad-hoc target preview: one member, priority order.
                    let target: RouteTarget = serde_json::from_value(
                        cmd.get("target").cloned().unwrap_or(serde_json::Value::Null),
                    )
                    .map_err(|e| NativeAgentError::Agent {
                        msg: format!("preview-route needs groupId or target: {e}"),
                    })?;
                    let group = RoutingGroup {
                        id: "preview".into(),
                        name: "Preview".into(),
                        members: vec![target],
                        ..Default::default()
                    };
                    validate_group(&group)
                        .map_err(|msg| NativeAgentError::Agent { msg })?;
                    group
                }
            };
            let tools_required = cmd
                .get("toolsRequired")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            let force = cmd
                .get("forceRefresh")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let (candidates, skipped) = resolve_candidates(
                workspace_path,
                auth_profiles_path,
                Some(db_path),
                &runtime,
                &group,
                tools_required,
                force,
            )
            .await;
            let now = chrono::Utc::now().timestamp();
            let mut result = serde_json::json!({
                "success": true,
                "group": group,
                "candidates": candidates.iter().map(|c| c.to_json(now)).collect::<Vec<_>>(),
                "skipped": skipped,
            });
            if action == "select-route" {
                if group.algorithm == RoutingAlgorithm::RoundRobin {
                    advance_round_robin(workspace_path, &group.id);
                }
                result["selected"] = candidates
                    .first()
                    .map(|c| c.to_json(now))
                    .unwrap_or(serde_json::Value::Null);
            }
            Ok(result)
        }
        _ => Err(NativeAgentError::Agent {
            msg: format!("unknown routing action '{action}'"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(id: &str) -> ProviderModelInfo {
        ProviderModelInfo {
            id: id.into(),
            name: id.into(),
            description: None,
            is_default: false,
            tool_calling: Some(true),
            tool_calling_source: "test".into(),
            auth_required: Some(true),
            auth_requirement_source: None,
            streaming_supported: Some(true),
            streaming_capability_source: None,
            is_free: None,
            free_price_source: None,
            may_train_on_your_prompts: None,
            protocol: Some(provider_catalog::ProviderProtocol::OpenAiChatCompletions),
            protocol_source: None,
            context_length: Some(128_000),
            max_output_tokens: None,
            health: None,
            input_price_per_million_usd: None,
            output_price_per_million_usd: None,
            price_source: None,
            vision: None,
            reasoning: None,
            metadata_source: "server".into(),
        }
    }

    fn cand(provider: &str, model: &str) -> Candidate {
        Candidate {
            provider: provider.into(),
            account_id: Some(format!("{provider}-api_key")),
            account_label: None,
            model: model.into(),
            info: info(model),
            member_index: 0,
            priority: 0,
            account_use_count: 0,
            cooldown_until: 0,
            stats: None,
        }
    }

    fn priced(mut c: Candidate, input: f64, output: f64) -> Candidate {
        c.info.input_price_per_million_usd = Some(input);
        c.info.output_price_per_million_usd = Some(output);
        c.info.price_source = Some("server".into());
        c
    }

    fn group(algorithm: RoutingAlgorithm) -> RoutingGroup {
        RoutingGroup {
            id: "custom-1".into(),
            name: "Custom".into(),
            algorithm,
            members: vec![RouteTarget {
                provider: "openrouter".into(),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn models(candidates: &[Candidate]) -> Vec<&str> {
        candidates.iter().map(|c| c.model.as_str()).collect()
    }

    #[test]
    fn cheapest_orders_by_blended_price_unknown_last() {
        let candidates = vec![
            priced(cand("openai", "pricey"), 10.0, 30.0),
            cand("anthropic", "unpriced"),
            priced(cand("openrouter", "free"), 0.0, 0.0),
            priced(cand("gemini", "cheap"), 0.1, 0.4),
        ];
        let ordered = order_candidates(candidates, &group(RoutingAlgorithm::Cheapest), 0, None, 100);
        assert_eq!(models(&ordered), vec!["free", "cheap", "pricey", "unpriced"]);
    }

    #[test]
    fn fastest_uses_observed_latency_with_unknown_penalty() {
        let mut slow = cand("openai", "slow");
        slow.stats = Some(RouteStats {
            attempts: 5,
            successes: 5,
            avg_latency_ms: Some(60_000.0),
            ..Default::default()
        });
        let mut fast = cand("gemini", "fast");
        fast.stats = Some(RouteStats {
            attempts: 5,
            successes: 5,
            avg_latency_ms: Some(800.0),
            ..Default::default()
        });
        let unknown = cand("anthropic", "unknown");
        let ordered = order_candidates(
            vec![slow, unknown, fast],
            &group(RoutingAlgorithm::Fastest),
            0,
            None,
            100,
        );
        assert_eq!(models(&ordered), vec!["fast", "unknown", "slow"]);
    }

    #[test]
    fn least_used_and_round_robin_and_priority() {
        let mut a = cand("openai", "a");
        a.account_use_count = 9;
        let mut b = cand("gemini", "b");
        b.account_use_count = 1;
        let mut c = cand("anthropic", "c");
        c.account_use_count = 5;
        let ordered = order_candidates(
            vec![a.clone(), b.clone(), c.clone()],
            &group(RoutingAlgorithm::LeastUsed),
            0,
            None,
            100,
        );
        assert_eq!(models(&ordered), vec!["b", "c", "a"]);

        let mut p1 = cand("openai", "p1");
        p1.priority = 2;
        let mut p2 = cand("gemini", "p2");
        p2.priority = 1;
        let ordered = order_candidates(
            vec![p1, p2],
            &group(RoutingAlgorithm::Priority),
            0,
            None,
            100,
        );
        assert_eq!(models(&ordered), vec!["p2", "p1"]);

        let three = vec![cand("openai", "a"), cand("gemini", "b"), cand("anthropic", "c")];
        let first = order_candidates(
            three.clone(),
            &group(RoutingAlgorithm::RoundRobin),
            0,
            None,
            100,
        );
        let second = order_candidates(three, &group(RoutingAlgorithm::RoundRobin), 1, None, 100);
        assert_ne!(first[0].model, second[0].model);
        assert_eq!(second[0].model, first[1].model);
    }

    #[test]
    fn cooldown_and_health_demote_and_fill_first_sticks() {
        let mut cooling = priced(cand("openrouter", "cooling"), 0.0, 0.0);
        cooling.cooldown_until = 9_999;
        let healthy = priced(cand("gemini", "healthy"), 1.0, 1.0);
        let ordered = order_candidates(
            vec![cooling, healthy],
            &group(RoutingAlgorithm::Cheapest),
            0,
            None,
            100,
        );
        assert_eq!(models(&ordered), vec!["healthy", "cooling"]);

        let mut flaky = priced(cand("openrouter", "flaky"), 0.0, 0.0);
        flaky.stats = Some(RouteStats {
            attempts: 10,
            successes: 1,
            avg_latency_ms: Some(100.0),
            ..Default::default()
        });
        let steady = priced(cand("gemini", "steady"), 5.0, 5.0);
        let ordered = order_candidates(
            vec![flaky, steady],
            &group(RoutingAlgorithm::Cheapest),
            0,
            None,
            100,
        );
        assert_eq!(models(&ordered), vec!["steady", "flaky"]);

        let a = cand("openai", "a");
        let b = cand("gemini", "b");
        let lkg = b.key();
        let ordered = order_candidates(
            vec![a, b],
            &group(RoutingAlgorithm::FillFirst),
            0,
            Some(&lkg),
            100,
        );
        assert_eq!(ordered[0].model, "b");
    }

    #[test]
    fn requirements_filter_unknown_capabilities() {
        let mut m = info("m");
        let req = CapabilityRequirements {
            tools: true,
            vision: true,
            reasoning: true,
            min_context_tokens: Some(200_000),
        };
        // Unknown vision/reasoning + short context: fails, with a reason.
        assert!(meets_requirements(&m, &req, false).is_err());
        m.vision = Some(true);
        m.reasoning = Some(true);
        m.context_length = Some(262_144);
        assert!(meets_requirements(&m, &req, false).is_ok());
        m.tool_calling = None;
        assert!(meets_requirements(&m, &req, false).is_err());
        // Runtime tool need applies even when the group does not require it.
        assert!(meets_requirements(&m, &CapabilityRequirements::default(), true).is_err());
        assert!(meets_requirements(&m, &CapabilityRequirements::default(), false).is_ok());
        m.context_length = None;
        assert!(meets_requirements(&m, &req, false).is_err());
    }

    #[test]
    fn cost_needs_both_prices_and_labels_source() {
        let usage = TokenUsage {
            input_tokens: 1_000_000,
            output_tokens: 500_000,
            ..Default::default()
        };
        let (cost, source) = compute_cost(Some(3.0), Some(15.0), Some("server"), &usage);
        assert_eq!(cost, Some(10.5));
        assert_eq!(source, "server");
        let (cost, source) = compute_cost(Some(0.0), Some(0.0), Some("server"), &usage);
        assert_eq!(cost, Some(0.0));
        assert_eq!(source, "server");
        let (cost, source) = compute_cost(Some(3.0), None, Some("server"), &usage);
        assert_eq!(cost, None);
        assert_eq!(source, "unknown");
        let (cost, _) = compute_cost(None, None, None, &usage);
        assert_eq!(cost, None);
        // List price labels through; subscription is known $0 included.
        let (cost, source) =
            compute_cost(Some(2.0), Some(10.0), Some("list:Anthropic 2026-12-27"), &usage);
        assert_eq!(cost, Some(7.0));
        assert!(source.starts_with("list:"));
        for source in ["subscription", "web_cookie", "local"] {
            let (cost, label) = compute_cost(None, None, Some(source), &usage);
            assert_eq!(cost, Some(0.0));
            assert_eq!(label, source);
        }
    }

    #[test]
    fn pin_and_group_provider_forms_round_trip() {
        let target = parse_pin_provider("pin:openrouter@openrouter-api_key-2/anthropic/claude-x")
            .unwrap();
        assert_eq!(target.provider, "openrouter");
        assert_eq!(target.account_id.as_deref(), Some("openrouter-api_key-2"));
        assert_eq!(target.model.as_deref(), Some("anthropic/claude-x"));
        assert_eq!(
            pin_provider_string(&target),
            "pin:openrouter@openrouter-api_key-2/anthropic/claude-x"
        );
        let no_account = parse_pin_provider("pin:anthropic/claude-sonnet-5-5").unwrap();
        assert_eq!(no_account.account_id, None);
        assert!(parse_pin_provider("pin:nope/model").is_none());
        assert!(parse_pin_provider("pin:openai/").is_none());
        assert_eq!(parse_group_provider("group:cheapest"), Some("cheapest"));
        assert_eq!(parse_group_provider("group:Bad Id"), None);
        assert_eq!(parse_group_provider("auto"), None);
    }

    #[test]
    fn groups_persist_crud_and_builtin_rules() {
        let root = std::env::temp_dir().join(format!("routing-test-{}", uuid::Uuid::new_v4()));
        let workspace = root.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let ws = workspace.display().to_string();

        let groups = list_groups(&ws);
        assert_eq!(groups.len(), 5);
        assert!(groups.iter().all(|g| g.builtin && g.members.is_empty()));

        let custom = RoutingGroup {
            id: "my-group".into(),
            name: "Mine".into(),
            algorithm: RoutingAlgorithm::LeastUsed,
            members: vec![RouteTarget {
                provider: "openrouter".into(),
                account_id: Some("openrouter-api_key-2".into()),
                model: Some("vendor/model".into()),
                priority: 1,
            }],
            requirements: CapabilityRequirements {
                tools: true,
                min_context_tokens: Some(64_000),
                ..Default::default()
            },
            ..Default::default()
        };
        upsert_group(&ws, custom.clone(), true).unwrap();
        assert_eq!(list_groups(&ws).len(), 6);
        // Duplicate create and builtin delete are refused.
        assert!(upsert_group(&ws, custom.clone(), true).is_err());
        assert!(delete_group(&ws, "cheapest").is_err());
        // Edit a builtin, then reset it.
        let mut cheapest = get_group(&ws, "cheapest").unwrap();
        cheapest.algorithm = RoutingAlgorithm::Fastest;
        cheapest.enabled = false;
        upsert_group(&ws, cheapest, false).unwrap();
        let edited = get_group(&ws, "cheapest").unwrap();
        assert_eq!(edited.algorithm, RoutingAlgorithm::Fastest);
        assert!(!edited.enabled && edited.builtin);
        reset_group(&ws, "cheapest").unwrap();
        assert_eq!(
            get_group(&ws, "cheapest").unwrap().algorithm,
            RoutingAlgorithm::Cheapest
        );
        // Validation: unknown provider member, bad id.
        let mut bad = custom.clone();
        bad.id = "bad-1".into();
        bad.members[0].provider = "not-a-provider".into();
        assert!(upsert_group(&ws, bad, true).is_err());
        // Round-robin cursor + last-known-good persist.
        assert_eq!(advance_round_robin(&ws, "my-group"), 0);
        assert_eq!(advance_round_robin(&ws, "my-group"), 1);
        record_last_known_good(&ws, "my-group", "openrouter|a|m");
        assert_eq!(last_known_good(&ws, "my-group").as_deref(), Some("openrouter|a|m"));
        delete_group(&ws, "my-group").unwrap();
        assert_eq!(list_groups(&ws).len(), 5);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn connected_antigravity_and_codex_are_coding_candidates() {
        let root = std::env::temp_dir().join(format!(
            "nk-routing-oauth-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let ws = root.join("workspace").to_string_lossy().into_owned();
        std::fs::create_dir_all(&ws).unwrap();
        let auth = root.join("auth.json").to_string_lossy().into_owned();
        for provider in ["antigravity", "codex"] {
            crate::auth::persist_oauth_tokens(
                &auth,
                provider,
                &serde_json::json!({"access_token": "test-token", "refresh_token": "r"}),
            )
            .unwrap();
        }
        let group = builtin_groups()
            .into_iter()
            .find(|g| g.id == "coding")
            .unwrap();
        let mut runtime = AgentRuntimeConfig::default();
        // Point every catalog at a closed local port: the test proves the
        // labelled-fallback path, without depending on live endpoints.
        for provider in [
            "antigravity",
            "codex",
            "kilo",
            "openrouter",
            "ovhcloud",
            "aihorde",
            "llm7",
            "pollinations",
        ] {
            runtime
                .provider_base_urls
                .insert(provider.into(), "http://127.0.0.1:9".into());
        }
        let (candidates, skipped) =
            resolve_candidates(&ws, &auth, None, &runtime, &group, true, false).await;
        for provider in ["antigravity", "codex"] {
            assert!(
                candidates.iter().any(|c| c.provider == provider),
                "{provider} missing from Coding candidates: {skipped:?}"
            );
        }
        assert!(
            !skipped.iter().any(|n| n.contains("Unsupported provider")),
            "unsupported note leaked: {skipped:?}"
        );
        // Pin + group validation accept OAuth providers.
        assert!(parse_pin_provider("pin:antigravity/gemini-3.7-flash").is_some());
        assert!(parse_pin_provider("pin:codex/gpt-5.5").is_some());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn builtin_strongest_pool_prefers_reasoning_context_price() {
        let strongest = builtin_groups()
            .into_iter()
            .find(|g| g.id == "strongest")
            .unwrap();
        let mut small = priced(cand("gemini", "small"), 0.1, 0.4);
        small.info.reasoning = Some(true);
        small.info.context_length = Some(128_000);
        let mut big = priced(cand("anthropic", "big"), 15.0, 75.0);
        big.info.reasoning = Some(true);
        big.info.context_length = Some(1_000_000);
        let ordered = order_candidates(vec![small, big], &strongest, 0, None, 100);
        assert_eq!(ordered[0].model, "big");
    }
}
