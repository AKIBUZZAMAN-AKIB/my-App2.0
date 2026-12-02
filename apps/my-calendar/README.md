# my-calendar App (Calendar page of my-App2.0)

Source of the app's Calendar page. It was copied from
[AKIBUZZAMAN-AKIB/my-calendar](https://github.com/AKIBUZZAMAN-AKIB/my-calendar) and adapted to
run inside my-App2.0 with NativeKit. The my-calendar repository itself is unchanged.

## Build

```bash
cd apps/my-calendar
pnpm install --frozen-lockfile     # or: npm install
pnpm run build:native              # or, from the repo root: npm run build:calendar
```

`build:native` (`scripts/build-native.mjs`) writes separate, minified files, never one file:

| Output | What it is |
| --- | --- |
| `www/calendar.html` | small HTML shell (minified) |
| `www/calendar-app/main-[hash].js` | entry ES module |
| `www/calendar-app/chunk-[hash].js` | shared code and lazy chunks: one per view (day, week, month, year, agenda), the native storage, the subjects dialog |
| `www/calendar-app/calendar-[hash].css` | Tailwind CSS with only the classes in use |
| `www/calendar-app/geist-*-[hash].woff2` | the Geist font as files |

The entry's static chunks are preloaded (`modulepreload`); everything else loads the first time
it is needed. The output folder is emptied on each build, so old hashed files never pile up.
Then run `npm run prepare:native` (or `npm run check`) in the repo root as usual.

`pnpm dev` still runs the Next.js version in a browser (storage then falls back to localStorage
in the same format).

## Storage (native)

Everything the page shows is one document in the app's native storage,
`Data/calendar/store` (crash-safe sharded JSON, `bridge/nk-sharded-store.js`), written through
`bridge/calendar-store.js`, the same code the AI's `calendar.*` tools use:

- events: `id`, `title`, `description`, `startDate`, `endDate` (ISO UTC), `color`,
  `subjectId` (+ `subjectName` for a deleted subject), `reminder` (`off` / `reminder` / `alarm`),
  `reminderSetAt`, `createdAt`, `updatedAt`, `sample`
- subjects: `id`, `name`, `custom`
- settings: view, 24-hour clock, start of day, badge style, agenda grouping

Data an older build kept in localStorage (`calendar-events`, `calendar-subjects`,
`calendar-topics`, `calendar-settings`) moves to native storage on the first open (or the first
AI tool call), is read back to check it, and the old keys stay as a backup.

When the AI changes the calendar, the page reloads the store (`calendar.refresh`); when both
write at once, the store merges them per event.

## Reminders and alarms

Each event has one Off / Reminder / Alarm toggle in the event form. At the event's start time:

- Reminder: a local notification
- Alarm: a native alarm (exact, rings in Doze, full screen on the lock screen)

`CalendarStore.reconcile()` makes the device's scheduled items match the events after every
change from the page or from the AI, so moving, editing or deleting an event moves or cancels its
reminder. Past events and demo events never ring. Each item carries `nkSourceApp`,
`nkSourceName` and `nkSetAt`, so the Reminders page shows which app set it and when.
