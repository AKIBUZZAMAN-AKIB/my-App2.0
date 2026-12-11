//! Skills: Claude Code / Agent Skills style instruction folders.
//!
//! A skill is a folder with a `SKILL.md` (YAML frontmatter + Markdown body)
//! and optional extra files (`references/`, `assets/`, `scripts/`, ...). The
//! engine follows the same progressive disclosure as Claude Code:
//!
//! 1. **Catalog** (`sys/skills`, Default/auto): one line per skill (name +
//!    description) in the system prompt.
//! 2. **Body** (`sys/skill.<id>`, OnDemand/auto): the full instructions, added
//!    to the system prompt only while its checklist node is `in`. The model
//!    turns it on with `skill_load` (or `ctx set … include`); the person with
//!    the checklist.
//! 3. **Extra files**: read on demand with the ordinary `read_file` tool.
//!
//! Scripts inside a skill never run by themselves. iOS cannot start processes
//! and the Android shell (toybox) has no Python or Node, so the model is told
//! to read a script for its logic instead of executing it.
//!
//! Any Markdown file is accepted: with frontmatter its `name` / `description`
//! are used; without it the folder or file name and the first heading or
//! paragraph stand in. Problems become warnings on the skill, never a crash.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde_json::{json, Value};

use crate::context_tree::model::{ItemState, NodeKind, Owner, Pin};
use crate::context_tree::reading::ReadItem;

/// The model tool that turns a skill's body on.
pub const SKILL_TOOL: &str = "skill_load";
/// Start of the catalog section in the system prompt (catalog.rs `sys/skills`).
pub const CATALOG_MARKER: &str = "[native-agent-skills-v1]";
/// Start of one skill body in the system prompt.
pub const BODY_MARKER_PREFIX: &str = "[native-agent-skill:";
/// Checklist node of the catalog.
pub const CATALOG_NODE: &str = "sys/skills";
/// Prefix of a body node: `sys/skill.<id>`.
pub const BODY_NODE_PREFIX: &str = "sys/skill.";

/// Roots searched under the workspace, in priority order (first one wins on
/// a name clash).
pub const ROOTS: &[(&str, SkillSource)] = &[
    ("skills", SkillSource::Workspace),
    (".claude/skills", SkillSource::Claude),
    (".agents/skills", SkillSource::Agents),
];

/// A skill file larger than this is skipped (with a warning).
pub const MAX_SKILL_FILE_BYTES: u64 = 256 * 1024;
/// The body put in the prompt is clipped to this many characters.
pub const MAX_BODY_CHARS: usize = 60_000;
/// At most this many skills are loaded.
pub const MAX_SKILLS: usize = 200;
/// Agent Skills spec: `name` is 1–64 characters.
pub const MAX_NAME_CHARS: usize = 64;
/// Agent Skills spec: `description` is 1–1024 characters.
pub const MAX_DESCRIPTION_CHARS: usize = 1024;
/// Agent Skills spec: `compatibility` is at most 500 characters.
pub const MAX_COMPATIBILITY_CHARS: usize = 500;
/// One catalog line shows at most this much of the description.
pub const CATALOG_LINE_CHARS: usize = 250;
/// Extra files listed per skill (the rest are counted).
pub const MAX_LISTED_FILES: usize = 60;
/// Files scanned per skill folder.
const MAX_SCANNED_FILES: usize = 400;
/// Folder depth scanned inside a skill.
const MAX_SCAN_DEPTH: usize = 4;
/// Spec recommendation: keep SKILL.md under 500 lines.
const RECOMMENDED_MAX_LINES: usize = 500;

/// Where a skill was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillSource {
    /// `skills/` in the workspace (this app's own folder).
    Workspace,
    /// `.claude/skills/` (a Claude Code project folder copied in).
    Claude,
    /// `.agents/skills/` (the cross-client Agent Skills folder).
    Agents,
}

impl SkillSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            SkillSource::Workspace => "workspace",
            SkillSource::Claude => "claude",
            SkillSource::Agents => "agents",
        }
    }
}

/// What interpreter a script in a skill would need.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScriptKind {
    Python,
    Node,
    Shell,
    Other,
}

impl ScriptKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            ScriptKind::Python => "python",
            ScriptKind::Node => "node",
            ScriptKind::Shell => "shell",
            ScriptKind::Other => "other",
        }
    }

    fn from_extension(ext: &str) -> Option<ScriptKind> {
        Some(match ext.to_ascii_lowercase().as_str() {
            "py" | "pyw" | "ipynb" => ScriptKind::Python,
            "js" | "mjs" | "cjs" | "ts" | "mts" | "cts" | "jsx" | "tsx" => ScriptKind::Node,
            "sh" | "bash" | "zsh" | "fish" => ScriptKind::Shell,
            "rb" | "pl" | "php" | "ps1" | "bat" | "cmd" | "lua" | "r" | "jar" | "exe" => {
                ScriptKind::Other
            }
            _ => return None,
        })
    }

    fn from_shebang(line: &str) -> Option<ScriptKind> {
        let line = line.trim();
        if !line.starts_with("#!") {
            return None;
        }
        Some(if line.contains("python") {
            ScriptKind::Python
        } else if line.contains("node") || line.contains("deno") || line.contains("bun") {
            ScriptKind::Node
        } else if line.contains("sh") {
            ScriptKind::Shell
        } else {
            ScriptKind::Other
        })
    }
}

/// One script found in a skill folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScriptFile {
    /// Workspace-relative path.
    pub path: String,
    pub kind: ScriptKind,
}

/// The person's standing choice for a skill (every chat).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkillMode {
    /// Listed in the catalog; the model loads the body when a task needs it.
    Auto,
    /// The body starts `in` (and pinned) in every new chat.
    On,
    /// Hidden from the catalog and the checklist; `skill_load` refuses it.
    Off,
}

impl SkillMode {
    pub fn parse(raw: &str) -> Option<SkillMode> {
        Some(match raw.trim().to_ascii_lowercase().as_str() {
            "auto" | "default" => SkillMode::Auto,
            "on" | "always" | "include" => SkillMode::On,
            "off" | "never" | "exclude" | "disabled" => SkillMode::Off,
            _ => return None,
        })
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            SkillMode::Auto => "auto",
            SkillMode::On => "on",
            SkillMode::Off => "off",
        }
    }
}

