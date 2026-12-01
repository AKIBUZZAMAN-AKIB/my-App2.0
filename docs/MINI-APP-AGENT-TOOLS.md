# Mini app tools and skills for the AI agent (proposal, v1)

Status: design + example package (`examples/profit-mini-app`). No host code consumes these
files yet; unknown manifest keys are ignored by `parseManifest`, so shipping them is safe.

## Goal

The agent can read a mini app's data when the user granted read access, and can write only
with the user's permission. Any mini app can opt in the same way.

## Options considered

1. **Shared data / peer read-write** (`dataSharing`, keyed shared storage). Works today, but the
   agent would need to know each app's private data format, and there is no app-level meaning
   ("log a habit") — only raw keys.
2. **Messages / mailbox** (`apps.send` with `queue: true`). Good for "the agent changed X, apply
   it?" notifications, but the mailbox is in-memory and is lost on host restart, and the
   agent cannot get a result back unless the app is running.
3. **Tools + skill file per app (chosen).** The app declares what it can do; the agent learns it
   from the skill file; the host executes calls under policy. 1 and 2 become transport details.

## Package files

```
nativekit.manifest.json   "agent": { "tools": "nativekit.agent.json", "skill": "SKILL.md" }
nativekit.agent.json      tool list (name, description, JSON-schema input, access, execution)
SKILL.md                  short markdown the agent reads before using the tools
```

Both files are part of the package, so they are covered by the package integrity hash: a
changed tool list disables the app until the user re-enables it, like any code change.

## Tool fields

| Field | Values | Meaning |
|---|---|---|
| `access` | `read` / `write` | `read` runs once the user granted `agent:<appId>:read`. `write` asks the user per call (or per session if they choose "allow for this chat"), policy key `agent:<appId>:write:<tool>`. |
| `execution` | `storage` | Host reads/writes the declared storage entry directly (per-app sandbox path) **without launching the app**. |
| | `hidden-launch` | Host launches the app in a hidden process slot (existing launch-on-message), delivers `apps.request` on `topic`, waits for `apps.reply`, then lets the LRU slot reclaim it. |
| `storage` | key into `storage{}` | Which native file/preference the storage tool touches. |
| `notify.topic` | string | After a successful storage write, the host sends this topic to the app if it is running (queued otherwise), so the UI reloads. ProFit listens for `profit.refresh`. |

## Call flow

```
agent ──tool call──> host broker
   ├─ policy gate: read grant? write → user permission prompt
   ├─ execution=storage      → native filesystem/preferences of that app's sandbox → result
   │                            └─ notify.topic → apps.send(queue)  (open UI refreshes)
   └─ execution=hidden-launch → slot launch (hidden) → apps.request(topic, input)
                                 → app runs its own code → apps.reply(result)
```

Every call is audited like broker calls today (method, app, outcome; no payloads).

## Implementation steps (host)

1. `parseManifest`: read `agent`, load + validate `nativekit.agent.json` from the package.
2. Policy keys `agent:<appId>:read` and `agent:<appId>:write:<tool>` in the native policy gate.
3. Agent side: expose each enabled app's tools as `miniapp.<appId>.<tool>` and inject its
   `SKILL.md` on demand (load only when the tool is relevant).
4. Storage executor reusing `safeRelativeDataPath` and the existing filesystem limits.
5. Hidden-launch executor reusing process slots + `apps.request`.
