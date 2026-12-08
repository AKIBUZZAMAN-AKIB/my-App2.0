//! The main agent as a group host (unified plan, Phase 4).

use super::*;
use crate::ws::groups;
use crate::subagents::main_groups::*;
use crate::subagents::groups_bridge::TOOL_GROUP_PLAYBOOK;

fn setup() -> (Arc<SubagentManager>, ParentEnv) {
    let (m, _s, _a, e, _) = super::setup();
    std::fs::create_dir_all(&m.state_dir).unwrap();
    let db = m.state_dir.join("agent.db");
    {
        let c = crate::db::open_db(&db.to_string_lossy()).unwrap();
        crate::db::ensure_schema(&c).unwrap();
    }
    m.set_tree_db(&db.to_string_lossy());
    (m, e)
}

async fn agents(mgr: &Arc<SubagentManager>, env: &ParentEnv, names: &[&str]) -> Vec<SubagentRecord> {
    let mut ids = Vec::new();
    for name in names {
        ids.push(mgr.spawn(0, SpawnSpec { name: Some(name.to_string()), ..spec("ok") }, env).unwrap().id);
    }
    mgr.wait_for(&ids, None, Duration::from_secs(5)).await;
    ids.iter().map(|i| mgr.get(i).unwrap()).collect()
}

#[tokio::test]
async fn main_group_create_uses_own_session_as_home() {
    let (mgr, env) = setup();
    agents(&mgr, &env, &["writer", "critic", "editor"]).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Review", "members": ["writer", "@critic", "Editor"], "preset": "round_robin"}), &env);
    assert!(!err, "{out}");
    let conn = mgr.ws_conn().unwrap();
    let root = mgr.root_of(&env.session_key);
    let ids = groups::of_home(&conn, &root).unwrap();
    assert_eq!(ids.len(), 1, "the chat that asked is the home");
    let g = groups::get(&conn, &ids[0], &mgr.group_agents()).unwrap();
    assert_eq!(g["group"]["homeRoot"], root.as_str());
    // The host is a member, but not one of the three agents it named.
    let agents_in: Vec<&Value> = g["members"].as_array().unwrap().iter().filter(|m| m["pid"] != "user" && m["pid"] != groups::HOST_PID).collect();
    assert_eq!(agents_in.len(), 3);
    // It shows up in list_groups for this chat only.
    let (list, _) = mgr.handle_main_group_tool(TOOL_MAIN_LIST_GROUPS, &json!({}), &env);
    assert!(list.contains("#review") || list.to_lowercase().contains("review"), "{list}");
    let other = ParentEnv { session_key: "chat-2".into(), ..env.clone() };
    let (none, _) = mgr.handle_main_group_tool(TOOL_MAIN_LIST_GROUPS, &json!({}), &other);
    assert_eq!(none, "This chat has no groups.");
}

#[tokio::test]
async fn main_group_create_with_two_agents_explains() {
    let (mgr, env) = setup();
    agents(&mgr, &env, &["writer", "critic"]).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Duo", "members": ["writer", "critic"]}), &env);
    assert!(err);
    assert!(out.contains("need 3 agents"), "{out}");
    assert!(out.contains("this chat has 2 (critic, writer)"), "{out}");
    assert!(out.contains("spawn one or pick a shareable one"), "{out}");
    // An unknown name is named in the error.
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Trio", "members": ["writer", "critic", "ghost"]}), &env);
    assert!(err && out.contains("ghost"), "{out}");
}

#[tokio::test]
async fn main_group_names_prefer_this_chat_and_refuse_private_agents_elsewhere() {
    let (mgr, env) = setup();
    let other = ParentEnv { session_key: "chat-2".into(), ..env.clone() };
    let theirs = agents(&mgr, &other, &["scout"]).await;
    agents(&mgr, &env, &["writer", "critic"]).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Mix", "members": ["writer", "critic", "scout"]}), &env);
    assert!(err && out.contains("another chat") && out.contains("not shareable"), "{out}");
    // Once shareable, the other chat's agent can join.
    mgr.update(&theirs[0].id, |r| r.shareable = true);
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Mix", "members": ["writer", "critic", "scout"]}), &env);
    assert!(!err, "{out}");
}

