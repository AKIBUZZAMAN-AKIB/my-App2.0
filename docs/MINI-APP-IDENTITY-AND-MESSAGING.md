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

- `apps.send(to, topic, payload)` -> `{ id, delivered: true }`
- `apps.request(to, topic, payload, { timeoutMs? })` -> `{ id, from, topic, payload }`
- `kit.apps.onMessage(envelope => ...)`; envelope `{ v, id, from, to, topic, payload, expectsReply, sentAt }`
- `apps.reply(id, payload, { error? })` answers a request delivered to this session.

Rules: sender id stamped by the broker; exact (to, topic) and (from, topic) pairs on both sides,
no wildcards; user decision per route under `msg:<from>><to>:<topic>`; undeclared keys are
blocked natively before any prompt; not-installed / disabled / not-running / not-accepting all
return the same `MESSAGE_UNAVAILABLE`; JSON-only payloads (64 KB default), 60/min per route,
120/min inbound per target, 16 open requests per sender; replies only from the delivered-to
session, once; requests die with either session. Delivery and replies are audited on the
target without payloads. The receiver must treat payloads as untrusted input.

## Native parity

`MiniAppPolicyKeys.java/.swift` mirror `bridge/mini-app-native-policy.ts`. Run
`ORG_JSON_JAR=/path/to/json.jar npx vitest run tests/mini-app-keyed-policy.test.ts` with a JDK
to run the Android classes against the shared vectors. The Swift side has no runner here.
