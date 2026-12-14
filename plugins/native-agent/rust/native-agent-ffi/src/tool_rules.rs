//! Per-tool argument rules, layered on top of the tool permission table.
//!
//! A rule set names patterns for the one argument that matters for a tool:
//! the `command` of `execute_command`, the `path` of file tools, the `url` of
//! `web_fetch`. `deny` patterns block a call before anything runs (even for
//! "always allow" tools). `allow` patterns let an "always ask" call run without
//! the prompt; they never skip a fingerprint/face prompt, never enable a tool
//! that is turned off, and never match a shell command that chains or
//! redirects (`;`, `&`, `|`, backticks, `$(`, `>`, `<`, newlines).
//!
//! Patterns: `*` matches anything; everything else is literal. Path
//! patterns and subjects are both canonicalized against the workspace:
//! inside it they compare workspace-relative, outside it as absolute
//! paths — so a relative allow never matches an outside file and an
//! absolute deny (`/private/*`) catches the outside path it names.
//!
//! Stored beside the runtime config as `native-agent-tool-rules.json`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const FILE_NAME: &str = "native-agent-tool-rules.json";
const MAX_PATTERNS: usize = 64;
const MAX_PATTERN_LEN: usize = 300;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ToolRule {
    pub allow: Vec<String>,
    pub deny: Vec<String>,
}

pub type ToolRules = BTreeMap<String, ToolRule>;

#[derive(Debug, PartialEq)]
pub enum RuleDecision {
    /// No rule applies; the permission table decides.
    None,
    /// An allow pattern matched: run without the approval prompt.
    Allow(String),
    /// A deny pattern matched: block the call.
    Deny(String),
}

/// Which argument each tool's rules look at, for the settings UI.
pub fn subject_key(tool: &str) -> Option<&'static str> {
    match tool {
        "execute_command" => Some("command"),
        "web_fetch" => Some("url"),
        // "Always allow for this chat" = an allow pattern with the chat's key.
        "ask_session" => Some("session_key"),
        "read_file" | "write_file" | "edit_file" | "delete_file" | "list_files" | "find_files"
        | "grep_files" | "search_files" | "index_document" | "forget_document" => Some("path"),
        _ => None,
    }
}

fn subject(tool: &str, input: &serde_json::Value) -> Option<String> {
    let key = subject_key(tool)?;
    let raw = input.get(key)?.as_str()?.trim();
    Some(if key == "path" {
        normalize_path(raw)
    } else {
        raw.to_string()
    })
}

fn normalize_path(p: &str) -> String {
    // Lexically resolve `.`/`..` so `notes/../.agent/x` is judged as
    // `.agent/x` (R-07), instead of merely refusing to match an allow.
    let s = p.trim().replace('\\', "/");
    let absolute = s.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in s.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().map_or(false, |last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    parts.join("/")
}

/// Canonicalize a path subject against the workspace so a symlink inside
/// an allowed directory cannot smuggle a write outside it (R-07).
fn canonical_subject(path: &str, workspace: Option<&str>) -> String {
    let Some(ws) = workspace.filter(|w| !w.trim().is_empty()) else {
        // No workspace to resolve against: keep the absolute/relative
        // distinction instead of stripping the leading slash, so a
        // relative allow cannot match an absolute subject (or the
        // reverse) by tail coincidence.
        let normalized = normalize_path(path);
        return if path.trim().starts_with('/') {
            format!("/{normalized}")
        } else {
            normalized
        };
    };
    let ws_path = Path::new(ws);
    let joined = if Path::new(path.trim()).is_absolute() {
        PathBuf::from(path.trim())
    } else {
        ws_path.join(path.trim())
    };
    let mut existing = joined.as_path();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    let canonical = loop {
        if let Ok(c) = existing.canonicalize() {
            let mut out = c;
            for part in rest.iter().rev() {
                out.push(part);
            }
            break out;
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                existing = parent;
            }
            _ => break joined.clone(),
        }
    };
    let ws_canonical = ws_path.canonicalize().unwrap_or_else(|_| ws_path.to_path_buf());
    match canonical.strip_prefix(&ws_canonical) {
        Ok(rel) => normalize_path(&rel.to_string_lossy()),
        // Keep the leading slash so relative allow patterns cannot match
        // a path outside the workspace.
        Err(_) => format!("/{}", normalize_path(&canonical.to_string_lossy())),
    }
}

