use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn envelope_round_trips_and_plain_text_gets_an_id() {
    let mut env = SteerEnvelope::new("use yarn, not npm");
    env.target = Some("sa_1".into());
    env.mode = Some("update".into());
    let back = SteerEnvelope::decode(&env.encode());
    assert_eq!(back, env);
    let plain = SteerEnvelope::decode("{not json but braces");
    assert_eq!(plain.text, "{not json but braces");
    assert!(plain.id.starts_with("st-"));
    // JSON without the wire key is user text, kept verbatim.
    let raw = r#"{"text":"hi"}"#;
    assert_eq!(SteerEnvelope::decode(raw).text, raw);
}

#[test]
fn steer_message_keeps_the_verbatim_text_and_is_recognised() {
    let env = SteerEnvelope::new("line one\n\nline two");
    let m = steer_message(&env, Some("intent: Amend"));
    let (id, text, patch) = steer_of(&m).unwrap();
    assert_eq!(id, env.id);
    assert_eq!(text, "line one\n\nline two");
    assert!(!patch);
    assert!(m.is_user_prompt());
    let pm = patch_message(&env.id, "goal now: x");
    let (pid, ptext, is_patch) = steer_of(&pm).unwrap();
    assert_eq!((pid.as_str(), ptext.as_str(), is_patch), (env.id.as_str(), "goal now: x", true));
    assert!(steer_of(&Message::user("[steer is a word]")).is_none());
}

#[test]
fn fast_path_handles_stop_and_tiny_info_only() {
    let base = PatchBase::default();
    assert_eq!(fast_path(&SteerEnvelope::new("stop!"), &base).unwrap().intent, SteerIntent::Cancel);
    assert_eq!(fast_path(&SteerEnvelope::new("থামো"), &base).unwrap().intent, SteerIntent::Cancel);
    assert_eq!(fast_path(&SteerEnvelope::new("port is 8080"), &base).unwrap().intent, SteerIntent::AddInfo);
    assert!(fast_path(&SteerEnvelope::new("how far along are you?"), &base).is_none());
    let mut upd = SteerEnvelope::new("use yarn");
    upd.mode = Some("update".into());
    assert!(fast_path(&upd, &base).is_none());
    assert!(fast_path(&SteerEnvelope::new("stop using npm and switch the whole build to yarn workspaces"), &base).is_none());
}

#[test]
fn parse_patch_reads_the_interpreter_json() {
    let ids = vec!["st-a".to_string()];
    let p = parse_patch(
        r#"Sure: {"intent":"Redirect","goal_edit":"build with yarn","plan_edit":null,"checklist":["swap lockfile"],"target_agent":null,"agent_note":"drop npm","ctx_ops":[]}"#,
        &ids,
        &PatchBase::default(),
    )
    .unwrap();
    assert_eq!(p.intent, SteerIntent::Redirect);
    assert_eq!(p.goal_edit.as_deref(), Some("build with yarn"));
    assert_eq!(p.checklist_ops.len(), 1);
    assert!(p.note().contains("goal now: build with yarn"));
    assert!(parse_patch("no json", &ids, &PatchBase::default()).is_none());
}

#[test]
fn steer_is_never_lost_without_a_patch() {
    // Interpreter absent / slow: the verbatim text still goes in once the grace
    // window passes, and a forced point (SP3) delivers at once.
    let hub = SteerHub::new();
    hub.set_grace_ms(60_000);
    let env = SteerEnvelope::new("also cover the edge case of empty input please");
    hub.enqueue(vec![env.clone()]);
    let d = hub.take_deliverable(&SafePoint::BetweenTools, false);
    assert!(d.messages.is_empty(), "waits for its patch inside the grace window");
    assert!(hub.has_pending());
    let d = hub.take_deliverable(&SafePoint::BeforeBreak, true);
    assert_eq!(d.delivered, vec![env.id.clone()]);
    assert_eq!(steer_of(&d.messages[0]).unwrap().1, env.text);
    assert!(!hub.has_pending());
    // Delivered once only.
    hub.enqueue(vec![env]);
    assert!(hub.take_deliverable(&SafePoint::BeforeModel, true).messages.is_empty());
}

