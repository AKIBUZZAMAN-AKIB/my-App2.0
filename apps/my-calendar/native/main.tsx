import { ThemeProvider } from "next-themes";
import { lazy, StrictMode, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { CalendarBody } from "@/features/calendar/calendar-body";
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

const rootEl = document.getElementById("root");
if (rootEl) {
	createRoot(rootEl).render(
		<StrictMode>
			<App />
		</StrictMode>,
	);
}