fn has_dangerous_flag(pattern: &str, subject: &str) -> bool {
    const DANGEROUS: &[&str] = &[
        "--output", "--exec", "--upload-pack", "--receive-pack", "--config",
        "--open-files-in-pager", "--ext-cmd", "--pager", "-c", "--git-dir",
        "--work-tree", "-exec", "-execdir", "-delete", "-i", "--in-place",
        "--file", "-o", "--force", "--write", "--edit", "--system",
    ];
    subject.split_whitespace().any(|token| {
        let flag = token.split('=').next().unwrap_or(token);
        DANGEROUS.contains(&flag)
            && !pattern
                .split_whitespace()
                .any(|p| p == flag || p.starts_with(&format!("{flag}=")))
    })
}

fn url_allow_match(pattern: &str, subject: &str) -> Option<bool> {
    let (p_scheme, p_rest) = pattern.split_once("://")?;
    let (s_scheme, s_rest) = subject.split_once("://")?;
    if !p_scheme.eq_ignore_ascii_case(s_scheme) {
        return Some(false);
    }
    let split_authority = |rest: &str| -> (String, String) {
        let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..end];
        let host = authority.rsplit('@').next().unwrap_or(authority);
        (host.to_ascii_lowercase(), rest[end..].to_string())
    };
    let p_rest_trim = p_rest.strip_suffix('*').unwrap_or(p_rest);
    let (p_host, p_path) = split_authority(p_rest_trim);
    let (s_host, s_path) = split_authority(s_rest);
    if p_host.contains('*') {
        let Some(suffix) = p_host.strip_prefix("*.") else {
            return Some(false);
        };
        if !s_host.ends_with(&format!(".{suffix}")) && s_host != suffix {
            return Some(false);
        }
    } else if p_host != s_host {
        return Some(false);
    }
    if pattern.ends_with('*') && p_path.is_empty() {
        return Some(true);
    }
    Some(
        wildcard(&p_path, &s_path)
            || (pattern.ends_with('*') && s_path.starts_with(p_path.trim_end_matches('*'))),
    )
}

fn deny_variants(subject: &str) -> Vec<String> {
    let cleaned: String = subject.chars().filter(|c| *c != '"' && *c != '\'').collect();
    let mut tokens: Vec<String> = cleaned.split_whitespace().map(str::to_string).collect();
    while tokens.len() > 1
        && (tokens[0] == "sudo"
            || (tokens[0].contains('=')
                && tokens[0]
                    .split('=')
                    .next()
                    .map_or(false, |k| {
                        k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                    })))
    {
        tokens.remove(0);
    }
    if let Some(first) = tokens.first_mut() {
        if let Some(base) = first.rsplit('/').next().map(str::to_string) {
            *first = base;
        }
    }
    let plain = tokens.join(" ");
    let mut flags: Vec<char> = Vec::new();
    let mut rest: Vec<String> = Vec::new();
    for (i, token) in tokens.iter().enumerate() {
        if i > 0
            && token.starts_with('-')
            && !token.starts_with("--")
            && token.len() > 1
            && token[1..].chars().all(|c| c.is_ascii_alphabetic())
        {
            flags.extend(token[1..].chars());
        } else {
            rest.push(token.clone());
        }
    }
    let mut variants = vec![plain];
    if !flags.is_empty() && !rest.is_empty() {
        let mut sorted = flags.clone();
        sorted.sort_unstable();
        sorted.dedup();
        let combined: String = sorted.into_iter().collect();
        let mut merged = vec![rest[0].clone(), format!("-{combined}")];
        merged.extend(rest[1..].iter().cloned());
        variants.push(merged.join(" "));
        if combined.contains('r') && combined.contains('f') {
            let mut rf = vec![rest[0].clone(), "-rf".to_string()];
            rf.extend(rest[1..].iter().cloned());
            variants.push(rf.join(" "));
        }
    }
    variants
}

