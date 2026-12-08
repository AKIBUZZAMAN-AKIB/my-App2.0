//! Groups as in real life: discovery, join requests, invites, approval.

use super::group_social as social;
use super::groups::{self, AgentInfo};
use super::test_seed;
use serde_json::json;

fn agent(id: &str, name: &str, root: &str, shareable: bool) -> AgentInfo {
    AgentInfo { pid: format!("agent:{id}"), name: name.into(), status: "done".into(), shareable, root: root.into(), ..Default::default() }
}

fn agents() -> Vec<AgentInfo> {
    vec![
        agent("a", "Ann", "chat1", false),
        agent("b", "Bo", "chat1", false),
        agent("c", "Cy", "chat1", false),
        agent("d", "Dee", "chat1", false),
        agent("e", "Eve", "chat1", false),
        agent("x", "Xan", "chat2", false),
    ]
}

fn make(c: &rusqlite::Connection) -> String {
    let g = groups::create(c, &json!({"name": "launch", "purpose": "ship v2", "members": ["a", "b", "c"], "homeRoot": "chat1"}), &agents()).unwrap();
    g["group"]["id"].as_str().unwrap().to_string()
}

fn in_group(c: &rusqlite::Connection, gid: &str, pid: &str) -> bool {
    social::role_of(c, gid, pid).is_some()
}

#[test]
fn nearby_groups_list_title_and_purpose() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    let found = social::discover(&c, "agent:d", &agents()).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!((found[0]["name"].as_str(), found[0]["purpose"].as_str()), (Some("launch"), Some("ship v2")));
    assert_eq!(found[0]["members"], 3);
    // Members do not see their own group as nearby; another chat's
    // non-shareable agent cannot join, so it does not see it either.
    assert!(social::discover(&c, "agent:a", &agents()).unwrap().is_empty());
    assert!(social::discover(&c, "agent:x", &agents()).unwrap().is_empty());
    let text = social::nearby_for_agent(&c, "agent:d", &agents());
    assert!(text.contains("#launch") && text.contains("ship v2") && text.contains(&gid), "{text}");
    // Private groups are not listed.
    social::set_policy(&c, &gid, "user", &json!({"visibility": "private"})).unwrap();
    assert!(social::discover(&c, "agent:d", &agents()).unwrap().is_empty());
}

#[test]
fn join_request_needs_an_admin() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    let r = social::request_join(&c, &gid, "agent:d", "I can test it", &agents()).unwrap();
    assert_eq!(r["state"], "pending");
    let id = r["request"]["id"].as_str().unwrap().to_string();
    // Asking twice keeps one request.
    let again = social::request_join(&c, &gid, "agent:d", "", &agents()).unwrap();
    assert_eq!(again["request"]["id"], id.as_str());
    // A plain member cannot accept (default: admins approve).
    let e = social::decide(&c, &id, "agent:b", true, &agents()).unwrap_err();
    assert!(e.contains("admin"), "{e}");
    assert!(!in_group(&c, &gid, "agent:d"));
    // The user (the group's owner) accepts.
    let ok = social::decide(&c, &id, "user", true, &agents()).unwrap();
    assert_eq!(ok["state"], "joined");
    assert!(in_group(&c, &gid, "agent:d"));
    let log = groups::read(&c, &gid, None, None, 50).unwrap().to_string();
    assert!(log.contains("Dee asked to join") && log.contains("I can test it") && log.contains("accepted Dee's request"), "{log}");
}

#[test]
fn admin_member_approves_and_members_policy() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    groups::set_member(&c, &gid, "agent:a", Some("admin"), None).unwrap();
    let id = social::request_join(&c, &gid, "agent:d", "", &agents()).unwrap()["request"]["id"].as_str().unwrap().to_string();
    social::decide(&c, &id, "agent:a", false, &agents()).unwrap();
    assert!(!in_group(&c, &gid, "agent:d"));
    // With approveJoins = members, any member may let someone in.
    social::set_policy(&c, &gid, "agent:a", &json!({"approveJoins": "members"})).unwrap();
    let id = social::request_join(&c, &gid, "agent:e", "", &agents()).unwrap()["request"]["id"].as_str().unwrap().to_string();
    assert_eq!(social::decide(&c, &id, "agent:b", true, &agents()).unwrap()["state"], "joined");
    // Plain members cannot change the policy.
    assert!(social::set_policy(&c, &gid, "agent:b", &json!({"visibility": "open"})).is_err());
}

