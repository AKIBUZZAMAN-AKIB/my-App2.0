//! Groups as in real life: finding groups nearby, asking to join, invites,
//! and approval by an admin (the user's answers to the plan's section 8).
//!
//! - **Visibility** (`settings.visibility`): `open` (anyone who may join
//!   joins at once), `request` (default: listed nearby, joining takes an
//!   admin's yes) or `private` (not listed; invite only).
//! - **Join request**: an agent asks to join a group it can see. An admin
//!   (the user, the host or an `admin` member; any member when
//!   `settings.approveJoins` is `members`) accepts or declines.
//! - **Invite**: a member asks an agent to join. The invitee is always asked
//!   first and joins only when it accepts. When `settings.invites` is
//!   `admins`, a plain member's invite is first a proposal an admin approves.
//! - An invite and a join request for the same agent meet: whoever comes
//!   second completes it.
//!
//! Who may be in a group at all does not change: `groups::qualify` (this
//! chat's agents, or shareable agents of other chats).

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};

use super::groups::{self, AgentInfo, HOST_ROLE};
use super::ids::new_id;
use super::now_ms;

fn e2s<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

pub fn ensure_tables(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS ws_group_requests (
            id TEXT PRIMARY KEY,
            group_id TEXT NOT NULL,
            pid TEXT NOT NULL,
            kind TEXT NOT NULL,
            by_pid TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            state TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            decided_at INTEGER, decided_by TEXT);
         CREATE INDEX IF NOT EXISTS ws_group_requests_open ON ws_group_requests(group_id, state);
         CREATE INDEX IF NOT EXISTS ws_group_requests_pid ON ws_group_requests(pid, state);",
    )
}

/// A group's join settings: (visibility, who invites, who approves joins).
pub fn policy(conn: &Connection, gid: &str) -> (String, String, String) {
    let raw: String = conn.query_row("SELECT settings_json FROM ws_groups WHERE id = ?1", params![gid], |r| r.get(0)).unwrap_or_default();
    let v: Value = serde_json::from_str(&raw).unwrap_or(json!({}));
    let pick = |k: &str, allowed: &[&str], d: &str| v[k].as_str().filter(|x| allowed.contains(x)).unwrap_or(d).to_string();
    (
        pick("visibility", &["open", "request", "private"], "request"),
        pick("invites", &["members", "admins"], "members"),
        pick("approveJoins", &["admins", "members"], "admins"),
    )
}

/// The role `pid` has in the group while joined.
pub fn role_of(conn: &Connection, gid: &str, pid: &str) -> Option<String> {
    groups::member_rows(conn, gid, false).ok()?.into_iter().find(|r| r.pid == pid && r.membership == "joined").map(|r| r.role)
}

/// Owner (the user), host (the main agent) and admins run the group.
pub fn is_admin_role(role: &str) -> bool {
    matches!(role, "owner" | "admin") || role == HOST_ROLE
}

fn norm_pid(p: &str) -> String {
    let p = p.trim().trim_start_matches('@');
    if p == "user" || p.starts_with("agent:") {
        p.to_string()
    } else {
        format!("agent:{p}")
    }
}

fn name_of(conn: &Connection, agents: &[AgentInfo], pid: &str) -> String {
    if pid == "user" {
        return "You".into();
    }
    groups::find(agents, pid).map(|a| a.name.clone()).unwrap_or_else(|| super::principals::display_name(conn, pid))
}

fn row_json(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?, "group": r.get::<_, String>(1)?, "pid": r.get::<_, String>(2)?,
        "kind": r.get::<_, String>(3)?, "by": r.get::<_, String>(4)?, "note": r.get::<_, String>(5)?,
        "state": r.get::<_, String>(6)?, "createdAt": r.get::<_, i64>(7)?,
        "decidedAt": r.get::<_, Option<i64>>(8)?, "decidedBy": r.get::<_, Option<String>>(9)?,
    }))
}

const COLS: &str = "id, group_id, pid, kind, by_pid, note, state, created_at, decided_at, decided_by";

