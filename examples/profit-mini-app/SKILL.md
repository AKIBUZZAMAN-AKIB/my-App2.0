# ProFit Habits: assistant tools

ProFit is a habit tracker. Habits belong to groups; each habit has a log entry per day.

## Data

- `groups`: `{ id, name, color }`
- `habits`: `{ id, groupId, name, type, minTarget, target, freq, growth }`
  - `type` is `check` (done / not done), `count` (a number), or `clock` (a time `HH:MM`).
  - `target` / `minTarget` are strings (the app stores what the user typed).
- `logs`: keyed `"<habitId>_<YYYY-MM-DD>"`, value `{ val, note, ts }`. `val` is a string.

## Tools

- `profit.read` (read): everything, or only the logs between `from` and `to`.
  Always read first to find habit and group ids; never guess an id from a name.
  Ask for a date range for long histories: results over 256 KB are refused.
- `profit.logHabit` (write): set one day for one habit. `value` is `"1"` for a check habit,
  the number as text for a count habit, `"HH:MM"` for a clock habit. It replaces that day's
  value and note.
- `profit.removeLog` (write): delete one day's log.
- `profit.addHabit` (write): new habit in an existing group (`type` defaults to `check`).
- `profit.analytics` (read): logged days and current streak per habit, computed by the app
  (it may open the app in the background for a moment).

## Rules

- Every write asks the user. If they decline (`PERMISSION_DENIED`), do not retry; say so.
- A write returns an `undoId`. If the user says "undo that", call `miniapp_call` with
  `{ "undo": "<undoId>" }`.
- `STORAGE_EMPTY` means ProFit has not saved data on this device yet: ask the user to open it once.
- `TOOL_NOT_FOUND` means the habit or group id does not exist: read again and check.
- Dates are the user's local calendar dates.
