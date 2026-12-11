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
//! 3. **Extra files** (`sys/skill.<id>/<path>`, OnDemand/auto): every other
//!    file of the folder (`references/`, examples, assets, `scripts/` …) is a
//!    checklist row of its own, out until needed. The model reads one with the
//!    ordinary `read_file` tool (the read is linked back to its skill and
//!    shown on the file's row) or loads it with `skill_load {name, file}`; the
//!    person ticks it in the checklist. A loaded file joins the system prompt
//!    after its skill's body, read only: a script is text here, never a process.
//!
//! Scripts inside a skill never run by themselves. iOS cannot start processes
//! and the Android shell (toybox) has no Python or Node, so the model is told
//! to read a script for its logic instead of executing it.
//!
//! Any Markdown file is accepted: with frontmatter its `name` / `description`
//! are used; without it the folder or file name and the first heading or
//! paragraph stand in. Problems become warnings on the skill, never a crash.

use std::collections::{BTreeMap, HashMap, HashSet};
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
/// Most characters of one extra file put in the prompt when it is loaded.
pub const MAX_FILE_CHARS: usize = 60_000;
/// Start of a loaded extra file in the system prompt.
pub const FILE_MARKER_PREFIX: &str = "[native-agent-skill-file:";
/// Bytes sniffed for a NUL to tell a binary file from text.
const SNIFF_BYTES: usize = 1024;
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

/// What one extra file of a skill folder is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileKind {
    /// Text (Markdown, JSON, templates, …): may be loaded into the prompt.
    Text,
    /// A script: loaded as text only, never executed.
    Script(ScriptKind),
    /// Images, archives, fonts, …: listed, never loaded.
    Binary,
}

impl FileKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            FileKind::Text => "text",
            FileKind::Script(_) => "script",
            FileKind::Binary => "binary",
        }
    }
}

/// One extra file of a skill folder (not the skill file itself).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillFile {
    /// Relative to the skill's folder (`references/REFERENCE.md`).
    pub path: String,
    pub bytes: u64,
    pub kind: FileKind,
}

impl SkillFile {
    /// True when the file may join the prompt (text or script, not too big).
    pub fn loadable(&self) -> bool {
        self.kind != FileKind::Binary && self.bytes <= MAX_SKILL_FILE_BYTES
    }

    /// A cheap token estimate from the size (about four bytes a token),
    /// clipped like the prompt copy. The real count replaces it once loaded.
    pub fn estimate_tokens(&self) -> u32 {
        if !self.loadable() {
            return 0;
        }
        let chars = (self.bytes as usize).min(MAX_FILE_CHARS);
        (chars.div_ceil(4) + 40).min(u32::MAX as usize) as u32
    }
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
    /// `files` with their size and kind (same order). Empty for a skill
    /// built by hand; [`Skill::file_entries`] then derives them from `files`.
    pub file_info: Vec<SkillFile>,
    /// True when the skill owns its folder (a SKILL.md, or a lone Markdown
    /// file in its own folder): files under `dir` belong to it. A plain
    /// Markdown file directly in a root shares that folder with other skills.
    pub owns_folder: bool,
    pub scripts: Vec<ScriptFile>,
    pub warnings: Vec<String>,
}

impl Skill {
    pub fn node_id(&self) -> String {
        format!("{BODY_NODE_PREFIX}{}", self.id)
    }

    /// The checklist node of one extra file: `sys/skill.<id>/<path>`, or a
    /// short hashed id when the path would make it too long for a node id.
    pub fn file_node_id(&self, rel: &str) -> String {
        let plain = format!("{}/{rel}", self.node_id());
        if plain.len() <= 150 && !plain.chars().any(|c| c.is_control()) {
            return plain;
        }
        use sha2::{Digest, Sha256};
        let d = Sha256::digest(rel.as_bytes());
        let hex: String = d.iter().take(6).map(|b| format!("{b:02x}")).collect();
        format!("{}/#{hex}", self.node_id())
    }

