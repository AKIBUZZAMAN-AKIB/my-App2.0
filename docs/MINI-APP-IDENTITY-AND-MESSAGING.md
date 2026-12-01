# Mini-app identity and inter-app messaging

Audit gaps #2 (per-mini-app identity, Architecture Paper section 8) and #3 (inter-mini-app
messaging, section 9). Both go through the existing broker and the native policy gate; no
mini app gains a direct channel to the host session or to another app.

## Identity (`identity` capability)

The user signs in once in the host (OAuth 2.0 authorization code + PKCE S256, system browser,
state + nonce, RFC 9207 `iss` check). The refresh token lives in host secure storage under
`nativekit.hostIdentity.v1.refreshToken`; mini-app secure storage is app-prefixed, so no app
can name that key. Mini apps get tokens per *service*:

```jsonc
// app.config.json
"appBrowser": { "identity": {
  "enabled": true,
  "issuer": "https://id.example.edu",
  "authorizationEndpoint": "https://id.example.edu/authorize",
  "tokenEndpoint": "https://id.example.edu/token",
  "revocationEndpoint": "https://id.example.edu/revoke",
  "clientId": "super-app",
  "redirectUri": "https://app.example.edu/oauth/callback",
  "exchange": "token-exchange",            // RFC 8693; or "refresh-resource" (RFC 8707)
  "services": {
    "fees": { "audience": "https://fees.example.edu", "apiHosts": ["api.fees.example.edu"], "scopes": ["fees.read", "fees.pay"] },
    "results": { "audience": "https://results.example.edu", "apiHosts": ["api.results.example.edu"], "scopes": ["results.read"], "apps": ["edu.results"], "tokenDelivery": "app" }
  }
} }
```

```jsonc
// mini-app manifest
"requestedCapabilities": ["identity"],
"identity": { "services": [{ "service": "fees", "scopes": ["fees.read"] }] }
```

Mini-app API:

- `identity.status()` -> `{ enabled, signedIn, services }` (no user data).
- `identity.request(service, { url, method, headers, data, scopes? })` -> HTTP response. The
  broker adds `Authorization: Bearer <token>` itself; only `https` URLs on the service's exact
  `apiHosts`, redirects disabled, the app cannot set `Authorization`/`Cookie`. Default path.
- `identity.getToken(service, { scopes? })` -> `{ accessToken, expiresAt, scope, audience }`,
  only when the host sets `tokenDelivery: "app"` for that service.

Granted scopes = requested ∩ manifest-declared ∩ host-allowed. The user decides each service
under the policy key `identity:<service>`. Tokens are cached in memory per (app, service,
scopes); disabling the app, revoking identity, or host sign-out drops them.

**Your back end must** validate signature, `iss`, `aud` (= the service audience), `exp`, and
the mini-app claim the IdP derives from the `mini_app_id` request parameter, and scope its
rows by (user, mini app). Configure the IdP to (a) only accept token-exchange from the host
client, (b) put `mini_app_id` in a claim, (c) rotate refresh tokens.

## Messaging (`messaging` capability)

```jsonc
// sender manifest (edu.fees)
"requestedCapabilities": ["messaging"],
"messaging": { "sends": [{ "to": "edu.results", "topic": "fees.dues" }] }
// receiver manifest (edu.results)
"requestedCapabilities": ["messaging"],
"messaging": { "accepts": [{ "from": "edu.fees", "topic": "fees.dues" }] }
```

Mini-app API:

- `apps.send(to, topic, payload, { open?, queue? })` -> `{ id, delivered: true }`, or `{ id, queued: true }` with `queue: true` when the target is not running
- `apps.request(to, topic, payload, { timeoutMs?, open? })` -> `{ id, from, topic, payload }` (`open` defaults to `true`)
- `kit.apps.onMessage(envelope => ...)`; envelope `{ v, id, from, to, topic, payload, expectsReply, sentAt }`
- `apps.reply(id, payload, { error? })` answers a request delivered to this session.

