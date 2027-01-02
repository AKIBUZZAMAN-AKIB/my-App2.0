# My App

One Android app that hosts every mini app on this device: **Home**, **Academic**,
**Agent**, **Calendar** and a **More** screen with the rest of the apps. Built on
Capacitor 8 with the pinned **NativeKit** bridge, packaged as a signed APK and AAB
by GitHub Actions on every push.

| | |
|---|---|
| App name | My App |
| Application ID | `com.myapp.suite` |
| Version | 1.0.0 (version code grows with each published build) |
| URL scheme | `myapp` |
| Min SDK | 24 · Target SDK 36 |
| Theme | System only — light/dark/contrast/reduced-motion come from the OS |

---

## 1. Screens

### Bottom tab bar (5 destinations)

| Tab | Page | What it is |
|---|---|---|
| Home | `www/home.html` | Widget home screen: glance cards (Watch · Weather · Network · Next up) above a resizable widget grid. Long-press a widget for its own store panel. |
| Academic | `www/academic.html` | VU Academic Hub. |
| Agent | `www/agent.html` | AI agent chat with the native agent engine. |
| Calendar | `www/calendar.html` | Full Calendar. |
| More | `www/more.html` | Real main page listing the remaining apps **with their own icons**, plus honest device/app facts. |

### The other main apps (reachable from More)

Each is its own page (loaded inside the More tab's frame, see §2) with its own icon, colour and storage:

| Mini app | File | Icon |
|---|---|---|
| Browser | `www/browser.html` | `globe` |
| Nearby Chat | `www/Bluetooth.html` | `bluetooth` |
| My Notebook | `www/my-note.html` | `note` |
| OpenShelf | `www/openshelf.html` | `shelf` |
| Reminders | `www/reminder.html` | `alarm` |
| Store | `www/store.html` | `store` |
| ProFit | `www/profit.html` | `habit` |

---

## 2. How the app is wired

**`www/index.html` is the only top-level page: the persistent shell.**
`www/shell/host.js` owns the single bottom bar and keeps every main app alive
in its own `<iframe>` (one frame per tab: Home, Academic, Agent, Calendar,
More). A tab switch is a class change — no navigation, no re-parse — so each
app's state, scroll position and background work (a running agent turn, a
half-typed message) survive switching away and back. Frames are preloaded
when the device is idle (Calendar first; fewer on low-memory devices) and are
never evicted.

```
index.html (shell: bar + stage, shell/host.js + host.css)
  ├─ iframe home.html      ├─ iframe academic.html   ├─ iframe agent.html
  ├─ iframe calendar.html  └─ iframe more.html ── browser.html · Bluetooth.html
                                                  my-note.html · openshelf.html
                                                  reminder.html · store.html · profit.html
```

How a frame app talks to the shell and the native side:

* **`www/shell/capalias.js`** runs before the bridge in every page. Inside a
  shell frame it points the page at the **top window's** `window.Capacitor`
  (plugin answers arrive there) and marks the page `__MN_CHILD__`; standalone
  it does nothing.
* **`www/shell/theme-boot.js`** (injected first, blocking) registers a frame
  with the shell — insets, visibility, page colour — and redirects a main
  page opened on its own (old shortcut, cold deep link) into the shell at the
  right tab. `?shell=off` disables the shell for that session only: every
  page is then a normal top-level page with its own bar.
* **`www/shell/child.js`** (injected, deferred; frame-only) hands taps on
  links to another tab's page to the shell instead of navigating the frame,
  reports the page colour so the bar and status-bar strip match, scrolls to
  top on a re-tap of the active tab, and pauses CSS animations and playing
  media while its tab is hidden (`mn:tabhide`/`mn:tabshow`; media is not
  auto-resumed).
* **Visibility is forwarded, not faked away.** The shell defines
  `document.hidden`/`visibilityState` per frame from the active tab and
  dispatches `visibilitychange` + `mn:tabhide`/`mn:tabshow`, so hidden apps
  can skip work; the frame itself stays loaded.
* **Layout contract.** Every frame ends exactly where the bar begins
  (`bottom: --mn-bar-space`; the bar is a fixed 56px plus the bottom system
  inset, `shell/nav.css`), so a bottom sheet inside an app rests on the bar
  by construction. A normal app's frame starts below the status bar; an
  edge-to-edge app (Home) starts at the top and gets the real top inset. The
  shell forwards the insets into each frame as CSS variables, with the bottom
  reserve zeroed (the frame already ends above the bar).
* The shell also owns the hardware back button (an app may cancel it with a
  `myapp:back` listener; then sub-page → previous tab → Home → exit) and
  `myapp://` deep links, which open the matching tab.
* Standalone (`?shell=off`, plain browser), `shell/nav.js` + `nav.css` —
  injected into every main page at build time by `scripts/prepare-web.mjs` —
  draw the same 5-button bar per page; inside a frame nav.js does nothing.
  Bars for the six extra apps stay lit on **More**.

### The shared runtime (`www/shell/runtime.js` + `runtime.css`)

Injected next to the bar, so every app gets the same cross-cutting fixes without a single
line changing in the shipped app files:

* **Safe area.** The apps ask for `env(safe-area-inset-*)`, but this build is
  edge-to-edge with `SystemBars.insetsHandling: 'disable'`, so `env()` is `0` on a phone
  without a cutout — the reason headers slid under the status bar. `MainActivity`
  publishes the real insets as `--safe-area-inset-*`; the runtime rewrites the pages' own
  inline styles to use those variables (with `env()` kept as the browser fallback).
