# Changelog

All notable changes to this app are recorded here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versions follow
[Semantic Versioning](https://semver.org/); see `docs/RELEASING.md` for how
a version is bumped and released. The current version lives in
`app.config.json` — never edit version copies by hand.

## [Unreleased]

The audit fix program on branch `audit-fix-2026-12-14`: a deep audit of the
whole app, fixed in batches, each batch with regression tests written first
and an adversarial re-review before commit. Nothing here is in a store
release yet.

### Fixed

- **Batch A1 (`fe7d1ea`)** — engine safety: steering/abort lifecycle,
  complete delete/purge of a chat's data, corrupt-JSON quarantine instead of
  silent loss.
- **Batch A2 (`c92405b`)** — ProFit XSS, back-button layer handling,
  file-share scope narrowed, raw key/token no longer returned to JS,
  provider URLs must be https (loopback/private local endpoints excepted
  with a warning).
- **Batch B1 (`2e04ba8`)** — incomplete provider streams no longer execute
  as if finished; approval/session races fail closed; blackboard governance
  honours deny rules.
- **Batch B2 (`15d493f`)** — deep-link prefill, biometric option that cannot
  trap the user in "always allow", approval ordering, widget sandbox,
  PDF.js SRI, workspace path confinement.
- **Batch C1 (`f5971c6`)** — usage accounting, compare-and-swap session
  saving, approval request-ids reaching the UI, author tombstones, and the
  remaining engine P2/P3 sweep.
- **Batch C2 (`73ddbab`)** — UI bug sweep (steer retry keeps drafts, vault
  secrets cleared only after save, policy drafts survive chat switches,
  focus restore, calendar bundle rebuilt and shipped, OpenShelf sanitizer
  shipped). The notebook markdown sanitizer was fixed in source only — see
  Known issues.
- **Batch C3 (`499eee4`)** — security/governance sweep: native SSE https-only,
  exact-alarm permission narrowed, push token moved to secure storage,
  internal capped/redacted crash log, iOS widget app-group fixed, share
  queue bounded, SecureStore key-invalidation recovery, vote/election
  honour explicit message lists, checklist hard cap, honest
  transcript-only savings label.
- **Batch D (`f1e9c44`)** — English-only UX simplification. **Reverted in
  full on 2026-12-15 by user decision** (agent-first tab, Advanced
  accordions, renames and English-only removal all restored to the previous
  UI; Batch D also contained a dropped closing parenthesis that made the
  whole agent page blank). The one Batch D piece kept is the
  damaged-state (`state.corrupt_quarantined`) toast, which is a bug-fix
  notice, not simplification. All Batch A/B/C bug fixes remain.

### Changed

- **Batch E (this change)** — a new test parses every inline script in the
  shipped `www/agent.html`, so a syntax error there can never pass CI
  again, and the app-browser CSP contract test (broken and unrun in CI)
  was repaired and gated.
- **Batch E (this change)** — tests/build/release hardening: one version
  source of truth (`app.config.json`) with `scripts/version.mjs`
  check/bump and a CI gate; this CHANGELOG and `docs/RELEASING.md`; iOS CI
  can no longer go green on a release tag without a signed IPA, and builds
  an unsigned device archive as the compile gate when signing is not
  configured; calendar bundle freshness, a coverage floor and `cargo audit`
  in CI (first run found 25 known vulnerabilities in the Rust lockfile;
  `cargo update` plus rusqlite 0.31 → 0.44 cleared all of them — 7
  unmaintained/unsound warnings remain, reported but not gated; the
  committed `.so`/xcframework slices rebuild from the new lockfile through
  the existing FFI workflow); the internal crash log can be
  copied/downloaded/cleared from
  Settings → General (local only, redaction unchanged); the
  sub-agent tool-schema size test is deterministic.

### Known issues / deferred (not silently dropped)

- API keys still live in a plaintext auth file on device. Moving them to
  SecureStore/Keychain needs a UniFFI key-provider and on-device migration
  testing; only tightening (masking, at-rest hardening) has shipped.
- The notebook (Notesnook fork) bundle in `www/my-note-app` predates the
  C2 markdown-sanitizer source fix and cannot be rebuilt from this repo
  yet: `apps/my-notebook/tsconfig.json` and `apps/my-notebook/scripts/build.mjs`
  are missing, no package has a built `dist/`, and the installed
  `@notesnook/*` symlinks in `apps/my-notebook/web/node_modules` point one
  directory too high. See `docs/RELEASING.md` for the exact restore steps.
- iOS signed IPA/TestFlight is unproven: it needs the owner's Apple
  signing secrets. CI now fails a `v*` tag loudly instead of passing green
  without an IPA.
- Product name, root LICENSE, store listing/privacy materials and crash
  reporting SaaS are owner decisions, deliberately not taken here. Crash
  diagnostics are local export only.
- Native Android/iOS changes from the audit batches still need on-device
  verification; iOS cannot be verified from the Linux dev machine.
