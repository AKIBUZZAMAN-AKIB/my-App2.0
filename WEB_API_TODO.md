# Mini-app Web API implementation TODO

Baseline: user patch `01.txt` (web permissions microphone / cameraCapture / geolocation /
fileChooser through the WebChromeClient gate, plus `Notification`, `navigator.share`,
`navigator.vibrate` shims). Original HEAD: `d02df99`.

Every item below follows the same rules:

- **Real first**: the shim feature-detects and keeps the WebView's own implementation when it
  has a working one. Where Android WebView ships an object that is known not to work (it
  rejects or does nothing), the shim keeps the real call first and only falls back when it
  fails, or the reason is written next to the item.
- **Standard semantics**: standard names, argument checks (`TypeError`) and `DOMException`
  names (`NotAllowedError`, `AbortError`, `NotSupportedError`, `InvalidStateError`,
  `SecurityError`, `NotFoundError`, `NetworkError`, `DataError`).
- **User activation** where the spec requires it (`navigator.userActivation.isActive`).
- **`navigator.permissions.query`** reports the true policy state of the shimmed API
  (`granted` = allow, `denied` = block, `prompt` = ask), read from `@capabilities`.
- **Own capability + trusted prompt**: each item has its own capability. It is in
  `MINI_APP_PROMPT_BY_DEFAULT_CAPABILITIES`, so it starts at `ask`, is never `allow` by
  default (also when `config.defaultCapabilities` would say so), and the host's native
  trusted prompt (`MiniAppTrustedUiActivity`) decides the entry call.
- **Handle methods**: calls that only act on something the user already granted in this
  session (an open file handle, a connected device, a running recognition) are listed in
  `MINI_APP_HANDLE_POLICY_KEYS`. The native gate passes them without a new prompt only while
  the capability is not `block` and the app is enabled; host JS checks the handle belongs
  to the calling session.
- **Origin check**: the native gate refuses web-platform capabilities unless the request
  origin is the app's own `https://<app>.nativekit.app` origin; host JS checks the session's
  native origin again.
- **Probe**: one row + button in `examples/web-api-probe`.
- **Tests**: in `tests/mini-app-web-platform.test.ts` (shim semantics in a fake window) and
  the policy table tests.

Shared files touched by every item: `bridge/app-browser.ts` (capability list, bootstrap
methods, method table, subscriptions), `bridge/mini-app-native-policy.ts` (+ generated
`MiniAppMethodCapabilities.java` / `.swift`), `bridge/mini-app-panel.ts` (labels),
`app.config.schema.json`, `bridge/mini-app-rate-limit.ts`, `bridge/mini-app-web-shims.ts`,
`bridge/mini-app-web-platform.ts`, `examples/web-api-probe/*`, tests.

## 0. Shared infrastructure

- [x] `MINI_APP_HANDLE_POLICY_KEYS` + native `Kind.HANDLE` in `MiniAppPolicyGate` / plugin gate (no prompt, still blocked by `block` / disabled app), TS `grantFromEvent` / `acceptGrant` accept `handle` only for those keys.
- [x] Web-platform origin check (native gate + host JS).
- [x] Slot control channel: `MSG_SLOT_CONTROL` / `MSG_SLOT_CONTROL_RESULT` / `MSG_SLOT_EVENT` in `IsolatedBrowserBrokerService`, `slotControl()` plugin method, `isolatedBrowserSlotEvent` listener (host decides, slot applies window-level state).
- [x] `NativeKitWebPlatform` Capacitor plugin (host process) + `MiniAppActivityResultActivity` (one-time nonce trampoline for system pickers, so pickers open above the mini app, not behind it) + `MiniAppChooserActivity` (host device / target chooser).
- [x] Shim prelude: `dom()`, activation check, error mapping (policy errors -> `NotAllowedError`), `navigator.permissions.query` registry.
- [x] `prompt by default` enforced in TS `defaultCapabilityDecisions` too.

## EASY (host backing already existed)

### 1. Web Share with files
- [x] Standard API: `navigator.share({ files })`, `navigator.canShare({ files })`.
  - Done. Note: file bytes are staged in 768 KiB `share.stage` chunks before `share.files` (one broker message is ~2.8M chars, less than 8 MiB of base64).
