//! The main agent in groups (unified plan, Phase 4).
//!
//! The main agent of a chat (depth 0) gets its own group tools:
//! `group_create` (home = its own chat), `group_post`, `group_read`,
//! `list_groups` and `group_members`. It sits in its chat's groups as
//! `host`: not counted in `MIN_AGENTS`, never woken by `decide()`. What
//! happens in a group reaches it on demand: the prompt lists the chat's
//! groups as a checklist (title, purpose, unread count) and only the groups
//! checked with `group_checklist` add what is new to its context each turn
//! (the user's answer to the plan's section 8). `mainDigest` = true brings
//! back the old always-on digest of every group.
//!
//! Groups are mainly a lasting container for shared context: the main agent
//! hosts them (runs them as an admin: answers join requests, invites) but is
//! never woken in them and its chat does not fill up with them.

use super::{ParentEnv, SubagentManager};
use crate::types::ToolDefinition;
use crate::ws::envelope::Party;
use crate::ws::{digest, groups};
use serde_json::{json, Value};
use std::sync::Arc;

pub const TOOL_MAIN_GROUP_CREATE: &str = "group_create";
pub const TOOL_MAIN_GROUP_POST: &str = "group_post";
pub const TOOL_MAIN_GROUP_READ: &str = "group_read";
pub const TOOL_MAIN_LIST_GROUPS: &str = "list_groups";
pub const TOOL_MAIN_GROUP_MEMBERS: &str = "group_members";
pub const TOOL_MAIN_GROUP_PLAYBOOK: &str = super::playbooks_bridge::TOOL_GROUP_PLAYBOOK;
pub const TOOL_MAIN_GROUP_CHECKLIST: &str = "group_checklist";
pub const TOOL_MAIN_GROUP_REQUESTS: &str = "group_requests";
pub const MAIN_GROUP_TOOL_NAMES: &[&str] = &[
    TOOL_MAIN_GROUP_CREATE,
    TOOL_MAIN_GROUP_POST,
    TOOL_MAIN_GROUP_READ,
    TOOL_MAIN_LIST_GROUPS,
    TOOL_MAIN_GROUP_MEMBERS,
    TOOL_MAIN_GROUP_PLAYBOOK,
    TOOL_MAIN_GROUP_CHECKLIST,
    TOOL_MAIN_GROUP_REQUESTS,
];

/// Key (in the chat conversation's room meta) of the groups checked into
/// the main agent's context.
const CHECKLIST_KEY: &str = "contextGroups";

pub fn is_main_group_tool(name: &str) -> bool {
    MAIN_GROUP_TOOL_NAMES.contains(&name)
}

