import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

// Calendar "Reminder" mode must use the native AlarmManager store (same as Alarm) on Android, with
// Capacitor local notifications only as a fallback and never both for one event.
const storeSource = fs.readFileSync(path.join(__dirname, "../bridge/calendar-store.js"), "utf8");
const read = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const JAVA = "plugins/custom-native/android/src/main/java/dev/nativekit/custom/";

function loadStore(): any {
	const ctx: any = {};
	ctx.globalThis = ctx;
	vm.runInNewContext(storeSource, ctx);
	return ctx.CalendarStore;
}

const NOW = Date.parse("2026-12-02T10:00:00Z");
const iso = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function doc(events: any[]) {
	return { version: 3, subjects: [], settings: {}, events: events.map((e) => ({ subjectId: "subject-none", color: "blue", endDate: e.startDate, ...e })) };
}

function fakeNk(options: { nativeReminders?: boolean; platform?: string; failReminderSchedule?: boolean; listFails?: boolean } = {}) {
	const platform = options.platform ?? "android";
	const alarms = new Map<string, any>();
	const notifs = new Map<number, any>();
	const calls = { alarmSchedule: [] as any[], alarmCancel: [] as string[], notifSchedule: [] as any[], notifCancel: [] as number[] };
	const nk: any = {
		notifications: {
			check: async () => ({ display: "granted" }),
			request: async () => ({ display: "granted" }),
			createChannel: async () => ({}),
			pending: async () => ({ notifications: [...notifs.values()] }),
			schedule: async (items: any[]) => { for (const i of items) { notifs.set(i.id, i); calls.notifSchedule.push(i); } },
			cancel: async (ids: number[]) => { for (const id of ids) { notifs.delete(id); calls.notifCancel.push(id); } },
		},
		alarms: {
			capabilities: async () => ({ platform, exact: true, mode: "alarm-clock", ...(options.nativeReminders === false ? {} : { nativeReminders: true }) }),
			requestExactAccess: async () => ({ exact: true }),
			list: async () => { if (options.listFails) throw new Error("list failed"); return { alarms: [...alarms.values()] }; },
			schedule: async (item: any) => {
				if (options.failReminderSchedule && item.kind === "reminder") throw new Error("boom");
				calls.alarmSchedule.push(item);
				alarms.set(item.id, { ...item, platformMode: "alarm-clock", exact: true });
				return item;
			},
			cancel: async (id: string) => { alarms.delete(id); calls.alarmCancel.push(id); },
		},
	};
	return { nk, alarms, notifs, calls };
}

const run = (store: any, nk: any, events: any[]) => store.reconcile({ nk, doc: doc(events), now: () => NOW, interactive: false });

describe("calendar reminders through the native alarm store", () => {
	it("schedules a Reminder as a native kind=reminder item and nothing through Capacitor", async () => {
		const store = loadStore();
		const f = fakeNk();
		const report = await run(store, f.nk, [{ id: "evt-1", title: "Maths", startDate: iso(30), reminder: "reminder" }]);
		expect(f.calls.alarmSchedule).toHaveLength(1);
		const item = f.calls.alarmSchedule[0];
		expect(item.id).toBe("calendar-rem:evt-1");
		expect(item.kind).toBe("reminder");
		expect(item.fullScreen).toBe(false);
		expect(item.at).toBe(NOW + 30 * 60_000);
		expect(item.extra.calendarEventId).toBe("evt-1");
		expect(item.extra.route).toBe("calendar.html");
		expect(f.calls.notifSchedule).toHaveLength(0);
		expect(report.nativeReminders).toBe(true);
		expect(report.errors).toEqual([]);
	});

	it("keeps Alarm as a full-screen alarm without a kind and does not mix the two", async () => {
		const store = loadStore();
		const f = fakeNk();
		await run(store, f.nk, [
			{ id: "a", title: "Wake", startDate: iso(60), reminder: "alarm" },
			{ id: "r", title: "Note", startDate: iso(61), reminder: "reminder" },
		]);
		const byId = Object.fromEntries(f.calls.alarmSchedule.map((i: any) => [i.id, i]));
		expect(byId["calendar-evt:a"].fullScreen).toBe(true);
		expect(byId["calendar-evt:a"].kind).toBeUndefined();
		expect(byId["calendar-rem:r"].kind).toBe("reminder");
		// Second run: both kept, nothing cancelled (the alarm step must not delete the reminder).
		const again = await run(store, f.nk, [
			{ id: "a", title: "Wake", startDate: iso(60), reminder: "alarm" },
			{ id: "r", title: "Note", startDate: iso(61), reminder: "reminder" },
		]);
		expect(again.scheduled).toBe(0);
		expect(again.cancelled).toBe(0);
		expect(again.kept).toBe(2);
	});

	it("re-schedules on edit, cancels when turned off or deleted", async () => {
		const store = loadStore();
		const f = fakeNk();
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
		const moved = await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(45), reminder: "reminder" }]);
		expect(moved.scheduled).toBe(1);
		expect(f.alarms.get("calendar-rem:e").at).toBe(NOW + 45 * 60_000);
		const off = await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(45), reminder: "off" }]);
		expect(off.cancelled).toBe(1);
		expect(f.alarms.size).toBe(0);
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(45), reminder: "reminder" }]);
		const deleted = await run(store, f.nk, []);
		expect(deleted.cancelled).toBe(1);
		expect(f.alarms.size).toBe(0);
	});

	it("switching Reminder to Alarm swaps the native item", async () => {
		const store = loadStore();
		const f = fakeNk();
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "alarm" }]);
		expect([...f.alarms.keys()]).toEqual(["calendar-evt:e"]);
	});

	it("skips past events", async () => {
		const store = loadStore();
		const f = fakeNk();
		await run(store, f.nk, [{ id: "p", title: "Past", startDate: iso(-5), reminder: "reminder" }]);
		expect(f.calls.alarmSchedule).toHaveLength(0);
		expect(f.calls.notifSchedule).toHaveLength(0);
	});

	it("migrates an old Capacitor notification away so the event never fires twice", async () => {
		const store = loadStore();
		const f = fakeNk();
		f.notifs.set(1100000007, { id: 1100000007, extra: { nkSourceApp: "com.akib.calendar", calendarEventId: "e", calendarSig: "old" } });
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
		expect(f.calls.notifCancel).toContain(1100000007);
		expect(f.notifs.size).toBe(0);
		expect(f.alarms.has("calendar-rem:e")).toBe(true);
	});

	it("falls back to Capacitor when the native schedule fails", async () => {
		const store = loadStore();
		const f = fakeNk({ failReminderSchedule: true });
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
		expect(f.calls.notifSchedule).toHaveLength(1);
		expect(f.calls.notifSchedule[0].extra.calendarEventId).toBe("e");
	});

	it("falls back to Capacitor when the native list is unreadable", async () => {
		const store = loadStore();
		const f = fakeNk({ listFails: true });
		await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
		expect(f.calls.notifSchedule).toHaveLength(1);
	});

	it("uses Capacitor on iOS or an older native build without nativeReminders", async () => {
		const store = loadStore();
		for (const opts of [{ platform: "ios" }, { nativeReminders: false }]) {
			const f = fakeNk(opts);
			await run(store, f.nk, [{ id: "e", title: "A", startDate: iso(30), reminder: "reminder" }]);
			expect(f.calls.alarmSchedule).toHaveLength(0);
			expect(f.calls.notifSchedule).toHaveLength(1);
		}
	});
});

