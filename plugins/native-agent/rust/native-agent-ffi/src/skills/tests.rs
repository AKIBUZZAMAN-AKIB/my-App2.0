//! Tests for the skill loader (skills.rs).

use super::*;
use std::collections::BTreeMap;

fn tmp_workspace(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "native-agent-skills-{tag}-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn write(ws: &Path, rel: &str, text: &str) {
    let p = ws.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

fn no_prefs() -> BTreeMap<String, SkillMode> {
    BTreeMap::new()
}

const PDF_SKILL: &str = "---\nname: pdf-processing\ndescription: Extract text and tables from PDF files, fill forms, merge documents. Use when working with PDF files.\nlicense: Apache-2.0\ncompatibility: Requires pypdf\nallowed-tools: Bash(git:*) Bash(jq:*) Read\nmetadata:\n  author: example-org\n  version: \"1.0\"\n---\n\n# PDF Processing\n\nSee [the reference](references/REFERENCE.md). Run scripts/extract.py.\nBase: ${CLAUDE_SKILL_DIR}\n";

#[test]
fn spec_frontmatter_is_read() {
    let s = parse_skill(
        PDF_SKILL,
        "pdf-processing",
        SkillSource::Workspace,
        "skills/pdf-processing",
        "skills/pdf-processing/SKILL.md",
    );
    assert_eq!(s.name, "pdf-processing");
    assert!(s.description.starts_with("Extract text and tables"));
    assert_eq!(s.license.as_deref(), Some("Apache-2.0"));
    assert_eq!(s.compatibility.as_deref(), Some("Requires pypdf"));
    assert_eq!(s.allowed_tools, vec!["Bash(git:*)", "Bash(jq:*)", "Read"]);
    assert_eq!(
        s.metadata.get("author").map(String::as_str),
        Some("example-org")
    );
    assert_eq!(s.metadata.get("version").map(String::as_str), Some("1.0"));
    assert!(s.has_frontmatter);
    assert!(s.body.starts_with("# PDF Processing"));
    assert!(s.warnings.is_empty(), "{:?}", s.warnings);
}

#[test]
fn claude_code_fields_and_comma_tools() {
    let text = "---\nname: deploy\ndescription: >\n  Deploy the app\n  to production.\nallowed-tools: Read, Grep, Bash(git add:*)\ndisable-model-invocation: true\nuser-invocable: false\nargument-hint: [environment]\nmodel: sonnet\ncontext: fork\n---\nDeploy to $ARGUMENTS now.\n";
    let s = parse_skill(
        text,
        "deploy",
        SkillSource::Claude,
        ".claude/skills/deploy",
        ".claude/skills/deploy/SKILL.md",
    );
    assert_eq!(s.description, "Deploy the app to production.");
    assert_eq!(s.allowed_tools, vec!["Read", "Grep", "Bash(git add:*)"]);
    assert!(s.disable_model_invocation);
    assert!(!s.user_invocable);
    // `[environment]` is a flow list in YAML; shown as text.
    assert_eq!(s.argument_hint.as_deref(), Some("environment"));
    assert_eq!(
        s.extra_fields,
        vec!["context".to_string(), "model".to_string()]
    );
    let with_args = render_body(&s, Some("staging"));
    assert!(with_args.contains("Deploy to staging now."));
    let without = render_body(&s, None);
    assert!(without.contains("$ARGUMENTS"));
    assert!(without.contains("stands for the arguments"));
}

#[test]
fn block_literal_and_quoted_values() {
    let text = "---\nname: 'my-skill'\ndescription: |\n  Line one.\n  Line two.\nlicense: \"MIT # not a comment\"\nnote: plain # a comment\n---\nbody";
    let s = parse_skill(
        text,
        "x",
        SkillSource::Workspace,
        "skills/my-skill",
        "skills/my-skill/SKILL.md",
    );
    assert_eq!(s.name, "my-skill");
    // Descriptions are one line in the catalog.
    assert_eq!(s.description, "Line one. Line two.");
    assert_eq!(s.license.as_deref(), Some("MIT # not a comment"));
    let parsed = parse_frontmatter(text);
    assert_eq!(
        parsed.fields.unwrap().get("note"),
        Some(&FmValue::Str("plain".into()))
    );
}

#[test]
fn no_frontmatter_falls_back_to_folder_and_paragraph() {
    let text = "# Commit helper\n\nWrite conventional commit messages\nfrom the staged diff.\n\n## Steps\n1. Read the diff\n";
    let s = parse_skill(
        text,
        "commit-helper",
        SkillSource::Workspace,
        "skills/commit-helper",
        "skills/commit-helper/SKILL.md",
    );
    assert_eq!(s.name, "commit-helper");
    assert_eq!(
        s.description,
        "Commit helper: Write conventional commit messages from the staged diff."
    );
    assert!(!s.has_frontmatter);
    assert!(s.warnings.is_empty());
}

#[test]
fn heading_only_and_empty_files_still_load() {
    let s = parse_skill(
        "# Just a title\n",
        "t",
        SkillSource::Workspace,
        "skills",
        "skills/t.md",
    );
    assert_eq!(s.description, "Just a title");
    let e = parse_skill(
        "",
        "empty",
        SkillSource::Workspace,
        "skills",
        "skills/empty.md",
    );
    assert_eq!(e.name, "empty");
    assert_eq!(e.description, "Instructions in skills/empty.md");
}

#[test]
fn broken_frontmatter_is_a_warning_not_a_crash() {
    let unclosed = "---\nname: x\ndescription: never closed\n# Body\n";
    let s = parse_skill(
        unclosed,
        "fallback",
        SkillSource::Workspace,
        "skills/fallback",
        "skills/fallback/SKILL.md",
    );
    assert_eq!(s.name, "fallback");
    assert!(s.warnings.iter().any(|w| w.contains("never closed")));

    let junk = "---\nname: Bad Name!\n  - stray\n:::\ndescription: ok\nname: Bad Name!\n---\nbody";
    let s = parse_skill(
        junk,
        "f",
        SkillSource::Workspace,
        "skills/f",
        "skills/f/SKILL.md",
    );
    assert_eq!(s.name, "Bad Name!");
    assert_eq!(s.id, "bad-name");
    assert!(s.warnings.iter().any(|w| w.contains("Agent Skills rule")));
    assert!(s.warnings.iter().any(|w| w.contains("ignored")));
    assert!(s.warnings.iter().any(|w| w.contains("twice")));
}

#[test]
fn missing_fields_and_mismatched_folder_warn() {
    let s = parse_skill(
        "---\nlicense: MIT\n---\nDo the thing.",
        "thing",
        SkillSource::Workspace,
        "skills/thing",
        "skills/thing/SKILL.md",
    );
    assert_eq!(s.name, "thing");
    assert_eq!(s.description, "Do the thing.");
    assert!(s.warnings.iter().any(|w| w.contains("no name")));
    assert!(s.warnings.iter().any(|w| w.contains("no description")));

    let m = parse_skill(
        "---\nname: other\ndescription: d\n---\n",
        "a",
        SkillSource::Workspace,
        "skills/a",
        "skills/a/SKILL.md",
    );
    assert!(m
        .warnings
        .iter()
        .any(|w| w.contains("does not match its folder")));
}

#[test]
fn long_values_are_clipped() {
    let long = "x".repeat(2000);
    let text = format!(
        "---\nname: long\ndescription: {long}\ncompatibility: {long}\n---\n{}",
        "y".repeat(MAX_BODY_CHARS + 10)
    );
    let s = parse_skill(
        &text,
        "long",
        SkillSource::Workspace,
        "skills/long",
        "skills/long/SKILL.md",
    );
    assert_eq!(s.description.chars().count(), MAX_DESCRIPTION_CHARS);
    assert_eq!(
        s.compatibility.as_ref().unwrap().chars().count(),
        MAX_COMPATIBILITY_CHARS
    );
    assert!(s.body.contains("clipped"));
    assert!(s.warnings.len() >= 3);
}

#[test]
fn names_follow_the_spec() {
    assert!(valid_spec_name("pdf-processing"));
    assert!(valid_spec_name("a1"));
    assert!(!valid_spec_name("PDF-Processing"));
    assert!(!valid_spec_name("-pdf"));
    assert!(!valid_spec_name("pdf-"));
    assert!(!valid_spec_name("pdf--processing"));
    assert!(!valid_spec_name(&"a".repeat(65)));
    assert_eq!(slugify("My  Cool Skill!"), "my-cool-skill");
    assert_eq!(slugify("***"), "skill");
}

#[test]
fn discovery_finds_every_source_and_scripts() {
    let ws = tmp_workspace("discover");
    write(&ws, "skills/pdf-processing/SKILL.md", PDF_SKILL);
    write(
        &ws,
        "skills/pdf-processing/references/REFERENCE.md",
        "# Ref",
    );
    write(&ws, "skills/pdf-processing/scripts/extract.py", "print(1)");
    write(
        &ws,
        "skills/pdf-processing/scripts/run",
        "#!/usr/bin/env node\nconsole.log(1)",
    );
    write(&ws, "skills/pdf-processing/scripts/setup.sh", "echo hi");
    write(&ws, "skills/pdf-processing/assets/template.txt", "t");
    write(&ws, "skills/notes.md", "# Notes\n\nTake tidy notes.");
    write(&ws, "skills/README.md", "# Not a skill");
    write(&ws, "skills/empty-folder/.keep", "");
    write(&ws, "skills/readme-only/README.md", "Use this for readmes.");
    write(
        &ws,
        ".claude/skills/review/SKILL.md",
        "---\nname: review\ndescription: Review code.\n---\nReview.",
    );
    // Same name as a workspace skill: the workspace one wins.
    write(
        &ws,
        ".agents/skills/notes/SKILL.md",
        "---\nname: notes\ndescription: dup\n---\n",
    );
    let set = discover(ws.to_str().unwrap());
    let names: Vec<&str> = set.skills.iter().map(|s| s.name.as_str()).collect();
    assert_eq!(
        names,
        vec!["notes", "pdf-processing", "readme-only", "review"]
    );

    let pdf = set.find("pdf-processing").unwrap();
    assert_eq!(pdf.dir, "skills/pdf-processing");
    assert_eq!(pdf.file, "skills/pdf-processing/SKILL.md");
    assert!(pdf.files.contains(&"references/REFERENCE.md".to_string()));
    assert!(pdf.files.contains(&"assets/template.txt".to_string()));
    let kinds: Vec<(&str, ScriptKind)> = pdf
        .scripts
        .iter()
        .map(|s| (s.path.as_str(), s.kind))
        .collect();
    assert_eq!(
        kinds,
        vec![
            (
                "skills/pdf-processing/scripts/extract.py",
                ScriptKind::Python
            ),
            ("skills/pdf-processing/scripts/run", ScriptKind::Node),
            ("skills/pdf-processing/scripts/setup.sh", ScriptKind::Shell),
        ]
    );
    assert!(pdf.has_unrunnable_scripts());

    let notes = set.find("notes").unwrap();
    assert_eq!(notes.source, SkillSource::Workspace);
    assert_eq!(notes.file, "skills/notes.md");
    assert!(
        notes.files.is_empty(),
        "a plain file does not own the root folder"
    );
    assert_eq!(
        set.find("readme-only").unwrap().description,
        "Use this for readmes."
    );
    assert_eq!(set.find("review").unwrap().source, SkillSource::Claude);
    assert!(set.warnings.iter().any(|w| w.contains("empty-folder")));
    assert!(set
        .warnings
        .iter()
        .any(|w| w.contains("already comes from")));
    let _ = std::fs::remove_dir_all(ws);
}

#[test]
fn oversized_and_non_utf8_files_are_handled() {
    let ws = tmp_workspace("limits");
    write(
        &ws,
        "skills/big/SKILL.md",
        &"z".repeat(MAX_SKILL_FILE_BYTES as usize + 1),
    );
    let p = ws.join("skills/latin/SKILL.md");
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(&p, b"---\nname: latin\ndescription: caf\xe9\n---\nbody").unwrap();
    let set = discover(ws.to_str().unwrap());
    assert!(set.find("big").is_none());
    assert!(set.warnings.iter().any(|w| w.contains("byte limit")));
    let latin = set.find("latin").unwrap();
    assert!(latin.warnings.iter().any(|w| w.contains("UTF-8")));
    let _ = std::fs::remove_dir_all(ws);
}

#[test]
fn missing_workspace_is_empty() {
    let set = discover("/definitely/not/a/workspace");
    assert!(set.is_empty());
    assert!(set.warnings.is_empty());
}

fn sample_set() -> SkillSet {
    let mut pdf = parse_skill(
        PDF_SKILL,
        "pdf-processing",
        SkillSource::Workspace,
        "skills/pdf-processing",
        "skills/pdf-processing/SKILL.md",
    );
    pdf.scripts.push(ScriptFile {
        path: "skills/pdf-processing/scripts/extract.py".into(),
        kind: ScriptKind::Python,
    });
    pdf.files = vec![
        "references/REFERENCE.md".into(),
        "scripts/extract.py".into(),
    ];
    let hidden = parse_skill(
        "---\nname: deploy\ndescription: Deploy.\ndisable-model-invocation: true\n---\nGo.",
        "deploy",
        SkillSource::Workspace,
        "skills/deploy",
        "skills/deploy/SKILL.md",
    );
    let plain = parse_skill(
        "# Notes\n\nTake notes.",
        "notes",
        SkillSource::Workspace,
        "skills",
        "skills/notes.md",
    );
    SkillSet {
        skills: vec![pdf, hidden, plain],
        warnings: vec![],
    }
}

#[test]
fn catalog_lists_model_invocable_skills_only() {
    let set = sample_set();
    let cat = catalog_text(&set, &no_prefs());
    assert!(cat.starts_with(CATALOG_MARKER));
    assert!(cat.contains("- pdf-processing: Extract text"));
    assert!(cat.contains("[scripts: python — read only]"));
    assert!(cat.contains("- notes: "));
    assert!(
        !cat.contains("deploy"),
        "disable-model-invocation hides it from the model"
    );
    assert!(cat.contains(SKILL_TOOL));

    let mut prefs = no_prefs();
    prefs.insert("notes".into(), SkillMode::Off);
    assert!(!catalog_text(&set, &prefs).contains("- notes:"));
    assert_eq!(catalog_text(&SkillSet::default(), &no_prefs()), "");
}

#[test]
fn with_catalog_appends_once() {
    let set = sample_set();
    let p = with_catalog("Core rules.".into(), &set, &no_prefs());
    assert!(p.starts_with("Core rules.\n\n"));
    let again = with_catalog(p.clone(), &set, &no_prefs());
    assert_eq!(p, again);
    assert_eq!(
        with_catalog("x".into(), &SkillSet::default(), &no_prefs()),
        "x"
    );
}

#[test]
fn the_catalog_is_measured_as_its_own_part() {
    let set = sample_set();
    let p = with_catalog("Core rules.".into(), &set, &no_prefs());
    let count = |s: &str| s.chars().count();
    let items = crate::context_tree::catalog::items(&p, &count, 0);
    let cat = items
        .iter()
        .find(|i| i.id == CATALOG_NODE)
        .expect("sys/skills node");
    assert_eq!(
        cat.tokens as usize,
        catalog_text(&set, &no_prefs()).chars().count()
    );
    let core = items.iter().find(|i| i.id == "sys/core").unwrap();
    assert_eq!(core.tokens as usize, "Core rules.\n\n".len());
}

#[test]
fn body_names_folder_files_and_script_rules() {
    let set = sample_set();
    let body = render_body(set.find("pdf-processing").unwrap(), None);
    assert!(body.starts_with("[native-agent-skill:pdf-processing] ## Skill: pdf-processing"));
    assert!(body.contains("Base folder: skills/pdf-processing/"));
    assert!(
        body.contains("Base: skills/pdf-processing"),
        "${{CLAUDE_SKILL_DIR}} is substituted"
    );
    assert!(body.contains("Files: references/REFERENCE.md, scripts/extract.py"));
    assert!(body.contains("cannot run Python or Node"));
    assert!(body.contains("do not try to execute them"));
    assert!(body.contains("not a permission grant"));
}

#[test]
fn tree_items_are_on_demand_and_respect_modes() {
    let set = sample_set();
    let count = |s: &str| s.chars().count();
    let items = tree_items(&set, &no_prefs(), &count);
    assert_eq!(items.len(), 3);
    let pdf = items
        .iter()
        .find(|i| i.id == "sys/skill.pdf-processing")
        .unwrap();
    assert_eq!(pdf.initial_state, ItemState::Out);
    assert_eq!(pdf.initial_pin, Pin::None);
    assert_eq!(pdf.source, "skill");
    assert_eq!(
        pdf.locator.as_deref(),
        Some("skills/pdf-processing/SKILL.md")
    );
    assert_eq!(
        pdf.tokens as usize,
        render_body(set.find("pdf-processing").unwrap(), None)
            .chars()
            .count()
    );
    // Every id is a valid checklist id.
    for i in &items {
        crate::context_tree::model::NodeId::parse(&i.id).unwrap();
    }

    let mut prefs = no_prefs();
    prefs.insert("pdf-processing".into(), SkillMode::On);
    prefs.insert("notes".into(), SkillMode::Off);
    let items = tree_items(&set, &prefs, &count);
    assert_eq!(items.len(), 2);
    let pdf = items
        .iter()
        .find(|i| i.id == "sys/skill.pdf-processing")
        .unwrap();
    assert_eq!(pdf.initial_state, ItemState::In);
    assert_eq!(pdf.initial_pin, Pin::Ai);
}

#[test]
fn compose_adds_loaded_bodies_and_drops_an_unticked_catalog() {
    let set = sample_set();
    let base = with_catalog("Core.".into(), &set, &no_prefs());
    let mut states = HashMap::new();
    assert_eq!(compose(&base, &set, &states), base);

    states.insert("sys/skill.pdf-processing".to_string(), ItemState::In);
    states.insert("sys/skill.notes".to_string(), ItemState::Out);
    let p = compose(&base, &set, &states);
    assert!(p.contains("## Skill: pdf-processing"));
    assert!(!p.contains("## Skill: notes"));

    states.insert(CATALOG_NODE.to_string(), ItemState::Out);
    let p = compose(&base, &set, &states);
    assert!(!p.contains(CATALOG_MARKER));
    assert!(p.starts_with("Core.\n\n[native-agent-skill:pdf-processing]"));
}

#[test]
fn strip_catalog_keeps_following_sections() {
    let p = format!(
        "Core.\n\n{CATALOG_MARKER} ## Skills\n- a: b\n\n[native-agent-context-tree-v1] rest"
    );
    assert_eq!(
        strip_catalog(&p),
        "Core.\n\n[native-agent-context-tree-v1] rest"
    );
    assert_eq!(strip_catalog("no catalog"), "no catalog");
}

#[test]
fn skill_load_includes_the_node_or_returns_the_body() {
    let set = sample_set();
    let prefs = no_prefs();
    // Tree on: the node is included, the result is short.
    let seen = std::cell::RefCell::new(Vec::new());
    let include = |id: &str| -> Result<bool, String> {
        seen.borrow_mut().push(id.to_string());
        Ok(true)
    };
    let (out, err) = answer_load(
        &set,
        &prefs,
        &json!({"name": "PDF-Processing"}),
        Some(&include),
    );
    assert!(!err);
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["loaded"], "system_prompt");
    assert_eq!(v["scriptsRunnable"], false);
    assert!(v.get("instructions").is_none());
    assert_eq!(
        seen.borrow().as_slice(),
        ["sys/skill.pdf-processing".to_string()]
    );

    // Tree off (or refused): the body comes back in the result.
    let refuse = |_: &str| -> Result<bool, String> { Ok(false) };
    let (out, _) = answer_load(
        &set,
        &prefs,
        &json!({"name": "notes", "arguments": "today"}),
        Some(&refuse),
    );
    let v: Value = serde_json::from_str(&out).unwrap();
    assert_eq!(v["loaded"], "result");
    assert!(v["instructions"]
        .as_str()
        .unwrap()
        .contains("ARGUMENTS: today"));
    let (out, _) = answer_load(&set, &prefs, &json!({"name": "/notes"}), None);
    assert!(out.contains("\"loaded\":\"result\""));
}