- Native backing: files written to the host cache (`Directory.Cache`, per-share folder), shared with `@capacitor/share` (FileProvider `cache-path`), deleted afterwards.
- Capability: `shareFiles`; method `share.files`.
- Files: shims, `app-browser.ts` (`share.files`), policy, panel, schema, probe, tests.
- Accuracy: user activation required; `canShare` true only for allowed types (images, video, audio, pdf, text) <= 10 files / 8 MiB total; `TypeError` for invalid data; `NotAllowedError` without activation or when blocked; `AbortError` when the user closes the sheet; `InvalidStateError` while one share runs. Text-only shares still use `share.show` (capability `sharing`).

### 2. Network Information + online/offline
- [x] Standard API: `navigator.connection` (`type`, `effectiveType`, `downlink`, `rtt`, `saveData`, `onchange`), `navigator.onLine`, `online` / `offline` events.
  - Done. Note: `rtt` stays undefined (Android reports no RTT); `effectiveType` only for wifi/ethernet (`4g`) and offline (`slow-2g`), never guessed for cellular; `downlink` from `getLinkDownstreamBandwidthKbps()`, `saveData` from Data Saver.
- Native backing: `@capacitor/network` (`networkStatus` host plugin) through subscription `networkInformation.change`.
- Capability: `networkInformation`.
- Accuracy: Android WebView has a real `navigator.connection` and real `onLine` / events, so the shim installs only where missing. The shim subscribes lazily (first property read or listener), `effectiveType` is derived only from what Android reports (`wifi` -> `4g`, `none` -> `slow-2g`, otherwise `unknown` is not invented: `4g` only for wifi/ethernet). `online` / `offline` events are never synthesised when the real ones exist.

### 3. StorageManager
- [x] Standard API: `navigator.storage.estimate()`, `persist()`, `persisted()`.
  - Done. `estimate()` = sandbox bytes / 64 MiB sandbox quota; `persist()` only stores a per-app flag (WebNetworkStorage): nothing evicts sandbox data automatically today, so the flag is shown on the app's Storage page and has no other effect yet. WebView's own answers are replaced.
- Native backing: sandbox filesystem usage + 64 MiB sandbox quota (existing `filesystem` sandbox), persisted flag in the host policy store (`NativeKitWebPlatform.storagePersist`).
- Capability: `storageManager`; methods `storageManager.estimate`, `storageManager.persist`, `storageManager.persisted`.
- Accuracy: per-method feature detection (WebView ships `navigator.storage`); `persist()` resolves `false` when denied (spec: never rejects for a refusal); `permissions.query({name:'persistent-storage'})`.

### 4. File System Access
- [x] Standard API: `showOpenFilePicker`, `showSaveFilePicker`, `showDirectoryPicker`, `FileSystemFileHandle` (`getFile`, `createWritable`, `queryPermission`, `requestPermission`, `isSameEntry`), `FileSystemDirectoryHandle` (`entries` / `keys` / `values`, `getFileHandle`, `getDirectoryHandle`, `removeEntry`), `FileSystemWritableFileStream` (`write`, `seek`, `truncate`, `close`, `abort`).
  - Done (SAF: OPEN_DOCUMENT / CREATE_DOCUMENT / OPEN_DOCUMENT_TREE, WebFileSystem.java). Writes are buffered and committed on close(); 64 MiB per file.
- Native backing: SAF `ACTION_OPEN_DOCUMENT` / `ACTION_CREATE_DOCUMENT` / `ACTION_OPEN_DOCUMENT_TREE` via `MiniAppActivityResultActivity`; reads/writes through `ContentResolver`; handles are random ids bound to the session.
- Capability: `fileSystemAccess`; entries `fileSystem.showOpenFilePicker|showSaveFilePicker|showDirectoryPicker`; handle methods `fileSystem.read|write|list|getEntry|removeEntry|release`.
- Accuracy: user activation required for pickers; `AbortError` on cancel; `TypeError` for bad `types`; `NotFoundError` / `TypeMismatchError` for child lookups; writes are atomic-ish (buffered, committed on `close()`, discarded on `abort()`); 64 MiB per file; handles die with the session.

### 5. Push + Background Sync (NativeKit events, no service worker)
- [x] API: `NativeKit.webPush.subscribe()` / `getSubscription()` / `unsubscribe()` / `onMessage(cb)`; `NativeKit.backgroundSync.register(tag)` / `getTags()` / `unregister(tag)` / `onSync(cb)`. No `PushManager` / `SyncManager` on `ServiceWorkerRegistration` (there is no service worker).
  - Done. Push uses FCM data messages with `data.nativeKitAppBrowserId`, delivered while the app is open; `getKey()` is null (no VAPID keys). Sync tags fire when online and the app is open (no background wake-up).
