# Store publishing (store_* tools)

The Store holds four categories. Publish each to its own category; the Store checks the package and
refuses a package that belongs to another one.

| category | where it appears | package |
| --- | --- | --- |
| `app-home-widget` | the app's own Home screen | `nativekit.store.json` + one HTML file (at most 20 000 bytes) |
| `phone-mini-ui` | a floating overlay on the phone (`surface: "floating"`) or an in-app frame (`surface: "inline"`) | `nativekit.store.json` + one HTML file |
| `phone-widget` | the Android home screen | `nativekit.store.json` + one HTML file (shown as a picture: no inputs) |
| `mini-app` | App Browser | `nativekit.manifest.json` (id, name, version, entry) + its files; agent tools need `nativekit.agent.json` + `SKILL.md` |

## Steps

1. `store_catalog` to see what each category already holds (ids, versions, what is missing).
2. Build the package. For the three widget / mini UI categories:
   - `nativekit.store.json`: `{ "category", "id", "name", "version": "1.0.0", "entry": "widget.html", "description" }`
     plus only its own field: `size` ("s" | "m" | "l", app-home-widget), `surface` (phone-mini-ui),
     `widthPx` / `heightPx` (64-1024, phone-widget).
   - One self-contained HTML file: CSS and JS inline, images as `data:` URLs. No network, no other files.
   - Shortcut: send just the HTML file and put the manifest fields in `manifest`.
3. `store_check` with the same arguments: it validates and returns the plan (create / update / unchanged)
   without changing anything. Fix every error it reports.
4. `store_publish`. The user sees what will be published and must approve it; a denial changes nothing.
5. Read `placement` in the result and tell the user what it says (for example, tap Add in the
   launcher prompt, allow "Display over other apps", or turn the mini app on in Store > Apps).

## Rules the Store enforces

- Ids are unique across all four categories. Widget / mini UI ids: lowercase letters, digits, `-`, `_`,
  at most 40, no dots. Mini app ids are dotted (`com.you.app`) and may not be a built-in page's id.
- An update keeps the id and raises `version`. Same version with different content, or an older
  version, is refused. Same version and same content is `unchanged`.
- The same package under a second id is refused as a duplicate.
- An id that something not published by the Store already uses (with another name) is refused unless
  `replaceExisting: true`; say so to the user before you set it.
- `store_remove` removes only what the Store published, after the user approves.

## Files argument

`files: [{ "path": "widget.html", "text": "<!doctype html>..." }, { "path": "icon.png", "base64": "..." }]`
or `zipBase64` for a whole ZIP.