#[test]
fn invite_asks_the_invitee_first() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    let r = social::invite(&c, &gid, "agent:b", "d", "we need a tester", &agents()).unwrap();
    assert_eq!(r["state"], "pending");
    assert!(!in_group(&c, &gid, "agent:d"), "not added before it says yes");
    let id = r["request"]["id"].as_str().unwrap().to_string();
    // Someone else cannot accept for Dee.
    assert!(social::decide(&c, &id, "agent:c", true, &agents()).is_err());
    // Dee sees the invite near it, then accepts.
    assert!(social::nearby_for_agent(&c, "agent:d", &agents()).contains("You are invited to"));
    assert_eq!(social::decide(&c, &id, "agent:d", true, &agents()).unwrap()["state"], "joined");
    assert!(in_group(&c, &gid, "agent:d"));
    // A declined invite adds nobody.
    let id = social::invite(&c, &gid, "agent:b", "e", "", &agents()).unwrap()["request"]["id"].as_str().unwrap().to_string();
    social::decide(&c, &id, "agent:e", false, &agents()).unwrap();
    assert!(!in_group(&c, &gid, "agent:e"));
}

#[test]
fn invites_by_admins_only_need_approval() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    social::set_policy(&c, &gid, "user", &json!({"invites": "admins"})).unwrap();
    let r = social::invite(&c, &gid, "agent:b", "d", "", &agents()).unwrap();
    assert_eq!(r["state"], "proposed");
    let id = r["request"]["id"].as_str().unwrap().to_string();
    // The invitee cannot accept a proposal no admin approved.
    assert!(social::decide(&c, &id, "agent:d", true, &agents()).is_err());
    assert_eq!(social::decide(&c, &id, "user", true, &agents()).unwrap()["state"], "pending");
    assert_eq!(social::decide(&c, &id, "agent:d", true, &agents()).unwrap()["state"], "joined");
}

#[test]
fn request_and_invite_meet() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    // Invited first: asking to join accepts the invite.
    social::invite(&c, &gid, "user", "d", "", &agents()).unwrap();
    assert_eq!(social::request_join(&c, &gid, "agent:d", "", &agents()).unwrap()["state"], "joined");
    // Asked first: the user's invite accepts the request.
    social::request_join(&c, &gid, "agent:e", "", &agents()).unwrap();
    assert_eq!(social::invite(&c, &gid, "user", "e", "", &agents()).unwrap()["state"], "joined");
}

#[test]
fn open_and_private_groups() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    social::set_policy(&c, &gid, "user", &json!({"visibility": "open"})).unwrap();
    assert_eq!(social::request_join(&c, &gid, "agent:d", "", &agents()).unwrap()["state"], "joined");
    social::set_policy(&c, &gid, "user", &json!({"visibility": "private"})).unwrap();
    let e = social::request_join(&c, &gid, "agent:e", "", &agents()).unwrap_err();
    assert!(e.contains("invite only"), "{e}");
    // Still the same rule for who may be in a group at all.
    let e = social::invite(&c, &gid, "user", "x", "", &agents()).unwrap_err();
    assert!(e.contains("not shareable"), "{e}");
}

#[test]
fn withdraw_and_lists() {
    let c = test_seed::empty_db();
    let gid = make(&c);
    let id = social::request_join(&c, &gid, "agent:d", "", &agents()).unwrap()["request"]["id"].as_str().unwrap().to_string();
    assert_eq!(social::open_requests(&c, Some(&gid), None).unwrap().len(), 1);
    // The user sees it to decide; a plain member does not.
    assert_eq!(social::open_requests(&c, None, Some("agent:d")).unwrap().len(), 1);
    assert!(social::open_requests(&c, None, Some("agent:b")).unwrap().is_empty());
    assert_eq!(social::decide(&c, &id, "agent:d", false, &agents()).unwrap()["state"], "cancelled");
    assert!(social::open_requests(&c, Some(&gid), None).unwrap().is_empty());
    assert!(social::decide(&c, &id, "user", true, &agents()).is_err(), "closed requests stay closed");
}
