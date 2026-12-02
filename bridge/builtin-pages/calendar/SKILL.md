# Calendar (built-in page)

The Calendar page of this app keeps the user's events in the app's native storage on the device
(Data/calendar/store). These tools read and change the same data the page shows; an open Calendar
page refreshes by itself after a change.

## Data

- Events: `id` (string, e.g. `evt-...`), `title` (the event's name), `description` (details),
  `startDate`, `endDate`, `color`, `subjectId` (its subject / group), `reminder`, `createdAt`,
  `updatedAt`.
- `startDate` and `endDate` are stored as ISO date-times in UTC (`2026-12-05T08:30:00.000Z`).
  Convert them to the user's local time when you tell the user about them.
- `color` is one of blue, green, red, yellow, purple, orange.
- `reminder` is `off`, `reminder` (a notification at the event's start time) or `alarm` (an alarm
  that rings at the start time, also on the lock screen). After every change the app schedules,
  moves or cancels the device's reminder or alarm to match, so do not schedule one separately.
  An event whose start time has passed gets nothing new scheduled.
- Subjects are the groups events belong to (`calendar.listSubjects`): `id`, `name`, `custom`.
  `subjectId` `subject-none` means no subject. An event can carry `subjectName`: the name of a
  subject that was deleted, which the page still shows on that event.
- Events with `sample: true` are the page's demo events, not the user's. Do not report them as the
  user's plans; you may remove them if the user asks to clear the demo events. Demo events never
  ring.

## Tools

- `calendar.read` with `from`/`to` (YYYY-MM-DD, the user's local days) returns the events that
  touch those days, with the subjects to name them. Without them it returns every event.
- `calendar.addEvent`: `title`, `startDate`, `endDate` (required), `description`, `color`,
  `subjectId`, `reminder`. Give the times in the user's local time without an offset, e.g.
  `2026-12-05T14:30`; they are stored in UTC the way the page stores them. If the user gives no
  end time, use the start time plus one hour. `endDate` must not be before `startDate`. Leave
  `subjectId` out for no subject; when the user names a group that does not exist, create it
  with `calendar.addSubject` first.
- `calendar.updateEvent`: the event's `id` and only the fields that change. Set `reminder` to
  `reminder`, `alarm` or `off` when the user asks to be reminded, woken, or no longer reminded.
- `calendar.removeEvent`: the event's `id`. Read first and confirm which event the user means
  when more than one could match. Its reminder or alarm is cancelled.
- `calendar.addSubject`, `calendar.renameSubject`, `calendar.removeSubject`: manage the groups.
- `calendar.readSettings`: the page's display settings (read only).

Every change asks the user for permission first, and can be undone. Data an older version kept in
the page's local storage is moved into native storage before the first tool call, so the tools
work even when the Calendar page has never been opened.