describe("native reminder plumbing (source checks)", () => {
	it("AlarmReceiver sends reminders to a notification, not the ringing service", () => {
		const receiver = read(`${JAVA}AlarmReceiver.java`);
		const reminderBranch = receiver.indexOf("KIND_REMINDER");
		expect(reminderBranch).toBeGreaterThan(-1);
		expect(reminderBranch).toBeLessThan(receiver.indexOf("startForegroundService"));
		expect(receiver).toContain("ReminderNotifier.post(context, id, alarm)");
		expect(receiver).toContain("scheduler.onFiredOccurrence(id, storedAt)");
	});

	it("ReminderNotifier has its own high-importance channel and a tap intent", () => {
		const n = read(`${JAVA}ReminderNotifier.java`);
		expect(n).toContain('CHANNEL_ID = "nativekit_event_reminders"');
		expect(n).toContain("IMPORTANCE_HIGH");
		expect(n).toContain("setSound(");
		expect(n).toContain("enableVibration(true)");
		expect(n).toContain("PendingIntent.getActivity");
		expect(n).not.toContain("setFullScreenIntent");
		expect(n).not.toContain("FLAG_INSISTENT");
		expect(n).not.toContain("AlarmService");
	});

	it("the scheduler persists, restores after boot and shows missed reminders", () => {
		const s = read(`${JAVA}AlarmScheduler.java`);
		expect(s).toContain("setAlarmClock");
		expect(s).toContain("setExactAndAllowWhileIdle");
		// A missed one-shot reminder is shown late, at most once (the two-phase
		// occurrence state dedupes it against the receiver and the backup alarm),
		// and app start re-arms everything through restoreAll().
		const restore = s.slice(s.indexOf("void restoreAll()"), s.indexOf("List<JSONObject> list()"));
		expect(restore).toContain("AlarmDiag.beginAttempt(context, id, at");
		expect(restore).toContain("ReminderNotifier.post(context, id, alarm)");
		expect(restore.indexOf("beginAttempt")).toBeLessThan(restore.indexOf("ReminderNotifier.post"));
		const boot = read(`${JAVA}BootReceiver.java`);
		expect(boot).toContain('restoreAll("boot:" + action)');
		expect(boot).toContain("ACTION_TIMEZONE_CHANGED");
		expect(boot).toContain("ACTION_TIME_CHANGED");
		const manifest = read("plugins/custom-native/android/src/main/AndroidManifest.xml");
		expect(manifest).toContain("android.intent.action.TIMEZONE_CHANGED");
		expect(manifest).toContain("android.intent.action.TIME_SET");
	});

	it("the plugin accepts kind and announces nativeReminders", () => {
		const p = read(`${JAVA}NativeKitCustomPlugin.java`);
		expect(p).toContain('alarm.put("kind"');
		expect(p).toContain('result.put("nativeReminders", true)');
	});

	it("MainActivity opens the tapped reminder's page", () => {
		const m = read("android/app/src/main/java/com/myapp/suite/MainActivity.java");
		expect(m).toContain('getStringExtra("nkRoute")');
		expect(m).toContain("onNewIntent");
	});
});