#[test]
fn skill_load_refusals() {
    let set = sample_set();
    let (out, err) = answer_load(&set, &no_prefs(), &json!({"name": "nope"}), None);
    assert!(err);
    assert!(out.contains("available"));
    assert!(out.contains("pdf-processing"));
    assert!(!out.contains("deploy"));

    let (out, err) = answer_load(&set, &no_prefs(), &json!({"name": "deploy"}), None);
    assert!(err);
    assert!(out.contains("disable-model-invocation"));

    let mut prefs = no_prefs();
    prefs.insert("deploy".into(), SkillMode::On);
    let (_, err) = answer_load(&set, &prefs, &json!({"name": "deploy"}), None);
    assert!(!err, "the person turned it on, so the model may load it");

    prefs.insert("notes".into(), SkillMode::Off);
    let (out, err) = answer_load(&set, &prefs, &json!({"name": "notes"}), None);
    assert!(err);
    assert!(out.contains("turned the skill 'notes' off"));
}

#[test]
fn prefs_round_trip() {
    let conn = Connection::open_in_memory().unwrap();
    assert!(load_prefs(&conn).is_empty());
    set_pref(&conn, "pdf", SkillMode::On, 1).unwrap();
    set_pref(&conn, "notes", SkillMode::Off, 2).unwrap();
    let p = load_prefs(&conn);
    assert_eq!(p.get("pdf"), Some(&SkillMode::On));
    assert_eq!(p.get("notes"), Some(&SkillMode::Off));
    set_pref(&conn, "pdf", SkillMode::Auto, 3).unwrap();
    assert!(!load_prefs(&conn).contains_key("pdf"));
    assert_eq!(SkillMode::parse("Always"), Some(SkillMode::On));
    assert_eq!(SkillMode::parse("bogus"), None);
}

