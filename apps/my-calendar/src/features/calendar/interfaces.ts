import type { TEventColor } from "@/features/calendar/types";

/** The subject (study subject, work area, group) an event belongs to. Replaces the old "people". */
export interface ISubject {
	id: string;
	name: string;
	/** true for subjects the user created in the app. */
	custom?: boolean;
}

/** What happens at the event's start: nothing, a notification, or a ringing alarm. */
export type TReminder = "off" | "reminder" | "alarm";

export interface IEvent {
	/** String id ("evt-..."), the same id the AI's calendar tools use. */
	id: string;
	startDate: string;
	endDate: string;
	title: string;
	color: TEventColor;
	description: string;
	subject: ISubject;
	reminder: TReminder;
	/** When the reminder / alarm was turned on (ISO). */
	reminderSetAt?: string;
	createdAt?: string;
	updatedAt?: string;
	/** true for the starter sample events (they can be removed in one go in Settings). */
	sample?: boolean;
}

export interface ICalendarCell {
	day: number;
	currentMonth: boolean;
	date: Date;
}
