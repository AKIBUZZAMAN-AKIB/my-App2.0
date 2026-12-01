# ProFit Habits: assistant tools

ProFit (app id `com.akib.profit`) is a habit tracker, a built-in page of this app (`profit.html`):
these tools read and change the same data the page shows, and an open ProFit page refreshes by
itself after a change. Habits belong to groups; each habit has
at most one log entry per day. Call the tools with `miniapp_call`:
`{ "appId": "com.akib.profit", "tool": "profit.read", "input": { ... } }`.

## Data

- `groups`: `{ id, name, color }`
- `habits`: `{ id, groupId, name, type, minTarget, target, freq, growth }`
  - `type`: `check` (done / not done), `count` (a number), `duration` (minutes, a number),
    or `clock` (a time of day, `HH:MM`, 24 hours).
  - `minTarget` is the starting target and `target` the goal. When `minTarget` is above
    `target` the habit is one to reduce (lower is better). The app may store them as numbers
    or as text; compare them as numbers (`HH:MM` as minutes).
  - `freq`: `{ weekDays: [0-6, Sunday = 0], monthDays: [1-31] }`; the habit is due on a day
    that matches both lists, and on every day when both are empty.
  - `growth`: `{ enabled, freq, step, unit }`; when enabled the app raises the day's target
    over time, so read the result of `profit.analytics` instead of comparing values yourself.
- `logs`: keyed `"<habitId>_<YYYY-MM-DD>"`, value `{ val, note, ts }`.
  - `val` for a check habit is `1` (done) or `0` (not done); a number for count and duration;
    `"HH:MM"` for clock; `"skip"` for a skipped day. The app writes some values as numbers
    and some as text: treat `1` and `"1"` the same.
  - A day with no entry has not been logged.

## Tools

- `profit.read` (read): groups, habits and logs, or only the logs between `from` and `to`
  (`YYYY-MM-DD`, both included). Always read first to find habit and group ids; never guess
  an id from a name. Use a date range for long histories: results over 256 KB are refused
  (`RESULT_TOO_LARGE`).
- `profit.logHabit` (write): set one day for one habit. `value` is text: `"1"` done or `"0"`
  not done for a check habit, the number for count, minutes for duration, `"HH:MM"` for
  clock, or `"skip"`. It replaces that day's value; the note is replaced only when you pass
  `note`.
- `profit.removeLog` (write): delete one day's log (`TOOL_NOT_FOUND` when there is none).
- `profit.addHabit` (write): new habit in an existing group, due every day, growth engine
  off. `type` defaults to `check` with target `"1"`; for count, duration and clock pass
  `minTarget` and `target` in that type's format (for example `"8"` glasses, `"30"` minutes,
  `"06:00"`). Habits are created in existing groups only; ask the user to make a group in the
  app if none fits.
- `profit.analytics` (read): per habit `successDays`, `failedDays`, `skippedDays`,
  `missedDays`, `successRate` (percent of judged days, `null` when none), `currentStreak` and
  `bestStreak`, computed by the app itself (targets, schedule, growth engine), the same
  numbers as its Analytics screen. `timeframe`: `W` 7 days, `M` 30 days (default), `Y` 365
  days. It loads the ProFit page in the background for a moment.

## Rules

- Reads ask the user once; every write asks the user. If they decline (`PERMISSION_DENIED`),
  do not retry; say so.
- A write returns an `undoId`. If the user says "undo that", call `miniapp_call` with
  `{ "undo": "<undoId>" }` and no appId or tool.
- `STORAGE_EMPTY` means ProFit has not saved data on this device yet: ask the user to open it once.
- `TOOL_NOT_FOUND` means the habit, group or day does not exist: read again and check.
- `TOOL_INPUT_INVALID` names the input that is missing or wrong: fix it, do not guess.
- Dates are the user's local calendar dates; "today" is the device's date.