/// One parsed skill.
#[derive(Debug, Clone)]
pub struct Skill {
    /// The name shown and matched (frontmatter `name`, else the folder/file name).
    pub name: String,
    /// Safe id for the checklist node `sys/skill.<id>` (lowercase, `[a-z0-9-]`).
    pub id: String,
    pub description: String,
    pub source: SkillSource,
    /// Workspace-relative folder that relative paths in the body refer to.
    pub dir: String,
    /// Workspace-relative path of the skill file itself.
    pub file: String,
    /// Markdown after the frontmatter.
    pub body: String,
    pub allowed_tools: Vec<String>,
    pub license: Option<String>,
    pub compatibility: Option<String>,
    pub metadata: BTreeMap<String, String>,
    pub argument_hint: Option<String>,
    /// Claude Code `disable-model-invocation: true`: only the person starts it.
    pub disable_model_invocation: bool,
    /// Claude Code `user-invocable: false`: hidden from the person's menu.
    pub user_invocable: bool,
    pub has_frontmatter: bool,
    /// Frontmatter keys this engine does not interpret (kept, not an error).
    pub extra_fields: Vec<String>,
    /// Other files in the skill folder, relative to `dir`.
    pub files: Vec<String>,
    /// Files beyond `files` that were counted but not listed.
    pub more_files: usize,
    pub scripts: Vec<ScriptFile>,
    pub warnings: Vec<String>,
}

impl Skill {
    pub fn node_id(&self) -> String {
        format!("{BODY_NODE_PREFIX}{}", self.id)
    }

    /// True when the skill ships a script this device cannot run (Python,
    /// Node or an unknown interpreter). Shell is reported separately.
    pub fn has_unrunnable_scripts(&self) -> bool {
        self.scripts.iter().any(|s| s.kind != ScriptKind::Shell)
    }

    pub fn script_kinds(&self) -> Vec<&'static str> {
        let mut kinds: Vec<&'static str> = self.scripts.iter().map(|s| s.kind.as_str()).collect();
        kinds.sort();
        kinds.dedup();
        kinds
    }

    pub fn to_json(&self, mode: SkillMode) -> Value {
        json!({
            "id": self.node_id(),
            "name": self.name,
            "description": self.description,
            "source": self.source.as_str(),
            "file": self.file,
            "dir": self.dir,
            "mode": mode.as_str(),
            "allowedTools": self.allowed_tools,
            "license": self.license,
            "compatibility": self.compatibility,
            "metadata": self.metadata,
            "argumentHint": self.argument_hint,
            "modelInvocable": !self.disable_model_invocation,
            "userInvocable": self.user_invocable,
            "hasFrontmatter": self.has_frontmatter,
            "files": self.files.len() + self.more_files,
            "scripts": self.scripts.iter().map(|s| json!({
                "path": s.path,
                "kind": s.kind.as_str(),
            })).collect::<Vec<_>>(),
            "scriptKinds": self.script_kinds(),
            "scriptsRunnable": self.scripts.is_empty(),
            "warnings": self.warnings,
        })
    }
}

/// Every skill found in a workspace, plus warnings that belong to no skill.
#[derive(Debug, Clone, Default)]
pub struct SkillSet {
    pub skills: Vec<Skill>,
    pub warnings: Vec<String>,
}

impl SkillSet {
    pub fn is_empty(&self) -> bool {
        self.skills.is_empty()
    }

    /// Find by id, name, or node id (`pdf`, `PDF`, `sys/skill.pdf`, `skill.pdf`, `/pdf`).
    pub fn find(&self, raw: &str) -> Option<&Skill> {
        let q = raw.trim();
        let q = q
            .strip_prefix(BODY_NODE_PREFIX)
            .or_else(|| q.strip_prefix("skill."))
            .or_else(|| q.strip_prefix('/'))
            .unwrap_or(q)
            .trim();
        if q.is_empty() {
            return None;
        }
        let slug = slugify(q);
        self.skills
            .iter()
            .find(|s| s.id == q || s.name == q)
            .or_else(|| {
                self.skills
                    .iter()
                    .find(|s| s.name.eq_ignore_ascii_case(q) || s.id == slug)
            })
    }
}

// ─── Frontmatter ───────────────────────────────────────────────────────────

/// A value of the small YAML subset skill frontmatter uses.
#[derive(Debug, Clone, PartialEq)]
pub enum FmValue {
    Str(String),
    List(Vec<String>),
    Map(BTreeMap<String, String>),
}

impl FmValue {
    fn as_text(&self) -> String {
        match self {
            FmValue::Str(s) => s.clone(),
            FmValue::List(items) => items.join(" "),
            FmValue::Map(map) => map
                .iter()
                .map(|(k, v)| format!("{k}: {v}"))
                .collect::<Vec<_>>()
                .join(", "),
        }
    }
}

/// The frontmatter (if any), the body, and parser warnings.
#[derive(Debug, Clone, Default)]
pub struct Parsed {
    pub fields: Option<BTreeMap<String, FmValue>>,
    pub body: String,
    pub warnings: Vec<String>,
}

/// Split a skill file into frontmatter and body. Tolerant: an unclosed or
/// malformed block is reported and the file is read as plain Markdown.
pub fn parse_frontmatter(text: &str) -> Parsed {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let normalized = text.replace("\r\n", "\n");
    let mut lines = normalized.split('\n');
    let first = lines.next().unwrap_or("");
    if first.trim_end() != "---" {
        return Parsed {
            fields: None,
            body: normalized.clone(),
            warnings: Vec::new(),
        };
    }
    let rest: Vec<&str> = lines.collect();
    let close = rest
        .iter()
        .position(|l| matches!(l.trim_end(), "---" | "..."));
    let Some(close) = close else {
        return Parsed {
            fields: None,
            body: normalized.clone(),
            warnings: vec![
                "frontmatter starts with --- but is never closed; read as plain Markdown".into(),
            ],
        };
    };
    let (fields, warnings) = parse_yaml_subset(&rest[..close]);
    let body = rest[close + 1..].join("\n");
    Parsed {
        fields: Some(fields),
        body: body.trim_start_matches('\n').to_string(),
        warnings,
    }
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

fn is_top_key(line: &str) -> Option<(String, String)> {
    if indent_of(line) != 0 || line.starts_with('#') || line.starts_with('-') {
        return None;
    }
    split_key(line)
}

/// `key: value` → (key, value). Keys are plain words (letters, digits, `_-.`)
/// or quoted.
fn split_key(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    let (key, rest) = if let Some(q) = t.strip_prefix('"').or_else(|| t.strip_prefix('\'')) {
        let quote = t.chars().next().unwrap();
        let end = q.find(quote)?;
        let after = q[end + 1..].trim_start();
        (q[..end].to_string(), after.strip_prefix(':')?)
    } else {
        let idx = t.find(':')?;
        let key = t[..idx].trim();
        if key.is_empty()
            || !key
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ' '))
        {
            return None;
        }
        (key.to_string(), &t[idx + 1..])
    };
    // `key:value` without a space is a plain scalar in YAML, unless the value is
    // empty; accept both, frontmatter written by hand often does it.
    Some((key, rest.trim().to_string()))
}