#[test]
fn a_late_patch_becomes_a_patch_note_and_is_applied_once() {
    let hub = SteerHub::new();
    hub.set_grace_ms(0);
    let env = SteerEnvelope::new("actually build it for arm64 instead of x86 everywhere");
    hub.enqueue(vec![env.clone()]);
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert_eq!(d.delivered.len(), 1);
    let mut p = parse_patch(r#"{"intent":"Amend","goal_edit":"arm64 build"}"#, &[env.id.clone()], &PatchBase::default()).unwrap();
    p.source = "model".into();
    hub.store_patch(p, hub.generation());
    let d = hub.take_deliverable(&SafePoint::BetweenTools, false);
    assert_eq!(d.patches.len(), 1);
    assert!(d.redirect.is_some());
    assert!(steer_of(&d.messages[0]).unwrap().2);
    assert!(hub.take_deliverable(&SafePoint::BetweenTools, false).patches.is_empty());
}

#[test]
fn new_task_waits_but_question_text_reaches_the_model() {
    let hub = SteerHub::new();
    hub.set_grace_ms(60_000);
    let a = SteerEnvelope::new("also book me a flight to Dhaka tomorrow morning");
    let b = SteerEnvelope::new("how far along are you with the tests?");
    hub.enqueue(vec![a.clone(), b.clone()]);
    hub.store_patch(parse_patch(r#"{"intent":"NewTask"}"#, &[a.id.clone()], &PatchBase::default()).unwrap(), hub.generation());
    hub.store_patch(parse_patch(r#"{"intent":"Question","answer":"step 3 of 5"}"#, &[b.id.clone()], &PatchBase::default()).unwrap(), hub.generation());
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    // R-15: the question's verbatim text enters the turn; the new task
    // is handed back unapplied at a non-forced point.
    assert_eq!(d.messages.len(), 1);
    assert_eq!(steer_of(&d.messages[0]).unwrap().1, b.text);
    assert!(!hub.has_pending());
    // A forced point delivers a NewTask verbatim too.
    let c = SteerEnvelope::new("also book me a flight to Dhaka tomorrow morning");
    hub.enqueue(vec![c.clone()]);
    hub.store_patch(parse_patch(r#"{"intent":"NewTask"}"#, &[c.id.clone()], &PatchBase::default()).unwrap(), hub.generation());
    let d = hub.take_deliverable(&SafePoint::BeforeBreak, true);
    assert_eq!(d.messages.len(), 1);
    assert_eq!(steer_of(&d.messages[0]).unwrap().1, c.text);
}

/// A follow-up: a steer handed back unapplied carries its OWN session key,
/// so the UI files it under the chat it was typed in.
#[test]
fn unapplied_new_task_event_carries_its_own_session_key() {
    struct Capture(std::sync::Mutex<Vec<(String, Value)>>);
    impl NativeEventCallback for Capture {
        fn on_event(&self, event_type: String, payload_json: String) {
            self.0.lock().unwrap().push((
                event_type,
                serde_json::from_str(&payload_json).unwrap_or(Value::Null),
            ));
        }
    }
    let hub = SteerHub::new();
    let capture = Arc::new(Capture(std::sync::Mutex::new(Vec::new())));
    hub.set_callback(Some(capture.clone()));
    hub.begin_turn("chat-9");
    let mut env = SteerEnvelope::new("also book me a flight to Dhaka tomorrow morning");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    hub.store_patch(
        parse_patch(r#"{"intent":"NewTask"}"#, &[env.id.clone()], &PatchBase::default()).unwrap(),
        hub.generation(),
    );
    let _ = hub.take_deliverable(&SafePoint::BeforeModel, false);
    let events = capture.0.lock().unwrap();
    let unapplied: Vec<&Value> = events
        .iter()
        .filter(|(t, _)| t == "steer.unapplied")
        .map(|(_, p)| p)
        .collect();
    assert_eq!(unapplied.len(), 1, "{events:?}");
    assert_eq!(unapplied[0]["sessionKey"], "chat-9");
    assert_eq!(unapplied[0]["reason"], "new_task");
}

#[tokio::test]
async fn a_second_steer_goes_to_the_existing_steer_process() {
    let hub = Arc::new(SteerHub::new());
    let calls = Arc::new(AtomicUsize::new(0));
    let seen: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    {
        let calls = calls.clone();
        let seen = seen.clone();
        hub.set_model(Arc::new(move |_s, user, _t| {
            let n = calls.fetch_add(1, Ordering::SeqCst);
            seen.lock().unwrap().push(user);
            Box::pin(async move {
                if n == 0 {
                    // The first reading is slow: the second steer interrupts it.
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                Ok(r#"{"intent":"Amend","goal_edit":"use yarn and pnpm-free scripts"}"#.to_string())
            })
        }));
    }
    let first = SteerEnvelope::new("please switch the package manager over to yarn now");
    let second = SteerEnvelope::new("and do not touch the pnpm scripts in tools either");
    assert!(hub.submit(first.clone()).is_none());
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(hub.submit(second.clone()).is_none());
    for _ in 0..100 {
        if hub.state.lock().unwrap().patches.contains_key(&second.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(hub.spawned.load(Ordering::SeqCst), 1, "one steer process per handle");
    assert_eq!(calls.load(Ordering::SeqCst), 2, "the running reading was re-asked");
    let second_req = seen.lock().unwrap()[1].clone();
    assert!(second_req.contains(&first.text) && second_req.contains(&second.text));
    assert!(second_req.contains("Newest message (wins on conflict)"));
    let s = hub.state.lock().unwrap();
    assert_eq!(s.patches[&first.id].uid, s.patches[&second.id].uid, "one patch covers both");
}

#[test]
fn apply_patch_tx_keeps_user_checklists_read_only_and_supersedes_the_plan() {
    let path = std::env::temp_dir().join(format!("steer-apply-{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = path.to_str().unwrap();
    let conn = Connection::open(db).unwrap();
    crate::db::ensure_schema(&conn).unwrap();
    crate::context_tree::store::ensure_tables(&conn).unwrap();
    crate::context_tree::store::put_strategy(&conn, "s", "old plan: step 1 done, step 2", None, 1).unwrap();
    let env = SteerEnvelope::new("x");
    inbox_insert(&conn, "s", &env, "accepted").unwrap();
    let mut p = parse_patch(
        r#"{"intent":"Redirect","plan_edit":"new plan","ctx_ops":[{"id":"ucl/1","action":"exclude"}]}"#,
        &[env.id.clone()],
        &PatchBase::default(),
    )
    .unwrap();
    p.base.ctx_rev = 0;
    let out = apply_patch_tx(db, "s", &p).unwrap();
    assert_eq!(out.refused_locked, 1);
    let (_, text, _) = crate::context_tree::store::latest_strategy(&conn, "s").unwrap().unwrap();
    assert!(text.starts_with("new plan"));
    assert!(text.contains("Superseded by steer") && text.contains("old plan: step 1 done"));
    assert_eq!(inbox_status(&conn, &env.id).as_deref(), Some("applied"));
}

#[test]
fn unapplied_inbox_rows_surface_after_a_restart() {
    let conn = Connection::open_in_memory().unwrap();
    let a = SteerEnvelope::new("left behind");
    let b = SteerEnvelope::new("went in");
    inbox_insert(&conn, "s", &a, "accepted").unwrap();
    inbox_insert(&conn, "s", &b, "applied").unwrap();
    let rows = inbox_take_unapplied(&conn).unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].text, "left behind");
    assert_eq!(inbox_status(&conn, &a.id).as_deref(), Some("unapplied"));
    inbox_dismiss(&conn, &a.id).unwrap();
    assert!(inbox_take_unapplied(&conn).unwrap().is_empty());
}

#[test]
fn per_steer_checklists_are_active_by_default_and_goal_revisions_dedupe_by_id() {
    let hub = SteerHub::new();
    let mut p = parse_patch(r#"{"intent":"Amend","goal_edit":"g1","checklist":["a","b"]}"#, &["st-1".into()], &PatchBase::default()).unwrap();
    hub.record_patch(&p);
    p.goal_edit = Some("g2".into());
    p.checklist_ops.clear();
    hub.record_patch(&p);
    let lines = hub.task_lines();
    assert_eq!(lines[0], "Goal as changed by steer st-1: g2");
    assert_eq!(lines[1], "Steer st-1 to-do: [ ] a; [ ] b");
    assert!(hub.set_checklist_active("st-1", false));
    assert_eq!(hub.task_lines().len(), 1);
}

#[test]
fn a_last_step_steer_stays_in_the_running_turn() {
    // SP3: the model answered, a steer was waiting, the loop continued with it.
    let env = SteerEnvelope::new("also mention the date");
    let msgs = vec![
        Message::user("write the report"),
        Message::assistant_text("Here is the report."),
        steer_message(&env, None),
        Message::assistant_text("Here is the report, dated."),
        Message::user("next question"),
    ];
    let turns = crate::turn_memory::split_turns(&msgs);
    assert_eq!(turns.len(), 2, "the steer joined turn 1; only the next prompt opens turn 2");
    assert_eq!((turns[0].start, turns[0].end), (0, 4));
    assert_eq!(
        crate::turn_memory::origin_of(&msgs[2]),
        crate::turn_memory::MessageOrigin::Steer { id: env.id.clone() }
    );
}

#[test]
fn goal_revisions_dedupe_by_steer_id_not_text() {
    let mut g = crate::context_policy::task_goal::TaskGoal::new("do x", &[], None, 1);
    assert!(g.add_steer_with_id("st-1", "only the errors please"));
    assert!(!g.add_steer_with_id("st-1", "only the errors please"));
    assert!(g.add_steer_with_id("st-2", "only the errors please"), "same words, new steer");
    assert_eq!(g.steer_messages.len(), 2);
}

#[test]
fn a_goal_edit_lands_as_a_task_goal_revision_in_the_same_transaction() {
    use crate::context_policy::store as policy_store;
    use crate::context_policy::{PolicyId, Source, TaskGoal, TaskStatus};
    let path = std::env::temp_dir().join(format!("steer-goal-{}.sqlite", std::process::id()));
    let _ = std::fs::remove_file(&path);
    let db = path.to_str().unwrap();
    let conn = Connection::open(db).unwrap();
    crate::db::ensure_schema(&conn).unwrap();
    policy_store::ensure_tables(&conn).unwrap();
    let goal = TaskGoal::new("build the app", &[], None, 1);
    policy_store::insert_task(
        &conn,
        &policy_store::TaskRow {
            task_id: "t1".into(),
            session_key: "s".into(),
            goal_json: serde_json::to_value(&goal).unwrap(),
            checklist_json: json!({}),
            policy_id: PolicyId::T1,
            params: Default::default(),
            source: Source::Ai,
            status: TaskStatus::Active,
            retries: 0,
            escalations: 0,
            started_at: 1,
            ended_at: None,
        },
    )
    .unwrap();
    let p = parse_patch(
        r#"{"intent":"Amend","goal_edit":"build the app with yarn"}"#,
        &["st-g".to_string()],
        &PatchBase::default(),
    )
    .unwrap();
    let out = apply_patch_tx(db, "s", &p).unwrap();
    assert!(out.goal_revised);
    // The same patch again changes nothing (deduped by steer id).
    assert!(!apply_patch_tx(db, "s", &p).unwrap().goal_revised);
    let task = policy_store::active_task(&conn, "s").unwrap().unwrap();
    let g: TaskGoal = serde_json::from_value(task.goal_json).unwrap();
    assert_eq!(g.revisions.len(), 1);
    assert_eq!(g.latest_revision().unwrap().steer_id, "st-g");
    assert_eq!(g.latest_revision().unwrap().text, "build the app with yarn");
    assert_eq!(g.user_request, "build the app");
}

#[test]
fn the_interpreter_prompt_manages_its_own_window() {
    let mut snap = AgentSnapshot::default();
    snap.goal = "g".repeat(5_000);
    snap.plan = "p".repeat(5_000);
    snap.memory = (0..40).map(|i| format!("user: turn {i} {}", "m".repeat(300))).collect();
    let old: Vec<SteerEnvelope> = (0..6).map(|i| SteerEnvelope::new(format!("earlier {i} {}", "e".repeat(3_000)))).collect();
    let mut batch = old;
    batch.push(SteerEnvelope::new("NEWEST: switch to yarn workspaces"));
    let earlier = "w".repeat(20_000);
    let prompt = interpreter_prompt(&snap, &batch, Some(&earlier));
    assert!(prompt.chars().count() <= INTERPRETER_PROMPT_BUDGET, "{} chars", prompt.chars().count());
    assert!(prompt.contains("NEWEST: switch to yarn workspaces"), "the newest steer is kept whole");
    assert!(prompt.contains("Newest message (wins on conflict)"));
    // A small prompt is left as it is.
    let mut small = AgentSnapshot::default();
    small.memory = vec!["user: build the app".into()];
    small.subagents = vec!["sa_1 (tester): run the tests".into()];
    let p = interpreter_prompt(&small, &[SteerEnvelope::new("tell the tester to skip e2e")], None);
    assert!(p.contains("user: build the app") && p.contains("sa_1 (tester)"));
}

// ── R-40 regression: a patch belongs to one turn of one session ─────────────

#[test]
fn a_cancel_steer_does_not_poison_later_turns_or_other_sessions() {
    let hub = Arc::new(SteerHub::new());
    hub.set_grace_ms(0);
    hub.begin_turn("chat-a");
    let mut env = SteerEnvelope::new("stop");
    hub.stamp(&mut env);
    // Fast path stores the Cancel patch at once.
    assert!(hub.submit(env.clone()).is_some());
    hub.enqueue(vec![env]);
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert!(d.cancel, "the stop steer cancels its own turn");
    hub.end_turn();
    // The next turn — same chat, then another chat — runs normally.
    for key in ["chat-a", "chat-b"] {
        hub.begin_turn(key);
        assert!(!hub.has_pending(), "nothing from the old turn is pending in {key}");
        let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
        assert!(!d.cancel, "old Cancel steer cancelled a fresh turn in {key}");
        assert!(d.messages.is_empty() && d.patches.is_empty());
        hub.end_turn();
    }
}

#[test]
fn an_amend_patch_is_applied_once_not_on_every_later_turn() {
    let hub = SteerHub::new();
    hub.set_grace_ms(0);
    hub.begin_turn("chat-a");
    let mut env = SteerEnvelope::new("actually build it for arm64 instead of x86 everywhere");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    // Verbatim first (grace passed), patch lands late in the same turn.
    assert_eq!(hub.take_deliverable(&SafePoint::BeforeModel, false).delivered.len(), 1);
    hub.store_patch(
        parse_patch(r#"{"intent":"Amend","goal_edit":"arm64 build"}"#, &[env.id.clone()], &PatchBase::default())
            .unwrap(),
        hub.generation(),
    );
    let d = hub.take_deliverable(&SafePoint::BetweenTools, false);
    assert_eq!(d.patches.len(), 1);
    hub.end_turn();
    hub.begin_turn("chat-b");
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert!(d.patches.is_empty(), "patch re-applied in another session");
    assert!(d.messages.is_empty(), "patch note re-sent in another session");
    assert!(d.redirect.is_none());
    assert!(!hub.has_pending());
    hub.end_turn();
}

#[test]
fn a_patch_that_lands_after_the_turn_ended_never_enters_the_next_turn() {
    let hub = SteerHub::new();
    hub.set_grace_ms(0);
    hub.begin_turn("chat-a");
    let mut env = SteerEnvelope::new("actually build it for arm64 instead of x86 everywhere");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    assert_eq!(hub.take_deliverable(&SafePoint::BeforeModel, false).delivered.len(), 1);
    let reading_generation = hub.generation();
    hub.end_turn();
    // The interpreter answers too late.
    hub.store_patch(
        parse_patch(r#"{"intent":"Cancel"}"#, &[env.id.clone()], &PatchBase::default()).unwrap(),
        reading_generation,
    );
    hub.begin_turn("chat-a");
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert!(!d.cancel && d.patches.is_empty() && d.messages.is_empty());
    hub.end_turn();
}

#[tokio::test]
async fn end_turn_aborts_a_running_interpreter_reading() {
    use std::sync::atomic::AtomicBool;
    struct DropFlag(Arc<AtomicBool>);
    impl Drop for DropFlag {
        fn drop(&mut self) {
            self.0.store(true, Ordering::SeqCst);
        }
    }
    let hub = Arc::new(SteerHub::new());
    let started = Arc::new(AtomicBool::new(false));
    let dropped = Arc::new(AtomicBool::new(false));
    let (s2, d2) = (started.clone(), dropped.clone());
    hub.set_model(Arc::new(move |_sys, _user, _max| {
        let (s2, d2) = (s2.clone(), d2.clone());
        Box::pin(async move {
            let _guard = DropFlag(d2);
            s2.store(true, Ordering::SeqCst);
            std::future::pending::<()>().await;
            Ok(String::new())
        }) as SteerModelFuture
    }));
    hub.begin_turn("chat-a");
    let mut env = SteerEnvelope::new("please switch the whole approach to the other library instead");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    hub.submit(env);
    for _ in 0..200 {
        if started.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(started.load(Ordering::SeqCst), "interpreter started");
    hub.end_turn();
    for _ in 0..200 {
        if dropped.load(Ordering::SeqCst) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(dropped.load(Ordering::SeqCst), "end_turn must abort the interpreter reading");
    // And the next turn is clean.
    hub.begin_turn("chat-a");
    assert!(!hub.has_pending());
    hub.end_turn();
}

/// B4: a reading that started in one turn but lands after the next turn
/// began must not be stamped with the new turn's generation and delivered
/// there (the interpreter race store-time stamping allowed).
#[test]
fn a_stale_reading_landing_in_the_next_turn_is_dropped() {
    let hub = SteerHub::new();
    hub.set_grace_ms(0);
    hub.begin_turn("chat-a");
    let reading_generation = hub.generation();
    let mut env = SteerEnvelope::new("actually stop the whole thing right now please");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    assert_eq!(hub.take_deliverable(&SafePoint::BeforeModel, false).delivered.len(), 1);
    hub.end_turn();
    hub.begin_turn("chat-b");
    // The old reading finally answers, inside the new turn.
    hub.store_patch(
        parse_patch(r#"{"intent":"Cancel"}"#, &[env.id.clone()], &PatchBase::default()).unwrap(),
        reading_generation,
    );
    hub.mark_failed(&[env.id.clone()], reading_generation);
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert!(!d.cancel && d.patches.is_empty() && d.messages.is_empty(), "stale patch entered the new turn");
    assert!(!hub.has_pending());
    // A patch for the current generation still stores and delivers.
    let mut now = SteerEnvelope::new("actually use the other library instead please");
    hub.stamp(&mut now);
    hub.enqueue(vec![now.clone()]);
    hub.store_patch(
        parse_patch(r#"{"intent":"Amend","goal_edit":"other library"}"#, &[now.id.clone()], &PatchBase::default()).unwrap(),
        hub.generation(),
    );
    let d = hub.take_deliverable(&SafePoint::BeforeModel, false);
    assert_eq!(d.patches.len(), 1, "current-generation patch must deliver");
    hub.end_turn();
}

/// Residual B4: the verbatim channel carries no turn stamp, so a steer
/// accepted in one turn but drained in the next (steer() preempted after
/// the running check) was delivered into the wrong turn/session. It must
/// become a leftover instead, never a delivery.
#[test]
fn a_verbatim_steer_from_an_earlier_turn_is_not_delivered_in_the_next() {
    let hub = SteerHub::new();
    hub.set_grace_ms(0);
    hub.begin_turn("chat-a");
    let mut env = SteerEnvelope::new("old words meant for chat-a only please");
    hub.stamp(&mut env);
    // The stamp travels the wire channel with the envelope.
    let env = SteerEnvelope::decode(&env.encode());
    assert_eq!(env.session_key, "chat-a");
    hub.end_turn();
    hub.begin_turn("chat-b");
    hub.enqueue(vec![env.clone()]);
    let d = hub.take_deliverable(&SafePoint::BeforeModel, true);
    assert!(d.messages.is_empty(), "stale verbatim steer delivered into chat-b");
    assert!(d.delivered.is_empty());
    let leftovers = hub.take_leftovers();
    assert_eq!(leftovers.len(), 1, "stale steer must be handed back unapplied");
    assert_eq!(leftovers[0].id, env.id);
    // A steer stamped for this turn still delivers normally.
    let mut now = SteerEnvelope::new("fresh words for chat-b please");
    hub.stamp(&mut now);
    hub.enqueue(vec![SteerEnvelope::decode(&now.encode())]);
    let d = hub.take_deliverable(&SafePoint::BeforeModel, true);
    assert_eq!(d.delivered, vec![now.id.clone()]);
    hub.end_turn();
}

/// Residual B4 (watch-behind): begin_turn bumps the state generation
/// before send_replace, so a steer submitted in that window has a batch
/// generation ahead of the watch; the interpreter must catch up, not
/// drop the valid batch.
#[tokio::test]
async fn a_valid_batch_ahead_of_the_generation_watch_is_not_dropped() {
    let hub = Arc::new(SteerHub::new());
    hub.set_model(Arc::new(|_s, _u, _t| {
        Box::pin(async {
            Ok(r#"{"intent":"Amend","goal_edit":"use yarn"}"#.to_string())
        }) as SteerModelFuture
    }));
    hub.begin_turn("chat-a");
    let generation = hub.generation();
    // Simulate begin_turn not having published to the watch yet.
    hub.generation_tx.send_replace(generation - 1);
    let mut env = SteerEnvelope::new("please switch the whole build over to yarn now");
    hub.stamp(&mut env);
    hub.enqueue(vec![env.clone()]);
    hub.submit(env.clone());
    // begin_turn's send_replace lands a moment later.
    let hub2 = hub.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        hub2.generation_tx.send_replace(generation);
    });
    for _ in 0..100 {
        if hub.state.lock().unwrap().patches.contains_key(&env.id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        hub.state.lock().unwrap().patches.contains_key(&env.id),
        "valid steer batch dropped because the generation watch lagged"
    );
    hub.end_turn();
}