    /// Every listed extra file with its kind. Uses the scanned `file_info`;
    /// falls back to `files` (kind from the extension, size unknown).
    pub fn file_entries(&self) -> Vec<SkillFile> {
        if !self.file_info.is_empty() || self.files.is_empty() {
            return self.file_info.clone();
        }
        self.files
            .iter()
            .map(|p| {
                let full = format!("{}/{p}", self.dir);
                let kind = self
                    .scripts
                    .iter()
                    .find(|s| s.path == full)
                    .map(|s| FileKind::Script(s.kind))
                    .or_else(|| {
                        Path::new(p)
                            .extension()
                            .and_then(|e| e.to_str())
                            .and_then(ScriptKind::from_extension)
                            .map(FileKind::Script)
                    })
                    .unwrap_or_else(|| {
                        if is_binary_name(p) {
                            FileKind::Binary
                        } else {
                            FileKind::Text
                        }
                    });
                SkillFile {
                    path: p.clone(),
                    bytes: 0,
                    kind,
                }
            })
            .collect()
    }

    /// One extra file by its path: relative to the folder, workspace-relative,
    /// with `./` or the node id in front.
    pub fn find_file(&self, raw: &str) -> Option<SkillFile> {
        let q = raw.trim().trim_start_matches("./");
        let node = self.node_id();
        let q = q
            .strip_prefix(&format!("{node}/"))
            .or_else(|| q.strip_prefix(&format!("{}/", self.dir)))
            .unwrap_or(q);
        let entries = self.file_entries();
        entries
            .iter()
            .find(|f| f.path == q || self.file_node_id(&f.path) == raw.trim())
            .cloned()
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
            "moreFiles": self.more_files,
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
    /// The workspace the skills were found in (extra files are read from it
    /// when loaded). Empty for a set built by hand.
    pub root: String,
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
        file_info: Vec::new(),
        owns_folder: false,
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

/// Extensions that are never text.
fn is_binary_name(name: &str) -> bool {
    let ext = Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "tif" | "tiff" | "heic"
            | "psd" | "pdf" | "zip" | "gz" | "tgz" | "bz2" | "xz" | "7z" | "rar" | "tar"
            | "ttf" | "otf" | "woff" | "woff2" | "eot" | "mp3" | "wav" | "ogg" | "flac"
            | "m4a" | "mp4" | "mov" | "avi" | "mkv" | "webm" | "db" | "sqlite" | "bin"
            | "so" | "dylib" | "dll" | "class" | "pyc" | "o" | "a" | "wasm" | "docx"
            | "xlsx" | "pptx" | "doc" | "xls" | "ppt" | "odt" | "key" | "pages"
    )
}

/// True when the first bytes of a file hold a NUL (binary content).
fn sniff_binary(path: &Path) -> bool {
    use std::io::Read;
    let mut buf = [0u8; SNIFF_BYTES];
    let n = std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut buf))
        .unwrap_or(0);
    buf[..n].contains(&0)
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
    skill.owns_folder = true;
    let mut stack: Vec<(PathBuf, usize)> = vec![(dir.to_path_buf(), 0)];
    let mut files: Vec<SkillFile> = Vec::new();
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
            let bytes = std::fs::metadata(&entry).map(|m| m.len()).unwrap_or(0);
            let kind = match script_kind_of(&entry, in_scripts) {
                Some(kind) => {
                    skill.scripts.push(ScriptFile {
                        path: rel_path(workspace, &entry),
                        kind,
                    });
                    FileKind::Script(kind)
                }
                None if is_binary_name(&name) || sniff_binary(&entry) => FileKind::Binary,
                None => FileKind::Text,
            };
            files.push(SkillFile {
                path: rel_in_skill,
                bytes,
                kind,
            });
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    skill.scripts.sort_by(|a, b| a.path.cmp(&b.path));
    if files.len() > MAX_LISTED_FILES {
        skill.more_files = files.len() - MAX_LISTED_FILES;
        files.truncate(MAX_LISTED_FILES);
    }
    skill.files = files.iter().map(|f| f.path.clone()).collect();
    skill.file_info = files;
}