impl SubagentManager {
    pub fn main_group_tool_definitions() -> Vec<ToolDefinition> {
        // group_create asks the user every time (it can raise costs); the
        // others answer from or into the user's own groups.
        let def = |name: &str, description: &str, schema: Value, policy: Option<&str>| ToolDefinition {
            name: name.into(),
            description: description.into(),
            input_schema: schema,
            webview_only: false,
            approval_policy: policy.map(str::to_string),
        };
        vec![
            def(
                TOOL_MAIN_GROUP_CREATE,
                &format!(
                    "Create a group: a lasting room of this chat where at least {} agents (sub-agents of this chat, or shareable agents of other chats) talk with the user under rules. Only when the user asks for a group. You join as host. The user approves it.",
                    groups::MIN_AGENTS
                ),
                json!({"type": "object", "properties": {
                    "name": {"type": "string"},
                    "purpose": {"type": "string"},
                    "members": {"type": "array", "items": {"type": "string"}, "description": "Agent names or ids"},
                    "preset": {"type": "string", "enum": ["social", "everyone", "round_table", "wait_turn", "moderated"]}
                }, "required": ["name", "members"]}),
                Some("always_ask"),
            ),
            def(
                TOOL_MAIN_GROUP_POST,
                "Post a message in one of this chat's groups, as its host. Mention members with @name to wake them.",
                json!({"type": "object", "properties": {"group": {"type": "string", "description": "Group id or #name"}, "text": {"type": "string"}, "replyTo": {"type": "string"}}, "required": ["group", "text"]}),
                None,
            ),
            def(
                TOOL_MAIN_GROUP_READ,
                "Read one of this chat's groups, oldest first (the whole thread behind a digest).",
                json!({"type": "object", "properties": {"group": {"type": "string"}, "before": {"type": "string"}, "thread": {"type": "string"}, "limit": {"type": "integer"}}, "required": ["group"]}),
                None,
            ),
            def(TOOL_MAIN_LIST_GROUPS, "List this chat's groups with their members and rules.", json!({"type": "object", "properties": {}}), None),
            def(
                TOOL_MAIN_GROUP_MEMBERS,
                "Invite an agent to one of this chat's groups (it is asked first and joins when it accepts), or remove one. Pass role to make a member admin.",
                json!({"type": "object", "properties": {"group": {"type": "string"}, "add": {"type": "string", "description": "Agent name or id to invite"}, "note": {"type": "string", "description": "Why it is invited"}, "remove": {"type": "string", "description": "Agent name or id to remove"}, "member": {"type": "string", "description": "Member whose role to set"}, "role": {"type": "string", "enum": ["member", "admin", "observer"]}}, "required": ["group"]}),
                None,
            ),
            super::playbooks_bridge::playbook_tool_definition(),
            def(
                TOOL_MAIN_GROUP_CHECKLIST,
                "Check a group into your context (what is new there is added to each of your turns) or uncheck it. Check only the groups the current work needs; group_read reads one once.",
                json!({"type": "object", "properties": {"group": {"type": "string"}, "check": {"type": "boolean"}}, "required": ["group", "check"]}),
                None,
            ),
            def(
                TOOL_MAIN_GROUP_REQUESTS,
                "Join requests and invites in this chat's groups: list them, or accept or decline one (you host the groups, so you decide like an admin).",
                json!({"type": "object", "properties": {"request": {"type": "string", "description": "Request id to answer; leave out to list"}, "answer": {"type": "string", "enum": ["accept", "decline"]}}}),
                None,
            ),
        ]
    }

    /// The groups of chat `root` checked into its main agent's context.
    pub fn checked_groups(&self, root: &str) -> Vec<String> {
        let Some(conn) = self.ws_conn() else { return Vec::new() };
        let _ = crate::ws::board::ensure_tables(&conn);
        crate::ws::board::room_meta_get(&conn, &digest::session_conversation(root), CHECKLIST_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str::<Vec<String>>(&v).ok())
            .unwrap_or_default()
    }

    /// Check (or uncheck) a group of chat `root` into the main context.
    pub fn set_checked(&self, root: &str, gid: &str, check: bool) -> Result<Vec<String>, String> {
        let conn = self.ws_conn().ok_or("The message store is not open.")?;
        crate::ws::board::ensure_tables(&conn).map_err(|e| e.to_string())?;
        let mut list = self.checked_groups(root);
        list.retain(|g| g != gid);
        if check {
            list.push(gid.to_string());
            // Start from now: what was before is read with group_read.
            let _ = digest::mark_read(&conn, gid, root);
        }
        crate::ws::board::room_meta_set(&conn, &digest::session_conversation(root), CHECKLIST_KEY, &json!(list).to_string()).map_err(|e| e.to_string())?;
        Ok(list)
    }

