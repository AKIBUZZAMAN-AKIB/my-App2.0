import { lazy, type ReactNode, Suspense, useState } from "react";
import {
  Modal,
  ModalContent,
  ModalDescription,
  ModalHeader,
  ModalTitle,
  ModalTrigger,
} from "@/components/ui/responsive-modal";
import type { IEvent } from "@/features/calendar/interfaces";

// The form (react-hook-form + zod + the date pickers + select, ~300 KB of JS) is its own chunk.
// It used to be imported statically, so the whole thing was downloaded and parsed before the
// calendar could show anything. Now it loads when a dialog first opens, or earlier when the
// browser is idle (prefetchEventForm, called after the first render).
const loadEventForm = () => import("@/features/calendar/dialogs/event-form");
let formPromise: ReturnType<typeof loadEventForm> | null = null;
const getEventForm = () => {
  if (!formPromise) formPromise = loadEventForm();
  return formPromise;
};
const EventForm = lazy(() => getEventForm().then((m) => ({ default: m.EventForm })));

/** Downloads the event form in the background so the first "Add event" opens instantly. */
export function prefetchEventForm() {
  getEventForm().catch(() => {
    formPromise = null;
  });
}

interface IProps {
  /** Trigger. Leave out and pass open / onOpenChange for a controlled dialog. */
  children?: ReactNode;
  startDate?: Date;
  startTime?: { hour: number; minute: number };
  event?: IEvent;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * The dialog shell is cheap: the form (react-hook-form, zod, pickers, calendar
 * context) lives in <EventForm>, which only mounts while the dialog is open.
 * Views render many of these triggers, so keeping them light keeps view
 * switches fast.
 */
export function AddEditEventDialog({
  children,
  startDate,
  startTime,
  event,
  open,
  onOpenChange,
}: IProps) {
  const [innerOpen, setInnerOpen] = useState(false);
  const isOpen = open ?? innerOpen;
  const setOpen = (next: boolean) => {
    if (open === undefined) setInnerOpen(next);
    onOpenChange?.(next);
  };

  return (
    // Modal, so the sheet owns touch scrolling. As a non-modal sheet opened from
    // another sheet, the sheet underneath blocked every scroll inside it.
    <Modal open={isOpen} onOpenChange={setOpen}>
      {children && <ModalTrigger asChild>{children}</ModalTrigger>}
      <ModalContent
        data-event-form-sheet
        className="flex max-h-[92dvh] flex-col gap-3 overflow-hidden lg:max-h-[90dvh] lg:max-w-lg"
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {isOpen && (
          <Suspense fallback={<EventFormFallback editing={!!event} />}>
            <EventForm
              startDate={startDate}
              startTime={startTime}
              event={event}
              onDone={() => setOpen(false)}
            />
          </Suspense>
        )}
      </ModalContent>
    </Modal>
  );
}

/** Shown for the moment the form chunk is still loading (only if it was not prefetched). */
function EventFormFallback({ editing }: { editing: boolean }) {
  return (
    <>
      <ModalHeader className="shrink-0 pr-10 text-left">
        <ModalTitle>{editing ? "Edit Event" : "Add New Event"}</ModalTitle>
        <ModalDescription>Loading…</ModalDescription>
      </ModalHeader>
      <div className="flex flex-col gap-4 py-2" aria-busy="true">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="h-10 w-full animate-pulse rounded-md bg-muted" />
        ))}
      </div>
    </>
  );
}