fn strip_comment(raw: &str) -> &str {
    // A ` #` starts a comment in a plain scalar.
    match raw.find(" #") {
        Some(i) => raw[..i].trim_end(),
        None => raw,
    }
}

fn unquote(raw: &str) -> String {
    let t = raw.trim();
    if t.len() >= 2 && t.starts_with('"') && t.ends_with('"') {
        let inner = &t[1..t.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c == '\\' {
                match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(c);
            }
        }
        return out;
    }
    if t.len() >= 2 && t.starts_with('\'') && t.ends_with('\'') {
        return t[1..t.len() - 1].replace("''", "'");
    }
    strip_comment(t).to_string()
}

/// Split on commas outside quotes and brackets.
fn split_flow(inner: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut depth = 0i32;
    let mut quote: Option<char> = None;
    for c in inner.chars() {
        match (quote, c) {
            (Some(q), c) if c == q => {
                quote = None;
                cur.push(c);
            }
            (Some(_), c) => cur.push(c),
            (None, '"' | '\'') => {
                quote = Some(c);
                cur.push(c);
            }
            (None, '(' | '[' | '{') => {
                depth += 1;
                cur.push(c);
            }
            (None, ')' | ']' | '}') => {
                depth -= 1;
                cur.push(c);
            }
            (None, ',') if depth == 0 => {
                out.push(unquote(&cur));
                cur.clear();
            }
            (None, c) => cur.push(c),
        }
    }
    if !cur.trim().is_empty() {
        out.push(unquote(&cur));
    }
    out.into_iter().filter(|s| !s.is_empty()).collect()
}

fn parse_inline(raw: &str) -> FmValue {
    let t = raw.trim();
    if t.starts_with('[') && t.ends_with(']') {
        return FmValue::List(split_flow(&t[1..t.len() - 1]));
    }
    if t.starts_with('{') && t.ends_with('}') {
        let mut map = BTreeMap::new();
        for pair in split_flow(&t[1..t.len() - 1]) {
            if let Some((k, v)) = split_key(&pair) {
                map.insert(k, unquote(&v));
            }
        }
        return FmValue::Map(map);
    }
    FmValue::Str(unquote(t))
}

fn dedent_block(lines: &[&str]) -> Vec<String> {
    let min = lines
        .iter()
        .filter(|l| !l.trim().is_empty())
        .map(|l| indent_of(l))
        .min()
        .unwrap_or(0);
    lines
        .iter()
        .map(|l| {
            if l.len() >= min {
                l[min..].to_string()
            } else {
                String::new()
            }
        })
        .collect()
}

fn fold_lines(lines: &[String]) -> String {
    // `>`: lines join with spaces; a blank line is a paragraph break.
    let mut out = String::new();
    let mut pending_break = false;
    for line in lines {
        if line.trim().is_empty() {
            pending_break = true;
            continue;
        }
        if !out.is_empty() {
            out.push_str(if pending_break { "\n" } else { " " });
        }
        out.push_str(line.trim_end());
        pending_break = false;
    }
    out
}

/// The YAML subset found in skill frontmatter: scalars (plain, quoted),
/// block scalars (`|`, `>`), flow lists / maps, block lists and one level of
/// nested maps. Anything else is a warning, never an error.
pub fn parse_yaml_subset(lines: &[&str]) -> (BTreeMap<String, FmValue>, Vec<String>) {
    let mut fields = BTreeMap::new();
    let mut warnings = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            i += 1;
            continue;
        }
        let Some((key, value)) = is_top_key(line) else {
            warnings.push(format!(
                "frontmatter line {} ignored: {}",
                i + 2,
                clip_chars(line.trim(), 60)
            ));
            i += 1;
            continue;
        };
        // The indented lines that belong to this key.
        let mut j = i + 1;
        while j < lines.len() && (lines[j].trim().is_empty() || indent_of(lines[j]) > 0) {
            j += 1;
        }
        // Trailing blank lines are not part of the value.
        let mut end = j;
        while end > i + 1 && lines[end - 1].trim().is_empty() {
            end -= 1;
        }
        let child = &lines[i + 1..end];
        let v = value.as_str();
        let parsed = if v.starts_with('|') || v.starts_with('>') {
            let block = dedent_block(child);
            let mut text = if v.starts_with('|') {
                block.join("\n")
            } else {
                fold_lines(&block)
            };
            if !v.contains('-') {
                text = text.trim_end().to_string();
            }
            FmValue::Str(text.trim_end().to_string())
        } else if v.is_empty() {
            let items: Vec<&str> = child
                .iter()
                .copied()
                .filter(|l| !l.trim().is_empty() && !l.trim_start().starts_with('#'))
                .collect();
            if items.is_empty() {
                FmValue::Str(String::new())
            } else if items.iter().all(|l| l.trim_start().starts_with('-')) {
                FmValue::List(
                    items
                        .iter()
                        .map(|l| unquote(l.trim_start()[1..].trim()))
                        .filter(|s| !s.is_empty())
                        .collect(),
                )
            } else if items.iter().all(|l| split_key(l).is_some()) {
                let mut map = BTreeMap::new();
                for l in items {
                    if let Some((k, v)) = split_key(l) {
                        map.insert(k, parse_inline(&v).as_text());
                    }
                }
                FmValue::Map(map)
            } else {
                FmValue::Str(items.iter().map(|l| l.trim()).collect::<Vec<_>>().join(" "))
            }
        } else {
            let mut val = parse_inline(&value);
            // A plain scalar continued on indented lines (folded with spaces).
            if let FmValue::Str(s) = &mut val {
                let more: Vec<&str> = child
                    .iter()
                    .map(|l| l.trim())
                    .filter(|l| !l.is_empty())
                    .collect();
                if !more.is_empty() {
                    let quoted = value.starts_with('"') || value.starts_with('\'');
                    if !quoted {
                        s.push(' ');
                        s.push_str(&more.join(" "));
                    }
                }
            }
            val
        };
        if fields.insert(key.clone(), parsed).is_some() {
            warnings.push(format!(
                "frontmatter key '{key}' appears twice; the last one wins"
            ));
        }
        i = j;
    }
    (fields, warnings)
}

// ─── Interpreting a skill file ─────────────────────────────────────────────

/// Keys this engine reads. Anything else is kept in `extra_fields`.
const KNOWN_KEYS: &[&str] = &[
    "name",
    "description",
    "allowed-tools",
    "allowed_tools",
    "allowedtools",
    "license",
    "compatibility",
    "metadata",
    "argument-hint",
    "argument_hint",
    "disable-model-invocation",
    "disable_model_invocation",
    "user-invocable",
    "user_invocable",
];

