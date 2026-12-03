/*
 * Note reminders as native alarms (NativeKit.alarms -> NativeKitCustom,
 * Android AlarmManager + notifications). They ring even when the app is
 * closed, unlike the web Notification / service worker path, which does not
 * exist in the Android webview.
 *
 * Each reminder gets its next few occurrences armed as separate native alarms
 * (id "nb-reminder:<reminderId>:<n>"). The set is reconciled every time the
 * reminders change and whenever the notebook comes back to the foreground,
 * so repeating reminders keep getting re-armed.
 */
import { CronosExpression } from "cronosjs";
import type { Reminder } from "@notesnook/core";
import { getNativeKit } from "./bridge";

const PREFIX = "nb-reminder:";
const OCCURRENCES = 6;
const ROUTE = "my-note.html";
let askedPermission = false;

export function canUseNativeAlarms() {
  return !!getNativeKit()?.alarms?.schedule;
}

type Wanted = {
  id: string;
  reminderId: string;
  title: string;
  body: string;
  at: number;
  urgent: boolean;
  silent: boolean;
  sig: string;
};

function nextDates(cron: string, count: number): number[] {
  try {
    return CronosExpression.parse(cron)
      .nextNDates(new Date(), count)
      .map((date) => date.getTime());
  } catch (error) {
    console.error("Invalid reminder schedule", cron, error);
    return [];
  }
}

export function plan(
  reminder: Reminder,
  cron: string,
  key = reminder.id,
  count = reminder.mode === "once" ? 1 : OCCURRENCES
): Wanted[] {
  const now = Date.now();
  return nextDates(cron, count)
    .filter((at) => at > now)
    .map((at, index) => {
      const wanted = {
        id: `${PREFIX}${key}:${index}`,
        reminderId: reminder.id,
        title: reminder.title || "Reminder",
        body: reminder.description || "",
        at,
        urgent: reminder.priority === "urgent",
        silent: reminder.priority === "silent",
        sig: ""
      };
      wanted.sig = [
        wanted.at,
        wanted.title,
        wanted.body,
        reminder.priority
      ].join("|");
      return wanted;
    });
}

export async function requestNativeReminderAccess() {
  askedPermission = false;
  await ensurePermission();
}

async function ensurePermission() {
  if (askedPermission) return;
  askedPermission = true;
  const nk = getNativeKit();
  try {
    await nk.alarms.requestNotificationAccess?.({ settingsFallback: false });
  } catch {
    // the user may refuse; alarms are still armed
  }
  try {
    const caps = await nk.alarms.capabilities?.();
    if (caps && caps.exact === false) await nk.alarms.requestExactAccess?.();
  } catch {
    // optional
  }
}

/** Makes the native alarms match `wanted` exactly. */
export async function syncNativeAlarms(wanted: Wanted[], enabled: boolean) {
  const nk = getNativeKit();
  if (!nk?.alarms) return;
  if (enabled && wanted.length) await ensurePermission();

  let existing: Array<{ id: string; extra?: Record<string, unknown> }> = [];
  try {
    const listed = await nk.alarms.list();
    existing = Array.isArray(listed) ? listed : listed?.alarms || [];
  } catch (error) {
    console.error("Could not list native alarms", error);
  }
  const mine = new Map(
    existing
      .filter((alarm) => typeof alarm?.id === "string" && alarm.id.startsWith(PREFIX))
      .map((alarm) => [alarm.id, alarm])
  );
  const keep = new Set<string>();

  if (enabled) {
    for (const item of wanted) {
      keep.add(item.id);
      const have = mine.get(item.id);
      if (have && have.extra?.notebookSig === item.sig) continue;
      try {
        const alarm: Record<string, unknown> = {
          id: item.id,
          title: item.title,
          body: item.body,
          at: item.at,
          repeatIntervalMinutes: 0,
          fullScreen: item.urgent,
          sound: item.silent ? "none" : "default",
          extra: {
            route: ROUTE,
            notebookReminderId: item.reminderId,
            notebookSig: item.sig
          }
        };
        if (!item.urgent) alarm.kind = "reminder";
        await nk.alarms.schedule(alarm);
      } catch (error) {
        console.error("Could not schedule reminder", item.id, error);
      }
    }
  }

  for (const id of mine.keys()) {
    if (keep.has(id)) continue;
    await nk.alarms.cancel(id).catch(() => undefined);
  }
}