* **Keyboard.** `MainActivity` reads the IME inset and publishes
  `--keyboard-height` + `.nk-keyboard`, but never resizes the WebView: the
  keyboard covers the bottom of the page (like a phone browser), so the bar
  and every `100dvh` layout keep their size. The runtime scrolls the focused
  field above the keyboard so the text being typed is never hidden.
* **Links.** Every `https:` anchor anywhere in My App opens in the in-app browser.
  `target="_blank"`/`window.open` are silently dropped by the Android WebView — that was
  the "I tapped a link and nothing happened" bug.
* **Platform glue.** `navigator.share` is backed by the system share sheet, and
  `<a download>` blob exports are written to `Documents/exports` and offered for sharing.
  (Deep links and the hardware back button belong to the shell, above.)

### The in-app browser

`www/browser.html` is the entry point; the page itself is rendered by the isolated
`RemoteBrowserActivity` (own cookie jar, no NativeKit bridge, HTTPS only) with real
browser chrome — back / forward / reload / address pill / close — and the vendored page
agent docked in a **collapsible side panel**: an edge handle opens it, a scrim tap or the
panel's own collapse button closes it, and the page stays usable while it is closed.

### NativeKit

`scripts/prepare-web.mjs` builds `nativekit.js` from `bridge/nativekit.ts` and injects it
— together with the CSP from `app.config.json` — into **every root page** of the staged
build (bridge first, always). Source files carry no hand-written bridge tag.

`more.html` and the shell call only documented façade members:
`app.info()`, `network.status()`, `permissions.check()`, `permissions.openAppSettings()`,
`share.show()`. Everything is guarded: when a feature is disabled in `app.config.json`,
or the page runs in a browser, the UI says so instead of faking data.

## 3. Build

```bash
npm ci                      # Node 22
npm run check               # config schema + typecheck + unit tests + web staging
npm run ci:android          # stage www, cap sync, regenerate android config
cd android && ./gradlew assembleRelease bundleRelease
```

Requires JDK 21 and the Android SDK. `plugins/native-agent/dist` is committed so the
bridge bundles without a separate plugin build; rebuild it with
`npm --prefix plugins/native-agent run build` after changing the plugin's TypeScript.

### Signing

Release builds are signed with the project keystore. Locally, export:

```bash
export ANDROID_KEYSTORE_PATH=/path/to/myapp-release.jks
export ANDROID_KEYSTORE_PASSWORD=…
export ANDROID_KEY_ALIAS=myapp
export ANDROID_KEY_PASSWORD=…
```

`android/app/build.gradle` picks the values up; without them the release build is
unsigned (Gradle refuses to install it).

In CI the same four values come from repository secrets:
`ANDROID_KEYSTORE_BASE64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
`ANDROID_KEY_PASSWORD`. If the secrets are missing the workflow generates a throwaway
keystore so the release APK is still signed and installable for testing — it then says
so in the release notes.

> Keep the `.jks` and its passwords safe and backed up. Losing the identity means you
> can never publish an update for `com.myapp.suite` on Google Play.

---

## 4. Continuous delivery

`.github/workflows/android.yml` runs on every push to `main` (and on tags / manual runs):

1. `npm ci` → `npm run check` (schema, types, tests, staging).
2. Prepares the signing key (secrets, else ephemeral).
3. `npm run ci:android`, then stamps a monotonic `versionCode` (`100 + run number`).
4. Builds `assembleDebug`, `assembleRelease`, `bundleRelease`.
5. Verifies the release APK signature with `apksigner verify --print-certs`.
6. Publishes a **GitHub Release** (`build-<run-number>`) with
   `MyApp-1.0.0-release.apk`, `MyApp-1.0.0-release.aab`, `MyApp-1.0.0-debug.apk` and
   `SHA256SUMS.txt`.

Install `MyApp-1.0.0-release.apk` on a device; upload the `.aab` to Play.

---

## 5. Repository layout

```
www/                     the app surface
  index.html             the persistent shell page (bar + kept-alive frames)
  home.html …            the main apps, one frame per tab inside the shell
  more.html              the fifth destination: the other apps + device rows
  shell/host.js          the shell: frames, bar, visibility, back, deep links
  shell/child.js         what a frame app does (tab links, colour, hidden pause)
  shell/capalias.js      frame pages share the top window's Capacitor object
  shell/theme-boot.js    first paint colour, shell registration/redirect
  shell/nav.js + nav.css the 5-button bar (standalone pages; injected at build)
  shell/runtime.js/.css  shared runtime injected into every page
  nativekit.js           generated at build time (not in git)
bridge/, plugins/        NativeKit bridge + native plugins (agent, widget, browser…)
android/                 Capacitor Android project (app id, icons, manifest, gradle)
scripts/                 config validation, web staging, native configure
tests/                   vitest suites for the bridge, plugins and staging contract
app.config.json          the single source of truth for native configuration
```

## 6. Notes

* The previous demo launcher (`www/app.js`, `styles.css`, app-browser demo pages) was
  replaced by the tab shell; the unit tests that asserted that demo UI were removed with
  it. The plugin/bridge suites all still pass.
* Icons: adaptive launcher icon (gradient + the M mark) generated for every density,
  with matching splash screens; the Play listing icon lives in `store/icon-512.png`.