/// Find every skill in a workspace. Never fails: problems are warnings.
pub fn discover(workspace: &str) -> SkillSet {
    let ws = Path::new(workspace);
    let mut set = SkillSet {
        root: workspace.to_string(),
        ..SkillSet::default()
    };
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
        head.push(format!(
            "Files: {}{more}. Each file is a checklist item of its own and is not in your context until needed: read one with read_file, or load it into this prompt with {SKILL_TOOL} {{\"name\": \"{}\", \"file\": \"<path>\"}}.",
            skill.files.join(", "),
            skill.name
        ));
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

/// One OnDemand node per listed extra file of every skill that is not `off`:
/// `sys/skill.<id>/<path>`, always out until the model or the person turns
/// it on (also for an `on` skill: only its body starts in). Binary files get
/// no node: they can never be sent. `states` is this chat's node states, so
/// a loaded file is measured exactly; the others carry a size estimate.
pub fn file_tree_items(
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    states: &HashMap<String, ItemState>,
    measure: &dyn Fn(&str) -> usize,
) -> Vec<ReadItem> {
    let mut out = Vec::new();
    for (i, s) in set
        .skills
        .iter()
        .filter(|s| mode_of(prefs, s) != SkillMode::Off)
        .enumerate()
    {
        for (j, f) in s.file_entries().iter().enumerate() {
            if !f.loadable() {
                continue;
            }
            let node = s.file_node_id(&f.path);
            let tokens = match states.get(&node) {
                Some(ItemState::In) | Some(ItemState::Note) | Some(ItemState::Temp) => {
                    render_file(set, s, f)
                        .map(|t| measure(&t).min(u32::MAX as usize) as u32)
                        .unwrap_or_else(|| f.estimate_tokens())
                }
                _ => f.estimate_tokens(),
            };
            let mut item = ReadItem::sys_part(
                node.trim_start_matches("sys/"),
                &format!("Skill file: {} / {}", s.name, f.path),
                tokens,
            );
            item.id = node;
            item.kind = NodeKind::SysPart;
            item.source = "skill-file".into();
            item.locator = Some(format!("{}/{}", s.dir, f.path));
            // After every body (1024 + i), grouped by skill.
            item.order = 4096 + (i as i64) * (MAX_LISTED_FILES as i64 + 1) + j as i64;
            item.initial_state = ItemState::Out;
            item.initial_pin = Pin::None;
            item.owner = Owner::System;
            out.push(item);
        }
    }
    out
}

/// One extra file as put in the prompt when its node is in: a header that
/// names the skill and the path, then the text (clipped). A script is shown
/// as text with the rule that it never runs. `None` when it cannot be read.
pub fn render_file(set: &SkillSet, skill: &Skill, f: &SkillFile) -> Option<String> {
    if !f.loadable() || set.root.is_empty() {
        return None;
    }
    let rel = format!("{}/{}", skill.dir, f.path);
    if rel.contains("..") {
        return None;
    }
    let mut warnings = Vec::new();
    let mut text = read_text(&Path::new(&set.root).join(&rel), &mut warnings, &rel)?;
    let clipped = text.chars().count() > MAX_FILE_CHARS;
    if clipped {
        text = text.chars().take(MAX_FILE_CHARS).collect();
    }
    let mut head = vec![format!(
        "{FILE_MARKER_PREFIX}{}/{}] ### Skill file: {} / {}",
        skill.id, f.path, skill.name, f.path
    )];
    head.push(format!(
        "Path: {rel} (read only; part of the skill '{}').",
        skill.name
    ));
    if let FileKind::Script(kind) = f.kind {
        head.push(format!(
            "This is a {} script. It never runs here: read it for its logic and do the work with your own tools.",
            kind.as_str()
        ));
    }
    let fence = if is_markdown(&f.path) { "" } else { "```" };
    let mut out = format!("{}\n\n", head.join("\n"));
    if fence.is_empty() {
        out.push_str(text.trim_end());
    } else {
        out.push_str(&format!("{fence}\n{}\n{fence}", text.trim_end()));
    }
    if clipped {
        out.push_str("\n\n[… clipped: read the rest of the file with read_file]");
    }
    Some(out)
}

/// Every node's state in this chat (the skill nodes are looked up in it).
pub fn session_states(db_path: &str, session_key: &str) -> HashMap<String, ItemState> {
    let Ok(conn) = crate::db::open_db(db_path) else {
        return HashMap::new();
    };
    crate::context_tree::store::load_nodes(&conn, session_key)
        .map(|nodes| {
            nodes
                .into_iter()
                .filter(|n| !n.deleted)
                .map(|n| (n.id.as_str().to_string(), n.state))
                .collect()
        })
        .unwrap_or_default()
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
    compose_with(base, set, states, &HashSet::new())
}

/// [`compose`] plus every extra file whose node is in, after its skill's body.
/// `already_read` holds workspace-relative paths whose `read_file` result is
/// still in this request: such a file gets a one-line pointer instead of a
/// second copy, so the same text is never sent twice.
pub fn compose_with(
    base: &str,
    set: &SkillSet,
    states: &HashMap<String, ItemState>,
    already_read: &HashSet<String>,
) -> String {
    let mut out = match states.get(CATALOG_NODE) {
        Some(ItemState::Out) => strip_catalog(base),
        _ => base.to_string(),
    };
    for s in &set.skills {
        if states.get(&s.node_id()) == Some(&ItemState::In) {
            out.push_str("\n\n");
            out.push_str(&render_body(s, None));
        }
        for f in s.file_entries() {
            if states.get(&s.file_node_id(&f.path)) != Some(&ItemState::In) {
                continue;
            }
            let rel = format!("{}/{}", s.dir, f.path);
            if already_read.contains(&rel) {
                out.push_str(&format!(
                    "\n\n{FILE_MARKER_PREFIX}{}/{}] Skill file {rel} (skill '{}') is loaded: its text is the read_file result for that path earlier in this chat.",
                    s.id, f.path, s.name
                ));
                continue;
            }
            if let Some(text) = render_file(set, s, &f) {
                out.push_str("\n\n");
                out.push_str(&text);
            }
        }
    }
    out
}

// ─── Reads of skill files (read_file linked to its skill) ───────────────────

/// One `read_file` (or similar) call that read a file of a skill.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRead {
    /// The skill's id (`pdf-processing`).
    pub skill: String,
    /// Relative to the skill's folder; the skill file itself is its file name
    /// (`SKILL.md`).
    pub path: String,
    pub turn: u32,
    pub call_index: u32,
    pub tool_use_id: String,
}

