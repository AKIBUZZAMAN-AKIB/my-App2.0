# Key-based shared storage (`dataSharing`, part 2)

`sharing.offers[].to` (see MINI-APP-IDENTITY-AND-MESSAGING.md) needs the reader's id
in the owner's manifest, so an app published later cannot be given access without
re-publishing the owner. Key-based shared storage fixes that: the owner declares
named storage areas ("stores") and, at run time, generates short access keys, one per
store and partner, each with one permission: `read`, `write` or `readwrite`.

The existing `data.publish` / `data.read` API is unchanged and still works.

## Design and why

A plain bearer key held in mini-app JS would leak (logs, analytics SDKs, a screenshot)
and then any app holding it would get the data, which undercuts the session-identity
model the rest of the broker relies on. So the key is a **pairing code**, not a
password:

1. The owner calls `data.createKey(store, { access })` and hands the key to the other
   app's user or developer (shown in its UI, sent out of band).
2. The reader calls `data.redeemKey(key)` once. The host verifies the key, then the
   user confirms in native trusted UI: "Let this app read and write the "notes"
   storage shared by Fees (edu.fees)? It used an access key from that app."
3. The result is a **grant** bound to the reader's session-derived app id. From then on
   the reader uses `data.sharedGet(owner, store, item)` etc. and never sends the key
   again. A key that leaks after redemption is useless (single use by default, expiry).

Prior art this follows:

- Android `grantUriPermission` / `FLAG_GRANT_READ_URI_PERMISSION` and
  `FLAG_GRANT_WRITE_URI_PERMISSION`: access is granted to a specific package, per URI,
  with separate read and write flags, and can be revoked. Here: per reader app id, per
  store, read / write flags, revocable.
- OAuth device authorization (RFC 8628) user codes: short, human-typeable codes are
  acceptable only because they are short-lived, single-use and the server rate-limits
  guesses; the code is exchanged for a credential bound to the client. Here: 60-bit
  Crockford base32 codes, expiry, max uses, persisted lockout, and the code is exchanged
  for a grant bound to the reader.
- Sender-constrained tokens (holder-of-key, DPoP / mTLS-bound tokens) and macaroon
  style attenuation: the long-lived authority is bound to the holder's identity, and
  each grant can only be narrower than what issued it. Here: the grant is bound to the
  session app id (the broker never trusts an id the app sends), and a key can never
  exceed the access the owner's manifest declares for the store.

## Manifest (exact, no wildcards)

```json
// owner (edu.fees)
"requestedCapabilities": ["dataSharing"],
"sharing": { "stores": [{ "name": "notes", "access": "readwrite" }, { "name": "scores", "access": "read" }] }

// reader (any app, even one published later)
"requestedCapabilities": ["dataSharing"],
"sharing": { "keyAccess": "readwrite" }
```

- `stores[].access` is the most any key for that store may grant. Up to 16 stores.
- `keyAccess` says the reader may redeem keys from apps it does not know yet, up to
  that access. Without it `data.redeemKey` fails with `DATA_NOT_DECLARED`.
- Neither generates manifest-declared native keys: native `sread:` / `swrite:` keys exist
  only as grants the user confirmed (see below).

## API

Owner, its own stores:

- `data.storeSet(store, item, value)` -> `{ store, item, bytes, updatedAt }`
- `data.storeGet(store, item)` -> `{ store, item, value, bytes, updatedAt, by } | null`
- `data.storeList(store)` -> `[{ item, bytes, updatedAt, by }]`
- `data.storeDelete(store, item)` -> `boolean`

Owner, keys and grants:

- `data.createKey(store, { access?: 'read'|'write'|'readwrite' = 'read', expiresInSeconds?: 60..2592000 = 86400, maxUses?: 1..100 = 1, grantTtlSeconds?: 60..31536000, label?: string })`
  -> `{ key: 'K7Q2-9MXA-4RTD', keyId, store, access, expiresAt, maxUses, ... }`.
  The plain key is returned only here, once.
- `data.listKeys(store?)` -> metadata only: `keyId, store, access, status ('active'|'expired'|'used'|'revoked'), uses, maxUses, expiresAt, label`.
- `data.revokeKey(keyId, { revokeGrants?: boolean })` -> `{ revoked, grantsRevoked }`.
- `data.listGrants(store?)` -> `[{ store, reader, access, keyId, grantedAt, expiresAt? }]`.
- `data.revokeGrant(store, readerId)` -> `boolean`.

Reader:

- `data.redeemKey(key)` -> `{ owner, ownerName, store, access, grantedAt, expiresAt? }`.
  Accepts lower case, spaces, missing dashes, and I/L/O typed for 1/1/0.
