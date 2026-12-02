"use client";

import type React from "react";
import {
  createContext,
  startTransition,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import type { IEvent, ISubject } from "@/features/calendar/interfaces";
import { bootCacheRaw, flushBootCache, initialView, readBootCache, readLastView, writeBootCache, writeLastView, type BootCache } from "@/features/calendar/storage/boot-cache";
import type { TCalendarView, TEventColor } from "@/features/calendar/types";

interface ICalendarContext {
  selectedDate: Date;
  view: TCalendarView;
  setView: (view: TCalendarView) => void;
  agendaModeGroupBy: "date" | "color";
  setAgendaModeGroupBy: (groupBy: "date" | "color") => void;
  use24HourFormat: boolean;
  toggleTimeFormat: () => void;
  startOfDayHour: number;
  setStartOfDayHour: (newVal: number) => void;
  setSelectedDate: (date: Date | undefined) => void;
  selectedSubjectId: ISubject["id"] | "all";
  setSelectedSubjectId: (subjectId: ISubject["id"] | "all") => void;
  badgeVariant: "dot" | "colored";
  setBadgeVariant: (variant: "dot" | "colored") => void;
  selectedColors: TEventColor[];
  filterEventsBySelectedColors: (colors: TEventColor) => void;
  filterEventsBySelectedSubject: (subjectId: ISubject["id"] | "all") => void;
  subjects: ISubject[];
  /** Creates a subject (or returns the existing one with the same name). */
  addSubject: (name: string) => { subject: ISubject; created: boolean } | null;
  /** Deletes a subject; its events get "No subject". */
  removeSubject: (subjectId: ISubject["id"]) => void;
  /** Renames a subject (and the copy every event keeps). Names stay unique. */
  renameSubject: (subjectId: ISubject["id"], name: string) => { ok: boolean; error?: string };
  /** Deletes a subject. Its events move to `moveToId`, or get "No subject" when it is left out. */
  deleteSubject: (subjectId: ISubject["id"], moveToId?: ISubject["id"]) => void;
  /** Moves all events of `sourceIds` to `targetId` and deletes the sources. Returns how many events moved. */
  mergeSubjects: (sourceIds: ISubject["id"][], targetId: ISubject["id"]) => number;
  /** Events per subject id, counting every event (filters ignored). */
  subjectEventCounts: Record<string, number>;
  events: IEvent[];
  /** false until the saved events have been read from this device. */
  eventsLoaded: boolean;
  /** How many of the starter sample events are still in the calendar. */
  sampleEventCount: number;
  removeSampleEvents: () => void;
  addEvent: (event: IEvent) => void;
  updateEvent: (event: IEvent) => void;
  removeEvent: (eventId: string) => void;
  /** true when events are kept in the app's native storage (false in a plain browser). */
  nativeStorage: boolean;
  clearFilter: () => void;
}

interface CalendarSettings {
  badgeVariant: "dot" | "colored";
  view: TCalendarView;
  use24HourFormat: boolean;
  startOfDayHour: number;
  agendaModeGroupBy: "date" | "color";
}

export const MIN_SCROLL_HOUR = 0;
export const SUBJECT_NAME_MAX = 100;
export const NO_SUBJECT: ISubject = { id: "subject-none", name: "No subject" };

type StoreModule = typeof import("@/features/calendar/storage/native-store");
type NKAgent = { onRefresh?: (fn: (info: { topic: string }) => void) => void };

// With a fixed calendar height, having 16h on top
// of the frame allows to see the rest of the day
export const MAX_SCROLL_HOUR = 16;

const DEFAULT_SETTINGS: CalendarSettings = {
  badgeVariant: "colored",
  view: "day",
  use24HourFormat: true,
  startOfDayHour: 8,
  agendaModeGroupBy: "date",
};

const CalendarContext = createContext({} as ICalendarContext);

export function CalendarProvider({
  children,
  subjects: defaultSubjects,
  events,
  badge = "colored",
  view = "day",
}: {
  children: React.ReactNode;
  subjects: ISubject[];
  events: IEvent[];
  view?: TCalendarView;
  badge?: "dot" | "colored";
}) {

  // What was on screen last time (localStorage, read synchronously): shown on the first render
  // so the calendar appears immediately instead of empty-then-everything-at-once. Display only;
  // replaced by the native document as soon as it is read. See storage/boot-cache.ts.
  const [boot] = useState(readBootCache);

  // Settings are part of the calendar's native document (read with the events).
  const [rawSettings, setSettings] = useState<Partial<CalendarSettings>>(
    () => (boot?.settings as Partial<CalendarSettings> | undefined) ?? {},
  );

  const settings: CalendarSettings = {
    ...DEFAULT_SETTINGS,
    badgeVariant: badge,
    view: view,
    ...rawSettings,
  };

  const [badgeVariant, setBadgeVariantState] = useState<"dot" | "colored">(
    settings.badgeVariant,
  );
  // Starts with the view that was open last time (same value the inline first-paint script drew),
  // so nothing switches after hydration.
  const [currentView, setCurrentViewState] = useState<TCalendarView>(
    () => initialView(settings.view),
  );
  const [use24HourFormat, setUse24HourFormatState] = useState<boolean>(
    settings.use24HourFormat,
  );
  const [startOfDayHour, setStartOfDayHourState] = useState<number>(
    settings.startOfDayHour,
  );
  const [agendaModeGroupBy, setAgendaModeGroupByState] = useState<
    "date" | "color"
  >(settings.agendaModeGroupBy);

  const [selectedDate, setSelectedDate] = useState(new Date());
  const [selectedSubjectId, setSelectedSubjectId] = useState<ISubject["id"] | "all">(
    "all",
  );
  const [selectedColors, setSelectedColors] = useState<TEventColor[]>([]);

  // Events, subjects and settings live in the app's native storage (see storage/native-store.ts,
  // a separate lazily loaded chunk). Until they are read the calendar is empty.
  const [allEvents, setAllEvents] = useState<IEvent[]>(() => boot?.events ?? []);
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [nativeStorage, setNativeStorage] = useState(false);
  const [subjects, setSubjects] = useState<ISubject[]>(() =>
    boot?.subjects?.length ? boot.subjects : defaultSubjects,
  );
  const subjectsRef = useRef(subjects);
  subjectsRef.current = subjects;
  const allEventsRef = useRef(allEvents);
  allEventsRef.current = allEvents;
  const storeRef = useRef<StoreModule | null>(null);
  /** The document as last read or written, so a save only runs when something changed. */
  const lastSavedRef = useRef("");
  /** true after the user turned a reminder or alarm on: the next sync may ask for permission. */
  const askPermissionRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The debounced save waiting in saveTimerRef, so it can run at once when the page is hidden. */
  const pendingSaveRef = useRef<(() => void) | null>(null);
  const bootCacheRef = useRef<BootCache | null>(null);
  /** The first document read is compared with the first-paint cache once. */
  const bootCheckedRef = useRef(false);
  const viewAppliedRef = useRef(false);

  const applyDoc = (mod: StoreModule, doc: import("@/features/calendar/storage/native-store").CalendarDoc) => {
    lastSavedRef.current = JSON.stringify(doc);
    const events = doc.events.map((e) => mod.toViewEvent(e, doc.subjects));
    // First read after start: when the native document is exactly what the first-paint cache
    // already put on screen, keep the current state. Replacing it with equal-but-new objects
    // would re-render every view for nothing right after the first paint.
    if (!bootCheckedRef.current) {
      bootCheckedRef.current = true;
      const cached = bootCacheRaw();
      const next: BootCache = { settings: doc.settings as BootCache["settings"], subjects: doc.subjects, events };
      if (cached && cached === JSON.stringify(next)) {
        subjectsRef.current = doc.subjects;
        bootCacheRef.current = next;
        viewAppliedRef.current = true;
        return;
      }
    }
    subjectsRef.current = doc.subjects;
    setSubjects(doc.subjects);
    allEventsRef.current = events;
    setAllEvents(events);
    const s = doc.settings;
    setSettings(s);
    if (s.badgeVariant) setBadgeVariantState(s.badgeVariant);
    // The first read after start keeps the view that was open last time (it is written at once on
    // every switch; the native document may still hold the previous one if the app was killed
    // right after a switch). Later reads (the AI changed something) follow the document.
    const firstRead = !viewAppliedRef.current;
    viewAppliedRef.current = true;
    const last = firstRead ? readLastView() : null;
    if (last && last !== s.view) setSettings({ ...s, view: last });
    if (last) setCurrentViewState(last);
    else if (s.view) {
      setCurrentViewState(s.view);
      writeLastView(s.view);
    }
    if (typeof s.use24HourFormat === "boolean") setUse24HourFormatState(s.use24HourFormat);
    if (typeof s.startOfDayHour === "number") setStartOfDayHourState(s.startOfDayHour);
    if (s.agendaModeGroupBy) setAgendaModeGroupByState(s.agendaModeGroupBy);
    bootCacheRef.current = { settings: s as BootCache["settings"], subjects: doc.subjects, events };
    writeBootCache(bootCacheRef.current);
  };

  const reportReminders = (report: Awaited<ReturnType<StoreModule["syncReminders"]>>, interactive: boolean) => {
    if (!report || !interactive) return;
    const mod = storeRef.current;
    if (report.permission === "denied") {
      toast.error("Notifications are off for this app, so reminders and alarms cannot ring", {
        action: mod ? { label: "Settings", onClick: () => void mod.openAppSettings() } : undefined,
      });
    } else if (report.exact === false) {
      toast.warning("Allow \"Alarms & reminders\" for this app, or alarms may ring late or not at all while the app is closed", {
        duration: 10000,
        action: mod ? { label: "Allow", onClick: () => void mod.requestExactAlarms() } : undefined,
      });
    } else if (report.batteryOptimized && mod?.shouldAskBattery()) {
      // Phones from Xiaomi, Oppo, Vivo, Realme, Samsung… stop a "battery optimised" app when it is
      // swiped away, and a stopped app's alarms are dropped. Asked once per install, after the
      // user set a reminder; the button opens Android's own "allow background" dialog.
      mod.markBatteryAsked();
      toast.message("So alarms ring while the app is closed, let it run in the background", {
        duration: 12000,
        action: { label: "Allow", onClick: () => void mod.requestBatteryExemption() },
      });
    } else if (report.errors.length) toast.error("Could not set every reminder on this device");

    // The phone's own Clock app keeps an alarm even if this app is stopped by the phone. It only
    // takes an hour and minute, so it is offered for alarms within the next 24 hours.
    if (mod?.canSetSystemAlarm() && report.alarmsSoon?.length) {
      const soon = report.alarmsSoon[0];
      toast.message("Also set this alarm in the phone's Clock app?", {
        duration: 15000,
        action: {
          label: "Set in Clock",
          onClick: () =>
            void mod
              .setSystemAlarm({ title: soon.title, startDate: new Date(soon.at).toISOString() }, true)
              .then(() => toast.success("Alarm added to the Clock app"))
              .catch(() => toast.error("Could not set it in the Clock app")),
        },
      });
    }
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const mod = await import("@/features/calendar/storage/native-store");
        // The entry script is async, so it can run before the deferred NativeKit bridge. All
        // deferred scripts have run by DOMContentLoaded: open the native store only then.
        if (document.readyState === "loading") {
          await new Promise<void>((resolve) => document.addEventListener("DOMContentLoaded", () => resolve(), { once: true }));
        }
        if (cancelled) return;
        storeRef.current = mod;
        const result = await mod.openCalendarStore(events || []);
        if (cancelled) return;
        setNativeStorage(result.native);
        applyDoc(mod, result.data);
        if (result.status === "corrupt") toast.error("The saved calendar could not be read; nothing will be overwritten");
        if (result.unreadable) console.warn("Some old saved events could not be read; the old copy was kept");
        setEventsLoaded(true);
        // reminders set while the page was closed (by the AI, or before a reinstall) are re-checked
        mod.syncReminders(result.data, false, true).catch((error) => console.warn("Reminder sync failed", error));
      } catch (error) {
        console.warn("Could not open the calendar storage", error);
        toast.error("Could not open the calendar storage on this device");
      }
    })();
    // The AI changed the calendar (bridge/builtin-page-tools.ts): read the store again.
    const agent = (globalThis as unknown as { NKBuiltinAgent?: NKAgent }).NKBuiltinAgent;
    agent?.onRefresh?.(() => {
      const mod = storeRef.current;
      if (!mod) return;
      mod.reloadCalendarStore().then((result) => {
        if (!cancelled && result.status !== "corrupt") applyDoc(mod, result.data);
      }).catch((error) => console.warn("Could not reload the calendar", error));
    });
    return () => {
      cancelled = true;
    };
    // the sample events are only a first-start seed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every change (create, edit, drag, resize, delete, subjects, settings) is written to native
  // storage right after it (a short debounce groups a drag's steps), then reminders follow.
  useEffect(() => {
    const mod = storeRef.current;
    if (!eventsLoaded || !mod) return;
    const doc = mod.normalizeDoc({
      events: allEvents.map(mod.toStoredEvent),
      subjects,
      settings: rawSettings,
    });
    if (JSON.stringify(doc) === lastSavedRef.current) return;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    bootCacheRef.current = { settings: rawSettings as BootCache["settings"], subjects, events: allEvents };
    writeBootCache(bootCacheRef.current);
    const run = () => {
      saveTimerRef.current = null;
      pendingSaveRef.current = null;
      const interactive = askPermissionRef.current;
      askPermissionRef.current = false;
      mod.saveCalendarDoc(doc).then((result) => {
        lastSavedRef.current = JSON.stringify(result.data);
        // the AI changed something at the same moment: show the merged calendar
        if (result.merged) applyDoc(mod, result.data);
        return mod.syncReminders(result.data, interactive).then((report) => reportReminders(report, interactive));
      }).catch((error) => {
        console.warn("Could not save the calendar", error);
        toast.error("Could not save the calendar on this device");
      });
    };
    pendingSaveRef.current = run;
    saveTimerRef.current = setTimeout(run, 150);
  }, [allEvents, subjects, rawSettings, eventsLoaded]);

  // Leaving the page (switching app, the bottom nav, closing it) right after setting an alarm:
  // write and schedule now instead of after the debounce, so the alarm is on the device before
  // the WebView can be paused or killed.
  useEffect(() => {
    const flush = () => {
      if (saveTimerRef.current && pendingSaveRef.current) {
        clearTimeout(saveTimerRef.current);
        pendingSaveRef.current();
      }
      flushBootCache(bootCacheRef.current);
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  const saveSubjects = (next: ISubject[]) => {
    subjectsRef.current = next;
    setSubjects(next);
  };

  const cleanName = (rawName: string) =>
    rawName.replace(/\s+/g, " ").trim().slice(0, SUBJECT_NAME_MAX);
  const sameName = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();

  /** Number of events (all of them, not just the filtered ones) per subject id. */
  const subjectEventCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const e of allEvents) counts[e.subject.id] = (counts[e.subject.id] ?? 0) + 1;
    return counts;
  }, [allEvents]);

  const addSubject = (rawName: string) => {
    const name = cleanName(rawName);
    if (!name) return null;
    const list = subjectsRef.current;
    const existing = list.find((t) => sameName(t.name, name));
    if (existing) return { subject: existing, created: false };
    // Re-creating a deleted subject reconnects the events that still carry it.
    const orphan = allEventsRef.current.find(
      (e) =>
        e.subject.id !== NO_SUBJECT.id &&
        sameName(e.subject.name, name) &&
        !list.some((t) => t.id === e.subject.id),
    )?.subject;
    const subject: ISubject = orphan ? { id: orphan.id, name, custom: true } : {
      id: `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      custom: true,
    };
    saveSubjects([...list, subject]);
    return { subject, created: true };
  };

  /** Moves every event of the given subjects to `to` (a subject, or no subject). */
  const reassignEvents = (fromIds: string[], to: ISubject) => {
    const from = new Set(fromIds);
    const target: ISubject = { id: to.id, name: to.name, ...(to.custom ? { custom: true } : {}) };
    setAllEvents((prev) =>
      prev.map((e) => (from.has(e.subject.id) ? { ...e, subject: target } : e)),
    );
  };

  const renameSubject: ICalendarContext["renameSubject"] = (subjectId, rawName) => {
    const name = cleanName(rawName);
    if (!name) return { ok: false, error: "Name cannot be empty" };
    const list = subjectsRef.current;
    const subject = list.find((t) => t.id === subjectId);
    if (!subject) return { ok: false, error: "Subject not found" };
    const clash = list.find((t) => t.id !== subjectId && sameName(t.name, name));
    if (clash) return { ok: false, error: `"${clash.name}" already exists. Use Merge to join them.` };
    if (subject.name === name) return { ok: true };
    saveSubjects(list.map((t) => (t.id === subjectId ? { ...t, name } : t)));
    // events keep a copy of the subject: update their name too
    setAllEvents((prev) =>
      prev.map((e) => (e.subject.id === subjectId ? { ...e, subject: { ...e.subject, name } } : e)),
    );
    return { ok: true };
  };

  const deleteSubject: ICalendarContext["deleteSubject"] = (subjectId, moveToId) => {
    const list = subjectsRef.current;
    if (!list.some((t) => t.id === subjectId)) return;
    const target = moveToId ? list.find((t) => t.id === moveToId && t.id !== subjectId) : undefined;
    reassignEvents([subjectId], target ?? NO_SUBJECT);
    saveSubjects(list.filter((t) => t.id !== subjectId));
    if (selectedSubjectId === subjectId) setSelectedSubjectId(target ? target.id : "all");
  };

  const mergeSubjects: ICalendarContext["mergeSubjects"] = (sourceIds, targetId) => {
    const list = subjectsRef.current;
    const target = list.find((t) => t.id === targetId);
    const sources = sourceIds.filter((id) => id !== targetId && list.some((t) => t.id === id));
    if (!target || sources.length === 0) return 0;
    const moved = allEventsRef.current.filter((e) => sources.includes(e.subject.id)).length;
    reassignEvents(sources, target);
    saveSubjects(list.filter((t) => !sources.includes(t.id)));
    if (sources.includes(selectedSubjectId)) setSelectedSubjectId(target.id);
    return moved;
  };

  /** Kept for the filter's quick × button: events become "No subject". */
  const removeSubject = (subjectId: ISubject["id"]) => deleteSubject(subjectId);

  // Subject and colour filters work together.
  const filteredEvents = useMemo(
    () =>
      allEvents.filter(
        (event) =>
          (selectedSubjectId === "all" || event.subject?.id === selectedSubjectId) &&
          (selectedColors.length === 0 ||
            selectedColors.includes(event.color || "blue")),
      ),
    [allEvents, selectedSubjectId, selectedColors],
  );

  const updateSettings = (newPartialSettings: Partial<CalendarSettings>) => {
    setSettings((prev) => ({
      ...prev,
      ...newPartialSettings,
    }));
  };

  const setBadgeVariant = (variant: "dot" | "colored") => {
    setBadgeVariantState(variant);
    updateSettings({ badgeVariant: variant });
  };

  // A view switch is a transition: React renders the new view without
  // blocking input, and the tabs show the choice at once (see view-tabs.tsx).
  const setView = (newView: TCalendarView) => {
    writeLastView(newView);
    startTransition(() => {
      setCurrentViewState(newView);
      updateSettings({ view: newView });
    });
  };

  const toggleTimeFormat = () => {
    const newValue = !use24HourFormat;
    setUse24HourFormatState(newValue);
    updateSettings({ use24HourFormat: newValue });
  };

  const setStartOfDayHour = (newVal: number) => {
    if (!isNaN(newVal) && newVal >= MIN_SCROLL_HOUR && newVal <= MAX_SCROLL_HOUR) {
      setStartOfDayHourState(newVal);
      updateSettings({ startOfDayHour: newVal });
    }
  };


  const setAgendaModeGroupBy = (groupBy: "date" | "color") => {
    setAgendaModeGroupByState(groupBy);
    updateSettings({ agendaModeGroupBy: groupBy });
  };

  const filterEventsBySelectedColors = (color: TEventColor) => {
    setSelectedColors((prev) =>
      prev.includes(color) ? prev.filter((c) => c !== color) : [...prev, color],
    );
  };

  const filterEventsBySelectedSubject = (subjectId: ISubject["id"] | "all") => {
    setSelectedSubjectId(subjectId);
  };

  const handleSelectDate = (date: Date | undefined) => {
    if (!date) return;
    setSelectedDate(date);
  };

  /** Stamps when a reminder / alarm was turned on, and asks for permission on the next sync. */
  const withReminderStamp = (next: IEvent, prev: IEvent | undefined): IEvent => {
    const reminder = next.reminder ?? "off";
    const nowIso = new Date().toISOString();
    if (reminder === "off") {
      const { reminderSetAt: _r, ...rest } = next;
      return { ...rest, reminder };
    }
    const changed = !prev || prev.reminder !== reminder || prev.startDate !== next.startDate;
    if (changed) askPermissionRef.current = true;
    const keepStamp = prev && prev.reminder === reminder && prev.reminderSetAt;
    return { ...next, reminder, reminderSetAt: keepStamp ? prev.reminderSetAt : nowIso };
  };

  const addEvent = (event: IEvent) => {
    const mod = storeRef.current;
    if (!event || typeof event.title !== "string" || Number.isNaN(new Date(event.startDate).getTime())) {
      throw new Error("Invalid event");
    }
    const nowIso = new Date().toISOString();
    setAllEvents((prev) => {
      // never let two events share an id (edit/delete/drag find events by id)
      const id = !event.id || prev.some((e) => e.id === event.id)
        ? (mod ? mod.newEventId() : `evt-${Date.now().toString(36)}`)
        : event.id;
      const { sample: _sample, ...rest } = event;
      return [...prev, withReminderStamp({ ...rest, id, createdAt: nowIso, updatedAt: nowIso }, undefined)];
    });
  };

  const updateEvent = (event: IEvent) => {
    if (!event || typeof event.title !== "string" || Number.isNaN(new Date(event.startDate).getTime())) {
      throw new Error("Invalid event");
    }
    // an event the user changed is theirs now, not a sample
    const { sample: _sample, ...updated } = event;
    setAllEvents((prev) =>
      prev.map((e) =>
        e.id === event.id ? withReminderStamp({ ...updated, updatedAt: new Date().toISOString() }, e) : e,
      ),
    );
  };

  const removeEvent = (eventId: string) => {
    setAllEvents((prev) => prev.filter((e) => e.id !== eventId));
  };

  const sampleEventCount = useMemo(
    () => allEvents.filter((e) => e.sample).length,
    [allEvents],
  );

  const removeSampleEvents = () => {
    setAllEvents((prev) => prev.filter((e) => !e.sample));
  };

  const clearFilter = () => {
    setSelectedColors([]);
    setSelectedSubjectId("all");
  };

  const value = {
    selectedDate,
    setSelectedDate: handleSelectDate,
    selectedSubjectId,
    setSelectedSubjectId,
    badgeVariant,
    setBadgeVariant,
    subjects,
    addSubject,
    removeSubject,
    renameSubject,
    deleteSubject,
    mergeSubjects,
    subjectEventCounts,
    selectedColors,
    filterEventsBySelectedColors,
    filterEventsBySelectedSubject,
    events: filteredEvents,
    eventsLoaded,
    sampleEventCount,
    removeSampleEvents,
    view: currentView,
    use24HourFormat,
    toggleTimeFormat,
    startOfDayHour,
    setStartOfDayHour,
    setView,
    agendaModeGroupBy,
    setAgendaModeGroupBy,
    addEvent,
    updateEvent,
    removeEvent,
    clearFilter,
    nativeStorage,
  };

  return (
    <CalendarContext.Provider value={value}>
      {children}
    </CalendarContext.Provider>
  );
}

export function useCalendar(): ICalendarContext {
  const context = useContext(CalendarContext);
  if (!context)
    throw new Error("useCalendar must be used within a CalendarProvider.");
  return context;
}
