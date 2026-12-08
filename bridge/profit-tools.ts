/**
 * ProFit (built-in habit tracker, www/habit-tracker.html) tools for the assistant and other
 * mini apps. ProFit keeps one document in its appData namespace, exactly the object it kept in
 * IndexedDB before (store "data", key "main"):
 *
 *   { groups: [{ id, name, color }],
 *     habits: [{ id, groupId, name, type: 'check'|'count'|'duration'|'clock', minTarget, target,
 *                freq?: { weekDays: number[0-6], monthDays: number[1-31] },
 *                growth?: { enabled, freq, step, unit: 'abs'|'perc' } }],
 *     logs: { "<habitId>_<YYYY-MM-DD>": { val, note, ts } } }   // val: 1/0 (check), number, "HH:MM" (clock) or "skip"
 *
 * The host runs these handlers directly on that document (no need to open the app); the app
 * gets a data-change event and re-renders. Status and streak rules are the app's own
 * (isHabitDay, parseGraphVal, getProjectedTarget, checkStatus, getQuickCurrentStreak).
 */
import type { BuiltinToolHandler, MiniAppToolSpec } from './mini-app-tools';
import { ToolError } from './mini-app-tools';

export const PROFIT_APP_ID = 'com.nativekit.profit';
export const PROFIT_COLLECTION = 'data';
export const PROFIT_KEY = 'main';

export type ProFitHabit = {
  id: string; groupId: string; name: string; type: 'check' | 'count' | 'duration' | 'clock';
  minTarget?: unknown; target?: unknown;
  freq?: { weekDays?: number[]; monthDays?: number[] };
  growth?: { enabled?: boolean; freq?: number; step?: number; unit?: string };
  [key: string]: unknown;
};
export type ProFitLog = { val: unknown; note?: string; ts?: number };
export type ProFitData = { groups: Array<{ id: string; name: string; color?: string }>; habits: ProFitHabit[]; logs: Record<string, ProFitLog>; [key: string]: unknown };

