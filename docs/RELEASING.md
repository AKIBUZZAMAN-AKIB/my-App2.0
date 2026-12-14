# Releasing & Installing NativeKit Test builds

> This guide explains how a version tag becomes an installable Android and iOS release on GitHub,
> which file a tester should download, and how to install/verify it. It reflects the actual
> `.github/workflows/android.yml` and `.github/workflows/ios.yml`.

---

## 1. The one-command release

Release is **automatic**. You do **not** need to create a GitHub Release by hand anymore.

```bash
# 1. bump the version (one source of truth: app.config.json — see §8)
npm run version:bump -- patch    # or minor / major / build
#    then move CHANGELOG.md [Unreleased] into a dated section, commit on main

# 2. push main
git push origin main

# 3. create and push a version tag that matches 'v*'
git tag -a v1.4.2-testlab -m "message"
git push origin v1.4.2-testlab
```

Pushing a `v*` tag triggers the **Android** workflow, which builds debug + release APK and the AAB, then runs the
**"Publish GitHub Release (version tags only)"** step that creates the GitHub Release and attaches the artifacts.
The **iOS** workflow builds in parallel and, on the same tag, exports a signed IPA.

> Pre-release convention: `testlab` tags are published as **prereleases** (e.g. `v1.4.2-testlab`). That matches
> the existing `v1.3.x`/`v1.4.x` history.

---

## 2. What is in a release

Every GitHub **Release** (and the per-build workflow artifact) contains these four files:

| File | What it is | Do testers install it? |
|---|---|---|
| `app-release.apk` | **Signed release APK** | ✅ **Yes — this is the "install & test" file** |
| `app-debug.apk` | Debug APK (debug keystore) | ✅ Yes, also installable (for quick/local check) |
| `app-release.aab` | **Android App Bundle** | ❌ **No** — for Play-Store upload only, cannot be sideloaded |
| `SHA256SUMS.txt` | SHA-256 checksums of the above | — use to verify integrity |

**The single file to hand to a tester is `app-release.apk`.**

---

## 3. Which keys sign the release

The Android workflow sets one of two signing modes:

| Mode | When | Meaning |
|---|---|---|
| `stable` | All four `ANDROID_KEYSTORE_*` secrets are set | Signed with your real keystore → installable **AND** update-continuous across builds **AND** valid to upload to the store. **This is what's currently active.** |
| `ephemeral` | Secrets are absent | A throwaway test keystore is generated at build time → installable for testing, but **NOT** update-continuous and **NOT** store-valid. |

The release title and notes report the mode, e.g. `v1.4.2-testlab — test build (signing: stable)`. For a store
release you **must** configure the secrets so the mode is `stable`.

---

## 4. Installing & verifying on a device (Android)

1. On GitHub, open **Releases** and pick the newest version (e.g. `v1.4.2-testlab`).
2. Download **`app-release.apk`**.
3. (Recommended) Verify the checksum:
   ```bash
   # on Linux/macOS
   sha256sum app-release.apk          # compare with SHA256SUMS.txt
   # on Windows PowerShell
   Get-FileHash app-release.apk -Algorithm SHA256
   ```
4. Transfer to the phone and tap to install. Allow "install from unknown sources" if prompted.
5. Open the app. The **Sandboxed App Browser → ⚡ Quick Add** lets you upload a web component and run it.

> Do **not** install `app-release.aab`. It cannot be installed directly and is meant only for Play Console.

---

## 5. iOS builds

The iOS workflow (`ios.yml`) always compiles an unsigned simulator app for validation. A **signed IPA** is produced
only when:

- a `v*` tag is pushed, **or**
- the workflow is run manually (`workflow_dispatch`) with `create_ipa: true`.

The signed IPA export requires the iOS secrets:

- `IOS_CERTIFICATE_BASE64`, `IOS_CERTIFICATE_PASSWORD`
- `IOS_PROVISIONING_PROFILE_BASE64`, `IOS_EXPORT_OPTIONS_PLIST_BASE64`
- `IOS_TEAM_ID`, `IOS_CODE_SIGN_IDENTITY`

If those secrets are missing, the run **fails** on a `v*` tag (and on a manual dispatch that asked for an IPA) with
the list of missing secrets — a release run must never go green without the IPA it claims to produce. Configuring
the secrets is the owner's Apple-account step; until then, do not tag expecting an IPA. On ordinary pushes and PRs
without secrets, CI still proves the device build: it compiles the simulator app **and** archives an unsigned
device (`generic/platform=iOS`) build, verifying the `.app` exists inside the `.xcarchive`, so "iOS compiles"
means the arm64 device target, not just the simulator. Before each TestFlight/App Store upload, run
`npm run version:bump -- build` so the build number (`CURRENT_PROJECT_VERSION`) is new for that version.

IPA install (TestFlight / device):
1. Open the **iOS validation and IPA** workflow run → **Artifacts** → download `ios-ipa-<sha>.zip`.
2. Extract the `.ipa` + dSYMs bundle.
3. Upload the `.ipa` to **TestFlight** or install via a device provisioning profile.

---

## 6. Signing secrets reference

### Android (`android.yml`)
| Secret | Purpose |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | Base64 of your `.jks`/`.keystore` (single line) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Key alias |
| `ANDROID_KEY_PASSWORD` | Key password |

Set **all four** or **none**. If you send only some, the workflow fails fast ("Android signing secrets are incomplete").

### iOS (`ios.yml`)
| Secret | Purpose |
|---|---|
| `IOS_CERTIFICATE_BASE64` | Base64 of the Apple distribution `.p12` |
| `IOS_CERTIFICATE_PASSWORD` | `.p12` password |
| `IOS_PROVISIONING_PROFILE_BASE64` | Base64 of the `.mobileprovision` |
| `IOS_EXPORT_OPTIONS_PLIST_BASE64` | Base64 of `ExportOptions.plist` |
| `IOS_TEAM_ID` | Apple Team ID (must match the profile) |
| `IOS_CODE_SIGN_IDENTITY` | e.g. `Apple Distribution` (default) |

