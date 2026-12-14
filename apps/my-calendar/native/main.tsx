import { ThemeProvider } from "next-themes";
import { Component, lazy, StrictMode, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { CalendarBody, preloadView } from "@/features/calendar/calendar-body";
import { prefetchEventForm } from "@/features/calendar/dialogs/add-edit-event-dialog";
import { initialView } from "@/features/calendar/storage/boot-cache";
import { CalendarProvider } from "@/features/calendar/contexts/calendar-context";
import { DndProvider } from "@/features/calendar/contexts/dnd-context";
import { CalendarHeader } from "@/features/calendar/header/calendar-header";
import { CALENDAR_ITEMS_MOCK, SUBJECTS_MOCK } from "@/features/calendar/mocks";

// Entry point of the Calendar page inside my-App2.0 (npm run build:native).
// Same tree as src/app/layout.tsx + src/features/calendar/calendar.tsx, rendered in the
// browser without the Next.js server. The build splits it into separate minified files:
// this entry, shared chunks, one chunk per view, the native storage chunk and the dialogs,
// each loaded when it is first needed.

const ManageSubjectsDialog = lazy(() =>
	import("@/features/calendar/subjects/manage-subjects").then((m) => ({ default: m.ManageSubjectsDialog })),
);

function App() {
	return (
		<ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
			<main className="h-dvh w-full overflow-hidden">
				<CalendarProvider events={CALENDAR_ITEMS_MOCK} subjects={SUBJECTS_MOCK} view="month">
					<DndProvider>
						<div className="flex h-dvh w-full flex-col">
							<div className="shrink-0">
								<CalendarHeader />
							</div>
							<div className="min-h-0 flex-1">
								<CalendarBody />
							</div>
						</div>
						<Suspense fallback={null}>
							<ManageSubjectsDialog />
						</Suspense>
					</DndProvider>
				</CalendarProvider>
			</main>
			<Toaster richColors closeButton position="top-center" />
		</ThemeProvider>
	);
}

// Start the work the first screen needs before React renders, in parallel:
// - the native storage chunk (reads the saved calendar; its file is also <link rel=modulepreload>ed),
// - the chunk of the view that was open last time (from the first-paint cache), so its skeleton
//   is replaced by the real view without one more round trip.
void import("@/features/calendar/storage/native-store").catch(() => {});
preloadView(initialView("month"));

// Non-critical work after the first paint, when the browser is idle: the add/edit form chunk.
const whenIdle = (fn: () => void) => {
	const ric = (globalThis as unknown as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void })
		.requestIdleCallback;
	if (ric) ric(fn, { timeout: 3000 });
	else setTimeout(fn, 1200);
};
window.addEventListener("load", () => whenIdle(prefetchEventForm), { once: true });

/** A lazy chunk or render failure shows a retry, not a blank screen. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	componentDidCatch(error: unknown) {
		console.error("calendar failed to render", error);
	}
	render() {
		if (!this.state.failed) return this.props.children;
		return (
			<div role="alert" style={{ font: "15px/1.5 system-ui,sans-serif", padding: 24, textAlign: "center" }}>
				<p>The calendar could not start.</p>
				<button
					type="button"
					onClick={() => window.location.reload()}
					style={{ minHeight: 44, padding: "10px 18px", borderRadius: 10 }}
				>
					Retry
				</button>
			</div>
		);
	}
}

const rootEl = document.getElementById("root");
if (rootEl) {
	rootEl.dataset.started = "1";
	createRoot(rootEl).render(
		<StrictMode>
			<ErrorBoundary>
				<App />
			</ErrorBoundary>
		</StrictMode>,
	);
}