- `data.myGrants()` -> its own grants only.
- `data.sharedGet(owner, store, item)`, `data.sharedList(owner, store)` (need read).
- `data.sharedSet(owner, store, item, value)`, `data.sharedDelete(owner, store, item)` (need write).
- `data.releaseGrant(owner, store)` -> gives the grant up.

Redeeming a second key for the same store merges access (read + write = readwrite)
after a new consent.

## Security decisions

Keys

- 12 characters of Crockford base32 = 60 bits from `crypto.getRandomValues` (byte & 31
  is exactly uniform). Short to type, and with the limits below guessing is hopeless:
  at most 32 active keys per owner, 5 failures per app per 15 minutes.
- Only `HMAC-SHA-256(pepper, key)` is stored. The 32-byte pepper is generated once and
  kept in native secure storage (Keystore / Keychain backed) under a host-only name, so
  the preferences file alone neither reveals keys nor allows offline guessing. The
  digest is compared in constant time; malformed input is hashed too.
- Uniform `KEY_INVALID` for malformed, unknown, expired, used-up and revoked keys, for
  an owner that is gone, disabled or blocked, for a store no longer declared, and for an
  access the reader did not declare, so a key cannot be used to probe installs.
- Lockout (persisted, survives restarts): 5 failed redemptions in 15 minutes lock that
  app (`RATE_LIMITED`, even with a correct key, so guessing gets no signal). Past 30
  failures in 15 minutes across all apps, every app with a recent failure is locked; an
  app redeeming its first key correctly still works, so a flood cannot lock honest apps
  out. `data.createKey` and `data.redeemKey` are also in the strict `userVisible`
  rate-limit tier, and one redemption per app runs at a time.
- A single-use key is reserved before the consent prompt, so two apps racing for it
  cannot both get it; a declined prompt gives the use back.

Grants and enforcement

- The reader is always the calling session's app id. A grant is stored per
  (owner, store, reader) and checked on every call together with: the reader's
  `keyAccess`, the grant's access and expiry, and the owner being installed, enabled,
  not blocked for `dataSharing` and still declaring the store with that access. Any
  miss is the same `DATA_UNAVAILABLE`.
- Native gate (Android and iOS): `data.sharedGet/List` map to
  `sread:<reader>><owner>:<store>`, `data.sharedSet/Delete` to
  `swrite:<reader>><owner>:<store>`. Native allows them only when the reader's own policy
  record holds that exact key in `shareGrants`, and never while `dataSharing` is blocked.
  `shareGrants` change only through `policyAddShareGrant` (native builds the keys from
  validated ids and shows its own confirmation) and `policyRemoveShareGrant`; a method
  decision or a declared key cannot stand in for one. Grants survive package updates,
  but all go when the package stops requesting `dataSharing`.
- Writes by a non-owner stay inside the owner's shared store namespace
  (`nativekit.appBrowser.sharedStore.v1.*`, outside every app's
  `nativekit.appBrowser.v2.<id>.` namespace), never the owner's private preferences,
  secure storage, files, databases or WebView profile. Item names are
  `[A-Za-z0-9][A-Za-z0-9._-]{0,127}`, so no path tricks. Every item records who wrote it
  (`by`).
- Quotas: 64 KiB per value, 256 items and 512 KiB per store, 1 MiB per owner across
  stores, 128 KiB per other writer per store, 64 readers per store, 128 grants per
  reader natively.
- Values are plain JSON and every read returns a fresh copy.

Lifetime

- Owner uninstall or clear data, or blocking `dataSharing` for the owner: all its
  stores, keys and the grants others hold are deleted (native grants too).
- Reader uninstall, clear data or `dataSharing` block: its grants are deleted.
- Owner disabled: data kept but unreadable. An update that withdraws a store deletes
  that store, its keys and grants on the next access.
- Dead keys (revoked, expired, used up) stay listed for 7 days, then are dropped.

Consent and audit

- Consent at redemption, in native trusted UI when the native gate is active (the iframe
  fallback uses the host permission sheet). Owner revoke and reader release never prompt.
- Audit: key creation, revocation, redemption (ok / invalid / locked / declined) and
  every read and write are logged as `data.store.<action>:<peer>:<store>/<item>#<keyId>`;
  successful reader access goes on both the owner's and the reader's log.
- `dataSharing` is never in `defaultCapabilities`. Keys are pairing codes, not secrets to
  store data with: do not put tokens or credentials in shared stores.

## Example

```js
// edu.fees
const { key } = await data.createKey('notes', { access: 'readwrite', label: 'timetable app' });
showToUser(key); // K7Q2-9MXA-4RTD

// edu.timetable, published months later
await data.redeemKey(userTypedKey);            // user confirms once
await data.sharedSet('edu.fees', 'notes', 'mon', { text: 'Quiz' });
const entry = await data.sharedGet('edu.fees', 'notes', 'mon');
```