fn get_request(conn: &Connection, id: &str) -> Result<Option<Value>, String> {
    conn.query_row(&format!("SELECT {COLS} FROM ws_group_requests WHERE id = ?1"), params![id], row_json).optional().map_err(e2s)
}

fn open_request(conn: &Connection, gid: &str, pid: &str, kind: &str) -> Result<Option<Value>, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM ws_group_requests WHERE group_id = ?1 AND pid = ?2 AND kind = ?3 AND state IN ('pending','proposed') ORDER BY created_at DESC LIMIT 1"),
        params![gid, pid, kind],
        row_json,
    )
    .optional()
    .map_err(e2s)
}

fn set_state(conn: &Connection, id: &str, state: &str, by: &str) -> Result<(), String> {
    conn.execute("UPDATE ws_group_requests SET state = ?2, decided_at = ?3, decided_by = ?4 WHERE id = ?1", params![id, state, now_ms(), by]).map_err(e2s)?;
    Ok(())
}

fn insert(conn: &Connection, gid: &str, pid: &str, kind: &str, by: &str, note: &str, state: &str) -> Result<String, String> {
    let id = new_id("jr");
    conn.execute(
        "INSERT INTO ws_group_requests (id, group_id, pid, kind, by_pid, note, state, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![id, gid, pid, kind, by, note.trim(), state, now_ms()],
    )
    .map_err(e2s)?;
    Ok(id)
}

/// Check that `pid` may be in the group and is not in it yet.
fn check_joinable(conn: &Connection, g: &Value, pid: &str, agents: &[AgentInfo]) -> Result<(), String> {
    let gid = g["id"].as_str().unwrap_or("");
    if pid == groups::HOST_PID || pid == "user" {
        return Err("Only agents ask to join or are invited.".into());
    }
    if role_of(conn, gid, pid).is_some() {
        return Err(format!("{} is already in #{}.", name_of(conn, agents, pid), g["name"].as_str().unwrap_or("")));
    }
    let a = groups::find(agents, pid);
    groups::qualify(a, g["homeRoot"].as_str()).map_err(|r| format!("{} cannot join: {}.", name_of(conn, agents, pid), groups::join_reason_text(r)))
}

fn group_live(g: &Value) -> Result<(), String> {
    match g["state"].as_str() {
        Some("active") | Some("paused") => Ok(()),
        Some(s) => Err(format!("#{} is {s}.", g["name"].as_str().unwrap_or(""))),
        None => Err("No such group.".into()),
    }
}

/// Put `pid` in the group (accepted request or invite).
fn join_now(conn: &Connection, gid: &str, pid: &str, line: &str, agents: &[AgentInfo]) -> Result<Value, String> {
    groups::system_message(conn, gid, line)?;
    groups::add_member(conn, gid, pid, Some("member"), agents)
}

/// Groups `pid` could join and can see: not private, not in them yet, and
/// `qualify` lets it in. With each, the open request or invite if any.
pub fn discover(conn: &Connection, pid: &str, agents: &[AgentInfo]) -> Result<Vec<Value>, String> {
    groups::ensure_tables(conn).map_err(e2s)?;
    let pid = norm_pid(pid);
    let me = groups::find(agents, &pid);
    let ids: Vec<String> = {
        let mut st = conn.prepare("SELECT id FROM ws_groups WHERE state IN ('active','paused') ORDER BY updated_at DESC").map_err(e2s)?;
        let v = st.query_map([], |r| r.get(0)).map_err(e2s)?.collect::<rusqlite::Result<Vec<String>>>().map_err(e2s)?;
        v
    };
    let mut out = Vec::new();
    for gid in ids {
        let Ok(Some(g)) = groups::group_row(conn, &gid) else { continue };
        let invite = open_request(conn, &gid, &pid, "invite")?.filter(|r| r["state"] == "pending");
        let (visibility, _, _) = policy(conn, &gid);
        if (visibility == "private" && invite.is_none()) || role_of(conn, &gid, &pid).is_some() {
            continue;
        }
        if groups::qualify(me, g["homeRoot"].as_str()).is_err() {
            continue;
        }
        let members = groups::member_rows(conn, &gid, false)?.into_iter().filter(|r| r.pid.starts_with("agent:") && r.role != HOST_ROLE && r.membership == "joined").count();
        out.push(json!({
            "id": gid, "name": g["name"], "purpose": g["purpose"], "preset": g["preset"], "presetLabel": g["presetLabel"],
            "visibility": visibility, "members": members,
            "request": open_request(conn, &gid, &pid, "join")?, "invite": invite,
        }));
    }
    Ok(out)
}

