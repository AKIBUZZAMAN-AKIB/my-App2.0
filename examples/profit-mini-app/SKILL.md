# ProFit Habits — agent skill

Use these tools when the user talks about habits, streaks, or daily check-ins.

- `profit.read` — read before you answer or change anything. Data shape:
  `{ groups: [{id,name,color}], habits: [{id,groupId,name,type,target,minTarget,freq,growth}], logs: { [habitId]: { [YYYY-MM-DD]: value } } }`.
- `profit.logHabit` — mark a day. `check` habits use `1`/`0`, `count` habits a number, `clock` habits `"HH:MM"`.
- `profit.addHabit` — new habit; pick an existing `groupId` from `profit.read`.
- `profit.analytics` — streaks and completion rates; this one launches the app hidden.

Rules

- Dates are the user's local date, `YYYY-MM-DD`.
- Every write tool needs the user's permission; the host asks. Never retry a denied write.
- After a write the host sends `profit.refresh`, so an open app reloads by itself.
