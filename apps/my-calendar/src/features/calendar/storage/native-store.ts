/*
 * The calendar's storage on the device.
 *
 * Inside my-App2.0 the page runs with NativeKit, and every event, subject and setting lives in
 * the app's native storage (Data/calendar/store), written by the same code the AI's calendar
 * tools use (bridge/calendar-store.js on top of bridge/nk-sharded-store.js). In a plain browser
 * (development) the same store format is kept in localStorage.
 *
 * This module is loaded on its own (a separate, lazily loaded chunk), so the first paint does
 * not wait for it.
 */
import "@bridge/nk-sharded-store.js";
import "@bridge/calendar-store.js";
import type { IEvent, ISubject, TReminder } from "@/features/calendar/interfaces";
import type { TCalendarView, TEventColor } from "@/features/calendar/types";

export interface StoredEvent {
	id: string;
	title: string;
	description: string;
	startDate: string;
	endDate: string;
	color: TEventColor;
	subjectId: string;
	subjectName?: string;
	reminder: TReminder;
	reminderSetAt?: string;
	createdAt?: string;
	updatedAt?: string;
	sample?: boolean;
}

export interface StoredSettings {
	badgeVariant?: "dot" | "colored";
	view?: TCalendarView;
	use24HourFormat?: boolean;
	startOfDayHour?: number;
	agendaModeGroupBy?: "date" | "color";
}

export interface CalendarDoc {
	version: number;
	events: StoredEvent[];
	subjects: ISubject[];
	settings: StoredSettings;
}

export interface ReminderReport {
	scheduled: number;
	cancelled: number;
	kept: number;
	permission: string;
	exact: boolean | null;
	/** Android: the app may be put to sleep / stopped by the battery saver (alarms then get dropped). */
	batteryOptimized?: boolean | null;
	/** Android: "alarm-clock" (AlarmManager.setAlarmClock) or "inexact-fallback". */
	alarmMode?: string | null;
	platform?: string | null;
	/** Alarms newly set that ring within 24 hours (the phone's Clock app can also take these). */
	alarmsSoon?: { eventId: string; title: string; at: number }[];
	errors: string[];
}

interface CalendarStoreApi {
	NO_SUBJECT: ISubject;
	newEventId: () => string;
	normalizeDoc: (raw: unknown) => CalendarDoc;
	create: (options: {
		nk: unknown;
		localStorage: Storage | null;
		seed: unknown[];
	}) => {
		load: () => Promise<{ status: string; data: CalendarDoc; native: boolean; unreadable?: boolean }>;
		save: (doc: CalendarDoc) => Promise<{ data: CalendarDoc; merged: boolean }>;
		native: boolean;
		readonly readOnly: boolean;
	};
	REMINDER_PREFIX: string;
	reconcile: (options: { nk: unknown; doc: CalendarDoc; interactive: boolean }) => Promise<ReminderReport>;
}

const api = (globalThis as unknown as { CalendarStore: CalendarStoreApi }).CalendarStore;

function nativeKit(): any {
	return (globalThis as any).NativeKit ?? null;
}

