"use client";

import { AlarmClock, Bell, BellOff } from "lucide-react";
import type { TReminder } from "@/features/calendar/interfaces";
import { cn } from "@/lib/utils";

const OPTIONS: { value: TReminder; name: string; Icon: typeof Bell }[] = [
	{ value: "off", name: "Off", Icon: BellOff },
	{ value: "reminder", name: "Reminder", Icon: Bell },
	{ value: "alarm", name: "Alarm", Icon: AlarmClock },
];

/**
 * Off / Reminder / Alarm at the event's start, in the same segmented style as the view tabs.
 * Reminder = a notification; Alarm = a native alarm that rings (also on the lock screen).
 */
export function ReminderToggle({
	value,
	onChange,
	id,
}: {
	value: TReminder;
	onChange: (value: TReminder) => void;
	id?: string;
}) {
	return (
		<div
			id={id}
			role="radiogroup"
			aria-label="Reminder at the start time"
			data-reminder-toggle
			className="grid h-10 w-full grid-cols-3 items-center gap-0.5 rounded-lg bg-muted p-1"
		>
			{OPTIONS.map(({ value: option, name, Icon }) => {
				const active = value === option;
				return (
					<button
						key={option}
						type="button"
						role="radio"
						aria-checked={active}
						data-reminder-option={option}
						onClick={() => onChange(option)}
						className={cn(
							"flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-medium transition-colors duration-100 outline-none focus-visible:ring-2 focus-visible:ring-ring",
							active
								? "bg-background text-foreground shadow-sm"
								: "text-muted-foreground hover:text-foreground",
						)}
					>
						<Icon className="size-4 shrink-0" />
						<span className="truncate">{name}</span>
					</button>
				);
			})}
		</div>
	);
}