#[test]
fn main_tool_list_has_group_tools_and_sub_agent_list_does_not() {
    let main: Vec<String> = SubagentManager::main_group_tool_definitions().into_iter().map(|t| t.name).collect();
    for n in MAIN_GROUP_TOOL_NAMES {
        assert!(main.iter().any(|m| m == n), "{n} offered to the main agent");
    }
    let sub: Vec<String> = SubagentManager::group_tool_definitions().into_iter().map(|t| t.name).collect();
    assert!(!sub.iter().any(|t| t == TOOL_MAIN_GROUP_CREATE), "sub-agents cannot create groups: {sub:?}");
    assert!(!sub.iter().any(|t| t == TOOL_MAIN_GROUP_MEMBERS));
}

#[tokio::test]
async fn group_playbook_vote_steers_wakes_and_needs_the_flag() {
    let (mgr, env) = setup();
    let recs = agents(&mgr, &env, &["writer", "critic", "editor"]).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Panel", "members": ["writer", "critic", "editor"]}), &env);
    assert!(!err, "{out}");
    let start = json!({"group": "#panel", "op": "start", "kind": "vote", "options": ["A", "B"], "text": "ship?"});
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_PLAYBOOK, &start, &env);
    assert!(err && out.contains("Playbooks are off"), "{out}");
    mgr.set_settings(&json!({"unifiedPlaybooks": true}));
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_PLAYBOOK, &start, &env);
    assert!(!err, "{out}");
    assert!(out.contains("vote") && out.contains("Next:"), "{out}");
    // The announcement post woke exactly the three voters.
    let conn = mgr.ws_conn().unwrap();
    let gid = groups::resolve(&conn, "#panel").unwrap();
    let room = format!("group:{gid}");
    let pb = crate::ws::playbooks::active(&conn, &room).unwrap().unwrap();
    assert_eq!(pb.view.next.len(), 3);
    // A ballot through the sub-agent tool.
    let (out, err) = mgr.handle_group_tool(&recs[0], TOOL_GROUP_PLAYBOOK, &json!({"group": gid, "op": "act", "action": "ballot", "option": "A"}), &env);
    assert!(!err, "{out}");
    let (out, err) = mgr.handle_group_tool(&recs[1], TOOL_GROUP_PLAYBOOK, &json!({"group": gid, "op": "act", "action": "ballot", "option": "A"}), &env);
    assert!(!err, "{out}");
    let (out, err) = mgr.handle_group_tool(&recs[2], TOOL_GROUP_PLAYBOOK, &json!({"group": gid, "op": "act", "action": "ballot", "option": "B"}), &env);
    assert!(!err, "{out}");
    assert!(out.contains("done") && out.contains("\"winner\":\"A\""), "{out}");
    // The result was posted in the group, and the rules apply again.
    let read = groups::read(&conn, &gid, None, None, 50).unwrap();
    assert!(read["messages"].as_array().unwrap().iter().any(|m| m["text"].as_str().unwrap_or("").contains("[vote result] A")), "{read}");
    assert!(crate::ws::playbooks::steer(&conn, &room, "user").is_none());
}

#[tokio::test]
async fn batch_runs_as_a_playbook_when_unified() {
    let (mgr, env) = setup();
    mgr.set_settings(&json!({"unifiedPlaybooks": true}));
    let (out, err) = mgr.handle_tool(0, TOOL_SPAWN, &json!({"task": "", "tasks": ["one", "two"], "mode": "pipeline"}), env.clone()).await;
    assert!(!err, "{out}");
    let conn = mgr.ws_conn().unwrap();
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM ws_playbooks WHERE engine = 'playbook' AND kind = 'pipeline' AND room LIKE 'batch:%' AND state = 'done'", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 1);
}

// ── Groups as in real life, and group context on demand ───────────────────

async fn crew(mgr: &Arc<SubagentManager>, env: &ParentEnv) -> String {
    agents(mgr, env, &["writer", "critic", "editor", "tester"]).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CREATE, &json!({"name": "Review", "purpose": "review the launch post", "members": ["writer", "critic", "editor"]}), env);
    assert!(!err, "{out}");
    let conn = mgr.ws_conn().unwrap();
    groups::of_home(&conn, &mgr.root_of(&env.session_key)).unwrap().remove(0)
}