/// Lowercase `[a-z0-9-]`, no leading/trailing/double hyphens, ≤ 64 chars.
pub fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for c in raw.trim().chars() {
        let c = c.to_ascii_lowercase();
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    let mut out: String = out.chars().take(MAX_NAME_CHARS).collect();
    while out.ends_with('-') {
        out.pop();
    }
    if out.is_empty() {
        "skill".into()
    } else {
        out
    }
}

/// Agent Skills naming rule: 1–64 chars of `[a-z0-9-]`, no leading, trailing
/// or consecutive hyphens.
pub fn valid_spec_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= MAX_NAME_CHARS
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.starts_with('-')
        && !name.ends_with('-')
        && !name.contains("--")
}

fn clip_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        return s.to_string();
    }
    let mut out: String = s.chars().take(n.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn parse_bool(v: &FmValue) -> Option<bool> {
    match v.as_text().trim().to_ascii_lowercase().as_str() {
        "true" | "yes" | "on" | "1" => Some(true),
        "false" | "no" | "off" | "0" => Some(false),
        _ => None,
    }
}

/// `allowed-tools`: the spec writes it space-delimited (`Bash(git:*) Read`),
/// Claude Code commonly comma-delimited (`Read, Grep`); a YAML list works too.
/// Spaces inside parentheses (`Bash(git add:*)`) stay in one entry.
pub fn parse_allowed_tools(v: &FmValue) -> Vec<String> {
    let raw: Vec<String> = match v {
        FmValue::List(items) => items.clone(),
        other => vec![other.as_text()],
    };
    let mut out = Vec::new();
    for item in raw {
        let mut cur = String::new();
        let mut depth = 0i32;
        for c in item.chars() {
            match c {
                '(' => {
                    depth += 1;
                    cur.push(c);
                }
                ')' => {
                    depth -= 1;
                    cur.push(c);
                }
                ',' | ' ' | '\t' | '\n' if depth <= 0 => {
                    if !cur.trim().is_empty() {
                        out.push(cur.trim().to_string());
                    }
                    cur.clear();
                }
                _ => cur.push(c),
            }
        }
        if !cur.trim().is_empty() {
            out.push(cur.trim().to_string());
        }
    }
    out.dedup();
    out
}

/// Fallbacks for a file without frontmatter: the first `#` heading and the
/// first paragraph that is not a heading, code or a list marker line.
fn first_heading_and_paragraph(body: &str) -> (Option<String>, Option<String>) {
    let mut heading = None;
    let mut para: Vec<&str> = Vec::new();
    let mut in_code = false;
    for line in body.lines() {
        let t = line.trim();
        if t.starts_with("```") || t.starts_with("~~~") {
            in_code = !in_code;
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if in_code {
            continue;
        }
        if t.starts_with('#') {
            if heading.is_none() {
                let h = t.trim_start_matches('#').trim();
                if !h.is_empty() {
                    heading = Some(h.to_string());
                }
            }
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if t.is_empty() {
            if !para.is_empty() {
                break;
            }
            continue;
        }
        if t.starts_with("<!--") || t == "---" {
            continue;
        }
        para.push(t);
    }
    let para = if para.is_empty() {
        None
    } else {
        Some(one_line(&para.join(" ")))
    };
    (heading, para)
}

/// Build a skill from a file's text. `fallback_name` is the folder name (for
/// `SKILL.md`) or the file stem (for a plain `.md`).
pub fn parse_skill(
    text: &str,
    fallback_name: &str,
    source: SkillSource,
    dir: &str,
    file: &str,
) -> Skill {
    let parsed = parse_frontmatter(text);
    let mut warnings = parsed.warnings.clone();
    let fields = parsed.fields.clone().unwrap_or_default();
    let has_frontmatter = parsed.fields.is_some();
    let get = |keys: &[&str]| -> Option<&FmValue> {
        keys.iter().find_map(|k| {
            fields
                .iter()
                .find(|(fk, _)| fk.eq_ignore_ascii_case(k))
                .map(|(_, v)| v)
        })
    };
    let (heading, paragraph) = first_heading_and_paragraph(&parsed.body);

    // name
    let fm_name = get(&["name"])
        .map(|v| one_line(&v.as_text()))
        .filter(|s| !s.is_empty());
    let name = match fm_name {
        Some(n) => {
            if !valid_spec_name(&n) {
                warnings.push(format!(
                    "name '{}' breaks the Agent Skills rule (1-64 chars of a-z, 0-9 and single hyphens)",
                    clip_chars(&n, 40)
                ));
            }
            let folder = Path::new(dir)
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .unwrap_or_default();
            if file.to_ascii_lowercase().ends_with("/skill.md") && !folder.is_empty() && folder != n
            {
                warnings.push(format!("name '{n}' does not match its folder '{folder}'"));
            }
            clip_chars(&n, MAX_NAME_CHARS)
        }
        None => {
            if has_frontmatter {
                warnings.push("frontmatter has no name; the folder/file name is used".into());
            }
            clip_chars(&one_line(fallback_name), MAX_NAME_CHARS)
        }
    };

    // description
    let fm_desc = get(&["description"])
        .map(|v| one_line(&v.as_text()))
        .filter(|s| !s.is_empty());
    let description = match fm_desc {
        Some(d) => {
            if d.chars().count() > MAX_DESCRIPTION_CHARS {
                warnings.push(format!(
                    "description is longer than {MAX_DESCRIPTION_CHARS} characters; clipped"
                ));
            }
            clip_chars(&d, MAX_DESCRIPTION_CHARS)
        }
        None => {
            if has_frontmatter {
                warnings.push("frontmatter has no description; the first paragraph is used".into());
            }
            let d = match (&heading, &paragraph) {
                (Some(h), Some(p)) if !h.eq_ignore_ascii_case(&name) => format!("{h}: {p}"),
                (_, Some(p)) => p.clone(),
                (Some(h), None) => h.clone(),
                (None, None) => format!("Instructions in {file}"),
            };
            clip_chars(&d, MAX_DESCRIPTION_CHARS)
        }
    };

    let allowed_tools = get(&["allowed-tools", "allowed_tools", "allowedTools"])
        .map(parse_allowed_tools)
        .unwrap_or_default();
    let license = get(&["license"])
        .map(|v| one_line(&v.as_text()))
        .filter(|s| !s.is_empty());
    let compatibility = get(&["compatibility"])
        .map(|v| one_line(&v.as_text()))
        .filter(|s| !s.is_empty())
        .map(|c| {
            if c.chars().count() > MAX_COMPATIBILITY_CHARS {
                warnings.push(format!(
                    "compatibility is longer than {MAX_COMPATIBILITY_CHARS} characters; clipped"
                ));
            }
            clip_chars(&c, MAX_COMPATIBILITY_CHARS)
        });
    let metadata = match get(&["metadata"]) {
        Some(FmValue::Map(m)) => m.clone(),
        Some(other) => {
            let t = other.as_text();
            if !t.trim().is_empty() {
                warnings.push("metadata is not a key/value map; ignored".into());
            }
            BTreeMap::new()
        }
        None => BTreeMap::new(),
    };
    let argument_hint = get(&["argument-hint", "argument_hint"])
        .map(|v| one_line(&v.as_text()))
        .filter(|s| !s.is_empty());
    let disable_model_invocation = get(&["disable-model-invocation", "disable_model_invocation"])
        .and_then(parse_bool)
        .unwrap_or(false);
    let user_invocable = get(&["user-invocable", "user_invocable"])
        .and_then(parse_bool)
        .unwrap_or(true);
    let extra_fields: Vec<String> = fields
        .keys()
        .filter(|k| !KNOWN_KEYS.contains(&k.to_ascii_lowercase().as_str()))
        .cloned()
        .collect();

    let line_count = parsed.body.lines().count();
    if line_count > RECOMMENDED_MAX_LINES {
        warnings.push(format!(
            "body has {line_count} lines; the spec recommends under {RECOMMENDED_MAX_LINES} (move detail to reference files)"
        ));
    }

    let mut body = parsed.body.trim().to_string();
    if body.chars().count() > MAX_BODY_CHARS {
        warnings.push(format!(
            "body is longer than {MAX_BODY_CHARS} characters; clipped in the prompt"
        ));
        body = body.chars().take(MAX_BODY_CHARS).collect();
        body.push_str("\n\n[… clipped: read the rest of the file with read_file]");
    }
    let id = slugify(&name);
    Skill {
        name,
        id,
        description,
        source,
        dir: dir.to_string(),
        file: file.to_string(),
        body,
        allowed_tools,
        license,
        compatibility,
        metadata,
        argument_hint,
        disable_model_invocation,
        user_invocable,
        has_frontmatter,
        extra_fields,
        files: Vec::new(),
        more_files: 0,
        scripts: Vec::new(),
        warnings,
    }
}

// ─── Discovery ─────────────────────────────────────────────────────────────

fn rel_path(workspace: &Path, path: &Path) -> String {
    path.strip_prefix(workspace)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn is_skill_file_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("SKILL.md")
}

fn is_markdown(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".md") || lower.ends_with(".markdown") || lower.ends_with(".mdx")
}

fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = match std::fs::read_dir(dir) {
        Ok(rd) => rd.filter_map(|e| e.ok()).map(|e| e.path()).collect(),
        Err(_) => Vec::new(),
    };
    out.sort();
    out
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default()
}

fn read_text(path: &Path, warnings: &mut Vec<String>, label: &str) -> Option<String> {
    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(e) => {
            warnings.push(format!("{label}: cannot read ({e})"));
            return None;
        }
    };
    if meta.len() > MAX_SKILL_FILE_BYTES {
        warnings.push(format!(
            "{label}: {} bytes is over the {MAX_SKILL_FILE_BYTES}-byte limit; skipped",
            meta.len()
        ));
        return None;
    }
    match std::fs::read(path) {
        Ok(bytes) => match String::from_utf8(bytes) {
            Ok(s) => Some(s),
            Err(e) => {
                warnings.push(format!("{label}: not valid UTF-8; invalid bytes replaced"));
                Some(String::from_utf8_lossy(e.as_bytes()).into_owned())
            }
        },
        Err(e) => {
            warnings.push(format!("{label}: cannot read ({e})"));
            None
        }
    }
}