fn chains_shell(command: &str) -> bool {
    command.contains(|c| matches!(c, ';' | '&' | '|' | '`' | '>' | '<' | '\n' | '\r'))
        || command.contains("$(")
}

/// `*` wildcard match, iterative (no backtracking blow-up).
pub fn wildcard(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star, mut mark) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && p[pi] != '*' && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(s) = star {
            pi = s + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn decide(rules: &ToolRules, tool: &str, input: &serde_json::Value) -> RuleDecision {
    decide_in_workspace(rules, tool, input, None)
}

pub fn decide_in_workspace(
    rules: &ToolRules,
    tool: &str,
    input: &serde_json::Value,
    workspace: Option<&str>,
) -> RuleDecision {
    let Some(rule) = rules.get(tool) else {
        return RuleDecision::None;
    };
    let Some(raw_subject) = subject(tool, input) else {
        return RuleDecision::None;
    };
    let is_path = subject_key(tool) == Some("path");
    let subject = if is_path {
        // Re-derive from the raw input so canonicalization sees the
        // original path, not the lexically normalized one.
        let raw = input.get("path").and_then(|v| v.as_str()).unwrap_or(&raw_subject);
        canonical_subject(raw, workspace)
    } else {
        raw_subject
    };
    // Path patterns canonicalize exactly like the subject (against
    // the workspace), so both sides live in the same space:
    // workspace-relative inside, absolute outside.
    let norm = |p: &str| {
        if is_path {
            canonical_subject(p, workspace)
        } else {
            p.trim().to_string()
        }
    };
    let denied = rule.deny.iter().find(|p| {
        let pattern = norm(p);
        if tool == "execute_command" {
            wildcard(&pattern, &subject)
                || deny_variants(&subject)
                    .iter()
                    .any(|variant| wildcard(&pattern, variant))
        } else if is_path && workspace.is_none() && !pattern.starts_with('/') {
            // Legacy no-workspace callers: a relative deny also catches
            // the same tail named absolutely (deny over-matching is
            // the safe direction; allow below never does this).
            wildcard(&pattern, &subject)
                || wildcard(&pattern, subject.trim_start_matches('/'))
        } else {
            wildcard(&pattern, &subject)
        }
    });
    if let Some(p) = denied {
        return RuleDecision::Deny(p.clone());
    }
    if tool == "execute_command" && chains_shell(&subject) {
        return RuleDecision::None;
    }
    if is_path && subject.split('/').any(|seg| seg == "..") {
        return RuleDecision::None;
    }
    let allowed = rule.allow.iter().find(|p| {
        let pattern = norm(p);
        if tool == "execute_command" && has_dangerous_flag(&pattern, &subject) {
            return false;
        }
        if subject.contains("://") || pattern.contains("://") {
            return url_allow_match(&pattern, &subject) == Some(true);
        }
        wildcard(&pattern, &subject)
    });
    match allowed {
        Some(p) => RuleDecision::Allow(p.clone()),
        None => RuleDecision::None,
    }
}

pub fn rules_path(workspace_path: &str) -> PathBuf {
    let workspace = Path::new(workspace_path);
    workspace.parent().unwrap_or(workspace).join(FILE_NAME)
}

pub fn load(workspace_path: &str) -> ToolRules {
    // Corrupt rules are quarantined (R-13), not silently dropped to empty
    // and then overwritten by the next save.
    crate::json_store::read_json(&rules_path(workspace_path)).unwrap_or_default()
}

fn clean(list: Vec<String>) -> Result<Vec<String>, String> {
    let mut out: Vec<String> = Vec::new();
    for p in list {
        let p = p.trim().to_string();
        if p.is_empty() || out.contains(&p) {
            continue;
        }
        if p.len() > MAX_PATTERN_LEN {
            return Err(format!("pattern longer than {MAX_PATTERN_LEN} characters"));
        }
        if p.chars().all(|c| c == '*') {
            return Err(
                "a pattern of only * would match everything; use the tool's permission instead"
                    .into(),
            );
        }
        out.push(p);
    }
    if out.len() > MAX_PATTERNS {
        return Err(format!("at most {MAX_PATTERNS} patterns per list"));
    }
    Ok(out)
}

/// Replace one tool's rules (empty lists remove the entry). Returns all rules.
pub fn set(workspace_path: &str, tool: &str, rule: ToolRule) -> Result<ToolRules, String> {
    let tool = tool.trim();
    if tool.is_empty() {
        return Err("toolName is required".into());
    }
    if subject_key(tool).is_none() {
        return Err(format!(
            "{tool} has no argument rules; use its permission instead"
        ));
    }
    let rule = ToolRule {
        allow: clean(rule.allow)?,
        deny: clean(rule.deny)?,
    };
    let mut all = load(workspace_path);
    if rule.allow.is_empty() && rule.deny.is_empty() {
        all.remove(tool);
    } else {
        all.insert(tool.to_string(), rule);
    }
    save(workspace_path, &all)?;
    Ok(all)
}

pub fn save(workspace_path: &str, rules: &ToolRules) -> Result<(), String> {
    let path = rules_path(workspace_path);
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    crate::json_store::write_atomic(
        &path,
        &serde_json::to_vec_pretty(rules).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn rules() -> ToolRules {
        let mut r = ToolRules::new();
        r.insert(
            "execute_command".into(),
            ToolRule {
                allow: vec!["git status*".into(), "ls *".into()],
                deny: vec!["rm -rf *".into()],
            },
        );
        r.insert(
            "write_file".into(),
            ToolRule {
                allow: vec!["notes/*".into()],
                deny: vec![".agent/*".into()],
            },
        );
        r
    }

    #[test]
    fn wildcard_basics() {
        assert!(wildcard("git *", "git status"));
        assert!(wildcard("*.md", "a/b/c.md"));
        assert!(!wildcard("*.md", "a.mdx"));
        assert!(wildcard("a*b*c", "aXXbYYc"));
        assert!(!wildcard("abc", "abcd"));
    }

    #[test]
    fn deny_wins_and_allow_skips_prompt() {
        let r = rules();
        assert_eq!(
            decide(&r, "execute_command", &json!({"command": "git status -s"})),
            RuleDecision::Allow("git status*".into())
        );
        assert_eq!(
            decide(&r, "execute_command", &json!({"command": "rm -rf /tmp/x"})),
            RuleDecision::Deny("rm -rf *".into())
        );
        assert_eq!(
            decide(&r, "write_file", &json!({"path": "./notes/a.md"})),
            RuleDecision::Allow("notes/*".into())
        );
        assert_eq!(
            decide(&r, "write_file", &json!({"path": "/.agent/x"})),
            RuleDecision::Deny(".agent/*".into())
        );
        assert_eq!(
            decide(&r, "read_file", &json!({"path": "notes/a.md"})),
            RuleDecision::None
        );
    }

    #[test]
    fn allow_never_matches_chained_commands_or_parent_paths() {
        let r = rules();
        assert_eq!(
            decide(
                &r,
                "execute_command",
                &json!({"command": "git status; rm -rf ~"})
            ),
            RuleDecision::None
        );
        assert_eq!(
            decide(&r, "execute_command", &json!({"command": "ls $(whoami)"})),
            RuleDecision::None
        );
        assert_eq!(
            decide(&r, "execute_command", &json!({"command": "ls a > b"})),
            RuleDecision::None
        );
        // R-07: lexically resolved, so the .agent deny now catches it.
        assert_eq!(
            decide(&r, "write_file", &json!({"path": "notes/../.agent/x"})),
            RuleDecision::Deny(".agent/*".into())
        );
    }

    #[test]
    fn r07_bypasses_are_closed() {
        let mut r = BTreeMap::new();
        r.insert(
            "web_fetch".to_string(),
            ToolRule {
                allow: vec!["https://example.com*".into()],
                deny: vec![],
            },
        );
        r.insert(
            "execute_command".to_string(),
            ToolRule {
                allow: vec!["git log*".into()],
                deny: vec!["rm -rf *".into()],
            },
        );
        assert_eq!(
            decide(&r, "web_fetch", &json!({"url": "https://example.com/docs"})),
            RuleDecision::Allow("https://example.com*".into())
        );
        for evil in [
            "https://example.com.evil.com/",
            "https://example.com@evil.com/",
            "https://evil.com/?x=example.com",
        ] {
            assert_eq!(
                decide(&r, "web_fetch", &json!({"url": evil})),
                RuleDecision::None,
                "{evil}"
            );
        }
        assert_eq!(
            decide(
                &r,
                "execute_command",
                &json!({"command": "git log --output=/tmp/x"})
            ),
            RuleDecision::None
        );
        for variant in ["/bin/rm -rf /tmp/x", "rm  -r  -f /tmp/x", "sudo rm -rf /tmp/x", "rm '-rf' /tmp/x"] {
            assert_eq!(
                decide(&r, "execute_command", &json!({"command": variant})),
                RuleDecision::Deny("rm -rf *".into()),
                "{variant}"
            );
        }
    }

    /// C1 review blocking 5: patterns are canonicalized against the
    /// workspace like subjects. An absolute deny catches a path
    /// outside the workspace; a relative allow never matches an
    /// outside path, and an absolute allow inside the workspace
    /// matches the same file named relatively.
    #[test]
    fn absolute_path_patterns_canonicalize_against_workspace() {
        let dir = std::env::temp_dir().join(format!("tool-rules-abs-{}", uuid::Uuid::new_v4()));
        let ws = dir.join("workspace");
        fs::create_dir_all(ws.join("notes")).unwrap();
        let ws_str = ws.to_str().unwrap().to_string();
        let mut r = ToolRules::new();
        r.insert(
            "write_file".into(),
            ToolRule {
                allow: vec!["notes/*".into(), format!("{ws_str}/docs/*")],
                deny: vec!["/private/*".into()],
            },
        );
        // Absolute deny catches the outside path it names.
        assert_eq!(
            decide_in_workspace(&r, "write_file", &json!({"path": "/private/secret.txt"}), Some(&ws_str)),
            RuleDecision::Deny("/private/*".into())
        );
        // Relative allow matches inside, never the same tail outside.
        assert_eq!(
            decide_in_workspace(&r, "write_file", &json!({"path": "notes/a.md"}), Some(&ws_str)),
            RuleDecision::Allow("notes/*".into())
        );
        assert_eq!(
            decide_in_workspace(&r, "write_file", &json!({"path": "/notes/a.md"}), Some(&ws_str)),
            RuleDecision::None,
            "relative allow must not over-allow an outside path"
        );
        // Absolute allow inside the workspace matches the relative name.
        assert_eq!(
            decide_in_workspace(&r, "write_file", &json!({"path": "docs/a.md"}), Some(&ws_str)),
            RuleDecision::Allow(format!("{ws_str}/docs/*"))
        );
        // An absolute allow elsewhere does not leak into the workspace:
        // pattern /tmp/* must not allow workspace-relative tmp/x.
        let mut r2 = ToolRules::new();
        r2.insert(
            "write_file".into(),
            ToolRule { allow: vec!["/tmp/*".into()], deny: vec![] },
        );
        assert_eq!(
            decide_in_workspace(&r2, "write_file", &json!({"path": "tmp/x.txt"}), Some(&ws_str)),
            RuleDecision::None
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_validates_and_persists() {
        let dir = std::env::temp_dir().join(format!("tool-rules-{}", uuid::Uuid::new_v4()));
        let ws = dir.join("workspace");
        let ws = ws.to_str().unwrap();
        assert!(set(
            ws,
            "execute_command",
            ToolRule {
                allow: vec!["*".into()],
                deny: vec![]
            }
        )
        .is_err());
        assert!(set(
            ws,
            "memory_store",
            ToolRule {
                allow: vec!["x".into()],
                deny: vec![]
            }
        )
        .is_err());
        let all = set(
            ws,
            "execute_command",
            ToolRule {
                allow: vec![" git log* ".into(), "git log*".into()],
                deny: vec![],
            },
        )
        .unwrap();
        assert_eq!(all["execute_command"].allow, vec!["git log*".to_string()]);
        assert_eq!(load(ws), all);
        let all = set(ws, "execute_command", ToolRule::default()).unwrap();
        assert!(all.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
