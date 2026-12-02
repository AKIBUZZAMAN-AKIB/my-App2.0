"use client";

import { isSameDay, parseISO } from "date-fns";
import { lazy, Suspense, useMemo } from "react";
import type { IEvent } from "@/features/calendar/interfaces";
import { useCalendar } from "@/features/calendar/contexts/calendar-context";
import { DayViewSkeleton } from "@/features/calendar/skeletons/day-view-skeleton";
import { MonthViewSkeleton } from "@/features/calendar/skeletons/month-view-skeleton";
import { WeekViewSkeleton } from "@/features/calendar/skeletons/week-view-skeleton";
import { YearViewSkeleton } from "@/features/calendar/skeletons/year-view-skeleton";
import type { TCalendarView } from "@/features/calendar/types";

// Each view is its own chunk: only the view on screen is loaded, the others when first opened.
// The loaders are cached so preloadView() (called from main.tsx before React renders, with the
// view saved last time) and React.lazy share one request.
const viewLoaders = {
  agenda: () => import("@/features/calendar/views/agenda-view/agenda-events"),
  month: () => import("@/features/calendar/views/month-view/calendar-month-view"),
  day: () => import("@/features/calendar/views/week-and-day-view/calendar-day-view"),
  week: () => import("@/features/calendar/views/week-and-day-view/calendar-week-view"),
  year: () => import("@/features/calendar/views/year-view/calendar-year-view"),
} satisfies Record<TCalendarView, () => Promise<unknown>>;
const viewPromises: Partial<Record<TCalendarView, Promise<unknown>>> = {};
function loadView<K extends TCalendarView>(view: K): ReturnType<(typeof viewLoaders)[K]> {
  const cached = viewPromises[view];
  if (cached) return cached as ReturnType<(typeof viewLoaders)[K]>;
  const promise = viewLoaders[view]().catch((error) => {
    delete viewPromises[view];
    throw error;
  }) as ReturnType<(typeof viewLoaders)[K]>;
  viewPromises[view] = promise;
  return promise;
}

/** Starts downloading a view's chunk now (no render needed). */
export function preloadView(view: TCalendarView) {
  if (view in viewLoaders) loadView(view).catch(() => {});
}

const AgendaEvents = lazy(() => loadView("agenda").then((m) => ({ default: m.AgendaEvents })));
const CalendarMonthView = lazy(() => loadView("month").then((m) => ({ default: m.CalendarMonthView })));
const CalendarDayView = lazy(() => loadView("day").then((m) => ({ default: m.CalendarDayView })));
const CalendarWeekView = lazy(() => loadView("week").then((m) => ({ default: m.CalendarWeekView })));
const CalendarYearView = lazy(() => loadView("year").then((m) => ({ default: m.CalendarYearView })));

/** Shown while a view's chunk loads: the view's own skeleton instead of an empty area. */
function ViewSkeleton({ view }: { view: TCalendarView }) {
  if (view === "month") return <MonthViewSkeleton />;
  if (view === "week") return <WeekViewSkeleton />;
  if (view === "year") return <YearViewSkeleton />;
  if (view === "agenda") return <AgendaSkeleton />;
  return <DayViewSkeleton />;
}

function AgendaSkeleton() {
  return (
    <div className="flex flex-col gap-3 p-4" aria-busy="true">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="h-14 w-full animate-pulse rounded-md bg-muted" />
      ))}
    </div>
  );
}

export function CalendarBody() {
  const { view, events } = useCalendar();

  // Split once per events change, not on every render of the body.
  const { singleDayEvents, multiDayEvents } = useMemo(() => {
    const single: IEvent[] = [];
    const multi: IEvent[] = [];
    for (const event of events) {
      if (isSameDay(parseISO(event.startDate), parseISO(event.endDate))) single.push(event);
      else multi.push(event);
    }
    return { singleDayEvents: single, multiDayEvents: multi };
  }, [events]);

  return (
    <div
      data-calendar-body
      className="relative h-full w-full overflow-x-hidden overflow-y-auto overscroll-contain transition-opacity duration-150 data-[pending=true]:opacity-60"
    >
      {/* keyed by view: a short CSS fade (GPU, no JS animation) when the view changes */}
      <Suspense fallback={<ViewSkeleton view={view} />}>
      <div key={view} data-view={view} className="h-full animate-view-in">
        {view === "month" && (
          <CalendarMonthView singleDayEvents={singleDayEvents} multiDayEvents={multiDayEvents} />
        )}
        {view === "week" && (
          <CalendarWeekView singleDayEvents={singleDayEvents} multiDayEvents={multiDayEvents} />
        )}
        {view === "day" && (
          <CalendarDayView singleDayEvents={singleDayEvents} multiDayEvents={multiDayEvents} />
        )}
        {view === "year" && (
          <CalendarYearView singleDayEvents={singleDayEvents} multiDayEvents={multiDayEvents} />
        )}
        {view === "agenda" && <AgendaEvents />}
      </div>
      </Suspense>
    </div>
  );
}
