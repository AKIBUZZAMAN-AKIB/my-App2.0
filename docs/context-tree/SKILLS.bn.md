# Skills: Claude Code ধাঁচের SKILL.md সিস্টেম, পুরোটা checklist-এর ভেতরে

এই লেখায় আছে: কী বানানো হলো, কোন spec মেনে, প্রতিটি ফাইলে কী বদলাল আর কেন, কীভাবে পরীক্ষা করবেন, আর কী এখনো সীমাবদ্ধ। Repo: `AKIBUZZAMAN-AKIB/my-App2.0`, base `main` `d02df99`, branch `feat/claude-style-skills`। তারিখ: ৫ ডিসেম্বর ২০২৬।

## ১. লক্ষ্য

অ্যাপে skill ফাইল পড়ার কোনো গোছানো ব্যবস্থা ছিল না। লক্ষ্য ছিল:

1. Claude Code / Agent Skills ফরম্যাটের skill (ফোল্ডার + `SKILL.md` + YAML frontmatter) হুবহু চলবে; frontmatter ছাড়া সাধারণ `.md` ফাইলও চলবে।
2. Progressive disclosure: প্রথমে শুধু নাম + এক লাইন (catalog), কাজ লাগলে পুরো body, তারপর দরকার হলে ফোল্ডারের বাকি ফাইল।
3. সবকিছু checklist (context tree)-এর ভেতরে: প্রতিটি skill একটা আলাদা item, token খরচ দেখা যায়, include / exclude / auto করা যায়।
4. Script কখনো নিজে থেকে চলবে না। iOS-এ process চালানো যায় না, Android-এর toybox shell-এ python/node নেই, তাই মডেলকে বলা হয় script পড়ে তার logic বুঝে নিজের tool দিয়ে কাজটা করতে।

## ২. যে spec মেনে চলা হয়েছে

সূত্র: agentskills.io/specification (Agent Skills open standard) আর code.claude.com/docs/en/skills (Claude Code)।

- **ফোল্ডার:** `skill-name/SKILL.md` আবশ্যিক; ঐচ্ছিক `scripts/`, `references/`, `assets/` আর যেকোনো ফাইল।
- **Frontmatter:** `name` (১–৬৪ অক্ষর, শুধু `a-z`, `0-9`, `-`; শুরু/শেষে বা পরপর দুটো `-` নয়; ফোল্ডারের নামের সাথে মিলবে), `description` (১–১০২৪ অক্ষর), `license`, `compatibility` (≤৫০০), `metadata` (key/value map), `allowed-tools` (space দিয়ে আলাদা, পরীক্ষামূলক)।
- **Claude Code-এর বাড়তি field:** `disable-model-invocation`, `user-invocable`, `argument-hint`, `$ARGUMENTS`, `${CLAUDE_SKILL_DIR}`। বাকি অচেনা field (যেমন `model`, `context`, `hooks`) error নয়, শুধু `extra_fields`-এ রাখা হয়।
- **Progressive disclosure:** catalog (~১০০ token/skill) → body (spec-এর পরামর্শ ৫০০ লাইনের নিচে) → বাকি ফাইল দরকার হলে।

## ৩. কীভাবে কাজ করে (এক নজরে)

```
workspace/
  skills/<name>/SKILL.md          (source: workspace, সবচেয়ে আগে)
  skills/<file>.md                (frontmatter ছাড়া একক ফাইলও skill)
  .claude/skills/<name>/SKILL.md  (source: claude)
  .agents/skills/<name>/SKILL.md  (source: agents)
```

1. প্রতি turn-এর শুরুতে `skills::discover(workspace)` সব skill খোঁজে। একই নাম দুই জায়গায় থাকলে আগেরটা (উপরের ক্রমে) জেতে, বাকিটা warning।
2. System prompt-এ `[native-agent-skills-v1] ## Skills` অংশ যোগ হয়: প্রতি skill-এর এক লাইন। এটা checklist-এ `sys/skills` item (Default, auto)।
3. প্রতিটি skill-এর body একটা OnDemand item: `sys/skill.<id>`। শুরুতে `out` (পাঠানো হয় না), token খরচ দেখা যায়।
4. মডেল কাজ মিলে গেলে `skill_load {name, arguments?}` ডাকে। Checklist চালু থাকলে item-টা checklist-এর নিজের batch (`ctx set` যেটা ব্যবহার করে) দিয়ে `in` হয়, আর পরের request থেকে body system prompt-এ থাকে। Checklist বন্ধ বা refuse করলে body সরাসরি tool result-এ ফেরত যায়।
5. Body-র মাথায় বলা থাকে: base folder, ফাইলের তালিকা, `allowed-tools` (এটা permission নয়, শুধু ঘোষণা), আর script থাকলে "এগুলো চালাবে না, read_file দিয়ে পড়ে logic বোঝো"।
6. বাকি প্রতিটা ফাইল checklist-এ নিজের একটা item (`sys/skill.<id>/<path>`), শুরুতে `out`। মডেল সাধারণ `read_file` দিয়ে পড়ে, অথবা `skill_load {name, file}` দিয়ে system prompt-এ আনে। বিস্তারিত নিচে ৩.৬-এ।