fn script_kind_of(path: &Path, in_scripts_dir: bool) -> Option<ScriptKind> {
    let name = file_name(path);
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        if let Some(kind) = ScriptKind::from_extension(ext) {
            return Some(kind);
        }
        // A known document extension is never a script.
        if !in_scripts_dir || is_markdown(&name) {
            return None;
        }
    }
    if !in_scripts_dir {
        return None;
    }
    // Files without a known extension in scripts/: look at the shebang.
    use std::io::Read;
    let mut buf = [0u8; 128];
    let n = std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut buf))
        .unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    ScriptKind::from_shebang(head.lines().next().unwrap_or("")).or(if path.extension().is_none() {
        Some(ScriptKind::Other)
    } else {
        None
    })
}

/// List a skill folder's other files and find its scripts.
fn scan_folder(workspace: &Path, dir: &Path, skill_file: &Path, skill: &mut Skill) {
    let mut stack: Vec<(PathBuf, usize)> = vec![(dir.to_path_buf(), 0)];
    let mut files: Vec<String> = Vec::new();
    let mut scanned = 0usize;
    while let Some((cur, depth)) = stack.pop() {
        for entry in sorted_entries(&cur) {
            let name = file_name(&entry);
            if name.starts_with('.')
                || matches!(
                    name.as_str(),
                    "node_modules" | "__pycache__" | "venv" | ".venv"
                )
            {
                continue;
            }
            if entry.is_dir() {
                if depth + 1 < MAX_SCAN_DEPTH {
                    stack.push((entry, depth + 1));
                }
                continue;
            }
            if entry == skill_file {
                continue;
            }
            scanned += 1;
            if scanned > MAX_SCANNED_FILES {
                skill.warnings.push(format!(
                    "more than {MAX_SCANNED_FILES} files in the folder; the rest were not scanned"
                ));
                stack.clear();
                break;
            }
            let rel_in_skill = entry
                .strip_prefix(dir)
                .unwrap_or(&entry)
                .to_string_lossy()
                .replace('\\', "/");
            let in_scripts =
                rel_in_skill.starts_with("scripts/") || rel_in_skill.starts_with("bin/");
            if let Some(kind) = script_kind_of(&entry, in_scripts) {
                skill.scripts.push(ScriptFile {
                    path: rel_path(workspace, &entry),
                    kind,
                });
            }
            files.push(rel_in_skill);
        }
    }
    files.sort();
    skill.scripts.sort_by(|a, b| a.path.cmp(&b.path));
    if files.len() > MAX_LISTED_FILES {
        skill.more_files = files.len() - MAX_LISTED_FILES;
        files.truncate(MAX_LISTED_FILES);
    }
    skill.files = files;
}