Rules: sender id stamped by the broker; exact (to, topic) and (from, topic) pairs on both sides,
no wildcards; user decision per route under `msg:<from>><to>:<topic>`; undeclared keys are
blocked natively before any prompt; not-installed / disabled / not-running / not-accepting all
return the same `MESSAGE_UNAVAILABLE`; JSON-only payloads (64 KB default), 60/min per route,
120/min inbound per target, 16 open requests per sender; replies only from the delivered-to
session, once; requests die with either session. Delivery and replies are audited on the
target without payloads. The receiver must treat payloads as untrusted input.

## Process slots, launch-on-message and the mailbox

### Android process slots (6, dynamic)

Mini apps run in six manifest-declared WebView processes `:nativekit_app0..5`
(`IsolatedBrowserActivity$Slot0..5`). The old `SHA-256(appId) % 4` mapping made
two apps share a slot (and kill each other) even when other slots were free, which
also broke messaging between them. `MiniAppSlotAllocator` now assigns slots in the host:

1. an app that already owns a slot keeps it (warm process, nothing killed);
2. else the cheapest slot: free, then a recorded owner whose process died, then an
   unowned leftover process, then a closed app's idle warm process, then the
   least-recently-used background session;
3. never a slot that is on screen (system process table, `IMPORTANCE_VISIBLE`) or
   protected by the host (`protectedSessionIds`: sessions with a pending
   `apps.request`, and the opener of a launch-on-message). If every slot is
   protected the open fails with an error; nothing is killed.

Before a slot changes app, its process is killed and reaped (fail closed after
3 s), and unowned leftovers are reaped before any launch. An evicted background
session ends with the `evicted` status. Last use is updated on each open and each
watchdog sample that sees the slot on screen. iOS keeps one mini app at a time
(`runtimeInfo().maxConcurrentSessions` is 1 there, 6 on Android).

### WebView data per app, not per slot

`WebView.setDataDirectorySuffix` is now `nativekit-appdata-<first 128 bits of
SHA-256(appId)>`, set in `onCreate` before any WebView exists. Chromium keeps all
state for the process under `app_webview_<suffix>` (cookies, Local Storage,
IndexedDB, service workers, code cache) and `cache/webview_<suffix>` (HTTP cache),
so an app finds its own data in any slot, keeps it across evictions, and never
opens another app's directory. A slot process binds to one app id for its whole
life and refuses a launch for another (`processBelongsTo`). Two processes never
open one app's directory at once: an app id owns at most one slot, and leftovers
are reaped first. Clearing an app's data kills and reaps its process, deletes both
directories without following symbolic links, and fails unless they are gone. The
per-slot directories of the old scheme (`nativekit-app-slot-N`) are deleted on
first use; this resets mini-app web storage once after the update.

### Launch-on-message (`open`)

When the target is not running and `open` is true (default for `apps.request`),
the host shows its own trusted consent prompt over the sender ("Open <App>?",
method `apps.open`). The prompt is shown only if the target is installed, enabled,
not blocked for messaging and lists the sender in `accepts`. On allow the host
launches the target (Android: into a slot, protecting the sender's slot; iOS:
replacing the sender, so only for `apps.send`) and waits up to 15 s for it to
listen, then delivers after the normal accept-list check. Declined, not
installed, not accepting and failed launches all answer `MESSAGE_UNAVAILABLE`, no
sooner than 1.5 s after the call so timing does not show installs. Limits: three
prompts per sender per minute (`RATE_LIMITED`), one prompt per target at a time,
and no new prompt for the same route for 60 s after a decline. The answer is not
stored.

### Mailbox (`apps.send` with `queue: true`)