### ৩.১ Checklist-এ "Skills" group

- Rules-এর ঠিক নিচে নতুন group **Skills**, নিজস্ব সবুজ রঙ। মাথায় দেখায় `লোড হওয়া/মোট · পাঠানো token`।
- প্রথম সারি catalog (`catalog` badge), তারপর প্রতিটি skill: checkbox (include/exclude), token খরচ, mode badge (`on`/`off`), warning সংখ্যা, আর script থাকলে লাল badge যেমন `python · can't run`।
- Skill-এ চাপ দিলে খোলে: description, File, Source (`skills/`, `.claude/skills/`, `.agents/skills/`), Tools, License, Needs (compatibility), Arguments, ফাইলের সংখ্যা, script-এর তালিকা, warning, আর **Auto / On / Off** বোতাম।
  - **Auto:** catalog-এ থাকে, মডেল দরকারে লোড করে।
  - **On:** প্রতিটি নতুন চ্যাটে body শুরু থেকেই `in` (AI pin)।
  - **Off:** catalog আর checklist থেকে লুকানো, `skill_load` refuse করে; পুরোনো item tombstone হয়।
- `sys/` item সাধারণত বদলানো যায় না; শুধু skill item-গুলো (`sys/skills`, `sys/skill.*`) switchable করা হয়েছে।
- Discovery-র warning (যেমন "no SKILL.md in the folder") group-এর নিচে দেখায়।

### ৩.২ যেকোনো skill ফাইল চলে

- Frontmatter থাকলে `name`/`description` ব্যবহার হয়।
- না থাকলে: নাম = ফোল্ডার বা ফাইলের নাম, description = প্রথম heading + প্রথম paragraph।
- ফোল্ডারে `SKILL.md` না থাকলে `README.md` বা একমাত্র `.md` ফাইলটা নেওয়া হয় (warning সহ)।
- YAML parser নিজস্ব, ছোট আর সহনশীল: plain/quoted scalar, `|` `>` block, `[a, b]` / `{k: v}`, block list, এক স্তরের nested map, comment। ভাঙা frontmatter (বন্ধ না হওয়া `---`, অচেনা লাইন, দুবার একই key) crash নয়, warning।
- `allowed-tools` তিন রকমেই: `Bash(git:*) Read` (spec), `Read, Grep` (Claude Code), YAML list। বন্ধনীর ভেতরের space (`Bash(git add:*)`) একটাই entry।
- সীমা: ফাইল ২৫৬ KB-র বেশি হলে বাদ (warning); body ৬০,০০০ অক্ষরে কাটা হয় (বাকিটা read_file দিয়ে পড়তে বলা হয়); সর্বোচ্চ ২০০ skill; ফোল্ডারে ৪০০ ফাইল ও ৪ স্তর পর্যন্ত scan; UTF-8 না হলে invalid byte বদলে warning।

### ৩.৩ Script শনাক্ত করা

- Extension দিয়ে: `.py` → python, `.js/.mjs/.ts/...` → node, `.sh/.bash/...` → shell, `.rb/.pl/.php/...` → other।
- `scripts/` বা `bin/`-এ extension ছাড়া ফাইল হলে shebang (`#!/usr/bin/env node`) দেখে।
- Python/Node/other থাকলে লাল badge; shell-এর জন্য বলা হয় শুধু `execute_command` থাকলে আর ইউজার চাইলে।
- কোনো script কোথাও স্বয়ংক্রিয়ভাবে চালানো হয় না; `skill_load` শুধু ফাইল পড়ে আর checklist item বদলায়।