#[test]
fn snapshot_gets_skill_metadata() {
    let set = sample_set();
    let mut snap = json!({"items": []});
    let mut prefs = no_prefs();
    prefs.insert("notes".into(), SkillMode::Off);
    annotate_with(&mut snap, &set, &prefs);
    let skills = snap["skills"].as_array().unwrap();
    assert_eq!(skills.len(), 3);
    let pdf = &skills[0];
    assert_eq!(pdf["id"], "sys/skill.pdf-processing");
    assert_eq!(pdf["scriptsRunnable"], false);
    assert_eq!(pdf["scriptKinds"], json!(["python"]));
    assert_eq!(pdf["mode"], "auto");
    assert_eq!(skills[1]["modelInvocable"], false);
    assert_eq!(skills[2]["mode"], "off");
}

#[test]
fn cron_prompt_can_link_a_skill() {
    let ws = tmp_workspace("cron");
    write(
        &ws,
        "skills/daily/SKILL.md",
        "---\nname: daily\ndescription: Daily report.\n---\nWrite the daily report.",
    );
    let w = ws.to_str().unwrap();
    let by_name = resolve_cron_prompt(w, "@skill:daily\nBe brief.");
    assert!(by_name.contains("## Skill: daily"));
    assert!(by_name.contains("Write the daily report."));
    assert!(by_name.ends_with("Be brief."));
    let by_path = resolve_cron_prompt(w, "@skill:skills/daily/SKILL.md");
    assert!(by_path.contains("Write the daily report."));
    assert_eq!(resolve_cron_prompt(w, "Plain prompt."), "Plain prompt.");
    let missing = resolve_cron_prompt(w, "@skill:nope");
    assert!(missing.contains("was not found"));
    assert!(resolve_cron_prompt(w, "@skill:../etc/passwd.md").contains("was not found"));
    let _ = std::fs::remove_dir_all(ws);
}

