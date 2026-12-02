import type { IEvent, ISubject } from "@/features/calendar/interfaces";
import type { TCalendarView } from "@/features/calendar/types";

/**
 * First-paint cache (stale-while-revalidate).
 *
 * The real calendar lives in native storage (native-store.ts): reading it needs the NativeKit
 * bridge, a lazily loaded chunk and several native file reads, so before this cache the page
 * showed an empty calendar until all of that finished and then everything appeared at once.
 *
 * This keeps a copy of what was on screen last time in localStorage, read synchronously before
 * React's first render. The copy is display-only: nothing is saved and no reminder is scheduled
 * from it. The native document replaces it as soon as it is read (a few hundred ms later), so a
 * change the AI made while the page was closed still shows up right after start.
 */
const KEY = "myapp.calendar.bootCache.v1";
/** Skip the cache for very large calendars instead of filling localStorage. */
const MAX_CHARS = 1_500_000;

export interface BootCache {
	settings: Record<string, unknown> & { view?: TCalendarView };
	subjects: ISubject[];
	events: IEvent[];
}

const isHiddenAgentCopy = () =>
	!!(globalThis as unknown as { NKBuiltinAgent?: { hidden?: boolean } }).NKBuiltinAgent?.hidden;

let memo: BootCache | null | undefined;
/** The text the cache was read from, to tell whether the native document changed anything. */
let rawText: string | null = null;
export const bootCacheRaw = () => rawText;

export function readBootCache(): BootCache | null {
	if (memo !== undefined) return memo;
	memo = null;
	try {
		if (isHiddenAgentCopy()) return memo;
		const raw = localStorage.getItem(KEY);
		if (!raw) return memo;
		rawText = raw;
		const data = JSON.parse(raw) as Partial<BootCache>;
		if (!data || !Array.isArray(data.events) || !Array.isArray(data.subjects)) return memo;
		const events = data.events.filter(
			(e): e is IEvent => !!e && typeof e.id === "string" && typeof e.startDate === "string" && typeof e.endDate === "string" && !!e.subject,
		);
		memo = { settings: data.settings && typeof data.settings === "object" ? data.settings : {}, subjects: data.subjects, events };
	} catch {
		memo = null;
	}
	return memo;
}

let writeTimer: ReturnType<typeof setTimeout> | null = null;

/** Saves what is on screen for the next start. Debounced and done when the browser is idle. */
export function writeBootCache(data: BootCache) {
	if (isHiddenAgentCopy()) return;
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = setTimeout(() => {
		writeTimer = null;
		const run = () => {
			try {
				const raw = JSON.stringify(data);
				if (raw.length > MAX_CHARS) localStorage.removeItem(KEY);
				else localStorage.setItem(KEY, raw);
			} catch {
				// quota or private mode: the cache is only an optimisation
			}
		};
		const idle = (globalThis as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
		if (idle) idle(run, { timeout: 2000 });
		else run();
	}, 400);
}

/** Writes a pending cache update right away (the page is being hidden or closed). */
export function flushBootCache(data: BootCache | null) {
	if (!data || isHiddenAgentCopy()) return;
	if (writeTimer) clearTimeout(writeTimer);
	writeTimer = null;
	try {
		const raw = JSON.stringify(data);
		if (raw.length <= MAX_CHARS) localStorage.setItem(KEY, raw);
	} catch {
		// ignore
	}
}

/**
 * The view that was open last time, in its own tiny key. It is written synchronously on every view
 * change (the first-paint cache above is written later, when the browser is idle, and could be lost
 * if the app is killed right after a switch), and read by the inline first-paint script in
 * calendar.html (native/boot-first-paint.js) and by React's first render, so both start with the
 * same view.
 */
const VIEW_KEY = "myapp.calendar.lastView";
const VIEWS: readonly TCalendarView[] = ["day", "week", "month", "year", "agenda"];
const isView = (v: unknown): v is TCalendarView => typeof v === "string" && (VIEWS as readonly string[]).includes(v);

export function readLastView(): TCalendarView | null {
	try {
		if (isHiddenAgentCopy()) return null;
		const v = localStorage.getItem(VIEW_KEY);
		return isView(v) ? v : null;
	} catch {
		return null;
	}
}

export function writeLastView(view: TCalendarView) {
	if (isHiddenAgentCopy()) return;
	try {
		localStorage.setItem(VIEW_KEY, view);
	} catch {
		// private mode: only the first-paint optimisation is lost
	}
}

/** The view to open with: last used, else what the cache saved, else the given default. */
export function initialView(fallback: TCalendarView): TCalendarView {
	const cached = readBootCache()?.settings?.view;
	return readLastView() ?? (isView(cached) ? cached : fallback);
}
