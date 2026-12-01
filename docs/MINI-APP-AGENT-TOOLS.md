# Mini app tools and skills for the AI agent (v1)

Status: implemented in the host (`bridge/mini-app-agent-tools.ts`, wired in
`bridge/app-browser.ts`), with the ProFit example package (`examples/profit-mini-app`).
Tests: `tests/mini-app-agent-tools.test.ts`, `tests/mini-app-messaging-persistence.test.ts`,
`tests/mini-app-sharded-store.test.ts`, `tests/profit-storage.test.ts`, and the Chromium suite
`tools/agent-html-tests/profit-mini-app.js`.

## Goal

The assistant can read a mini app's data once the user allowed it, and can change it only with
the user's permission. Any mini app opts in the same way, by shipping two files.

## Why tools + a skill file

1. Shared data / peer read-write: the assistant would need each app's private format and there
   is no app-level meaning ("log a habit"), only raw keys.
2. Messages / mailbox alone: good for "I changed X" notifications, but no result comes back
   unless the app runs.
3. Tools + skill file per app (chosen). The app declares what can be done; the assistant reads
   the skill file; the host executes under policy. 1 and 2 are transport details of 3.

## Package files

```
nativekit.agent.json   tools, storage declarations, schema version, appId (must match the package)
SKILL.md               markdown the assistant reads before using the tools (path from "skill")
```

Both are ordinary package files, so the package integrity hash covers them: a changed tool list
is a changed package and is disabled until the user enables it again. Read grants are bound to
the digest of the manifest + skill text, so a changed tool list also asks again.

The host validates the manifest strictly (`parseAgentManifest`): unknown execution kinds,
write operations on read tools, template placeholders the input does not declare, storage paths
that are not plain relative directories, timeouts above 30 s and duplicate names are refused, and
the app's agent tools are then ignored (the app itself still runs).

## Tools

| Field | Values | Meaning |
|---|---|---|
| `access` | `read` / `write` | Read: asked once; "Always allow" is stored. Write: asked every call; "Allow for this chat" lasts for that agent session only. |
| `execution` | `storage` | The host reads/writes the app's sandbox directly, without opening the app. |
| | `hidden-launch` | The host uses the running session or opens the app hidden, sends an `apps.request` on `topic` from `nativekit:host`, waits for `apps.reply` (default 10 s, max 30 s; launch max 15 s), then closes the hidden session. |
| `storage` | key of `storage{}` | Which sharded store a storage tool uses. |
| `operation` | `read`, `set-entry`, `remove-entry`, `append`, `update-item` | Declarative, no app code. Templates use `{input}`, `{$now}`, `{$today}`; `require` checks that a referenced id exists. |
| `notify.topic` | topic | Sent after a successful write: delivered if the app runs, else kept in the persisted mailbox. ProFit listens for `profit.refresh`. |

Input is validated against the declared schema (types, enums, dates, lengths, 16 KB max);
results over 256 KB are refused with `RESULT_TOO_LARGE`.

## Storage format (`sharded-json`)

`bridge/nk-sharded-store.js` (a byte-identical copy ships in the package; a test enforces it):

- Top-level keys go to a `core` shard; maps listed in `shardBy` (`"month"`) are split by the
  `YYYY-MM-DD` at the end of each key (ProFit logs: one shard per month).
- Each shard is split into content-addressed pieces under 1.6 MB, below the 1,835,008-byte
  limit of one brokered filesystem write, so the total size is bounded only by the sandbox quota.
- Commit: write the new pieces, read each back, write the other of two meta slots, read it back;
  only then delete pieces neither slot references (after a grace period). A failure at any
  step leaves the previous version readable. Loading checks every piece hash and falls back to
  the older slot; when nothing is readable it reports `corrupt` and deletes nothing.
- Two writers (the open app and an agent tool): a commit that finds a newer version than it
  loaded merges three-way (per key, per log entry, per item id); the app applies the merged
  result to the screen. Import uses `replace` and overwrites.

## Migration in ProFit (`profit-storage.js`)

Runs only while the native store is empty: native v1 file (`profit/main.json`) first, else
IndexedDB `ProFitDB`. It commits, reads the data back and compares it, then writes
`profit/store/migration.json`, marks IndexedDB with `migratedToNative` (the data is kept as a
backup) or deletes the v1 file. Any failure leaves the old copy untouched and the next launch
tries again. Without NativeKit the app keeps using IndexedDB.

Agent storage writes are refused with `STORAGE_EMPTY` until the app has saved native data once,
so the assistant cannot create a store that would hide unmigrated IndexedDB data.

## Call flow

```
agent ──miniapp_call──> broker (createAgentToolBroker)
   ├─ validate input ─ permission (host dialog / setPermissionHandler) ─ audit log
   ├─ storage:       per-app lock → load → operation → verified commit → undo log
   │                   └─ notify.topic → hostSend (delivered or persisted mailbox)
   └─ hidden-launch: running session or hidden launch → hostRequest → apps.reply → close
```

The agent sees three tools (`miniapp_tools`, `miniapp_skill`, `miniapp_call`), registered with
`appBrowser.agentTools.registerWithAgent()` through `NativeKit.agent.registerUiTool`. A write
result carries `undoId`; `miniapp_call {"undo": id}` reverts it after asking the user, and is
refused (`UNDO_CONFLICT`) when the same data changed since. Audit log: last 500 calls (tool,
access, decision, outcome, a short input summary). Undo log: last 50 writes, max 512 KB.
Both, the read grants and the mailbox are kept in host-only native preferences.

## Host messages and the mailbox

`hostSend` / `hostRequest` send as `nativekit:host` (not a valid app id, so no app can pose as
it) and only on topics the app's verified agent manifest declares. The mailbox is persisted
(`nativekit.appBrowser.mailbox.v1`), restored at start (expired or malformed entries dropped),
and saved after every change.

## Not covered by CI

- Real Android/iOS devices: the native filesystem, preferences and hidden launch are tested
  through the TypeScript broker and a fake NativeKit, not on a device.
- The permission dialog's look on small screens.