### ৩.৪ Cron skill

আগের মতোই চলে। নতুন সুবিধা: cron skill-এর system prompt-এর প্রথম লাইনে `@skill:<name>` বা `@skill:skills/x/SKILL.md` লিখলে সেই skill-এর পুরো নির্দেশ বসে যায়, বাকি লাইন তার পরে। না পেলে একটা নোট রেখে run চলতে থাকে। `..` বা absolute path গ্রহণ করা হয় না।

### ৩.৫ Permission আর allow-list

- `skill_load` low-risk (approval লাগে না), কারণ এটা শুধু পড়ে।
- কোনো session-এর allow-list-এ `skill_load` না থাকলে, বা ইউজার permission-এ এটা বন্ধ করলে, পুরো skills অংশ (catalog, tool, item) বন্ধ থাকে।

### ৩.৬ Skill-এর বাকি ফাইল checklist-এ

আগে checklist-এ শুধু catalog (`sys/skills`) আর প্রতিটা skill-এর body (`sys/skill.<id>`) দেখা যেত। Skill ফোল্ডারের বাকি ফাইল (`references/`, example, `assets/`, `scripts/`) মডেল কবে পড়েছে বা পরের request-এ যাবে কি না, সেটা বোঝার উপায় ছিল না। এখন:

**প্রতিটা ফাইলের একটা সারি।** Skill খুললে তালিকার মাথায় `Files · N in folder, X sent, Y read`। তারপর সারিগুলো এই ক্রমে আসে: আগে `SKILL.md` (body), তারপর প্রতিটা বাড়তি ফাইল। ৬০টার বেশি ফাইল থাকলে (`MAX_LISTED_FILES`) শেষে একটা `N more files not listed` সারি থাকে। প্রতিটা সারিতে দেখায়:
- path আর size, যেমন `2.0 KB`
- token: পাঠানো ফাইলের জন্য আসল হিসাব, বাকিগুলোর জন্য size থেকে আন্দাজ (প্রায় ৪ byte = ১ token)
- state badge, ব্যাখ্যা নিচে
- script হলে লাল `python · can't run` badge

| State | মানে |
|---|---|
| `sent` | item `in`: শেষ request-এ গেছে, পরের request-এও যাবে |
| `read tN` | মডেল turn N-এ `read_file` দিয়ে পড়েছে, আর সেই result পরের request-এ যাবে |
| `read earlier tN` | পড়েছিল, কিন্তু সেই turn summarize হয়ে গেছে বা call-টা বাদ দেওয়া হয়েছে |
| `left out` | একবার পাঠানো হয়েছিল, পরে বাদ দেওয়া হয়েছে |
| `not read` | যায়নি, পড়াও হয়নি। মডেল শুধু path জানে (body-র `Files:` লাইন থেকে) |
| `binary` | ছবি, archive, font ইত্যাদি। শুধু তালিকায় থাকে, কখনো পাঠানো হয় না, তাই checkbox নেই |

**টিক দিয়ে আনা বা বাদ দেওয়া।** প্রতিটা text বা script ফাইলের checkbox থাকে। টিক দিলে `ctx.set include`, তুলে দিলে `exclude`। এটা অন্য সব item-এর মতো একই batch দিয়ে যায়। `in` থাকলে ফাইলটা system prompt-এ তার skill-এর body-র ঠিক পরে বসে, `### Skill file: <skill> / <path>` header দিয়ে। Header-এ path থাকে, আর লেখা থাকে যে ফাইলটা read only। খুব বড় ফাইল ৬০,০০০ অক্ষরে কাটা হয় (`MAX_FILE_CHARS`), আর বলা থাকে বাকিটা `read_file` দিয়ে পড়তে। Skill নিজে `on` থাকলেও প্রথমে শুধু তার body যায়, ফাইল যায় না। তাই progressive disclosure ঠিক থাকে: catalog-এর বেশি কিছুই দরকার ছাড়া যায় না।

**মডেলের দিক থেকে।**
- `skill_load {"name": "pdf-processing", "file": "references/REFERENCE.md"}` দিলে শুধু ওই ফাইলের item `in` হয়, body নয়। Checklist বন্ধ থাকলে লেখাটা tool result-এ ফেরত আসে।
- `file` হিসেবে ফোল্ডারের ভেতরের path, workspace path বা node id, তিনটাই চলে।
- `SKILL.md` দিলে body লোড হয়।
- Binary ফাইল, বড় ফাইল আর অচেনা path refuse হয়।
- `ctx set` দিয়েও মডেল একই node id চালু বা বন্ধ করতে পারে।

