"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { NativeReminderStatus } from "@/features/calendar/storage/native-store";

type Store = typeof import("@/features/calendar/storage/native-store");

function Line({
  label,
  ok,
  action,
}: {
  label: string;
  ok: boolean;
  action?: { label: string; run: () => void };
}) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-2 text-sm">
      <span>
        {label}: <b className={ok ? "text-green-600" : "text-red-600"}>{ok ? "yes" : "no"}</b>
      </span>
      {!ok && action && (
        <Button variant="outline" size="sm" className="h-8 shrink-0" onClick={action.run}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

const time = (at: number) => new Date(at).toLocaleString();

/** Android only: shows why a reminder would not appear, with a button for each fix and a 1-minute test. */
export function ReminderStatus({ active }: { active: boolean }) {
  const [store, setStore] = useState<Store | null>(null);
  const [status, setStatus] = useState<NativeReminderStatus | null>(null);
  const [checked, setChecked] = useState(false);
  const storeRef = useRef<Store | null>(null);

  const refresh = useCallback(async (mod: Store) => {
    setStatus(await mod.readReminderStatus());
    setChecked(true);
  }, []);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    import("@/features/calendar/storage/native-store").then((mod) => {
      if (cancelled) return;
      storeRef.current = mod;
      setStore(mod);
      void refresh(mod);
    });
    // coming back from a system settings page
    const onVisible = () => {
      if (document.visibilityState === "visible" && storeRef.current) void refresh(storeRef.current);
    };
    document.addEventListener("visibilitychange", onVisible);
    // keep the panel live: a reminder that fires while this page is open must show up
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && storeRef.current) void refresh(storeRef.current);
    }, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, refresh]);

  if (!store) return null;
  const after = (fn: () => Promise<unknown>) => () => void fn().then(() => setTimeout(() => void refresh(store), 1500));

  return (
    <div className="flex flex-col gap-1 px-1 py-3" data-reminder-status>
      <span className="text-sm font-medium">Reminder status</span>
      {!status ? (
        <span className="text-xs text-muted-foreground">
          {checked ? "Native reminder path available: no (browser, iOS or an older app build)" : "Checking…"}
        </span>
      ) : (
        <>
          <Line label="Native reminder path available" ok />
          <Line
            label="Notifications allowed"
            ok={status.notificationsEnabled}
            action={{ label: "Allow", run: after(store.requestNotificationPermission) }}
          />
          <Line
            label="Reminder channel on"
            ok={status.channelEnabled}
            action={{ label: "Open", run: after(() => store.openNotificationSettings(true)) }}
          />
          <Line
            label="Exact alarms allowed"
            ok={status.exact}
            action={{ label: "Open", run: after(store.requestExactAlarms) }}
          />
          <Line
            label="Battery unrestricted"
            ok={!status.batteryOptimized}
            action={{ label: "Allow", run: after(store.requestBatteryExemption) }}
          />
          <span className="text-xs text-muted-foreground" data-reminder-last>
            Last reminder:{" "}
            {status.last?.result
              ? `${status.last.result}${status.last.at ? ` (${time(status.last.at)})` : ""}`
              : "never fired"}
          </span>
          <span className="text-xs text-muted-foreground" data-reminder-receiver>
            Alarm receiver last ran:{" "}
            {status.last?.receiverAt
              ? `${time(status.last.receiverAt)} (${status.last.receiverId ?? ""})`
              : "never"}
          </span>
          <span className="text-xs text-muted-foreground" data-reminder-sched>
            Last scheduled:{" "}
            {status.last?.schedAt
              ? `${status.last.schedId ?? ""} for ${time(status.last.schedAt)} via ${status.last.schedMode ?? "?"}`
              : "never"}
          </span>
          <div className="mt-1 flex flex-col gap-1" data-reminder-list>
            <span className="text-xs text-muted-foreground">
              Scheduled native reminders: {status.reminders.length}
            </span>
            {status.reminders.map((r) => {
              const late = r.at <= Date.now();
              return (
                <span key={r.id} className="truncate text-xs">
                  {r.id} · {r.title} · {time(r.at)} ·{" "}
                  <b className={late ? "text-red-600" : "text-green-600"}>
                    {late ? "overdue: alarm was not delivered" : `waiting (${r.mode ?? "?"})`}
                  </b>
                </span>
              );
            })}
          </div>
          <Button
            variant="outline"
            size="sm"
            className="mt-1 h-9 self-start"
            data-fire-now
            onClick={() =>
              void store
                .fireReminderNow()
                .then(() => {
                  toast.success("Immediate test reminder sent. Check the notification shade.");
                  void refresh(store);
                })
                .catch((error) => toast.error(`Could not post the reminder: ${error?.message ?? error}`))
            }
          >
            Fire test reminder now (0 seconds)
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="mt-1 h-9 self-start"
            data-test-reminder
            onClick={() =>
              void store
                .scheduleTestReminder()
                .then((at) => {
                  toast.success(`Test reminder set for ${new Date(at).toLocaleTimeString()}. Close the app now.`);
                  void refresh(store);
                })
                .catch((error) => toast.error(`Could not set the test reminder: ${error?.message ?? error}`))
            }
          >
            Test reminder in 1 minute
          </Button>
        </>
      )}
    </div>
  );
}