/// A path as a tool call wrote it, made workspace-relative.
pub fn normalize_read_path(workspace: &str, raw: &str) -> String {
    let mut p = raw.trim().replace('\\', "/");
    let ws = workspace.trim_end_matches('/');
    if !ws.is_empty() {
        if let Some(rest) = p.strip_prefix(&format!("{ws}/")) {
            p = rest.to_string();
        }
    }
    while let Some(rest) = p.strip_prefix("./") {
        p = rest.to_string();
    }
    while p.contains("//") {
        p = p.replace("//", "/");
    }
    p.trim_start_matches('/').to_string()
}

/// The skill a path belongs to, and the path inside its folder.
pub fn skill_of_path<'a>(set: &'a SkillSet, rel: &str) -> Option<(&'a Skill, String)> {
    for s in &set.skills {
        if rel == s.file {
            let name = Path::new(&s.file)
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| s.file.clone());
            return Some((s, name));
        }
    }
    for s in &set.skills {
        if !s.owns_folder || s.dir.is_empty() {
            continue;
        }
        if let Some(inner) = rel.strip_prefix(&format!("{}/", s.dir)) {
            if !inner.is_empty() && !inner.contains("..") {
                return Some((s, inner.to_string()));
            }
        }
    }
    None
}

/// The file reads of a request view that touched a skill, with the tree's
/// turn numbers (`turn/tN/call/K`).
pub fn reads_in_view(
    set: &SkillSet,
    view: &[crate::types::Message],
    nums: &crate::context_tree::wiring::TurnNumbers,
) -> Vec<SkillRead> {
    if set.is_empty() {
        return Vec::new();
    }
    let turns = crate::turn_memory::split_turns(view);
    let mut turn_at: Vec<Option<u32>> = vec![None; view.len()];
    for t in &turns {
        for slot in turn_at.iter_mut().take(t.end.min(view.len())).skip(t.start) {
            *slot = Some(nums.abs(t.no));
        }
    }
    let (_, reads) = crate::context_tree::memory_checklist::duplicate_calls_abs(view, &|i| {
        turn_at.get(i).copied().flatten()
    });
    link_reads(set, &reads)
}

/// Keep the reads whose path is in a skill folder.
pub fn link_reads(
    set: &SkillSet,
    reads: &[crate::context_tree::memory_checklist::FileRead],
) -> Vec<SkillRead> {
    reads
        .iter()
        .filter_map(|r| {
            let rel = normalize_read_path(&set.root, &r.path);
            skill_of_path(set, &rel).map(|(s, inner)| SkillRead {
                skill: s.id.clone(),
                path: inner,
                turn: r.turn,
                call_index: r.call_index,
                tool_use_id: r.tool_use_id.clone(),
            })
        })
        .collect()
}