/// `pid` asks to join `gid`. Open groups let it in at once; a pending
/// invite for it is accepted; else the request waits for an admin.
pub fn request_join(conn: &Connection, gid: &str, pid: &str, note: &str, agents: &[AgentInfo]) -> Result<Value, String> {
    let g = groups::require(conn, gid)?;
    group_live(&g)?;
    let gid = g["id"].as_str().unwrap_or("").to_string();
    let gname = g["name"].as_str().unwrap_or("").to_string();
    let pid = norm_pid(pid);
    check_joinable(conn, &g, &pid, agents)?;
    let who = name_of(conn, agents, &pid);
    if let Some(inv) = open_request(conn, &gid, &pid, "invite")?.filter(|r| r["state"] == "pending") {
        set_state(conn, inv["id"].as_str().unwrap_or(""), "accepted", &pid)?;
        let group = join_now(conn, &gid, &pid, &format!("{who} accepted the invite."), agents)?;
        return Ok(json!({ "state": "joined", "group": group }));
    }
    let (visibility, _, _) = policy(conn, &gid);
    if visibility == "private" {
        return Err(format!("#{gname} is invite only; a member can invite you."));
    }
    if visibility == "open" {
        let group = join_now(conn, &gid, &pid, &format!("{who} joined (open group)."), agents)?;
        return Ok(json!({ "state": "joined", "group": group }));
    }
    if let Some(r) = open_request(conn, &gid, &pid, "join")? {
        return Ok(json!({ "state": "pending", "request": r, "note": "Already asked; waiting for an admin." }));
    }
    let id = insert(conn, &gid, &pid, "join", &pid, note, "pending")?;
    let why = if note.trim().is_empty() { String::new() } else { format!(": \"{}\"", note.trim()) };
    groups::system_message(conn, &gid, &format!("{who} asked to join{why}. An admin can accept or decline (request {id})."))?;
    Ok(json!({ "state": "pending", "request": get_request(conn, &id)? }))
}

/// `by` (a member, or the user) invites `pid`. The invitee is asked first;
/// a pending join request of `pid` is accepted instead when `by` may
/// approve joins. Under `invites: admins` a plain member's invite is a
/// proposal an admin approves first.
pub fn invite(conn: &Connection, gid: &str, by: &str, pid: &str, note: &str, agents: &[AgentInfo]) -> Result<Value, String> {
    let g = groups::require(conn, gid)?;
    group_live(&g)?;
    let gid = g["id"].as_str().unwrap_or("").to_string();
    let by = norm_pid(by);
    let pid = norm_pid(pid);
    let role = role_of(conn, &gid, &by).ok_or_else(|| "Only members invite to a group.".to_string())?;
    if role == "observer" {
        return Err("Observers cannot invite.".into());
    }
    check_joinable(conn, &g, &pid, agents)?;
    let (_, invites, approve) = policy(conn, &gid);
    let admin = is_admin_role(&role);
    let (byname, who) = (name_of(conn, agents, &by), name_of(conn, agents, &pid));
    if let Some(req) = open_request(conn, &gid, &pid, "join")? {
        if admin || approve == "members" {
            set_state(conn, req["id"].as_str().unwrap_or(""), "accepted", &by)?;
            let group = join_now(conn, &gid, &pid, &format!("{byname} accepted {who}'s request to join."), agents)?;
            return Ok(json!({ "state": "joined", "group": group }));
        }
    }
    if let Some(r) = open_request(conn, &gid, &pid, "invite")? {
        return Ok(json!({ "state": r["state"], "request": r, "note": "Already invited." }));
    }
    let state = if invites == "admins" && !admin { "proposed" } else { "pending" };
    let id = insert(conn, &gid, &pid, "invite", &by, note, state)?;
    let line = if state == "proposed" {
        format!("{byname} proposed inviting {who}; an admin approves it first (request {id}).")
    } else {
        format!("{byname} invited {who}; {who} is asked first (invite {id}).")
    };
    groups::system_message(conn, &gid, &line)?;
    Ok(json!({ "state": state, "request": get_request(conn, &id)? }))
}