- Native backing: `@capacitor/push-notifications` (FCM token; data messages routed by `data.nativeKitAppBrowserId`), `@capacitor/network` + host preferences for sync tags.
- Capabilities: `webPush` (`webPush.subscribe|getSubscription|unsubscribe`, event `webPush.message`), `backgroundSync` (`backgroundSync.register`, handle `backgroundSync.getTags|unregister`, event `backgroundSync.sync`).
- Accuracy: `subscribe` needs user activation; sync fires once per tag when the device is online and the app is open (immediately if online, else on the next `online` transition / next launch); `permissions.query({name:'push'})`, `({name:'background-sync'})`.

## MEDIUM (new small native code + capability)

### 6. SpeechRecognition
- [x] Standard API: `SpeechRecognition` / `webkitSpeechRecognition` (`lang`, `continuous`, `interimResults`, `maxAlternatives`, `start`, `stop`, `abort`, events `start`, `audiostart`, `soundstart`, `speechstart`, `result`, `speechend`, `soundend`, `audioend`, `end`, `error`, `nomatch`).
  - Done (android.speech.SpeechRecognizer in the host, RECORD_AUDIO via MiniAppRuntimePermissionActivity, WebSpeech.java). Replaces Android WebView's non-working webkitSpeechRecognition.
- Native backing: Android `SpeechRecognizer` in the host process (RECORD_AUDIO asked via `MiniAppRuntimePermissionActivity` after the trusted prompt).
- Capability: `speechRecognition`; event `speechRecognition.session` (entry), handle `speechRecognition.stop|abort|voice.status`, entry `voice.choosePack`.
- Voice packs (TinyASR, shared with the chat mic and Settings > Voice; one Selected pack in settings `voicePackId`): starting recognition in a language whose pack is not downloaded shows the HOST pack sheet after the capability prompt (Download / Use this / Use system voice / Cancel; "system voice" is remembered per pack, never nagged). Nothing downloads without the user's tap. No `lang` = the Selected pack's language. `NativeKit.voice.status()` is read-only (`selectedPackId`, `selectedLanguage`, `engineAvailable`, `offlineAvailable` — true only when the TinyASR engine slice is in the build and a pack is downloaded — and `packs[]` with `installed`/`selected`/`sizeBytes`); `NativeKit.voice.choosePack({language})` opens the same sheet on purpose and resolves the new status (`cancelled` when dismissed).

  ```js
  const status = await NativeKit.voice.status();
  if (!status.packs.some(p => p.selected)) await NativeKit.voice.choosePack({ language: 'bn-BD' });
  const recognition = new webkitSpeechRecognition();
  recognition.lang = 'bn-BD'; // pack missing? the host sheet asks first; downloaded pack + engine = offline
  recognition.onresult = (e) => console.log(e.results[0][0].transcript);
  recognition.start();
  ```
- Accuracy: Android WebView exposes `webkitSpeechRecognition` but it fails with `not-allowed` at once (documented in `NativeKitCustomPlugin`), so in Android WebView the shim replaces it; elsewhere a real one wins. `start()` twice -> `InvalidStateError`; errors use the spec codes (`not-allowed`, `no-speech`, `audio-capture`, `network`, `aborted`, `language-not-supported`).

### 7. speechSynthesis
- [x] Standard API: `speechSynthesis` (`speak`, `cancel`, `pause`, `resume`, `getVoices`, `speaking`, `pending`, `paused`, `voiceschanged`), `SpeechSynthesisUtterance` (events `start`, `end`, `error`, `boundary`, `pause`, `resume`), `SpeechSynthesisVoice`.
  - Done (TextToSpeech, WebSpeech.java). Note: Android TTS cannot pause, so pause() stops and resume() continues from the last word boundary.
- Native backing: Android `TextToSpeech` (`UtteranceProgressListener.onRangeStart` for boundaries).
- Capability: `speechSynthesis`; `speechSynthesis.getVoices`, event `speechSynthesis.utterance`, handle `speechSynthesis.cancel|pause|resume`.
- Accuracy: real `speechSynthesis` wins when it reports voices; queue semantics (one at a time, `cancel()` empties the queue with `interrupted`/`canceled` errors); pause/resume restart from the last word boundary because Android TTS cannot pause.