pub fn ensure_reads_table(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS skill_file_reads (
            session_key TEXT NOT NULL,
            turn INTEGER NOT NULL,
            call_index INTEGER NOT NULL,
            skill_id TEXT NOT NULL,
            path TEXT NOT NULL,
            tool_use_id TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (session_key, turn, call_index)
        );",
    )
}

/// Store this request's skill reads. A read stays known after its turn is
/// summarized ("read earlier"); rows past `total_turns` (a rewind) go.
pub fn record_reads(
    conn: &Connection,
    session_key: &str,
    reads: &[SkillRead],
    total_turns: u32,
) -> rusqlite::Result<()> {
    ensure_reads_table(conn)?;
    conn.execute(
        "DELETE FROM skill_file_reads WHERE session_key = ?1 AND turn > ?2",
        params![session_key, total_turns as i64],
    )?;
    for r in reads {
        conn.execute(
            "INSERT INTO skill_file_reads (session_key, turn, call_index, skill_id, path, tool_use_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(session_key, turn, call_index) DO UPDATE SET
               skill_id = excluded.skill_id, path = excluded.path, tool_use_id = excluded.tool_use_id",
            params![
                session_key,
                r.turn as i64,
                r.call_index as i64,
                r.skill,
                r.path,
                r.tool_use_id
            ],
        )?;
    }
    Ok(())
}

/// [`record_reads`] on a database path; errors are logged, never raised.
pub fn record_reads_at(db_path: &str, session_key: &str, reads: &[SkillRead], total_turns: u32) {
    let r = crate::db::open_db(db_path)
        .map_err(|e| e.to_string())
        .and_then(|c| record_reads(&c, session_key, reads, total_turns).map_err(|e| e.to_string()));
    if let Err(e) = r {
        tracing::debug!(error = %e, "skills: storing file reads failed");
    }
}

pub fn load_reads(conn: &Connection, session_key: &str) -> Vec<SkillRead> {
    if ensure_reads_table(conn).is_err() {
        return Vec::new();
    }
    let Ok(mut stmt) = conn.prepare(
        "SELECT skill_id, path, turn, call_index, tool_use_id FROM skill_file_reads
         WHERE session_key = ?1 ORDER BY turn, call_index",
    ) else {
        return Vec::new();
    };
    stmt.query_map(params![session_key], |row| {
        Ok(SkillRead {
            skill: row.get(0)?,
            path: row.get(1)?,
            turn: row.get::<_, i64>(2)? as u32,
            call_index: row.get::<_, i64>(3)? as u32,
            tool_use_id: row.get(4)?,
        })
    })
    .map(|rows| rows.filter_map(|r| r.ok()).collect())
    .unwrap_or_default()
}

/// True when a read's tool result goes in the next request: its turn node
/// is in and its call node (when it has one) is not out.
pub fn read_in_context(states: &HashMap<String, ItemState>, r: &SkillRead) -> bool {
    let sends = |s: Option<&ItemState>| {
        matches!(s, Some(ItemState::In) | Some(ItemState::Note) | Some(ItemState::Temp))
    };
    let turn = states.get(&format!("turn/t{}", r.turn));
    let call = states.get(&format!("turn/t{}/call/{}", r.turn, r.call_index));
    turn == Some(&ItemState::In) && (call.is_none() || sends(call))
}

/// Workspace-relative paths of skill files whose read is in the next request.
pub fn paths_in_context(
    set: &SkillSet,
    reads: &[SkillRead],
    states: &HashMap<String, ItemState>,
) -> HashSet<String> {
    reads
        .iter()
        .filter(|r| read_in_context(states, r))
        .filter_map(|r| {
            let s = set.skills.iter().find(|s| s.id == r.skill)?;
            Some(format!("{}/{}", s.dir, r.path))
        })
        .collect()
}

/// The system prompt base for one request with everything this chat loaded:
/// [`compose_with`] fed from the database.
pub fn compose_for_session(base: &str, set: &SkillSet, db_path: &str, session_key: &str) -> String {
    let states = session_states(db_path, session_key);
    let reads = crate::db::open_db(db_path)
        .map(|c| load_reads(&c, session_key))
        .unwrap_or_default();
    compose_with(base, set, &states, &paths_in_context(set, &reads, &states))
}