**`read_file` কোন skill-এর, সেটা জানা।** প্রতি request-এ `skills::reads_in_view` view-এর `read_file`/`read`/`view` call-গুলো স্ক্যান করে। এর জন্য checklist-এর নিজের `duplicate_calls_abs` ব্যবহার করা হয়, তাই turn নম্বর tree-র `turn/tN/call/K`-এর সঙ্গে মেলে। যে path কোনো skill ফোল্ডারের ভেতরে পড়ে, সেটা নতুন `skill_file_reads` table-এ রাখা হয়। ফলে turn summarize হয়ে গেলেও জানা থাকে যে ফাইলটা আগে পড়া হয়েছিল। Rewind হলে পরের turn-এর সারিগুলো মুছে যায়। Conversation-এ ওই tool call-এর সারিতে `skill: <name>` badge দেখায়।

একটা ফাইল যদি টিক দেওয়া থাকে আর তার `read_file` result-ও এখনো request-এ থাকে, তাহলে system prompt-এ লেখাটা আবার দেওয়া হয় না। তার বদলে এক লাইনের pointer যায়, যাতে একই লেখা দুবার না যায়।

**Script।** Script ফাইলও টিক দিয়ে পাঠানো যায়, তবে শুধু লেখা হিসেবে। Header-এ লেখা থাকে "It never runs here", আর কোড fence-এর ভেতরে যায়। কোনো পথেই script চালানো হয় না।

**Snapshot-এ কী যোগ হলো** (`skills::annotate_session`, `ctx.tree`-র সঙ্গে)। প্রতিটা skill-এ যোগ হয়েছে:
- `body`: path, node, state, `readTurns`
- `fileList`: path, full, bytes, tokens, kind (`text`/`script`/`binary`), script, loadable, node, state, `readTurns`
- `moreFiles`

পুরো snapshot-এ যোগ হয়েছে `skillReads`: প্রতিটা `turn`/`call` কোন skill-এর কোন ফাইল পড়েছে, আর সেটা এখনো context-এ আছে কি না (`inContext`)।

**এই ধাপে বদলানো ফাইল:**
- `skills.rs`:
  - নতুন: `SkillFile`/`FileKind`, `file_info`, `owns_folder`, `file_node_id`, `find_file`
  - নতুন: `file_tree_items`, `render_file`, `compose_with`/`compose_for_session`
  - নতুন: `reads_in_view`, `link_reads`, `record_reads`/`load_reads`, `file_state`, `annotate_session`
  - বদলানো: `skill_load`-এ এখন `file` দেওয়া যায়
- `agent_loop.rs`: file node যোগ, read রেকর্ড করা, আর `compose_for_session`
- `lib.rs`: `ctx.tree` snapshot-এ `annotate_session`
- `58-context-tree.js`/`.css`: ফাইলের সারি, state badge, group-এর মাথায় `+N` (কয়টা ফাইল পাঠানো হচ্ছে), call সারিতে `skill:` badge
- Test:
  - `skills/tests.rs`: ৯টা নতুন test, একটা আসল database দিয়ে end-to-end
  - `tools/agent-html-tests/context-tree.js`: ৭টা নতুন check
  - `tests/agent-subagents.test.ts`: ফাইল node-এর `ctx.set` pass-through

## ৪. ফাইল অনুযায়ী পরিবর্তন

