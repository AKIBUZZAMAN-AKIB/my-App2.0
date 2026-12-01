# Agent tools for built-in pages

Status: implemented in `bridge/builtin-page-tools.ts` (registry and host), wired in
`bridge/app-browser.ts`; the page side is `www/builtin-agent-channel.js`.
Tests: `tests/builtin-page-tools.test.ts`, `tests/profit-storage.test.ts`,
`tests/mini-app-bundled.test.ts`, `tests/mini-app-agent-wiring.test.ts`.

## What it does

Main app pages (not App Browser mini apps) offer tools to the in-app agent through the same
broker and the same three UI tools as mini apps (`miniapp_tools`, `miniapp_skill`,
`miniapp_call`). Each tool in `miniapp_tools` carries `source: "builtin"` (with `page`) or
`source: "miniapp"`. The same safety rules apply: strict manifest validation, input validation,
read consent (asked once), a permission ask for every write, `STORAGE_EMPTY` until the page has
saved data, an undo log and an audit log.

Providers today: ProFit (`com.akib.profit`, `profit/store`, sharded format), Calendar
(`com.akib.calendar`, localStorage `calendar-events` / `calendar-subjects`) and Academic
(`com.akib.academic`, localStorage `vuhub.prefs.v1`, the CGPA calculator).

## How a page adds tools

1. Create `bridge/builtin-pages/<page>/nativekit.agent.json` (the mini-app schema, see
   `MINI-APP-AGENT-TOOLS.md`) and `SKILL.md` that names every tool in backticks.
   Storage backends: `sharded-json` (a directory under the app's Data directory) or, for built-in
   pages only, `local-storage-json` (`{ "backend": "local-storage-json", "key": "..." }`: one
   JSON document in a localStorage key, written back with `JSON.stringify`, the page's format).
   Extra operations: `remove-item`, `set-fields`, `read` with `fields` and a list `filter`
   (`itemKey` / `itemEndKey`), input `format: "date-time"` (stored as UTC ISO), `id.style: "number"`.
2. Add an entry to `BUILTIN_PAGE_PROVIDERS` in `bridge/builtin-page-tools.ts` with `appId`,
   `name`, `page`, the imported manifest and skill, and the data it may touch: `dataRoots`
   (Data-relative directories) and/or `localKeys`. Every storage must lie inside them, or the
   provider is listed as skipped with the reason. Optional: `prepare` (runs before each call),
   `hiddenData` (for `hidden-launch` tools).
3. Load the channel in the page: `<script src="builtin-agent-channel.js" data-app-id="<appId>"></script>`.
   After an agent write, the open page calls the handler from `NKBuiltinAgent.onRefresh(fn)`;
   without one it reloads (when hidden, as soon as it is shown), so it never saves stale data
   over the agent's change.
4. Hidden tools: the page is loaded in a hidden frame with `?nkAgentHidden=1`; it calls
   `NKBuiltinAgent.serve({ topic: (payload) => answer })`, gets the stored document in
   `payload.data`, and must not touch storage (see the end of the script in `www/profit.html`).
5. Add a test like the Calendar ones in `tests/builtin-page-tools.test.ts`.

## Same appId as an installed mini app

The built-in page wins. The mini app's tools are hidden and it is listed in `skipped` with the
reason, so the agent has one set of tools and the data lives in one place.

## The ProFit decision

ProFit runs as a built-in page again (`www/profit.html`, data in `profit/store`), and the
bundled mini app from 083a495 is removed (`BUNDLED_MINI_APPS` is empty, `www/bundled-apps/` is
gone). Reasons: one data location in the main app, no install step, no package that a change
disables, and the page and the agent read the same files.

Migration is automatic. Whatever was saved while ProFit ran as a mini app
(`nativekit-app-browser/com.akib.profit/profit/store`) is taken into `profit/store` when the
ProFit page opens and before every ProFit agent tool call: copied when `profit/store` is empty,
else merged (groups and habits by id, logs by key with the newer `ts` winning). It is taken in
again only if that copy changes; the mini-app copy itself is never modified, and
`profit/store/miniapp-import.json` records what was taken. Users who already installed the ProFit
mini app keep it installed but hidden from the agent; they can remove it from App Browser after
opening ProFit once.