### 8. Screen Wake Lock
- [x] Standard API: `navigator.wakeLock.request('screen')`, `WakeLockSentinel` (`released`, `type`, `release()`, `onrelease`).
- Native backing: `FLAG_KEEP_SCREEN_ON` on the slot window via slot control.
- Capability: `wakeLock`; `wakeLock.request`, handle `wakeLock.release`.
- Accuracy: rejects `NotAllowedError` when the document is hidden or policy says no; sentinels auto-release on `visibilitychange` to hidden (spec); flag cleared when the last sentinel goes; `permissions.query({name:'screen-wake-lock'})`.

### 9. Media Session
- [x] Standard API: `navigator.mediaSession` (`metadata`, `playbackState`, `setActionHandler`, `setPositionState`), `MediaMetadata`.
- Native backing: framework `android.media.session.MediaSession` + `Notification.MediaStyle` notification (lock screen / shade), actions routed back as events.
- Capability: `mediaSession`; event `mediaSession.actions` (entry, starts the native session), handle `mediaSession.update`.
- Accuracy: supported actions `play`, `pause`, `stop`, `previoustrack`, `nexttrack`, `seekbackward`, `seekforward`, `seekto`; `setActionHandler` with an unknown action -> `TypeError`; `setPositionState` validation (`TypeError` for negative / position > duration). If WebView has a real `navigator.mediaSession`, it stays and is mirrored to the native session (WebView has no system UI of its own).

### 10. Screen Orientation lock
- [x] Standard API: `screen.orientation.lock(type)`, `screen.orientation.unlock()`.
- Native backing: `setRequestedOrientation` on the slot activity via slot control.
- Capability: `screenOrientation`; `screenOrientation.lock`, handle `screenOrientation.unlock`.
- Accuracy: real `lock()` is tried first and only a `NotSupportedError` from it falls back; types `any`, `natural`, `landscape`, `portrait`, `portrait-primary`, `portrait-secondary`, `landscape-primary`, `landscape-secondary`; a new lock aborts the pending one with `AbortError`; `unlock()` is synchronous.

### 11. Clipboard read
- [x] Standard API: `navigator.clipboard.readText()`, `navigator.clipboard.read()` (`ClipboardItem` with `text/plain`, `text/html`).
- Native backing: `ClipboardManager` in the host process (same UID as the focused slot).
- Capability: `clipboardRead`; `clipboardRead.read`.
- Accuracy: real read tried first, fallback only on `NotAllowedError`; user activation and document focus required; `permissions.query({name:'clipboard-read'})`.

### 12. Contact Picker
- [x] Standard API: `navigator.contacts.select(properties, { multiple })`, `navigator.contacts.getProperties()`, `ContactsManager`.
- Native backing: `ACTION_PICK` on `ContactsContract.Contacts`; only the picked contact is read through the granted URI (no `READ_CONTACTS`).
- Capability: `contactPicker`; `contacts.select`.
- Accuracy: user activation, top-level only; `TypeError` for empty / unknown properties; `InvalidStateError` while a picker is open; resolves `[]` on cancel (spec); properties `name`, `email`, `tel`, `address`; `multiple: true` returns at most one (Android picker limit, documented).

### 13. Badging
- [x] Standard API: `navigator.setAppBadge(contents?)`, `navigator.clearAppBadge()`.
- Native backing: none needed: host JS stores the badge per app id and draws it on the app's icon in the More screen's installed-apps list (Home does not list mini apps; the launcher icon is never badged).
- Capability: `badging`; `badging.set`, handle `badging.clear`.
- Accuracy: `setAppBadge(0)` == clear; negative / non-integer -> `TypeError`; no argument = flag badge (dot).

### 14. BarcodeDetector
- [x] Standard API: `BarcodeDetector` (`new BarcodeDetector({ formats })`, `detect(image)`, static `getSupportedFormats()`), `DetectedBarcode` (`rawValue`, `format`, `boundingBox`, `cornerPoints`).
- Native backing: ML Kit barcode scanning (`com.google.mlkit:barcode-scanning`, bundled model) on a JPEG of the frame.
- Capability: `barcodeDetector`; `barcodeDetector.detect`.
- Accuracy: real one wins; unknown format -> `TypeError`; empty formats -> `TypeError`; image sources: `ImageBitmap`, `HTMLImageElement`, `HTMLVideoElement`, `HTMLCanvasElement`, `OffscreenCanvas`, `ImageData`, `Blob`; tainted canvas -> `SecurityError`; not-ready video -> resolves `[]`.