/// What a file row of the Skills group shows (`fileList[].state`).
pub fn file_state(
    node: Option<&crate::context_tree::model::Node>,
    loadable: bool,
    reads: &[&SkillRead],
    states: &HashMap<String, ItemState>,
) -> &'static str {
    if let Some(n) = node {
        if matches!(n.state, ItemState::In | ItemState::Note | ItemState::Temp) {
            return "sent";
        }
    }
    if reads.iter().any(|r| read_in_context(states, r)) {
        return "read";
    }
    if node.is_some_and(|n| n.loaded_at.is_some()) {
        return "leftOut";
    }
    if !reads.is_empty() {
        return "readEarlier";
    }
    if !loadable {
        return "binary";
    }
    "notRead"
}

/// [`annotate_with`] plus, per skill, `body` and `fileList` (every listed file
/// with its node, size, tokens and state) and the chat's `skillReads` (which
/// tool call read which skill file), from this chat's nodes and stored reads.
pub fn annotate_session(
    snapshot: &mut Value,
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    conn: Option<&Connection>,
    session_key: &str,
) {
    annotate_with(snapshot, set, prefs);
    let (nodes, reads) = match conn {
        Some(c) if !session_key.is_empty() => (
            crate::context_tree::store::load_nodes(c, session_key).unwrap_or_default(),
            load_reads(c, session_key),
        ),
        _ => (Vec::new(), Vec::new()),
    };
    let nodes: Vec<_> = nodes.into_iter().filter(|n| !n.deleted).collect();
    let states: HashMap<String, ItemState> = nodes
        .iter()
        .map(|n| (n.id.as_str().to_string(), n.state))
        .collect();
    let node_of = |id: &str| nodes.iter().find(|n| n.id.as_str() == id);
    let Some(list) = snapshot.get_mut("skills").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for (entry, s) in list.iter_mut().zip(set.skills.iter()) {
        let mine: Vec<&SkillRead> = reads.iter().filter(|r| r.skill == s.id).collect();
        let turns_of = |path: &str| -> Vec<u32> {
            let mut t: Vec<u32> = mine.iter().filter(|r| r.path == path).map(|r| r.turn).collect();
            t.dedup();
            t
        };
        let body_name = Path::new(&s.file)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| s.file.clone());
        let body_reads: Vec<&SkillRead> =
            mine.iter().copied().filter(|r| r.path == body_name).collect();
        let body_node = node_of(&s.node_id());
        entry["body"] = json!({
            "path": body_name,
            "node": s.node_id(),
            "state": file_state(body_node, true, &body_reads, &states),
            "readTurns": turns_of(&body_name),
            "tokens": body_node.map(|n| n.tokens_full),
        });
        let files: Vec<Value> = s
            .file_entries()
            .iter()
            .map(|f| {
                let id = s.file_node_id(&f.path);
                let node = if f.loadable() { node_of(&id) } else { None };
                let fr: Vec<&SkillRead> =
                    mine.iter().copied().filter(|r| r.path == f.path).collect();
                json!({
                    "path": f.path,
                    "full": format!("{}/{}", s.dir, f.path),
                    "bytes": f.bytes,
                    "tokens": node.map(|n| n.tokens_full).unwrap_or_else(|| f.estimate_tokens()),
                    "kind": f.kind.as_str(),
                    "script": match f.kind { FileKind::Script(k) => Some(k.as_str()), _ => None },
                    "loadable": f.loadable(),
                    "node": if f.loadable() { Some(id) } else { None },
                    "state": file_state(node, f.loadable(), &fr, &states),
                    "readTurns": turns_of(&f.path),
                })
            })
            .collect();
        entry["fileList"] = Value::Array(files);
    }
    if let Some(obj) = snapshot.as_object_mut() {
        obj.insert(
            "skillReads".into(),
            Value::Array(
                reads
                    .iter()
                    .filter_map(|r| {
                        let s = set.skills.iter().find(|s| s.id == r.skill)?;
                        let is_body = Path::new(&s.file)
                            .file_name()
                            .is_some_and(|n| n.to_string_lossy() == r.path);
                        Some(json!({
                            "turn": r.turn,
                            "call": r.call_index,
                            "skill": s.node_id(),
                            "name": s.name,
                            "path": r.path,
                            "node": if is_body { s.node_id() } else { s.file_node_id(&r.path) },
                            "inContext": read_in_context(&states, r),
                        }))
                    })
                    .collect(),
            ),
        );
    }
}