    /// The main agent's prompt paragraph for chat `session_key`: its groups,
    /// then the digests it has not seen. Empty without a message store.
    pub fn main_group_prompt(&self, session_key: &str) -> String {
        let Some(conn) = self.ws_conn() else { return String::new() };
        let root = self.root_of(session_key);
        let mut out = groups::for_main(&conn, &root, &self.group_agents());
        if !self.settings().main_digest {
            // On demand: a checklist; only checked groups add their news.
            let ids = groups::of_home(&conn, &root).unwrap_or_default();
            if ids.is_empty() {
                return out;
            }
            let checked = self.checked_groups(&root);
            let mut lines = Vec::new();
            let mut news = Vec::new();
            for gid in &ids {
                let Ok(Some(g)) = groups::group_row(&conn, gid) else { continue };
                let on = checked.contains(gid);
                let unread = digest::unread(&conn, gid, &root).unwrap_or(0);
                let purpose = g["purpose"].as_str().unwrap_or("");
                lines.push(format!(
                    "- [{}] #{} (id {gid}){}{}",
                    if on { "x" } else { " " },
                    g["name"].as_str().unwrap_or(""),
                    if purpose.is_empty() { String::new() } else { format!(": {purpose}") },
                    if unread > 0 && !on { format!(" ({unread} new)") } else { String::new() }
                ));
                if on {
                    if let Ok(Some(t)) = digest::take_group(&conn, gid, &root) {
                        news.push(format!("- {t}"));
                    }
                }
            }
            let requests = crate::ws::group_social::open_requests(&conn, None, None)
                .unwrap_or_default()
                .into_iter()
                .filter(|r| ids.iter().any(|g| r["group"] == g.as_str()))
                .count();
            out.push_str("\nGroup checklist (checked groups are in your context; check one with group_checklist only when the work needs it, or read one once with group_read):\n");
            out.push_str(&lines.join("\n"));
            if requests > 0 {
                out.push_str(&format!("\n{requests} join request(s) or invite(s) wait in your groups (group_requests)."));
            }
            if !news.is_empty() {
                out.push_str("\nNew in your checked groups:\n");
                out.push_str(&news.join("\n"));
            }
            return out;
        }
        {
            let seen = digest::take_unseen(&conn, &root, session_key, true).unwrap_or_default();
            if !seen.is_empty() {
                out.push_str("\nSince your last turn in your groups:\n");
                out.push_str(&seen.iter().map(|d| format!("- {d}")).collect::<Vec<_>>().join("\n"));
            }
        }
        out
    }

    /// After a post in a group: write the home chat's digest when due.
    pub(crate) fn digest_tick(&self, gid: &str) {
        // On demand (the default) nothing is pushed to the main chat.
        if !self.settings().main_digest {
            return;
        }
        if let Some(conn) = self.ws_conn() {
            let _ = digest::tick(&conn, gid, crate::ws::now_ms(), false);
        }
    }

    /// The agent a name or id means for the chat `root`: this chat's agents
    /// first, then shareable agents of other chats. An agent of another chat
    /// that is not shareable is refused by name.
    fn agent_pid(&self, root: &str, name: &str) -> Result<String, String> {
        let n = name.trim().trim_start_matches('@');
        if n.is_empty() {
            return Err("Name an agent.".into());
        }
        let n = n.strip_prefix("agent:").unwrap_or(n);
        let lower = n.to_lowercase();
        let all = self.group_agents();
        let is = |a: &groups::AgentInfo| a.pid == format!("agent:{n}") || a.name.to_lowercase() == lower || a.title.as_deref().is_some_and(|t| t.to_lowercase() == lower);
        let pick = |hits: Vec<&groups::AgentInfo>| -> Option<Result<String, String>> {
            match hits.len() {
                0 => None,
                1 => Some(Ok(hits[0].pid.clone())),
                _ => Some(Err(format!("Several agents are called {n}; use an id: {}.", hits.iter().map(|a| a.pid.clone()).collect::<Vec<_>>().join(", ")))),
            }
        };
        if let Some(r) = pick(all.iter().filter(|a| a.root == root && is(a)).collect()) {
            return r;
        }
        if let Some(r) = pick(all.iter().filter(|a| a.root != root && a.shareable && is(a)).collect()) {
            return r;
        }
        let id = self.resolve_id(n);
        if self.get(&id).is_some() || all.iter().any(is) {
            return Err(format!("{n} belongs to another chat and is not shareable; spawn one here or pick a shareable agent."));
        }
        Err(format!("No agent called {n}."))
    }

    /// "this chat has 2 (Writer, Critic)" for the group_create error.
    fn chat_agents_line(&self, root: &str) -> String {
        let mine: Vec<String> = self.group_agents().into_iter().filter(|a| a.root == root && a.status != "deleted").map(|a| a.name).collect();
        if mine.is_empty() {
            "this chat has none".into()
        } else {
            format!("this chat has {} ({})", mine.len(), mine.join(", "))
        }
    }