/// Find every skill in a workspace. Never fails: problems are warnings.
pub fn discover(workspace: &str) -> SkillSet {
    let ws = Path::new(workspace);
    let mut set = SkillSet::default();
    let mut seen: HashMap<String, String> = HashMap::new();
    for (root_rel, source) in ROOTS {
        let root = ws.join(root_rel);
        if !root.is_dir() {
            continue;
        }
        for entry in sorted_entries(&root) {
            if set.skills.len() >= MAX_SKILLS {
                set.warnings.push(format!(
                    "more than {MAX_SKILLS} skills; the rest were not loaded"
                ));
                return set;
            }
            let name = file_name(&entry);
            if name.starts_with('.') {
                continue;
            }
            let candidate = if entry.is_dir() {
                // SKILL.md (any case); else a lone Markdown file in the folder.
                let files = sorted_entries(&entry);
                let skill_md = files
                    .iter()
                    .find(|p| p.is_file() && is_skill_file_name(&file_name(p)))
                    .cloned();
                match skill_md {
                    Some(p) => Some((p, entry.clone(), name.clone(), None)),
                    None => {
                        let mds: Vec<&PathBuf> = files
                            .iter()
                            .filter(|p| p.is_file() && is_markdown(&file_name(p)))
                            .collect();
                        let pick = mds
                            .iter()
                            .find(|p| file_name(p).eq_ignore_ascii_case("README.md"))
                            .or_else(|| if mds.len() == 1 { mds.first() } else { None })
                            .map(|p| (*p).clone());
                        match pick {
                            Some(p) => {
                                let note = format!("no SKILL.md; read {} instead", file_name(&p));
                                Some((p, entry.clone(), name.clone(), Some(note)))
                            }
                            None => {
                                set.warnings.push(format!(
                                    "{}: no SKILL.md in the folder; skipped",
                                    rel_path(ws, &entry)
                                ));
                                None
                            }
                        }
                    }
                }
            } else if entry.is_file()
                && is_markdown(&name)
                && !name.eq_ignore_ascii_case("README.md")
            {
                // A plain Markdown file directly in the root is a skill on its own.
                let stem = Path::new(&name)
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_else(|| name.clone());
                Some((entry.clone(), root.clone(), stem, None))
            } else {
                None
            };
            let Some((file, dir, fallback, note)) = candidate else {
                continue;
            };
            let file_rel = rel_path(ws, &file);
            let mut read_warnings = Vec::new();
            let Some(text) = read_text(&file, &mut read_warnings, &file_rel) else {
                set.warnings.extend(read_warnings);
                continue;
            };
            let standalone = dir == root;
            let dir_rel = rel_path(ws, &dir);
            let mut skill = parse_skill(&text, &fallback, *source, &dir_rel, &file_rel);
            skill.warnings.splice(0..0, read_warnings);
            if let Some(note) = note {
                skill.warnings.insert(0, note);
            }
            if let Some(first) = seen.get(&skill.id) {
                set.warnings.push(format!(
                    "{file_rel}: a skill named '{}' already comes from {first}; skipped",
                    skill.name
                ));
                continue;
            }
            if !standalone {
                scan_folder(ws, &dir, &file, &mut skill);
            }
            seen.insert(skill.id.clone(), file_rel);
            set.skills.push(skill);
        }
    }
    set
}

// ─── Preferences (the person's per-skill mode, every chat) ─────────────────

pub fn ensure_table(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS skill_prefs (
            name TEXT PRIMARY KEY,
            mode TEXT NOT NULL,
            updated_at INTEGER NOT NULL
        );",
    )
}

/// The mode of every skill the person changed (absent = auto).
pub fn load_prefs(conn: &Connection) -> BTreeMap<String, SkillMode> {
    let _ = ensure_table(conn);
    let mut out = BTreeMap::new();
    if let Ok(mut stmt) = conn.prepare("SELECT name, mode FROM skill_prefs") {
        if let Ok(rows) =
            stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        {
            for (name, mode) in rows.flatten() {
                if let Some(m) = SkillMode::parse(&mode) {
                    out.insert(name, m);
                }
            }
        }
    }
    out
}

pub fn load_prefs_at(db_path: &str) -> BTreeMap<String, SkillMode> {
    crate::db::open_db(db_path)
        .map(|c| load_prefs(&c))
        .unwrap_or_default()
}

pub fn set_pref(conn: &Connection, id: &str, mode: SkillMode, now_ms: i64) -> rusqlite::Result<()> {
    ensure_table(conn)?;
    if mode == SkillMode::Auto {
        conn.execute("DELETE FROM skill_prefs WHERE name = ?1", params![id])?;
    } else {
        conn.execute(
            "INSERT INTO skill_prefs (name, mode, updated_at) VALUES (?1, ?2, ?3)
             ON CONFLICT(name) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at",
            params![id, mode.as_str(), now_ms],
        )?;
    }
    Ok(())
}

pub fn mode_of(prefs: &BTreeMap<String, SkillMode>, skill: &Skill) -> SkillMode {
    prefs.get(&skill.id).copied().unwrap_or(SkillMode::Auto)
}

// ─── Prompt text ───────────────────────────────────────────────────────────

fn script_notice(skill: &Skill) -> Option<String> {
    if skill.scripts.is_empty() {
        return None;
    }
    let listed: Vec<String> = skill
        .scripts
        .iter()
        .take(12)
        .map(|s| format!("{} ({})", s.path, s.kind.as_str()))
        .collect();
    let more = skill.scripts.len().saturating_sub(listed.len());
    let mut text = format!(
        "Scripts: {}{}. Scripts never run by themselves. This device cannot run Python or Node (iOS cannot start processes; the Android shell has no python/node), so do not try to execute them: read a script with read_file to understand its logic and do the same work with your own tools.",
        listed.join(", "),
        if more > 0 { format!(" (+{more} more)") } else { String::new() }
    );
    if skill.scripts.iter().any(|s| s.kind == ScriptKind::Shell) {
        text.push_str(" A shell script may only be run with execute_command where that tool exists, and only when the person asks for it.");
    }
    Some(text)
}

/// The catalog section: one line per skill the model may start. Empty when
/// there is none (no section, no node).
pub fn catalog_text(set: &SkillSet, prefs: &BTreeMap<String, SkillMode>) -> String {
    let visible: Vec<&Skill> = set
        .skills
        .iter()
        .filter(|s| mode_of(prefs, s) != SkillMode::Off && !s.disable_model_invocation)
        .collect();
    if visible.is_empty() {
        return String::new();
    }
    let mut out = format!(
        "{CATALOG_MARKER} ## Skills\nSkills are folders of instructions (SKILL.md) in the workspace; only their names and descriptions are listed here. When a task matches a skill, call `{SKILL_TOOL}` with its name before you start: its full instructions then join this prompt. Open the other files a skill names with read_file (paths relative to the skill's folder) only when you need them. Scripts in a skill never run by themselves and cannot run on this device; read them for their logic instead.\n"
    );
    for s in visible {
        let mut line = format!(
            "- {}: {}",
            s.name,
            clip_chars(&one_line(&s.description), CATALOG_LINE_CHARS)
        );
        if let Some(hint) = &s.argument_hint {
            line.push_str(&format!(" (arguments: {})", clip_chars(hint, 60)));
        }
        if !s.scripts.is_empty() {
            line.push_str(&format!(
                " [scripts: {} — read only]",
                s.script_kinds().join(", ")
            ));
        }
        out.push_str(&line);
        out.push('\n');
    }
    out.trim_end().to_string()
}