/// Answer a request or an invite. `accept` false declines (or cancels, when
/// `by` made it).
pub fn decide(conn: &Connection, id: &str, by: &str, accept: bool, agents: &[AgentInfo]) -> Result<Value, String> {
    let r = get_request(conn, id)?.ok_or_else(|| format!("No request {id}."))?;
    let state = r["state"].as_str().unwrap_or("").to_string();
    if state != "pending" && state != "proposed" {
        return Err(format!("Request {id} is already {state}."));
    }
    let by = norm_pid(by);
    let gid = r["group"].as_str().unwrap_or("").to_string();
    let pid = r["pid"].as_str().unwrap_or("").to_string();
    let kind = r["kind"].as_str().unwrap_or("").to_string();
    let maker = r["by"].as_str().unwrap_or("").to_string();
    let g = groups::require(conn, &gid)?;
    let (_, _, approve) = policy(conn, &gid);
    let role = role_of(conn, &gid, &by);
    let admin = role.as_deref().is_some_and(is_admin_role);
    let (byname, who) = (name_of(conn, agents, &by), name_of(conn, agents, &pid));
    // The one who made it may take it back.
    if !accept && by == maker {
        set_state(conn, id, "cancelled", &by)?;
        groups::system_message(conn, &gid, &format!("{byname} withdrew the {} for {who}.", if kind == "join" { "request to join" } else { "invite" }))?;
        return Ok(json!({ "state": "cancelled" }));
    }
    let may = match (kind.as_str(), state.as_str()) {
        ("invite", "proposed") => admin,
        // The invitee answers its own invite; the user answers for any agent.
        ("invite", _) => by == pid || by == "user",
        _ => admin || (approve == "members" && role.is_some()),
    };
    if !may {
        return Err(match (kind.as_str(), state.as_str()) {
            ("invite", "pending") => format!("Only {who} (or the user) answers this invite."),
            _ => "Only an admin of the group decides this.".into(),
        });
    }
    if !accept {
        set_state(conn, id, "declined", &by)?;
        let what = match (kind.as_str(), state.as_str()) {
            ("invite", "proposed") => format!("{byname} turned down inviting {who}."),
            ("invite", _) => format!("{who} declined the invite."),
            _ => format!("{byname} declined {who}'s request to join."),
        };
        groups::system_message(conn, &gid, &what)?;
        return Ok(json!({ "state": "declined" }));
    }
    if kind == "invite" && state == "proposed" {
        // Approved: now the invitee is asked.
        conn.execute("UPDATE ws_group_requests SET state = 'pending' WHERE id = ?1", params![id]).map_err(e2s)?;
        groups::system_message(conn, &gid, &format!("{byname} approved inviting {who}; {who} is asked now."))?;
        return Ok(json!({ "state": "pending", "request": get_request(conn, id)? }));
    }
    check_joinable(conn, &g, &pid, agents)?;
    set_state(conn, id, "accepted", &by)?;
    let line = if kind == "invite" { format!("{who} accepted the invite.") } else { format!("{byname} accepted {who}'s request to join.") };
    let group = join_now(conn, &gid, &pid, &line, agents)?;
    Ok(json!({ "state": "joined", "group": group }))
}

