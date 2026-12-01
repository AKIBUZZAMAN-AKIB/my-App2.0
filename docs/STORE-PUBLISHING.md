# Store publishing: four categories

The Store (`www/store.html`, view **All items**) lists and publishes four categories. The logic is in
`bridge/store-publish.ts`; the agent tools are in `bridge/store-agent-tools.ts` (instructions:
`bridge/store/SKILL.md`). Pages reach it as `NativeKit.appBrowser.store`.

| category | appears in | stored as |
| --- | --- | --- |
| `app-home-widget` | the app's own Home (`www/home.html`) | Home layout widget, type `html`, id `store-<id>` |
| `phone-mini-ui` | `surface: "floating"`: overlay over other apps (Android). `surface: "inline"`: in-app frame (Store > Mini UI > Mount) | host UI artifact `floating-ui` / `mini-ui` |
| `phone-widget` | Android home screen | host UI artifact `home-widget`, placed through a widget slot (pin prompt) |
| `mini-app` | App Browser | App Browser package |

## What the catalogue lists

- App home widgets: every widget on Home (built-in types and Store ones).
- Phone mini UI and phone widgets: UI artifacts of the app and of every mini app, read one owner at a
  time; a broken owner shows under "Some sources could not be read" instead of hiding everything.
  Phone widgets also list the widget kinds the APK itself declares (Android).
- Mini apps: App Browser packages, plus the app's own pages that offer agent tools (ProFit, Calendar,
  Academic), marked "Built into the app".
- A Store item that was removed by hand shows as "missing".

## Package format

### Widgets and mini UI (`app-home-widget`, `phone-mini-ui`, `phone-widget`)

```
nativekit.store.json
widget.html          (the entry; any name, set "entry")
icon.png | icon.svg  (optional, at most 64 KB)
README.md            (optional)
```

```json
{ "category": "phone-widget", "id": "battery-ring", "name": "Battery ring", "version": "1.0.0",
  "entry": "widget.html", "description": "...", "widthPx": 320, "heightPx": 160 }
```

Category fields, and only these: `size` (`s` | `m` | `l`) for app-home-widget, `surface`
(`floating` | `inline`) for phone-mini-ui, `widthPx` / `heightPx` (64-1024) for phone-widget.

- The HTML is self-contained: inline CSS and JS, images as `data:` URLs. A `<script src>`,
  `<link rel=stylesheet href>` or `<img src>` to a file or URL is refused (it would not load).
- Size limits: app-home-widget 20 000 bytes; phone-widget and floating 256 KB; inline 512 KB.
- A phone widget is drawn as a picture on the launcher: inputs inside it do not work (a warning).
- Only one HTML file? Pick the category and fill in id, name and version in the publish dialog
  (agent: the `manifest` argument); the Store writes `nativekit.store.json`.

### Mini app (`mini-app`)

The App Browser package format (see `docs/` App Browser notes), with these required:
`nativekit.manifest.json` with `id` (dotted, like `com.you.app`), `name`, `version` (1.0.0 form) and an
`entry` HTML file in the package. If it ships `nativekit.agent.json`, its `appId` equals `id`, a
`SKILL.md` is next to it, and storage tools need `"filesystem"` in `requestedCapabilities`. A built-in
page's appId (for example `com.akib.profit`) cannot be used.

## Rules

- The package must be the category you publish to. A widget package sent to another widget category,
  a mini app sent as a widget, or fields of another category are refused with `CATEGORY_MISMATCH`.
- Ids are unique across all four categories (`ID_COLLISION`).
- Updates keep the id and raise the version: an older version is `VERSION_DOWNGRADE`, the same version
  with other content is `VERSION_NOT_BUMPED`, the same version and content is `unchanged` (no-op).
- The same package under a second id is `DUPLICATE`.
- An id already used by something the Store did not publish, under another name, is `ID_TAKEN` unless
  "Take over" / `replaceExisting` is set.
- After writing, the Store reads the item back from its target before it records the publish.
- A mini app whose package changed may come back turned off (App Browser review): the result says
  `needs-enable`.

## Publishing

User: Store > All items > Publish (or Publish on a category row) > choose the category and the ZIP or
files > Check > Publish. The result line says where it went and anything left to tap.

Agent: `store_skill`, `store_catalog`, `store_check`, then `store_publish`. Every `store_publish` and
`store_remove` opens the host approval sheet with the category, id, version change, target, size and
(for mini apps) the capabilities; a denial changes nothing. Files go as
`[{ "path", "text" }]` / `[{ "path", "base64" }]` or `zipBase64`.

Placement results: `on-home`, `pin-requested` (tap Add in the launcher prompt), `refreshed` (already
placed; now shows the new version), `shown`, `needs-overlay-permission`, `stored` (with a hint),
`installed`, `needs-enable`.

Removing: Store > All items > Remove, or `store_remove`. Only items the Store published can be removed
there; others are removed where they live.