/// The system prompt with the catalog appended (once).
pub fn with_catalog(
    system_prompt: String,
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
) -> String {
    if system_prompt.contains(CATALOG_MARKER) {
        return system_prompt;
    }
    let catalog = catalog_text(set, prefs);
    if catalog.is_empty() {
        return system_prompt;
    }
    if system_prompt.trim().is_empty() {
        catalog
    } else {
        format!("{system_prompt}\n\n{catalog}")
    }
}

/// One skill's full instructions, as put in the prompt (or a tool result).
/// `arguments` substitutes `$ARGUMENTS` (Claude Code); without it the token
/// is left for the model to fill from the `skill_load` call.
pub fn render_body(skill: &Skill, arguments: Option<&str>) -> String {
    let mut head = vec![format!(
        "{BODY_MARKER_PREFIX}{}] ## Skill: {}",
        skill.id, skill.name
    )];
    head.push(format!(
        "Source: {} ({}). Base folder: {}/ — paths in these instructions are relative to it; open such a file with read_file as `{}/<path>`.",
        skill.file,
        skill.source.as_str(),
        skill.dir,
        skill.dir
    ));
    if !skill.allowed_tools.is_empty() {
        head.push(format!(
            "Tools this skill expects (declared, not a permission grant): {}.",
            skill.allowed_tools.join(", ")
        ));
    }
    if let Some(c) = &skill.compatibility {
        head.push(format!("Compatibility: {c}"));
    }
    if !skill.files.is_empty() {
        let more = if skill.more_files > 0 {
            format!(" (+{} more)", skill.more_files)
        } else {
            String::new()
        };
        head.push(format!("Files: {}{more}", skill.files.join(", ")));
    }
    if let Some(n) = script_notice(skill) {
        head.push(n);
    }
    let mut body = skill
        .body
        .replace("${CLAUDE_SKILL_DIR}", &skill.dir)
        .replace("${SKILL_DIR}", &skill.dir);
    match arguments.map(str::trim).filter(|a| !a.is_empty()) {
        Some(args) => {
            if body.contains("$ARGUMENTS") {
                body = body.replace("$ARGUMENTS", args);
            } else {
                body.push_str(&format!("\n\nARGUMENTS: {args}"));
            }
        }
        None => {
            if body.contains("$ARGUMENTS") {
                head.push("`$ARGUMENTS` stands for the arguments of the skill_load call (or of the person's request).".into());
            }
        }
    }
    format!("{}\n\n{}", head.join("\n"), body.trim())
}

// ─── Checklist (context tree) ──────────────────────────────────────────────

/// One OnDemand node per skill body: `sys/skill.<id>`, out until loaded
/// (in and pinned when the person set the skill to `on`). Skills set to
/// `off` get no node, so an old one is tombstoned.
pub fn tree_items(
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    measure: &dyn Fn(&str) -> usize,
) -> Vec<ReadItem> {
    set.skills
        .iter()
        .filter(|s| mode_of(prefs, s) != SkillMode::Off)
        .enumerate()
        .map(|(i, s)| {
            let on = mode_of(prefs, s) == SkillMode::On;
            let mut item = ReadItem::sys_part(
                &format!("skill.{}", s.id),
                &format!("Skill: {}", s.name),
                measure(&render_body(s, None)).min(u32::MAX as usize) as u32,
            );
            item.kind = NodeKind::SysPart;
            item.source = "skill".into();
            item.locator = Some(s.file.clone());
            item.order = 1024 + i as i64;
            item.initial_state = if on { ItemState::In } else { ItemState::Out };
            item.initial_pin = if on { Pin::Ai } else { Pin::None };
            item.owner = Owner::System;
            item
        })
        .collect()
}

/// The state of the catalog and every body node in this chat.
pub fn node_states(db_path: &str, session_key: &str) -> HashMap<String, ItemState> {
    let Ok(conn) = crate::db::open_db(db_path) else {
        return HashMap::new();
    };
    crate::context_tree::store::load_nodes(&conn, session_key)
        .map(|nodes| {
            nodes
                .into_iter()
                .filter(|n| {
                    n.id.as_str() == CATALOG_NODE || n.id.as_str().starts_with(BODY_NODE_PREFIX)
                })
                .map(|n| (n.id.as_str().to_string(), n.state))
                .collect()
        })
        .unwrap_or_default()
}

/// Remove the catalog section (marker to the next `[native-agent-` section
/// or the end).
pub fn strip_catalog(prompt: &str) -> String {
    let Some(start) = prompt.find(CATALOG_MARKER) else {
        return prompt.to_string();
    };
    let after = start + CATALOG_MARKER.len();
    let end = prompt[after..]
        .find("\n[native-agent-")
        .map(|i| after + i)
        .unwrap_or(prompt.len());
    let mut out = prompt[..start].trim_end().to_string();
    let tail = prompt[end..].trim_start_matches('\n');
    if !tail.is_empty() {
        out.push_str("\n\n");
        out.push_str(tail);
    }
    out
}

/// The base prompt for one request: without the catalog when its node is
/// out, with the body of every skill whose node is in.
pub fn compose(base: &str, set: &SkillSet, states: &HashMap<String, ItemState>) -> String {
    let mut out = match states.get(CATALOG_NODE) {
        Some(ItemState::Out) => strip_catalog(base),
        _ => base.to_string(),
    };
    for s in &set.skills {
        if states.get(&s.node_id()) == Some(&ItemState::In) {
            out.push_str("\n\n");
            out.push_str(&render_body(s, None));
        }
    }
    out
}

/// Add skill metadata to a checklist snapshot (`context.tree` / `ctx.tree`):
/// `skills` (one entry per skill, `off` ones too) and `skillWarnings`.
pub fn annotate_snapshot(snapshot: &mut Value, workspace: &str, db_path: Option<&str>) {
    let set = discover(workspace);
    let prefs = db_path.map(load_prefs_at).unwrap_or_default();
    annotate_with(snapshot, &set, &prefs);
}

pub fn annotate_with(snapshot: &mut Value, set: &SkillSet, prefs: &BTreeMap<String, SkillMode>) {
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert(
            "skills".into(),
            Value::Array(
                set.skills
                    .iter()
                    .map(|s| s.to_json(mode_of(prefs, s)))
                    .collect(),
            ),
        );
        obj.insert("skillWarnings".into(), json!(set.warnings));
    }
}

// ─── The `skill_load` tool ─────────────────────────────────────────────────