### 15. Picture-in-Picture
- [x] Standard API: `HTMLVideoElement.requestPictureInPicture()`, `document.exitPictureInPicture()`, `document.pictureInPictureElement`, `document.pictureInPictureEnabled`, `PictureInPictureWindow`, `enterpictureinpicture` / `leavepictureinpicture`.
- Native backing: `enterPictureInPictureMode` on the slot activity (`supportsPictureInPicture` on slots), video shown full-window while in PiP.
- Capability: `pictureInPicture`; `pictureInPicture.enter`, handle `pictureInPicture.exit`.
- Accuracy: user activation; `InvalidStateError` for `readyState === HAVE_NOTHING` / `disablePictureInPicture`; `NotSupportedError` when the device has no PiP; leave event when the user closes / expands PiP.

### 16. Share Target
- [x] Standard API: manifest `share_target` (`action`, `method: GET`, `params: { title, text, url }`, optional `files`).
- Native backing: exported `MiniAppShareTargetActivity` with `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent filters, host chooser listing only apps that declare `share_target` and are not blocked, then opens the app at `action?title=&text=&url=`.
- Capability: `shareTarget`; handle `shareTarget.files` (files of the share the user routed to this app).
- Accuracy: the host chooser is the trusted prompt (the user picks the receiving app every time); GET params named by the manifest; files only via `NativeKit.shareTarget.files()` once, max 10 files / 16 MiB. Incoming `content://` URIs are read only when the provider resolves and belongs to another package (never the host's own FileProvider over `files/` / `cache/`); `file://` is never read.

## HARD

### 17. Web Bluetooth
- [x] Standard API: `navigator.bluetooth.requestDevice({ filters | acceptAllDevices, optionalServices })`, `getAvailability()`, `BluetoothDevice` (`gatt`, `gattserverdisconnected`), `BluetoothRemoteGATTServer`, `...Service`, `...Characteristic` (`readValue`, `writeValue`, `writeValueWithResponse`, `writeValueWithoutResponse`, `startNotifications`, `stopNotifications`, `characteristicvaluechanged`).
- Native backing: `BluetoothLeScanner` + `BluetoothGatt` in the host process; host device chooser (`MiniAppChooserActivity`) streams scan results. The Bluetooth (Nearby Chat) app uses Nearby Connections, not GATT, so only its permission handling and manifest entries are reused.
- Capability: `bluetooth`; entries `bluetooth.requestDevice|getAvailability`, handle `bluetooth.connect|disconnect|getPrimaryServices|getCharacteristics|readValue|writeValue|startNotifications|stopNotifications|forget`, handle event `bluetooth.events`.
- Accuracy: user activation; `TypeError` for empty filters; `NotFoundError` when the user cancels; `SecurityError` for services outside filters + `optionalServices` and for GATT blocklist UUIDs; `NetworkError` when not connected.

### 18. Web NFC
- [x] Standard API: `NDEFReader` (`scan({ signal })`, `write(message, { overwrite, signal })`, `makeReadOnly({ signal })`, `reading` / `readingerror`), `NDEFMessage`, `NDEFRecord` (`empty`, `text`, `url`, `absolute-url`, `mime`, `unknown`).
- Native backing: `NfcAdapter.enableReaderMode` on the slot activity (reader mode needs the foreground activity), `Ndef` / `NdefFormatable`.
- Capability: `nfc`; entries event `nfc.scan`, `nfc.write`, `nfc.makeReadOnly`.
- Accuracy: top-level browsing context + user activation for first use; `AbortSignal` support (`AbortError`); `NotSupportedError` without NFC hardware; `NotReadableError` when disabled; `permissions.query({name:'nfc'})`. Abort sends slot control `nfc.cancel`, which is in the broker's `SLOT_CONTROL_ACTIONS` (a test checks every `slotControl()` action of the bridge against that list).