#[test]
fn end_to_end_through_the_checklist() {
    use crate::context_tree::{reading::ReadItem, store, wiring};
    let db = std::env::temp_dir().join(format!(
        "native-agent-skills-e2e-{}-{}.db",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let db = db.to_str().unwrap().to_string();
    wiring::set_enabled(&db, true).unwrap();
    let set = sample_set();
    let prefs = no_prefs();
    let base = with_catalog("Core rules.".into(), &set, &prefs);
    let count = |s: &str| s.chars().count();
    let mut items = crate::context_tree::catalog::items(&base, &count, 0);
    items.extend(tree_items(&set, &prefs, &count));
    items.push(ReadItem::turn(1, "turn", 100, true));
    wiring::before_request(
        &db, "s1", &items, 128_000, 8_000, 1_000, 70, "m", 1_000, 1, None,
    )
    .expect("tree on");

    // Indexed: the catalog in, every body out.
    let states = node_states(&db, "s1");
    assert_eq!(states.get(CATALOG_NODE), Some(&ItemState::In));
    assert_eq!(
        states.get("sys/skill.pdf-processing"),
        Some(&ItemState::Out)
    );
    assert!(!compose(&base, &set, &states).contains("## Skill:"));

    // The model loads one: the node goes in through the checklist batch.
    let include = |id: &str| include_node(&db, "s1", id, 2_000);
    let (out, err) = answer_load(
        &set,
        &prefs,
        &json!({"name": "pdf-processing"}),
        Some(&include),
    );
    assert!(!err, "{out}");
    assert!(out.contains("system_prompt"), "{out}");
    let states = node_states(&db, "s1");
    assert_eq!(states.get("sys/skill.pdf-processing"), Some(&ItemState::In));

    // The next request keeps it in, and the prompt carries the body.
    wiring::before_request(
        &db, "s1", &items, 128_000, 8_000, 1_000, 70, "m", 3_000, 2, None,
    )
    .expect("tree on");
    let states = node_states(&db, "s1");
    assert_eq!(states.get("sys/skill.pdf-processing"), Some(&ItemState::In));
    let prompt = compose(&base, &set, &states);
    assert!(prompt.contains("## Skill: pdf-processing"));
    assert!(!prompt.contains("## Skill: notes"));

    // A skill set to `off` loses its node (tombstoned on the next index).
    let mut off = no_prefs();
    off.insert("notes".into(), SkillMode::Off);
    let mut items2 = crate::context_tree::catalog::items(
        &with_catalog("Core rules.".into(), &set, &off),
        &count,
        0,
    );
    items2.extend(tree_items(&set, &off, &count));
    items2.push(ReadItem::turn(1, "turn", 100, true));
    wiring::before_request(
        &db, "s1", &items2, 128_000, 8_000, 1_000, 70, "m", 4_000, 3, None,
    )
    .expect("tree on");
    let conn = crate::db::open_db(&db).unwrap();
    let notes = store::load_node(&conn, "s1", "sys/skill.notes").unwrap();
    assert!(
        notes.is_none_or(|n| n.deleted),
        "an off skill has no live node"
    );
    let _ = std::fs::remove_file(&db);
}
