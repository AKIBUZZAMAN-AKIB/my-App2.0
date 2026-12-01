# Mini app native policy enforcement

The allow / ask / block decision for every mini-app broker call is made natively, in the
host process, from a store host JavaScript cannot grant from.

## Flow

1. Mini app (isolated slot process) sends an RPC envelope to the broker.
2. `NativeKitIsolatedBrowserPlugin` (Android `gateRequest`, iOS `gateRequest`) classifies it
   with the generated `MiniAppMethodCapabilities` table, never with anything host JS says.
3. It reads `MiniAppPolicyStore` (Android: AES-256-GCM with a non-exportable Android Keystore
   key in private SharedPreferences; iOS: Keychain, `AfterFirstUnlockThisDeviceOnly`).
   - `block` (and no record, an unreadable record, a disabled app, an unknown method): the
     native side answers the mini app with `POLICY_DENIED`; host JS never sees the call.
   - `ask`: the native trusted prompt (Android `MiniAppTrustedUiActivity`, iOS `UIAlertController`)
     asks the user. Allow always / Always block are written straight into the native store.
   - `allow`: the call is forwarded to host JS with `authorization`, `policyMethod` and
     `policyCapability` stamped on the event.
4. `bridge/app-browser.ts` runs only events that carry a native authorization for exactly
   that method (`nativePolicy.grantFromEvent` / `acceptGrant`); it makes no decision itself.
5. Iframe fallback sessions (no isolated renderer) ask the same native gate per call with
   `authorizeCall`.

## What host JS can do with the store

- `policyGet` / `policyRegister`: read, or create the record. Register never produces an
  allow: requested capabilities start at ask, unrequested at block. A changed package drops
  every allow back to ask, and host JS turns the changed app off until the user re-enables it.
- `policySetDecision` / `policySetEnabled`: lowering applies at once. Raising (block to ask,
  ask to allow, enabling an app) waits for the user to confirm in native trusted UI.
- Taps in the native control panel (`setCapability` / `setMethod`) are applied by native first.

## Migration

The IndexedDB `policies` row keeps only non-decision settings (allowed hosts, network mode,
media, colour scheme). On first sight of an app, its old decisions migrate fail-closed: only
blocks and a disabled state carry over; every old allow becomes ask.

Web/dev builds (no native plugin) keep the old JavaScript policy path.

## Keeping the method table in sync

`bridge/mini-app-native-policy.ts` is the source. After adding or renaming a broker method:

```
node --experimental-strip-types scripts/gen-mini-app-policy-tables.mts
```

`tests/mini-app-native-policy.test.ts` fails CI when the native tables drift or when a broker
method has no native entry.

## Not covered

The host WebView itself still holds the full NativeKit facade (tier 1). Code running in the
host WebView can call native plugins directly as the host app; this change stops it from
granting permissions to mini apps or answering mini-app calls on the user's behalf.