function safeLocalStorage(): Storage | null {
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/** A stored event -> the event the views use (with its subject resolved by id). */
export function toViewEvent(e: StoredEvent, subjects: ISubject[]): IEvent {
	const subject =
		subjects.find((s) => s.id === e.subjectId) ??
		(e.subjectId !== api.NO_SUBJECT.id && e.subjectName
			? { id: e.subjectId, name: e.subjectName }
			: api.NO_SUBJECT);
	return {
		id: e.id,
		title: e.title,
		description: e.description,
		startDate: e.startDate,
		endDate: e.endDate,
		color: e.color,
		subject,
		reminder: e.reminder,
		...(e.reminderSetAt ? { reminderSetAt: e.reminderSetAt } : {}),
		...(e.createdAt ? { createdAt: e.createdAt } : {}),
		...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
		...(e.sample ? { sample: true } : {}),
	};
}

/** A view event -> what is stored (the subject by id; its name is kept for a deleted subject). */
export function toStoredEvent(e: IEvent): StoredEvent {
	const subjectId = e.subject?.id || api.NO_SUBJECT.id;
	return {
		id: e.id,
		title: e.title,
		description: e.description ?? "",
		startDate: e.startDate,
		endDate: e.endDate,
		color: e.color,
		subjectId,
		...(subjectId !== api.NO_SUBJECT.id && e.subject?.name ? { subjectName: e.subject.name } : {}),
		reminder: e.reminder ?? "off",
		...(e.reminderSetAt && e.reminder && e.reminder !== "off" ? { reminderSetAt: e.reminderSetAt } : {}),
		...(e.createdAt ? { createdAt: e.createdAt } : {}),
		...(e.updatedAt ? { updatedAt: e.updatedAt } : {}),
		...(e.sample ? { sample: true } : {}),
	};
}

export const newEventId = (): string => api.newEventId();
export const normalizeDoc = (raw: unknown): CalendarDoc => api.normalizeDoc(raw);

let store: ReturnType<CalendarStoreApi["create"]> | null = null;

/** Opens the store (moving an older build's localStorage data into native storage once). */
export async function openCalendarStore(seed: IEvent[]) {
	store = api.create({
		nk: nativeKit(),
		localStorage: safeLocalStorage(),
		seed: seed.map(toStoredEvent),
	});
	return store.load();
}

/** Reads the store again (after the AI changed it). */
export async function reloadCalendarStore() {
	if (!store) throw new Error("The calendar store is not open");
	return store.load();
}

export async function saveCalendarDoc(doc: CalendarDoc) {
	if (!store) throw new Error("The calendar store is not open");
	return store.save(doc);
}

/** Makes the device's reminders and alarms match the events (asks for permission when needed). */
export async function syncReminders(
	doc: CalendarDoc,
	interactive: boolean,
	askNotifications = false,
): Promise<ReminderReport | null> {
	const nk = nativeKit();
	if (!nk) return null;
	return api.reconcile({ nk, doc, interactive, askNotifications } as Parameters<CalendarStoreApi["reconcile"]>[0]);
}

export interface NativeReminderStatus {
	nativeReminders: boolean;
	notificationsEnabled: boolean;
	channelEnabled: boolean;
	exact: boolean;
	batteryOptimized: boolean;
	manufacturer?: string;
	sdk?: number;
	last?: {
		result?: string;
		id?: string;
		at?: number;
		receiverId?: string;
		receiverAt?: number;
		schedId?: string;
		schedAt?: number;
		schedMode?: string;
		schedMadeAt?: number;
	};
	reminders: { id: string; title: string; at: number; mode?: string }[];
}

/** Android: what the Reminder status panel shows. null = the native reminder path is not there (browser, iOS, old build). */
export async function readReminderStatus(): Promise<NativeReminderStatus | null> {
	try {
		const nk = nativeKit();
		if (typeof nk?.alarms?.reminderStatus !== "function") return null;
		const status = await nk.alarms.reminderStatus();
		if (!status || status.nativeReminders !== true) return null;
		return { ...status, reminders: Array.isArray(status.reminders) ? status.reminders : [] };
	} catch (error) {
		console.warn("Could not read the reminder status", error);
		return null;
	}
}

export async function requestNotificationPermission() {
	try {
		await nativeKit()?.alarms?.requestNotificationAccess?.({ settingsFallback: true });
	} catch (error) {
		console.warn("Could not ask for the notification permission", error);
	}
}

export async function openNotificationSettings(channel = false) {
	try {
		await nativeKit()?.alarms?.openNotificationSettings?.({ channel });
	} catch (error) {
		console.warn("Could not open the notification settings", error);
	}
}

/** A native reminder one minute from now (not tied to any event): the quickest end-to-end check. */
export async function scheduleTestReminder(): Promise<number> {
	const nk = nativeKit();
	if (typeof nk?.alarms?.schedule !== "function") throw new Error("Native reminders are not available here");
	const at = Date.now() + 60_000;
	await nk.alarms.schedule({
		id: `${api.REMINDER_PREFIX}test`,
		title: "Test reminder",
		body: "If you can read this, reminders work while the app is closed.",
		at,
		kind: "reminder",
		repeatIntervalMinutes: 0,
		fullScreen: false,
		sound: "default",
		extra: { route: "calendar.html" },
	});
	return at;
}

/** Posts the notification immediately via the native ReminderNotifier (separates notification bugs from alarm bugs). */
export async function fireReminderNow() {
	const nk = nativeKit();
	if (typeof nk?.alarms?.fireReminderNow !== "function") throw new Error("Not available in this app build");
	return nk.alarms.fireReminderNow();
}

/** Opens Android's "Alarms & reminders" page for this app (exact alarms). */
export async function requestExactAlarms() {
	try {
		await nativeKit()?.alarms?.requestExactAccess?.();
	} catch (error) {
		console.warn("Could not open the exact alarm settings", error);
	}
}

/** Shows Android's "let the app run in the background" dialog (battery optimisation). */
export async function requestBatteryExemption() {
	try {
		await nativeKit()?.alarms?.requestBatteryExemption?.();
	} catch (error) {
		console.warn("Could not open the battery settings", error);
	}
}

export async function openAppSettings() {
	try {
		await nativeKit()?.permissions?.openAppSettings?.();
	} catch (error) {
		console.warn("Could not open the app settings", error);
	}
}

const BATTERY_ASKED_KEY = "myapp.calendar.batteryAsked.v1";
export function shouldAskBattery(): boolean {
	return safeLocalStorage()?.getItem(BATTERY_ASKED_KEY) !== "1";
}
export function markBatteryAsked() {
	try {
		safeLocalStorage()?.setItem(BATTERY_ASKED_KEY, "1");
	} catch {
		// ignore
	}
}

/** Whether this device can add an alarm to the phone's own Clock app (Android). */
export function canSetSystemAlarm(): boolean {
	const nk = nativeKit();
	return typeof nk?.alarms?.setSystemAlarm === "function" && /android/i.test(navigator.userAgent);
}

/**
 * Adds the event as an alarm in the phone's Clock app (Android AlarmClock.ACTION_SET_ALARM).
 * The Clock app only takes an hour and minute and rings the next time that hour comes, so this
 * is offered only for events within the next 24 hours. The Clock app owns the alarm afterwards:
 * editing or deleting the event does not change it.
 */
export async function setSystemAlarm(event: { title: string; startDate: string }, skipUi = false) {
	const nk = nativeKit();
	const at = new Date(event.startDate);
	return nk.alarms.setSystemAlarm({
		hour: at.getHours(),
		minute: at.getMinutes(),
		message: event.title.slice(0, 60),
		skipUi,
		vibrate: true,
	});
}

export function isNative(): boolean {
	return !!nativeKit()?.filesystem;
}