const DATE = { type: 'string', format: 'date', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
const ID = { type: 'string', minLength: 1, maxLength: 64 };
const HABIT_TYPE = { type: 'string', enum: ['check', 'count', 'duration', 'clock'] };
const TARGET = { type: ['number', 'string'] };
const FREQ = { type: 'object', properties: { weekDays: { type: 'array', maxItems: 7, items: { type: 'integer', minimum: 0, maximum: 6 } }, monthDays: { type: 'array', maxItems: 31, items: { type: 'integer', minimum: 1, maximum: 31 } } }, additionalProperties: false };
const GROWTH = { type: 'object', properties: { enabled: { type: 'boolean' }, freq: { type: 'integer', minimum: 1, maximum: 365 }, step: { type: 'number', minimum: 0 }, unit: { type: 'string', enum: ['abs', 'perc'] } }, additionalProperties: false };
const LOG_VALUE = { type: ['number', 'string', 'boolean'] };

export const PROFIT_TOOLS: MiniAppToolSpec[] = [
  { name: 'getSummary', mode: 'read', description: 'Overview: number of groups and habits, and for a date (default today) which habits are scheduled, done, missed, skipped or not logged yet.', input: { type: 'object', properties: { date: DATE }, additionalProperties: false } },
  { name: 'listGroups', mode: 'read', description: 'All habit groups with id, name, colour and habit count.', input: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'listHabits', mode: 'read', description: 'All habits (optionally of one group) with their settings, target for today, current streak and whether today is scheduled/logged.', input: { type: 'object', properties: { groupId: ID }, additionalProperties: false } },
  { name: 'getHabit', mode: 'read', description: 'One habit by id or exact name, with settings, streaks and the last 30 days of logs.', input: { type: 'object', properties: { habitId: ID, name: { type: 'string', maxLength: 200 } }, additionalProperties: false } },
  { name: 'getLogs', mode: 'read', description: 'Log entries between two dates (inclusive, default the last 30 days), optionally for one habit. Each entry: habitId, date, value, note, success.', input: { type: 'object', properties: { habitId: ID, from: DATE, to: DATE, limit: { type: 'integer', minimum: 1, maximum: 5000 } }, additionalProperties: false } },
  { name: 'getStats', mode: 'read', description: 'Statistics for one habit or all habits over the last N days (default 30): scheduled days, done, missed, skipped, unlogged, success rate, current and best streak.', input: { type: 'object', properties: { habitId: ID, days: { type: 'integer', minimum: 1, maximum: 3650 } }, additionalProperties: false } },
  { name: 'exportData', mode: 'read', description: 'The whole ProFit document (groups, habits, logs), the same JSON as the app\'s Backup.', input: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'logHabit', mode: 'write', description: 'Record a value for a habit on a date (default today). value: 1/true = done and 0/false = missed for check habits, a number for count/duration, "HH:MM" for clock habits, or "skip". Replaces an existing entry for that day.', input: { type: 'object', required: ['habitId', 'value'], properties: { habitId: ID, date: DATE, value: LOG_VALUE, note: { type: 'string', maxLength: 2000 } }, additionalProperties: false } },
  { name: 'markDone', mode: 'write', description: 'Mark a habit done for a date (default today). For number/clock habits it logs the day\'s target unless value is given.', input: { type: 'object', required: ['habitId'], properties: { habitId: ID, date: DATE, value: LOG_VALUE, note: { type: 'string', maxLength: 2000 } }, additionalProperties: false } },
  { name: 'clearLog', mode: 'write', description: 'Remove the entry for a habit on a date (undo / back to not logged).', input: { type: 'object', required: ['habitId', 'date'], properties: { habitId: ID, date: DATE }, additionalProperties: false } },
  { name: 'addHabit', mode: 'write', description: 'Create a habit. type defaults to check. target = ideal goal, minTarget = starting value (growth engine). Without groupId it goes to the first group.', input: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 200 }, groupId: ID, type: HABIT_TYPE, target: TARGET, minTarget: TARGET, freq: FREQ, growth: GROWTH }, additionalProperties: false } },
  { name: 'updateHabit', mode: 'write', description: 'Change a habit\'s name, group, type, targets, schedule or growth settings. Only the fields given change.', input: { type: 'object', required: ['habitId'], properties: { habitId: ID, name: { type: 'string', minLength: 1, maxLength: 200 }, groupId: ID, type: HABIT_TYPE, target: TARGET, minTarget: TARGET, freq: FREQ, growth: GROWTH }, additionalProperties: false } },
  { name: 'deleteHabit', mode: 'write', description: 'Permanently delete a habit and all of its history.', input: { type: 'object', required: ['habitId'], properties: { habitId: ID }, additionalProperties: false } },
  { name: 'addGroup', mode: 'write', description: 'Create a habit group.', input: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 120 }, color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } }, additionalProperties: false } },
  { name: 'updateGroup', mode: 'write', description: 'Rename a group or change its colour.', input: { type: 'object', required: ['groupId'], properties: { groupId: ID, name: { type: 'string', minLength: 1, maxLength: 120 }, color: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' } }, additionalProperties: false } },
  { name: 'deleteGroup', mode: 'write', description: 'Delete a group AND every habit in it, with their history (same as in the app).', input: { type: 'object', required: ['groupId'], properties: { groupId: ID }, additionalProperties: false } },
];

export const PROFIT_SKILL = `# ProFit habit tracker

ProFit tracks habits in groups and one log entry per habit per day. Use these tools to answer
questions about the user's habits and to log or change them on request.

## Data
- Group: id, name, color.
- Habit: id, groupId, name, type (check = yes/no; count; duration in minutes; clock = time of day "HH:MM"),
  target (ideal goal), minTarget (starting value), freq (weekDays 0=Sun..6=Sat and/or monthDays 1-31; empty = every day),
  growth (enabled, freq = successes needed per step, step, unit abs|perc). If minTarget > target the habit is about
  reducing something (success = value <= today's target), otherwise increasing (value >= today's target).
- Log: value (1/0 for check, number, "HH:MM", or "skip"), note. Dates are the user's local YYYY-MM-DD.

## How to work
1. Start with getSummary or listHabits to learn ids. Never guess an id; match the user's words to a habit name.
2. "Did I ...?", streaks, progress: getHabit, getLogs or getStats.
3. "I did X" / "mark X done": markDone (today unless the user names a day). Missed: logHabit with value 0.
   Skip day: logHabit with value "skip". Undo: clearLog.
4. Creating/changing habits or groups: addHabit / updateHabit / addGroup / updateGroup.
5. deleteHabit and deleteGroup erase history permanently; only call them when the user clearly asked.
6. Every write asks the user to approve in a host dialog unless they chose Always. If the call is denied, tell the user
   and do not retry.
`;

// ---- the app's own rules, ported from www/habit-tracker.html ----

export function isoDate(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function parseDate(value: string): Date {
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (Number.isNaN(date.getTime()) || isoDate(date) !== value) throw new ToolError('INVALID_INPUT', `Invalid date ${value}`);
  return date;
}
export function isHabitDay(date: Date, freq?: ProFitHabit['freq']): boolean {
  if (!freq) return true;
  const w = freq.weekDays || []; const m = freq.monthDays || [];
  if (!w.length && !m.length) return true;
  const wm = w.length ? w.includes(date.getDay()) : true;
  const mm = m.length ? m.includes(date.getDate()) : true;
  if (w.length && m.length) return wm && mm;
  return w.length ? wm : mm;
}
export function parseGraphVal(val: unknown, type: string): number {
  if (val === null || val === undefined || val === '' || val === 'skip') return 0;
  if (type === 'check') return (val == 1 || val == 'true' || val === true) ? 1 : 0; // eslint-disable-line eqeqeq
  if (type === 'clock') {
    if (typeof val === 'number') return val;
    const str = String(val);
    if (str.includes(':')) { const [h, m] = str.split(':').map(Number); return h * 60 + m; }
    return parseInt(str, 10) || 0;
  }
  return parseFloat(String(val)) || 0;
}
export function projectedTarget(data: ProFitData, h: ProFitHabit, queryDate: Date, today = new Date()): number {
  if (!h.growth || !h.growth.enabled) return h.type === 'check' ? 1 : parseGraphVal(h.target, h.type);
  let created = parseInt(String(h.id).substring(1), 10); if (Number.isNaN(created)) created = today.getTime();
  const d = new Date(created); d.setHours(0, 0, 0, 0);
  const target = new Date(queryDate); target.setHours(0, 0, 0, 0);
  let current = parseGraphVal(h.minTarget, h.type);
  const finalGoal = parseGraphVal(h.target, h.type);
  const step = Math.abs(parseFloat(String(h.growth.step))) || 1;
  const freqCount = parseInt(String(h.growth.freq), 10) || 7;
  const decreasing = current > finalGoal;
  let successes = 0;
  while (d <= target) {
    if (isHabitDay(d, h.freq)) {
      const log = data.logs[`${h.id}_${isoDate(d)}`];
      let ok = false;
      if (log && log.val !== 'skip') {
        const v = parseGraphVal(log.val, h.type);
        ok = h.type === 'check' ? v == 1 : decreasing ? v <= current : v >= current; // eslint-disable-line eqeqeq
      }
      if (ok && ++successes >= freqCount) {
        const change = h.growth.unit === 'perc' ? current * (step / 100) : step;
        current = decreasing ? Math.max(finalGoal, current - change) : Math.min(finalGoal, current + change);
        successes = 0;
      }
    }
    d.setDate(d.getDate() + 1);
    if (d > today) break;
  }
  return current;
}
export function checkStatus(data: ProFitData, h: ProFitHabit, val: unknown, dateStr: string, today = new Date()): boolean {
  if (val === 'skip') return false;
  const targetForDay = projectedTarget(data, h, dateStr ? parseDate(dateStr) : today, today);
  const v = parseGraphVal(val, h.type);
  if (h.type === 'check') return v == 1; // eslint-disable-line eqeqeq
  return parseGraphVal(h.minTarget, h.type) > parseGraphVal(h.target, h.type) ? v <= targetForDay : v >= targetForDay;
}
export function currentStreak(data: ProFitData, h: ProFitHabit, today = new Date()): number {
  let streak = 0; const d = new Date(today); const todayStr = isoDate(today);
  for (let i = 0; i < 2000; i++) {
    const ds = isoDate(d); const log = data.logs[`${h.id}_${ds}`];
    if (log) { if (log.val !== 'skip') { if (checkStatus(data, h, log.val, ds, today)) streak++; else break; } }
    else if (isHabitDay(d, h.freq) && ds !== todayStr) break;
    d.setDate(d.getDate() - 1);
  }
  return streak;
}
function bestStreak(data: ProFitData, h: ProFitHabit, today: Date): number {
  const dates = Object.keys(data.logs).filter((key) => key.startsWith(`${h.id}_`)).map((key) => key.slice(h.id.length + 1)).sort();
  if (!dates.length) return 0;
  let best = 0; let run = 0; const d = parseDate(dates[0]);
  while (d <= today) {
    const ds = isoDate(d); const log = data.logs[`${h.id}_${ds}`];
    if (log) { if (log.val !== 'skip') { if (checkStatus(data, h, log.val, ds, today)) { run++; best = Math.max(best, run); } else run = 0; } }
    else if (isHabitDay(d, h.freq) && ds !== isoDate(today)) run = 0;
    d.setDate(d.getDate() + 1);
  }
  return best;
}

function normalize(raw: unknown): ProFitData {
  const data = (raw && typeof raw === 'object' ? raw : {}) as ProFitData;
  return { ...data, groups: Array.isArray(data.groups) ? data.groups : [], habits: Array.isArray(data.habits) ? data.habits : [], logs: data.logs && typeof data.logs === 'object' ? data.logs : {} };
}
function findHabit(data: ProFitData, input: { habitId?: string; name?: string }): ProFitHabit {
  const habit = input.habitId ? data.habits.find((h) => h.id === input.habitId)
    : input.name ? data.habits.find((h) => h.name.toLowerCase() === String(input.name).trim().toLowerCase()) : undefined;
  if (!habit) throw new ToolError('NOT_FOUND', input.habitId ? `No habit with id ${input.habitId}` : 'Give habitId or the exact habit name');
  return habit;
}
function dayStatus(data: ProFitData, h: ProFitHabit, ds: string, today: Date): 'done' | 'missed' | 'skipped' | 'not_logged' | 'not_scheduled' {
  const log = data.logs[`${h.id}_${ds}`];
  if (log) return log.val === 'skip' ? 'skipped' : checkStatus(data, h, log.val, ds, today) ? 'done' : 'missed';
  return isHabitDay(parseDate(ds), h.freq) ? 'not_logged' : 'not_scheduled';
}
function habitView(data: ProFitData, h: ProFitHabit, today: Date) {
  const ds = isoDate(today);
  return {
    id: h.id, name: h.name, groupId: h.groupId, group: data.groups.find((g) => g.id === h.groupId)?.name ?? null, type: h.type,
    target: h.target ?? null, minTarget: h.minTarget ?? null, freq: h.freq ?? null, growth: h.growth ?? null,
    targetToday: projectedTarget(data, h, today, today), scheduledToday: isHabitDay(today, h.freq),
    today: dayStatus(data, h, ds, today), todayValue: data.logs[`${h.id}_${ds}`]?.val ?? null, currentStreak: currentStreak(data, h, today),
  };
}
function checkLogValue(h: ProFitHabit, value: unknown): unknown {
  if (value === 'skip') return 'skip';
  if (h.type === 'check') {
    if (value === true || value === 1 || value === '1') return 1;
    if (value === false || value === 0 || value === '0') return 0;
    throw new ToolError('INVALID_INPUT', 'Check habits take 1/true (done), 0/false (missed) or "skip"');
  }
  if (h.type === 'clock') {
    if (typeof value === 'string' && /^([01]?\d|2[0-3]):[0-5]\d$/.test(value)) { const [hh, mm] = value.split(':'); return `${hh.padStart(2, '0')}:${mm}`; }
    throw new ToolError('INVALID_INPUT', 'Clock habits take a time "HH:MM" or "skip"');
  }
  const number = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(number)) throw new ToolError('INVALID_INPUT', `${h.type} habits take a number or "skip"`);
  return String(number); // the app stores input values as strings
}
function formatClock(minutes: number): string { const m = Math.max(0, Math.round(minutes)); return `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`; }
function checkGroup(data: ProFitData, groupId: string | undefined): string {
  if (groupId === undefined) { if (!data.groups.length) throw new ToolError('NOT_FOUND', 'Create a group first (addGroup)'); return data.groups[0].id; }
  if (!data.groups.some((g) => g.id === groupId)) throw new ToolError('NOT_FOUND', `No group with id ${groupId}`);
  return groupId;
}
function uniqueId(prefix: 'h' | 'g', existing: Array<{ id: string }>, now: number): string {
  // The app derives a habit's creation date from its id ('h' + Date.now()); keep that format.
  let ts = now; while (existing.some((item) => item.id === `${prefix}${ts}`)) ts += 1;
  return `${prefix}${ts}`;
}

export const profitToolHandler: BuiltinToolHandler = async (tool, input, { data: store, now }) => {
  const today = new Date(now.getTime());
  const read = async () => normalize(await store.get(PROFIT_COLLECTION, PROFIT_KEY));
  const write = <T>(change: (data: ProFitData) => T): Promise<T> => {
    let result!: T;
    return store.update(PROFIT_COLLECTION, PROFIT_KEY, (current) => {
      const data = normalize(current);
      result = change(data);
      return data;
    }).then(() => result);
  };
  const dateOf = (value?: string) => (value ? isoDate(parseDate(value)) : isoDate(today));

  switch (tool) {
    case 'getSummary': {
      const data = await read(); const ds = dateOf(input.date);
      const day = data.habits.map((h) => ({ habitId: h.id, name: h.name, status: dayStatus(data, h, ds, today), value: data.logs[`${h.id}_${ds}`]?.val ?? null }));
      const count = (status: string) => day.filter((item) => item.status === status).length;
      return { date: ds, groups: data.groups.length, habits: data.habits.length, logs: Object.keys(data.logs).length, scheduled: day.filter((item) => item.status !== 'not_scheduled').length, done: count('done'), missed: count('missed'), skipped: count('skipped'), notLogged: count('not_logged'), day };
    }
    case 'listGroups': {
      const data = await read();
      return { groups: data.groups.map((g) => ({ ...g, habitCount: data.habits.filter((h) => h.groupId === g.id).length })) };
    }
    case 'listHabits': {
      const data = await read();
      return { habits: data.habits.filter((h) => !input.groupId || h.groupId === input.groupId).map((h) => habitView(data, h, today)) };
    }
    case 'getHabit': {
      const data = await read(); const h = findHabit(data, input);
      const recent: Array<Record<string, unknown>> = []; const d = new Date(today);
      for (let i = 0; i < 30; i++) { const ds = isoDate(d); const log = data.logs[`${h.id}_${ds}`]; recent.push({ date: ds, status: dayStatus(data, h, ds, today), value: log?.val ?? null, note: log?.note || '' }); d.setDate(d.getDate() - 1); }
      return { habit: { ...habitView(data, h, today), bestStreak: bestStreak(data, h, today) }, last30Days: recent };
    }
    case 'getLogs': {
      const data = await read();
      const to = dateOf(input.to); const fromDate = input.from ? parseDate(input.from) : (() => { const d = parseDate(to); d.setDate(d.getDate() - 29); return d; })();
      const from = isoDate(fromDate); if (from > to) throw new ToolError('INVALID_INPUT', 'from must not be after to');
      if (input.habitId) findHabit(data, { habitId: input.habitId });
      const byId = new Map(data.habits.map((h) => [h.id, h]));
      const entries = Object.entries(data.logs).map(([key, log]) => {
        const at = key.lastIndexOf('_'); return { habitId: key.slice(0, at), date: key.slice(at + 1), log };
      }).filter((item) => item.date >= from && item.date <= to && (!input.habitId || item.habitId === input.habitId) && byId.has(item.habitId))
        .sort((a, b) => (a.date === b.date ? a.habitId.localeCompare(b.habitId) : a.date < b.date ? -1 : 1));
      const limit = input.limit ?? 1000;
      return { from, to, total: entries.length, truncated: entries.length > limit, logs: entries.slice(0, limit).map(({ habitId, date, log }) => {
        const h = byId.get(habitId)!;
        return { habitId, habit: h.name, date, value: log.val, note: log.note || '', success: log.val === 'skip' ? null : checkStatus(data, h, log.val, date, today) };
      }) };
    }
    case 'getStats': {
      const data = await read(); const days = input.days ?? 30;
      const habits = input.habitId ? [findHabit(data, { habitId: input.habitId })] : data.habits;
      const stats = habits.map((h) => {
        let scheduled = 0, done = 0, missed = 0, skipped = 0, notLogged = 0; const d = new Date(today);
        for (let i = 0; i < days; i++) {
          const status = dayStatus(data, h, isoDate(d), today);
          if (status !== 'not_scheduled') scheduled++;
          if (status === 'done') done++; else if (status === 'missed') missed++; else if (status === 'skipped') skipped++; else if (status === 'not_logged') notLogged++;
          d.setDate(d.getDate() - 1);
        }
        const active = done + missed + notLogged;
        return { habitId: h.id, name: h.name, days, scheduled, done, missed, skipped, notLogged, successRate: active ? Math.round((done / active) * 1000) / 10 : null, currentStreak: currentStreak(data, h, today), bestStreak: bestStreak(data, h, today) };
      });
      return { stats };
    }
    case 'exportData': return read();
    case 'logHabit':
    case 'markDone':
      return write((data) => {
        const h = findHabit(data, { habitId: input.habitId }); const ds = dateOf(input.date);
        let value = input.value;
        if (tool === 'markDone' && value === undefined) {
          value = h.type === 'check' ? 1 : h.type === 'clock' ? formatClock(projectedTarget(data, h, parseDate(ds), today)) : projectedTarget(data, h, parseDate(ds), today);
        }
        const key = `${h.id}_${ds}`; const existing = data.logs[key];
        data.logs[key] = { val: checkLogValue(h, value), note: input.note !== undefined ? String(input.note) : existing?.note ?? '', ts: existing?.ts ?? now.getTime() };
        return { habitId: h.id, habit: h.name, date: ds, value: data.logs[key].val, status: dayStatus(data, h, ds, today), currentStreak: currentStreak(data, h, today) };
      });
    case 'clearLog':
      return write((data) => {
        const h = findHabit(data, { habitId: input.habitId }); const ds = dateOf(input.date); const key = `${h.id}_${ds}`;
        const existed = key in data.logs; delete data.logs[key];
        return { habitId: h.id, date: ds, removed: existed };
      });
    case 'addHabit':
      return write((data) => {
        const type = input.type ?? 'check';
        const habit: ProFitHabit = {
          id: uniqueId('h', data.habits, now.getTime()), groupId: checkGroup(data, input.groupId), name: String(input.name).trim(), type,
          minTarget: input.minTarget ?? (type === 'check' ? 0 : input.target ?? 1), target: input.target ?? 1,
          freq: { weekDays: input.freq?.weekDays ?? [], monthDays: input.freq?.monthDays ?? [] },
          growth: { enabled: !!input.growth?.enabled, freq: input.growth?.freq ?? 7, step: input.growth?.step ?? 1, unit: input.growth?.unit ?? 'abs' },
        };
        data.habits.push(habit);
        return { habit: habitView(data, habit, today) };
      });
    case 'updateHabit':
      return write((data) => {
        const h = findHabit(data, { habitId: input.habitId });
        if (input.groupId !== undefined) h.groupId = checkGroup(data, input.groupId);
        if (input.name !== undefined) h.name = String(input.name).trim();
        for (const field of ['type', 'target', 'minTarget'] as const) if (input[field] !== undefined) (h as any)[field] = input[field];
        if (input.freq !== undefined) h.freq = { weekDays: input.freq.weekDays ?? h.freq?.weekDays ?? [], monthDays: input.freq.monthDays ?? h.freq?.monthDays ?? [] };
        if (input.growth !== undefined) h.growth = { ...(h.growth ?? {}), ...input.growth };
        return { habit: habitView(data, h, today) };
      });
    case 'deleteHabit':
      return write((data) => {
        const h = findHabit(data, { habitId: input.habitId });
        data.habits = data.habits.filter((x) => x.id !== h.id);
        let logs = 0; for (const key of Object.keys(data.logs)) if (key.startsWith(`${h.id}_`)) { delete data.logs[key]; logs++; }
        return { deleted: h.id, name: h.name, logsRemoved: logs };
      });
    case 'addGroup':
      return write((data) => {
        const group = { id: uniqueId('g', data.groups, now.getTime()), name: String(input.name).trim(), color: input.color ?? '#3b82f6' };
        data.groups.push(group);
        return { group };
      });
    case 'updateGroup':
      return write((data) => {
        const group = data.groups.find((g) => g.id === input.groupId);
        if (!group) throw new ToolError('NOT_FOUND', `No group with id ${input.groupId}`);
        if (input.name !== undefined) group.name = String(input.name).trim();
        if (input.color !== undefined) group.color = input.color;
        return { group };
      });
    case 'deleteGroup':
      return write((data) => {
        const group = data.groups.find((g) => g.id === input.groupId);
        if (!group) throw new ToolError('NOT_FOUND', `No group with id ${input.groupId}`);
        const removed = data.habits.filter((h) => h.groupId === group.id);
        let logs = 0;
        for (const h of removed) for (const key of Object.keys(data.logs)) if (key.startsWith(`${h.id}_`)) { delete data.logs[key]; logs++; }
        data.habits = data.habits.filter((h) => h.groupId !== group.id);
        data.groups = data.groups.filter((g) => g.id !== group.id);
        return { deleted: group.id, habitsRemoved: removed.length, logsRemoved: logs };
      });
    default:
      throw new ToolError('TOOL_NOT_FOUND', `ProFit has no tool ${tool}`);
  }
};