### 19. Serial over USB OTG (`NativeKit.serial`, not `navigator.serial`)
- [x] API: `NativeKit.serial.requestPort({ filters })`, `getPorts()`, `SerialPort`-shaped object (`open({ baudRate, dataBits, stopBits, parity, bufferSize })`, `readable`, `writable`, `setSignals`, `getInfo`, `close`, `forget`).
- Native backing: `UsbManager` + USB host API (CDC-ACM: `SET_LINE_CODING`, `SET_CONTROL_LINE_STATE`, bulk IN/OUT), host chooser + Android USB permission dialog.
- Capability: `serial`; entry `serial.requestPort`, handle `serial.getPorts|open|write|close|setSignals|getInfo|forget`, handle event `serial.data`.
- Accuracy: user activation; `NotFoundError` on cancel; `InvalidStateError` for double open / closed port; `NetworkError` on device loss; only CDC-ACM class devices: FTDI, CH340/CH341, CP210x and PL2303 adapters (most Arduino clones) are NOT supported yet, because their vendor protocols are not implemented; such a device is listed but `open()` fails with `NetworkError`.

## WEB RUNTIME (isolated renderer; details in `docs/MINI-APP-WEB-RUNTIME.md`)

### 20. Service worker (fetch + Cache Storage)
- [x] `bridge/nativekit.ts` no longer unregisters every service worker on native; only the host's own generated `nativekit-sw.js` on the host origin is retired (`isStaleHostPwaWorker`). A mini app registers a real worker on `https://<app>.nativekit.app`.
- [x] Android: `ServiceWorkerController` (profile controller when the app has its own profile) + `ServiceWorkerClient` route `sw.js`, `importScripts()` and every worker fetch through `routeRequest()` (bundle / host proxy / network mode). Without a routed client, `register()` rejects with `NotSupportedError`.
- Gets: `fetch` event, Cache Storage, offline app. Not in WebView: `PushManager`, Background Sync, Periodic Sync, Background Fetch; `NativeKit.webPush` / `NativeKit.backgroundSync` unchanged.
- iOS: not supported (documented).

### 21. COOP + COEP (set by the host)
- [x] Superseded by item 26: COOP/COEP are now opt-in per app. Every bundle response keeps `Cross-Origin-Resource-Policy: same-origin` next to the CSP.

### 22. Host proxy for external resources
- [x] Narrowed by item 28: the proxy is used only for isolated apps on COEP `require-corp`; otherwise the WebView loads like a browser. In `hosts` mode nothing loads from a host outside `allowedHosts`, passive resources included (no data out in an image / font / media URL).
- [x] `ExternalResourceProxy`: external GET subresources fetched from the device without cookies, answered with `Access-Control-Allow-Origin` (app origin), `Cross-Origin-Resource-Policy: cross-origin`, `nosniff`; https-only redirects, blocked hosts refused on every hop.
- [x] CSP: images / fonts / media from any `https:` origin in `full` mode and only from `allowedHosts` in `hosts` mode; scripts only from the app's allowed hosts in both. The proxy refuses a JavaScript response from any other host, and in `hosts` mode any hop to a host outside `allowedHosts` before the request is sent.
- [x] POST/PUT bodies: `NativeKit.http.fetch(input, init)` (fetch-shaped, real `Response`) over the `http` capability. WebSocket is not intercepted (documented).

### 23. WebAssembly
- [x] `'wasm-unsafe-eval'` (never `'unsafe-eval'`) in the mini-app CSP: Android, iOS and the iframe fallback, with or without isolation. WASM threads need isolation (opt-in, and a WebView that isolates). Artifact mode unchanged.

### 24. Workers and communication
- [x] Dedicated Worker (classic, module, blob), MessageChannel / MessagePort worker-to-worker, BroadcastChannel, transferables, OffscreenCanvas run under the CSP (`worker-src 'self' blob:`). `NativeKit.webRuntime.capabilities()` reports real support.
- [x] SharedWorker: reported only (`WEB_API_SHIM_SKIPPED`), never faked. Cross-app communication stays NativeKit messaging.

### 25. Probe + tests
- [x] Probe runtime rows: Worker, module Worker, blob Worker, SharedWorker, MessageChannel, BroadcastChannel, transferables, OffscreenCanvas, crossOriginIsolated, SharedArrayBuffer, Atomics.wait in a worker, WASM compile, WASM thread, SW register (`probe-worker.js`, `probe-module-worker.js`, `sw.js`).
- [x] Tests: `tests/web-runtime.test.ts`.