#[tokio::test]
async fn main_add_is_an_invite_the_agent_accepts() {
    let (mgr, env) = setup();
    let gid = crew(&mgr, &env).await;
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_MEMBERS, &json!({"group": gid, "add": "tester", "note": "we need tests"}), &env);
    assert!(!err && out.contains("invited tester"), "{out}");
    let conn = mgr.ws_conn().unwrap();
    let tester = mgr.list().into_iter().find(|r| r.name == "tester").unwrap();
    let pid = format!("agent:{}", tester.id);
    assert!(crate::ws::group_social::role_of(&conn, &gid, &pid).is_none(), "not in before it accepts");
    // The tester sees the invite and the social tools, and accepts.
    assert!(mgr.has_social_tools(&tester));
    assert!(mgr.group_prompt(&tester).contains("You are invited to"));
    let req = crate::ws::group_social::open_requests(&conn, Some(&gid), None).unwrap().remove(0);
    let (out, err) = mgr.handle_group_tool(&tester, crate::subagents::groups_bridge::TOOL_GROUP_RESPOND, &json!({"request": req["id"], "answer": "accept"}), &env);
    assert!(!err && out.contains("Joined"), "{out}");
    assert!(crate::ws::group_social::role_of(&conn, &gid, &pid).is_some());
}

#[tokio::test]
async fn agent_finds_group_and_host_approves_request() {
    let (mgr, env) = setup();
    let gid = crew(&mgr, &env).await;
    let tester = mgr.list().into_iter().find(|r| r.name == "tester").unwrap();
    let (found, err) = mgr.handle_group_tool(&tester, crate::subagents::groups_bridge::TOOL_GROUP_DISCOVER, &json!({}), &env);
    assert!(!err && found.to_lowercase().contains("#review") && found.contains("review the launch post"), "{found}");
    let (out, err) = mgr.handle_group_tool(&tester, crate::subagents::groups_bridge::TOOL_GROUP_REQUEST_JOIN, &json!({"group": gid, "note": "I write tests"}), &env);
    assert!(!err && out.contains("Waiting"), "{out}");
    // The main agent hosts the group: its checklist mentions the request,
    // and it can accept it.
    assert!(mgr.main_group_prompt(&env.session_key).contains("join request"), "{}", mgr.main_group_prompt(&env.session_key));
    let (list, _) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_REQUESTS, &json!({}), &env);
    let id = list.split_whitespace().find(|w| w.starts_with("jr_")).unwrap().to_string();
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_REQUESTS, &json!({"request": id, "answer": "accept"}), &env);
    assert!(!err && out.contains("joined"), "{out}");
}

#[tokio::test]
async fn group_context_is_on_demand_via_checklist() {
    let (mgr, env) = setup();
    assert!(!mgr.settings().main_digest, "on demand is the default");
    let gid = crew(&mgr, &env).await;
    let writer = mgr.list().into_iter().find(|r| r.name == "writer").unwrap();
    mgr.group_post(&gid, SubagentManager::party_of(&writer), "draft one is ready", None, Vec::new(), Vec::new(), &env).unwrap();
    // Not checked: listed with its unread count, but the text stays out.
    let p = mgr.main_group_prompt(&env.session_key);
    assert!(p.contains("[ ] #Review") && p.contains("(1 new)"), "{p}");
    assert!(!p.contains("draft one is ready"), "{p}");
    // Checked: only what is new from now on comes in, once.
    let (out, err) = mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CHECKLIST, &json!({"group": gid, "check": true}), &env);
    assert!(!err, "{out}");
    mgr.group_post(&gid, SubagentManager::party_of(&writer), "draft two is ready", None, Vec::new(), Vec::new(), &env).unwrap();
    let p = mgr.main_group_prompt(&env.session_key);
    assert!(p.contains("[x] #Review") && p.contains("draft two is ready") && !p.contains("draft one"), "{p}");
    assert!(!mgr.main_group_prompt(&env.session_key).contains("draft two"), "shown once");
    // Unchecked again: nothing comes in.
    mgr.handle_main_group_tool(TOOL_MAIN_GROUP_CHECKLIST, &json!({"group": gid, "check": false}), &env);
    mgr.group_post(&gid, SubagentManager::party_of(&writer), "draft three", None, Vec::new(), Vec::new(), &env).unwrap();
    assert!(!mgr.main_group_prompt(&env.session_key).contains("draft three"));
}