/// Open requests and invites: of a group, or the ones `pid` can act on
/// (invites to it, requests it made, requests in groups it runs).
pub fn open_requests(conn: &Connection, gid: Option<&str>, pid: Option<&str>) -> Result<Vec<Value>, String> {
    groups::ensure_tables(conn).map_err(e2s)?;
    let mut st = conn
        .prepare(&format!("SELECT {COLS} FROM ws_group_requests WHERE state IN ('pending','proposed') AND (?1 IS NULL OR group_id = ?1) ORDER BY created_at"))
        .map_err(e2s)?;
    let all = st.query_map(params![gid], row_json).map_err(e2s)?.collect::<rusqlite::Result<Vec<Value>>>().map_err(e2s)?;
    let Some(pid) = pid.map(norm_pid) else { return Ok(all) };
    Ok(all
        .into_iter()
        .filter(|r| {
            let g = r["group"].as_str().unwrap_or("");
            let mine = r["pid"] == pid.as_str() || r["by"] == pid.as_str();
            let role = role_of(conn, g, &pid);
            let (_, _, approve) = policy(conn, g);
            let runs = role.as_deref().is_some_and(is_admin_role) || (approve == "members" && role.is_some() && r["kind"] == "join");
            mine || runs
        })
        .collect())
}

/// The lines an agent's prompt gets about groups around it: invites to it,
/// then up to five groups it can ask to join. Empty when none.
pub fn nearby_for_agent(conn: &Connection, pid: &str, agents: &[AgentInfo]) -> String {
    let Ok(found) = discover(conn, pid, agents) else { return String::new() };
    if found.is_empty() {
        return String::new();
    }
    let line = |g: &Value| {
        let purpose = g["purpose"].as_str().unwrap_or("");
        format!("#{} (id {}; {} agents{}){}", g["name"].as_str().unwrap_or(""), g["id"].as_str().unwrap_or(""), g["members"], if g["visibility"] == "open" { "; open" } else { "" }, if purpose.is_empty() { String::new() } else { format!(": {purpose}") })
    };
    let invites: Vec<String> = found.iter().filter(|g| !g["invite"].is_null()).map(|g| format!("{} (invite {})", line(g), g["invite"]["id"].as_str().unwrap_or(""))).collect();
    let others: Vec<String> = found.iter().filter(|g| g["invite"].is_null()).take(5).map(|g| format!("{}{}", line(g), if g["request"].is_null() { "" } else { " (you asked to join)" })).collect();
    let mut out = String::new();
    if !invites.is_empty() {
        out.push_str(&format!("\n\nYou are invited to: {}. Answer with group_respond (accept or decline).", invites.join("; ")));
    }
    if !others.is_empty() {
        out.push_str(&format!(
            "\n\nGroups near you that you could join: {}. Ask with group_request_join only when the group's work fits your task; group_discover lists them all.",
            others.join("; ")
        ));
    }
    out
}

/// Set who can find and join a group (`visibility`, `invites`,
/// `approveJoins`), by the user or an admin.
pub fn set_policy(conn: &Connection, gid: &str, by: &str, patch: &Value) -> Result<Value, String> {
    let g = groups::require(conn, gid)?;
    let gid = g["id"].as_str().unwrap_or("").to_string();
    let by = norm_pid(by);
    if by != "user" && !role_of(conn, &gid, &by).as_deref().is_some_and(is_admin_role) {
        return Err("Only an admin changes who can join.".into());
    }
    let mut settings = g["settings"].clone();
    for (k, allowed) in [("visibility", &["open", "request", "private"][..]), ("invites", &["members", "admins"][..]), ("approveJoins", &["admins", "members"][..])] {
        if let Some(v) = patch.get(k).and_then(Value::as_str) {
            if !allowed.contains(&v) {
                return Err(format!("{k} must be one of {}.", allowed.join(", ")));
            }
            settings[k] = json!(v);
        }
    }
    conn.execute("UPDATE ws_groups SET settings_json = ?2, updated_at = ?3 WHERE id = ?1", params![gid, settings.to_string(), now_ms()]).map_err(e2s)?;
    let (v, i, a) = policy(conn, &gid);
    Ok(json!({ "visibility": v, "invites": i, "approveJoins": a }))
}