    /// Run a main-agent group tool for the chat of `env`.
    pub fn handle_main_group_tool(self: &Arc<Self>, tool: &str, input: &Value, env: &ParentEnv) -> (String, bool) {
        let Some(conn) = self.ws_conn() else { return ("The message store is not open.".into(), true) };
        let root = self.root_of(&env.session_key);
        let agents = self.group_agents();
        let s = |k: &str| input.get(k).and_then(Value::as_str).unwrap_or("").trim().to_string();
        let my_gid = |r: &str| -> Result<String, String> {
            let gid = groups::resolve(&conn, r)?;
            let g = groups::get(&conn, &gid, &agents)?;
            if g["group"]["homeRoot"].as_str() == Some(root.as_str()) {
                Ok(gid)
            } else {
                Err("That group belongs to another chat.".into())
            }
        };
        let r: Result<String, String> = (|| match tool {
            TOOL_MAIN_GROUP_CREATE => {
                let names: Vec<String> = input.get("members").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
                let mut pids = Vec::new();
                for n in &names {
                    let p = self.agent_pid(&root, n)?;
                    if p != groups::HOST_PID && !pids.contains(&p) {
                        pids.push(p);
                    }
                }
                if pids.len() < groups::MIN_AGENTS {
                    return Err(format!(
                        "need {} agents besides you; you named {} and {} — spawn one or pick a shareable one.",
                        groups::MIN_AGENTS,
                        pids.len(),
                        self.chat_agents_line(&root)
                    ));
                }
                let mut req = json!({ "name": s("name"), "purpose": s("purpose"), "members": pids, "homeRoot": root, "host": true });
                if !s("preset").is_empty() {
                    req["preset"] = json!(s("preset"));
                }
                let g = groups::create(&conn, &req, &agents)?;
                let gid = g["group"]["id"].as_str().unwrap_or("").to_string();
                let name = g["group"]["name"].as_str().unwrap_or("").to_string();
                Ok(format!("Created #{name} (id {gid}) with {} agents; you are its host.", pids.len()))
            }
            TOOL_MAIN_LIST_GROUPS => {
                let ids = groups::of_home(&conn, &root)?;
                if ids.is_empty() {
                    return Ok("This chat has no groups.".into());
                }
                let mut lines = Vec::new();
                for gid in ids {
                    let d = groups::get(&conn, &gid, &agents)?;
                    let g = d["group"].clone();
                    let members: Vec<String> = d["members"]
                        .as_array()
                        .cloned()
                        .unwrap_or_default()
                        .iter()
                        .filter(|m| m["membership"] != "left" && m["pid"] != "user")
                        .map(|m| format!("{} ({}, {})", m["name"].as_str().unwrap_or(""), m["pid"].as_str().unwrap_or(""), m["presence"].as_str().unwrap_or("")))
                        .collect();
                    lines.push(format!("- #{} (id {gid}, {}, rules: {}): {}", g["name"].as_str().unwrap_or(""), g["state"].as_str().unwrap_or(""), g["preset"].as_str().unwrap_or(""), members.join(", ")));
                }
                Ok(lines.join("\n"))
            }
            TOOL_MAIN_GROUP_READ => {
                let gid = my_gid(&s("group"))?;
                let limit = input.get("limit").and_then(Value::as_u64).unwrap_or(30) as usize;
                let out = groups::read(&conn, &gid, input.get("before").and_then(Value::as_str), input.get("thread").and_then(Value::as_str), limit)?;
                let lines: Vec<String> = out["messages"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .map(|m| format!("{} · {} ({}): {}", m["id"].as_str().unwrap_or(""), m["fromName"].as_str().unwrap_or(""), m["from"].as_str().unwrap_or(""), m["text"].as_str().unwrap_or("")))
                    .collect();
                if lines.is_empty() {
                    return Ok("No messages in that group yet.".into());
                }
                Ok(format!("#{}:\n{}", out["group"]["name"].as_str().unwrap_or(""), lines.join("\n")))
            }
            TOOL_MAIN_GROUP_POST => {
                let gid = my_gid(&s("group"))?;
                groups::ensure_host(&conn, &gid, &root)?;
                let out = self.group_post_as(&gid, Party::new(groups::HOST_PID, "Main agent"), &s("text"), input.get("replyTo").and_then(Value::as_str).map(str::to_string), vec![], vec![], env, false)?;
                let woken = out["dispatch"]["wake"].as_array().map(|a| a.len()).unwrap_or(0);
                Ok(format!("Posted as {} in group {gid}; {woken} member(s) woken.", out["message"].as_str().unwrap_or("")))
            }
            TOOL_MAIN_GROUP_PLAYBOOK => {
                let gid = my_gid(&s("group"))?;
                groups::ensure_host(&conn, &gid, &root)?;
                self.group_playbook_text(&gid, Party::new(groups::HOST_PID, "Main agent"), input, env)
            }
            TOOL_MAIN_GROUP_MEMBERS => {
                let gid = my_gid(&s("group"))?;
                let mut done = Vec::new();
                if !s("add").is_empty() {
                    // As in real life: the agent is asked first (an invite
                    // from the host), and joins when it accepts.
                    groups::ensure_host(&conn, &gid, &root)?;
                    let pid = self.agent_pid(&root, &s("add"))?;
                    let out = crate::ws::group_social::invite(&conn, &gid, groups::HOST_PID, &pid, &s("note"), &agents)?;
                    match out["state"].as_str() {
                        Some("joined") => done.push(format!("{} joined (it had asked to join)", s("add"))),
                        _ => {
                            self.notify_invite(&pid, &out);
                            done.push(format!("invited {}; it joins when it accepts (invite {})", s("add"), out["request"]["id"].as_str().unwrap_or("")));
                        }
                    }
                }
                if !s("role").is_empty() && !s("member").is_empty() {
                    let pid = self.agent_pid(&root, &s("member"))?;
                    groups::set_member(&conn, &gid, &pid, Some(&s("role")), None)?;
                    done.push(format!("{} is now {}", s("member"), s("role")));
                }
                if !s("remove").is_empty() {
                    let pid = self.agent_pid(&root, &s("remove"))?;
                    groups::remove_member(&conn, &gid, &pid, &agents)?;
                    done.push(format!("removed {}", s("remove")));
                }
                if done.is_empty() {
                    return Err("Say whom to add or remove.".into());
                }
                Ok(format!("Group {gid}: {}.", done.join(", ")))
            }
            TOOL_MAIN_GROUP_CHECKLIST => {
                let gid = my_gid(&s("group"))?;
                let check = input.get("check").and_then(Value::as_bool).unwrap_or(true);
                let list = self.set_checked(&root, &gid, check)?;
                Ok(format!("{} group {gid}. Checked now: {}.", if check { "Checked" } else { "Unchecked" }, if list.is_empty() { "none".to_string() } else { list.join(", ") }))
            }
            TOOL_MAIN_GROUP_REQUESTS => {
                let ids = groups::of_home(&conn, &root)?;
                if s("request").is_empty() {
                    let open: Vec<String> = crate::ws::group_social::open_requests(&conn, None, None)?
                        .into_iter()
                        .filter(|r| ids.iter().any(|g| r["group"] == g.as_str()))
                        .map(|r| format!("- {} · {} {} for {} in {} (by {}){}", r["id"].as_str().unwrap_or(""), r["state"].as_str().unwrap_or(""), r["kind"].as_str().unwrap_or(""), r["pid"].as_str().unwrap_or(""), r["group"].as_str().unwrap_or(""), r["by"].as_str().unwrap_or(""), r["note"].as_str().filter(|n| !n.is_empty()).map(|n| format!(": {n}")).unwrap_or_default()))
                        .collect();
                    return Ok(if open.is_empty() { "No join requests or invites wait in this chat's groups.".into() } else { open.join("\n") });
                }
                let accept = matches!(s("answer").as_str(), "accept" | "yes" | "approve");
                let out = crate::ws::group_social::decide(&conn, &s("request"), groups::HOST_PID, accept, &agents)?;
                if out["state"] == "pending" {
                    if let Some(pid) = out["request"]["pid"].as_str() {
                        self.notify_invite(pid, &out);
                    }
                }
                Ok(format!("Request {}: {}.", s("request"), out["state"].as_str().unwrap_or("")))
            }
            _ => Err(format!("Unknown group tool {tool}.")),
        })();
        match r {
            Ok(t) => (t, false),
            Err(e) => (e, true),
        }
    }
}