/// [`annotate_session`] on a database path.
pub fn annotate_session_at(
    snapshot: &mut Value,
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    db_path: &str,
    session_key: &str,
) {
    let conn = crate::db::open_db(db_path).ok();
    annotate_session(snapshot, set, prefs, conn.as_ref(), session_key);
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
        description: "Load a skill's full instructions (SKILL.md) by the name shown under '## Skills' in the system prompt. Call it before starting a task a skill covers; the instructions then join the system prompt for the rest of the chat (the person can see and switch it in the checklist). Read the skill's other files with read_file, or load one with `file`, only when its instructions point to them. Scripts in a skill are never executed by this tool.".into(),
        input_schema: json!({
            "type": "object",
            "properties": {
                "name": { "type": "string", "description": "The skill's name from the Skills list." },
                "arguments": { "type": "string", "description": "Optional arguments for the skill ($ARGUMENTS)." },
                "file": { "type": "string", "description": "Optional: one file of the skill's folder (path relative to it, as in its 'Files:' line) to load into the system prompt instead of the instructions. Scripts load as text and never run." }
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
    if let Some(raw_file) = input
        .get("file")
        .or_else(|| input.get("path"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|f| !f.is_empty())
    {
        return answer_load_file(set, prefs, skill, raw_file, include);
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

/// `skill_load {name, file}`: turn one extra file's node on (it joins the
/// prompt after the body from the next step), or return its text when the
/// checklist is off. The skill file itself loads the body. Binary and
/// oversized files are refused; a script comes back as text, never run.
fn answer_load_file(
    set: &SkillSet,
    prefs: &BTreeMap<String, SkillMode>,
    skill: &Skill,
    raw_file: &str,
    include: Option<IncludeFn<'_>>,
) -> (String, bool) {
    let body_name = Path::new(&skill.file)
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_default();
    let q = raw_file.trim_start_matches("./");
    if q == body_name || q == skill.file {
        return answer_load(
            set,
            prefs,
            &json!({ "name": skill.name }),
            include,
        );
    }
    let Some(f) = skill.find_file(raw_file) else {
        return (
            json!({
                "ok": false,
                "error": format!("The skill '{}' has no file '{}'.", skill.name, clip_chars(raw_file, 120)),
                "files": skill.files,
            })
            .to_string(),
            true,
        );
    };
    if !f.loadable() {
        return (
            json!({
                "ok": false,
                "error": if f.kind == FileKind::Binary {
                    format!("{} is a binary file; it cannot be loaded as text.", f.path)
                } else {
                    format!("{} is over {MAX_SKILL_FILE_BYTES} bytes; read the part you need with read_file.", f.path)
                },
            })
            .to_string(),
            true,
        );
    }
    let node = skill.file_node_id(&f.path);
    let mut out = json!({
        "ok": true,
        "skill": skill.name,
        "file": format!("{}/{}", skill.dir, f.path),
        "node": node,
    });
    if let FileKind::Script(kind) = f.kind {
        out["script"] = json!(kind.as_str());
        out["scriptsRunnable"] = json!(false);
    }
    match include.map(|inc| inc(&node)) {
        Some(Ok(true)) => {
            out["loaded"] = json!("system_prompt");
            out["note"] = json!(format!(
                "{} is in your system prompt from your next step, under '### Skill file: {} / {}'.",
                f.path, skill.name, f.path
            ));
            (out.to_string(), false)
        }
        other => {
            if let Some(Err(e)) = &other {
                tracing::debug!(skill = %skill.name, file = %f.path, error = %e, "skill_load: file include failed");
            }
            match render_file(set, skill, &f) {
                Some(text) => {
                    out["loaded"] = json!("result");
                    out["content"] = json!(text);
                    (out.to_string(), false)
                }
                None => (
                    json!({
                        "ok": false,
                        "error": format!("{} could not be read; try read_file.", f.path),
                    })
                    .to_string(),
                    true,
                ),
            }
        }
    }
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