---

## 7. Troubleshooting

- **`./gradlew: Permission denied` (exit 126)** — the repo previously committed `android/gradlew` without the
  executable bit. Now fixed and hardened: the workflow runs `chmod +x android/gradlew` before every build. If it ever
  recurs, re-add with `git update-index --chmod=+x android/gradlew`.
- **`app-release.apk` won't install** — either it's an `app-release.aab` (wrong file), or the browser blocked the
  download. Use "download" directly; on the phone allow "install unknown apps".
- **Release not created after a tag push** — check the run's **"Publish GitHub Release (version tags only)"** step.
  It only runs on `refs/tags/`. Make sure the tag actually carries the release: `git push origin v1.4.2-testlab`.
- **Failed iOS IPA export** — confirm all six iOS secrets are set. The simulator build still succeeds regardless.

---

## 8. Version rules (single source of truth)

`app.config.json` holds the only version anyone edits:

| Field | Meaning | Copies it feeds |
|---|---|---|
| `app.versionName` | Semver users see (`1.0.0`) | Android `versionName`, iOS `MARKETING_VERSION`, root `package.json` `version` |
| `app.versionCode` | Android build counter | Android `versionCode` |
| `app.buildNumber` | iOS build counter | iOS `CURRENT_PROJECT_VERSION` |

- `versionCode` and `buildNumber` are **one shared counter**: always equal, only ever increased, never reused.
  A build number means the same build on both stores. (Play requires each upload's `versionCode` to increase;
  App Store Connect requires each upload's build number to be unique within a version — one counter satisfies both.)
- Never edit the copies (`package.json`, `android/app/build.gradle`, `ios/App/App.xcodeproj/project.pbxproj`)
  by hand. Use the bump command; it updates all four files and refuses to run while they disagree.
  `npm run version:check` verifies agreement and runs as a CI gate.
- CI stamps the published Android `versionCode` as `counter * 100000 + run_number`, so every CI build installs
  over the previous one and the stamp can never rewind — even if the workflow is recreated and run numbers
  restart, a counter bump puts the stamp above anything published before. Local builds use the counter as-is,
  so a local build will not install over a CI build of the same counter; use the CI artifact or `bump build`
  first. Upload the CI-built AAB to Play (its stamped code is the one that must keep increasing there).

## 9. CI gates (what green means)

- `verify.yml` — Rust check (warning-free) + tests + UniFFI binding identity; `cargo audit` for Rust
  dependencies; the `npm audit` gate (`scripts/audit-check.mjs`, dated allowlist) for JS dependencies;
  typecheck; version check; unit tests **with a coverage floor** (thresholds in `vitest.config.ts`, set from
  the measured baseline — ratchet them up as coverage grows, never down to make a run pass); plugin `dist/`
  freshness; `www/agent.html` freshness (rebuild via `tools/agent-html-src/build.py` + diff); calendar bundle
  freshness (rebuild `apps/my-calendar` + diff `www/calendar.html` / `www/calendar-app`); the app-browser
  CSP/permission-broker contract in a real Chromium (`npm run test:browser:csp`); Playwright UI suites.
- `android.yml` — signed (stable or honestly-labelled ephemeral) APK/AAB, signature verified, checksums.
- `ios.yml` — see §5.
- `native-agent-ffi.yml` — the committed `.so` slices are rebuilt from the Rust source in CI and verified,
  so the binaries in the repo have a provenance path.

### Known gap: notebook bundle cannot be rebuilt yet

`www/my-note-app` (the Notesnook fork) is committed prebuilt and has **no freshness gate**, because its build
cannot run from this repo today. Verified 2026-12-15 by attempting `npm run build:notebook`:

1. `apps/my-notebook/tsconfig.json` (the base config every package and `web/` extend) is missing — the build
   fails immediately.
2. `apps/my-notebook/scripts/build.mjs` (the build entry for the `common`, `core`, `editor` and `theme`
   packages) is missing.
3. No package under `apps/my-notebook/packages/` has a built `dist/`, while their `exports` point at
   `dist/esm`, `dist/cjs`, `dist/types`.
4. `apps/my-notebook/web/node_modules/@notesnook/*` symlinks point one directory too high
   (`../../../../packages/...` instead of `../../../packages/...`), and the packages have no `node_modules`
   of their own, so per-package builds (`tsdown`, `vite`) cannot resolve their dependencies either. Each
   package also carries its own `package-lock.json`, whose sync with its `package.json` is unverified.

Until this is restored, notebook **source** fixes (e.g. the C2 markdown sanitizer in
`apps/my-notebook/web/src/utils/md.ts`) do not reach the shipped bundle. Restore path, in order: recover the
upstream monorepo root files matching the forked Notesnook version (`tsconfig.json`, `scripts/build.mjs`, root
workspace config) or vendor the upstream `dist/` builds; reinstall dependencies per package (mind the
`patch-package` postinstalls); build packages in dependency order; run `npm run build:notebook`; confirm the
sanitizer is present in the new bundle and smoke-test notes; then add the same rebuild-and-diff freshness gate
the calendar has. This needs the upstream source and a large dependency install, so it is an owner-scheduled
task, not a drive-by fix.

## 10. Related docs

- [Build, Signing & CI](./BUILD-SIGNING-CI.bn.md) — deeper CI/signing mechanics.
- [Configuration](./CONFIGURATION.bn.md) — `app.versionName` / `app.versionCode` under `app`.
- [Index of docs](./INDEX.bn.md).