### 26. Opt-in cross-origin isolation
- [x] Default: no COOP, no COEP (like a normal site). Manifest `"crossOriginIsolated": true` (boolean only) or the user's per-app override `appBrowser.setCrossOriginIsolation(appId, 'manifest' | 'on' | 'off')` turns it on; the broker passes `crossOriginIsolated` to the native host.
- [x] Opted in: COOP `same-origin` + COEP `credentialless` on WebView/Chromium 110+ (`WebViewCompat.getCurrentWebViewPackage`), else `require-corp` (the proxy adds CORP). Documents and worker scripts alike.
- [x] `NativeKit.webRuntime.capabilities().crossOriginIsolation` = `{ mode: 'opt-in', requested, active, coop, coep }`; the probe row "Cross-origin isolation (opt-in)" shows it.
- Documented: Android WebView does not isolate today (single renderer per app; Chromium issue 40914606, Won't Fix), so `active` stays false and SharedArrayBuffer stays unavailable even when requested. Nothing is faked.

### 27. Popup login
- [x] Android: `window.open()` with a user gesture opens a popup WebView (same per-app profile, `window.opener` kept, `window.close()` works, Close bar + Back), no NativeKit bridge inside it; top-level navigation limited to the app origin and the hosts its network mode allows; none in `sandboxed` mode.
- Documented: COOP `same-origin-allow-popups` + COEP is NOT cross-origin isolated (HTML spec, MDN, web.dev), so it is never sent; popups keep `window.opener` because isolation is off by default. With isolation on, use the redirect flow or a same-origin callback page + BroadcastChannel.
- [x] iOS: `createWebViewWith` builds the popup from WebKit's configuration (keeps `window.opener` and the app's data store) after replacing its `userContentController` with a fresh one (WebRTC lockdown + blocked sites only; no `NativeKitIsolatedTransport` handler, no bootstrap / token). Host also ignores messages whose `message.webView` is not the app's. `MiniAppPopupViewController`: Close button, `webViewDidClose`, closes on crash / app close, no nested popups; same origin / network-mode rule as Android, none in `sandboxed` mode. Probe row `Popup login (window.open)`.
- [x] Android popup keeps the app's lockdown: WebRTC removed outside `full` mode (same script as the app view and iOS), blocked-site WebSocket guard, and in `hosts` mode every popup frame / subresource only from `allowedHosts`.
- Documented: `ASWebAuthenticationSession` as an alternative for providers that refuse embedded web views (not wired to a mini-app API).

### 28. Host proxy security + browser-like loading
- [x] SSRF guard on the first request and every redirect hop: local names refused, every resolved address must be public (private, loopback, link-local, CGNAT, multicast, unspecified, reserved, documentation, ULA, IPv4-mapped / NAT64 / 6to4 judged by the embedded IPv4).
- [x] DNS rebinding: `Proxy.NO_PROXY` + a TLS socket factory that checks the address actually connected to before TLS.
- [x] Proxy only where needed (see item 22); everything else is the WebView's own loading.

### 29. Stale service worker after an app update
- [x] Bootstrap compares the bundle integrity with the one the origin last ran; on change it unregisters all service worker registrations, deletes all Cache Storage, and reloads once (session guard). App data (localStorage, IndexedDB, cookies) kept.

### 30. CI: Android compile check
- [x] `.github/workflows/ios.yml`: push trigger now `branches: [main, web-api]`, so the unsigned iOS Simulator compile (`xcodebuild ... build`) runs on web-api; IPA export unchanged (tags / dispatch).
- [x] `.github/workflows/android-compile.yml`: on push to `web-api`, `npm ci`, `prepare:native`, `ci:android`, `./gradlew assembleDebug`. `verify.yml` unchanged.

### 31. Native review
- [x] `IsolatedBrowserActivity`: `WebViewCompat.setProfile` moved before the first other WebView call (androidx.webkit requires it); the old `onCreateWindow` / `onBackPressed` merged into the popup ones. Compiles with `assembleDebug`.
- [x] `ExternalResourceProxy`: reviewed; SSRF guard added.
- [x] `IsolatedBrowserViewController.swift`: the only change was `'wasm-unsafe-eval'` inside the CSP strings; correct. iOS compile: `ios.yml` now also runs on push to `web-api` (Simulator compile gate; signed IPA still only tags / dispatch).

## SKIP (documented in `WEB_API_SHIM_SKIPPED`)

- [x] Web Payments (`PaymentRequest`), real service-worker Push (`PushManager`), `SharedWorker` (reported, not faked), WebHID (`navigator.hid`), WebGPU (`navigator.gpu`), WebUSB (`navigator.usb`), `navigator.serial`.