If the target has no listener, the message is kept in host memory and the call
returns `{ id, queued: true }` whether or not the target exists. Route declaration,
payload size, the user's route decision and the per-route rate limit are checked
when queuing, as for live sends. Limits: 20 per route, 50 and 256 KiB per target,
500 in total, 24 h TTL; when full only the sender's own oldest messages are
dropped, else `RATE_LIMITED`. When the target subscribes with `apps.onMessage`,
queued messages are delivered oldest first, after checking each one again: target
still accepts the route, sender still installed, enabled, declaring it and not
blocked. Messages that fail are dropped silently (audited). Uninstalling either
app drops its queued mail. The mailbox does not survive a host restart.

## Shared data (`dataSharing` capability)

Mini apps never get each other's preferences, secure storage, databases, files,
cookies or WebView profile. To share saved data, an owner app publishes a named
JSON entry into a host-only store and a reader app reads a copy of it through the
broker. Both sides declare it, exactly, with no wildcards:

```json
// owner (edu.fees)
"requestedCapabilities": ["dataSharing"],
"sharing": { "offers": [{ "key": "fees.summary", "to": ["edu.results"] }] }

// reader (edu.results)
"requestedCapabilities": ["dataSharing"],
"sharing": { "reads": [{ "from": "edu.fees", "key": "fees.summary" }] }
```

Owner methods (decided under `dataSharing`): `data.publish(key, value)` (replaces
the entry), `data.unpublish(key)`, `data.listPublished()`. Reader method:
`data.read(owner, key)` returns `{ from, key, value, updatedAt }`.

- Each read route is decided by the user under
  `share:<reader>><owner>:<key>` (prompt: Read "<key>" shared by <owner>). The
  reader is always the calling session's app id. Keys not in the reader's
  `sharing.reads` are blocked natively without a prompt.
- The broker checks again at read time that the owner is installed, enabled, not
  blocked for `dataSharing`, still offers the key to this reader, and has published
  it. Every one of those failures is the same `DATA_UNAVAILABLE`, so a reader
  cannot probe installs. Undeclared reads fail with `DATA_NOT_DECLARED`.
- Reads return a fresh JSON copy. Only the owner can write, and only keys in its
  own `sharing.offers`.
- Limits: 32 offers / reads, 16 readers per offer, 64 KiB per entry, 256 KiB and 32
  entries per owner (`DATA_TOO_LARGE`, `DATA_QUOTA`). `data.read` and
  `data.listPublished` are in the light rate-limit tier; `data.publish` and
  `data.unpublish` in the medium tier.
- Storage: native preferences under `nativekit.appBrowser.shared.v1.<base64url(owner)>.<key>`,
  outside every app's `nativekit.appBrowser.v2.<id>.` namespace, so no mini app
  can name it through `preferences.*`. It survives restarts.
- Lifetime: uninstall and clear-data delete the owner's entries; blocking
  `dataSharing` for the owner deletes them; disabling keeps them but makes them
  unreadable; an update that withdraws an offer makes the entry unreadable and it
  is pruned on the next read.
- Audit: every publish, unpublish and read is recorded on the owner's and the
  reader's activity logs (`data.read:<peer>:<key>`).
- Not for secrets: tokens stay with the identity broker; do not publish
  credentials. The capability is never in `defaultCapabilities`, so the host
  cannot pre-allow it.

### Sharing with apps published later

`sharing.offers[].to` needs the reader's id up front. For apps that do not exist yet,
use key-based shared storage: the owner declares `sharing.stores`, generates short
access keys (read / write / readwrite) with `data.createKey`, and a reader that
declares `sharing.keyAccess` redeems one with `data.redeemKey`. See
MINI-APP-SHARED-STORAGE.md.

## Native parity

`MiniAppPolicyKeys.java/.swift` mirror `bridge/mini-app-native-policy.ts`. Run
`ORG_JSON_JAR=/path/to/json.jar npx vitest run tests/mini-app-keyed-policy.test.ts` with a JDK
to run the Android classes against the shared vectors. The Swift side has no runner here.