pub fn tool_definition() -> crate::types::ToolDefinition {
    crate::types::ToolDefinition {
        name: SKILL_TOOL.into(),
        description: "Load a skill's full instructions (SKILL.md) by the name shown under '## Skills' in the system prompt. Call it before starting a task a skill covers; the instructions then join the system prompt for the rest of the chat (the person can see and switch it in the checklist). Read the skill's other files with read_file when its instructions point to them. Scripts in a skill are never executed by this tool.".into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "The skill's name from the Skills list." },
                "arguments": { "type": "string", "description": "Optional arguments for the skill ($ARGUMENTS)." }
            },
            "required": ["name"]
        }),
        webview_only: false,
        approval_policy: None,
    }
}

/// Turn a body node on through the checklist's own batch (same log, same
/// refusals as `ctx set`). `Ok(true)` when it is in.
pub fn include_node(
    db_path: &str,
    session_key: &str,
    node_id: &str,
    now_ms: i64,
) -> Result<bool, String> {
    let conn = crate::db::open_db(db_path).map_err(|e| e.to_string())?;
    crate::context_tree::store::ensure_tables(&conn).map_err(|e| e.to_string())?;
    let ops =
        crate::context_tree::ops::parse_ops(&json!([{ "id": node_id, "action": "include" }]))?;
    let env = crate::context_tree::ops::BatchEnv {
        session_key,
        now_ms,
        now_turn: None,
        step: None,
        actor: "model",
        tool: SKILL_TOOL,
    };
    let r = crate::context_tree::ops::apply_batch(&conn, &env, &ops, None, false)
        .map_err(|e| e.to_string())?;
    Ok(r.refused == 0 && !r.stale)
}

/// Turns a body node on (`include_node` bound to one chat).
pub type IncludeFn<'a> = &'a dyn Fn(&str) -> Result<bool, String>;

/// Answer a `skill_load` call. `include` turns the body node on (context tree
/// on); when it is absent or refuses, the instructions come back in the
/// result instead. Returns (content, is_error).
pub fn answer_load(
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    input: &Value,
    include: Option<IncludeFn<'_>>,
) -> (String, bool) {
    let raw = input
        .get("name")
        .or_else(|| input.get("skill"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let arguments = input
        .get("arguments")
        .and_then(|v| v.as_str())
        .filter(|a| !a.trim().is_empty());
    let available = || {
        set.skills
            .iter()
            .filter(|s| mode_of(prefs, s) != SkillMode::Off && !s.disable_model_invocation)
            .map(|s| s.name.clone())
            .collect::<Vec<_>>()
    };
    let Some(skill) = set.find(raw) else {
        return (
            json!({
                "ok": false,
                "error": format!("No skill named '{}'.", clip_chars(raw.trim(), 80)),
                "available": available(),
            })
            .to_string(),
            true,
        );
    };
    let mode = mode_of(prefs, skill);
    if mode == SkillMode::Off {
        return (
            json!({ "ok": false, "error": format!("The person turned the skill '{}' off.", skill.name) }).to_string(),
            true,
        );
    }
    if skill.disable_model_invocation && mode != SkillMode::On {
        return (
            json!({
                "ok": false,
                "error": format!("The skill '{}' is started by the person only (disable-model-invocation).", skill.name),
            })
            .to_string(),
            true,
        );
    }
    let mut out = json!({
        "ok": true,
        "skill": skill.name,
        "file": skill.file,
        "folder": skill.dir,
    });
    if let Some(a) = arguments {
        out["arguments"] = json!(a);
    }
    if !skill.scripts.is_empty() {
        out["scripts"] = json!(skill
            .scripts
            .iter()
            .map(|s| s.path.clone())
            .collect::<Vec<_>>());
        out["scriptsRunnable"] = json!(false);
    }
    let included = include.map(|f| f(&skill.node_id()));
    match included {
        Some(Ok(true)) => {
            out["loaded"] = json!("system_prompt");
            out["note"] = json!(format!(
                "The full instructions of '{}' are in your system prompt from your next step, under '## Skill: {}'. Follow them.{}",
                skill.name,
                skill.name,
                if arguments.is_some() { " Use the arguments above for $ARGUMENTS." } else { "" }
            ));
        }
        other => {
            if let Some(Err(e)) = &other {
                tracing::debug!(skill = %skill.name, error = %e, "skill_load: checklist include failed");
            }
            out["loaded"] = json!("result");
            out["instructions"] = json!(render_body(skill, arguments));
        }
    }
    (out.to_string(), false)
}

/// A cron skill's system prompt may link a skill: a first line
/// `@skill:<name>` or `@skill:<path/to/SKILL.md>`. The line is replaced by
/// the skill's rendered instructions; the rest of the prompt follows it. An
/// unknown link is left as written (with a note) so the run still has text.
pub fn resolve_cron_prompt(workspace: &str, system_prompt: &str) -> String {
    let trimmed = system_prompt.trim_start();
    let Some(rest) = trimmed.strip_prefix("@skill:") else {
        return system_prompt.to_string();
    };
    let (link, tail) = match rest.find('\n') {
        Some(i) => (rest[..i].trim(), rest[i + 1..].trim()),
        None => (rest.trim(), ""),
    };
    let skill = if link.to_ascii_lowercase().ends_with(".md") {
        resolve_skill_path(workspace, link)
    } else {
        discover(workspace).find(link).cloned()
    };
    match skill {
        Some(s) => {
            let body = render_body(&s, None);
            if tail.is_empty() {
                body
            } else {
                format!("{body}\n\n{tail}")
            }
        }
        None => format!(
            "(The linked skill '{link}' was not found in the workspace.)\n\n{}",
            if tail.is_empty() {
                "You are a helpful assistant running a scheduled task."
            } else {
                tail
            }
        ),
    }
}

/// Parse one skill file by its workspace-relative path (no traversal out).
pub fn resolve_skill_path(workspace: &str, rel: &str) -> Option<Skill> {
    if rel.contains("..") || rel.starts_with('/') {
        return None;
    }
    let ws = Path::new(workspace);
    let path = ws.join(rel);
    if !path.is_file() {
        return None;
    }
    let mut warnings = Vec::new();
    let text = read_text(&path, &mut warnings, rel)?;
    let dir = path.parent().unwrap_or(ws).to_path_buf();
    let in_folder = is_skill_file_name(&file_name(&path));
    let fallback = if in_folder {
        file_name(&dir)
    } else {
        path.file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default()
    };
    let mut skill = parse_skill(
        &text,
        &fallback,
        SkillSource::Workspace,
        &rel_path(ws, &dir),
        rel,
    );
    skill.warnings.splice(0..0, warnings);
    // Only a SKILL.md owns its folder; a plain file shares it with others.
    if in_folder {
        scan_folder(ws, &dir, &path, &mut skill);
    }
    Some(skill)
}

#[cfg(test)]
mod tests;
