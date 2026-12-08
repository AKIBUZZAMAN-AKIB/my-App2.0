# Mini-app tools, skills and native app data

## Native app data (replaces IndexedDB)
Inside a mini app: `NativeKit.appData.get/put/patch/delete/bulk/list/keys/query/count/clear/collections/usage(collection, ...)`
and `NativeKit.appData.onChange(cb)`. Data lives in host SQLite (`nkappdata` database, table `app_data`),
namespaced by the app id the host fixes. Built-in host pages use `NativeKit.appBrowser.appData('<builtinId>')`.
ProFit (`www/habit-tracker.html`, id `com.nativekit.profit`) migrates its old IndexedDB `ProFitDB` once on first run.

## Declaring tools
`nativekit.manifest.json`:
```json
"tools": [
  { "name": "getNote", "description": "Read one note", "mode": "read",
    "input": { "type": "object", "required": ["key"], "properties": { "key": { "type": "string" } } },
    "direct": { "op": "get", "collection": "notes" } },
  { "name": "addNote", "description": "Add a note", "mode": "write", "input": { "type": "object" } }
],
"skill": "SKILL.md"
```
`direct` tools run on the app's own data without opening it. Others run in the app:
`NativeKit.tools.handle({ addNote: async (input, { caller }) => ({ ok: true }) })`.

## Execution order
1. built-in host handler / `direct` storage tool;
2. open app with a handler, else headless (hidden WebView, 10 s timeout, counts toward the open-app limit);
3. mailbox: queued, answered when the app next opens; fetch with `tools.result(requestId)`.

## Calling
- Other mini apps: `NativeKit.apps.tool('<appId>.<tool>', input)` / `NativeKit.tools.list()` / `NativeKit.tools.skill(appId)`.
- Assistant: device tools `list_app_tools`, `get_app_skill`, `call_app_tool`, `get_app_tool_result`.

## Permissions
Read: the user's OK once per caller and app. Write: host dialog every time (Allow once / Always / Deny).
Grants are listed and revocable under "Data access" in the app control panel (Android and iOS).
Inputs/outputs are schema-validated, calls rate-limited (60 reads, 20 writes per minute per caller and app),
writes and denials are logged. Third-party SKILL.md is untrusted text and grants nothing.
