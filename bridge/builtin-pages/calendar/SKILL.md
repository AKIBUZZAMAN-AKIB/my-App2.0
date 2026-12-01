# Calendar (built-in page)

The Calendar page of this app keeps the user's events on the device. These tools read and change
the same data the page shows; an open Calendar page reloads by itself after a change.

## Data

- Events: `id` (number), `title`, `description`, `startDate`, `endDate`, `color`, `subject`.
- `startDate` and `endDate` are stored as ISO date-times in UTC (`2026-12-05T08:30:00.000Z`).
  Convert them to the user's local time when you tell the user about them.
- `color` is one of blue, green, red, yellow, purple, orange.
- Events with `sample: true` are the page's demo events, not the user's. Do not report them as the
  user's plans; you may remove them if the user asks to clear the demo events.
- Subjects are categories (`calendar.listSubjects`). New events get the subject "No subject".

## Tools

- `calendar.read` with `from`/`to` (YYYY-MM-DD, the user's local days) returns the events that
  touch those days. Without them it returns every event.
- `calendar.addEvent`: `title`, `startDate`, `endDate` (required), `description`, `color`.
  Give the times in the user's local time without an offset, e.g. `2026-12-05T14:30`; they are
  stored in UTC the way the page stores them. If the user gives no end time, use the start time
  plus one hour. `endDate` must not be before `startDate`.
- `calendar.updateEvent`: the event's `id` and only the fields that change.
- `calendar.removeEvent`: the event's `id`. Read first and confirm which event the user means
  when more than one could match.

Every change asks the user for permission first, and can be undone. If a tool answers
`STORAGE_EMPTY`, the Calendar page has not been opened on this device yet: ask the user to open
it once.