| ফাইল | কী বদলাল |
|---|---|
| `plugins/native-agent/rust/native-agent-ffi/src/skills.rs` (নতুন) | পুরো loader: frontmatter/YAML parser, `parse_skill`, `discover`, script শনাক্ত, `skill_prefs` টেবিল (auto/on/off), `catalog_text`/`with_catalog`, `render_body`, `tree_items`, `compose`, `strip_catalog`, `annotate_with`, `skill_load` tool (`tool_definition`, `answer_load`, `include_node`), `resolve_cron_prompt` |
| `.../src/skills/tests.rs` (নতুন) | ২৫টা unit test, একটা end-to-end (আসল checklist DB দিয়ে index → skill_load → পরের request-এ body → off হলে tombstone) |
| `.../src/context_tree/catalog.rs` | নতুন part `sys/skills` (marker `[native-agent-skills-v1]`, locked নয়) |
| `.../src/agent_loop.rs` | turn শুরুতে discover + catalog; `skill_load` tool যোগ; checklist item-এ skill body; prompt-এ `compose`; `skill_load` call-এর উত্তর; `context.tree` snapshot-এ `skills`; permission fallback-এ low-risk |
| `.../src/lib.rs` | `pub mod skills`; `ctx.tree`-তে skill metadata; নতুন action `ctx.skills` আর `ctx.skillMode`; cron skill-এ `@skill:`; একটা routing test |
| `.../src/db.rs` | due cron job-এর prompt-এ `@skill:` resolve |
| `bridge/nativekit.ts` | subagent ctx allow-list-এ `ctx.skills`, `ctx.skillMode` |
| `tools/agent-html-src/58-context-tree.js` | Skills group, skill row, detail, mode বোতাম, script badge, `isSkillId`, skill item switchable, INFO tip |
| `tools/agent-html-src/58-context-tree.css` | `--cc-skills` রঙ আর skill row/detail-এর style |
| `www/agent.html` | `build.py` দিয়ে আবার তৈরি |
| `tools/agent-html-tests/context-tree.js` | ৮টা নতুন browser check |
| `tests/agent-subagents.test.ts` | নতুন action দুটো engine পর্যন্ত যায় কিনা |
| `docs/context-tree/IMPLEMENTATION-PLAN.md` | `sys/skills`, `sys/skill.<name>` সারি "done" |

## ৫. কীভাবে পরীক্ষা করবেন

```bash
# Rust (skills + পুরো crate)
cd plugins/native-agent/rust/native-agent-ffi
cargo test --lib skills::
cargo test --lib

# TypeScript
npm ci && npx vitest run

# agent.html আবার তৈরি আর UI check (Playwright chromium লাগবে)
python3 tools/agent-html-src/build.py
node tools/agent-html-tests/context-tree.js
```

ডিভাইসে হাতে পরীক্ষা: workspace-এ `skills/pdf-processing/SKILL.md` রাখুন:

```markdown
---
name: pdf-processing
description: Extract text and tables from PDF files. Use when working with PDFs.
allowed-tools: Read
---
# PDF Processing
See references/REFERENCE.md. The logic is in scripts/extract.py.
```

সাথে `scripts/extract.py` রাখুন। তারপর: (১) checklist খুলে Skills group-এ `pdf-processing` আর লাল `python · can't run` badge দেখুন; (২) "এই PDF থেকে টেবিল বের করো" বলুন, মডেল `skill_load` ডাকবে আর item-টা ticked হবে; (৩) Off চাপুন, catalog থেকে সরে যাবে; (৪) frontmatter ছাড়া `skills/notes.md` রাখলেও skill হিসেবে আসবে।

## ৬. সীমাবদ্ধতা

- নতুন Rust কোড ডিভাইসে চালাতে iOS xcframework আর Android native library আবার build করতে হবে (repo-র `ios-agent-xcframework.yml` / `native-agent-ffi.yml` workflow)। Swift/Kotlin API বদলায়নি।
- `ui__miniapp_skill` (mini-app-এর SKILL.md) আগের মতো JS bridge দিয়েই চলে; Rust loader থেকে mini-app storage সরাসরি পড়া যায় না, তাই এটাকে জোর করে নতুন loader-এ আনা হয়নি।
- Built-in page আর store-এর SKILL.md workspace-এ না থাকলে Rust দেখতে পায় না।
- Claude Code-এর `context: fork`, `hooks`, `model`, `!command` (shell injection) চালানো হয় না; field-গুলো শুধু পড়ে রাখা হয়।
- `allowed-tools` permission দেয় না, শুধু মডেলকে জানানো হয়।
- Skill ফাইলের read শুধু তখনই ধরা পড়ে যখন tool-এর input-এ `path`/`file_path` থাকে (checklist-এর নিজের read স্ক্যানার যা চেনে)। `grep` বা `list_dir` দিয়ে দেখা ধরা হয় না।
- File node আর তার state-এর হিসাব প্রতিটা request-এর আগে হয়। Request চলার মাঝখানে টিক দিলে সেটা পরের request থেকে কাজ করে।
- Workspace skill প্রতি turn-এ একবার পড়া হয়; turn চলাকালীন ফাইল বদলালে পরের turn-এ দেখা যাবে।
