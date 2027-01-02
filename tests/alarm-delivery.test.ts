import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Own-alarm delivery after Recents swipe / Clear All (process dead, not force
// stop). No Android SDK/emulator in this environment, so these are source
// contracts pinning the delivery invariants; on-device proof (swipe, kill,
// lock, doze, reboot) still has to happen on a real phone.
const read = (rel: string) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
const JAVA = "plugins/custom-native/android/src/main/java/dev/nativekit/custom/";
const diag = read(JAVA + "AlarmDiag.java");
const scheduler = read(JAVA + "AlarmScheduler.java");
const receiver = read(JAVA + "AlarmReceiver.java");
const service = read(JAVA + "AlarmService.java");
const reminder = read(JAVA + "ReminderNotifier.java");
const boot = read(JAVA + "BootReceiver.java");
const manifest = read("plugins/custom-native/android/src/main/AndroidManifest.xml");

describe("durable delivery diagnostics", () => {
  it("persists a capped event log in device-protected storage with commit()", () => {
    expect(diag).toContain("createDeviceProtectedStorageContext");
    expect(diag).toContain("MAX_ENTRIES = 200");
    expect(diag).toContain(".commit()");
    expect(diag).toContain("static synchronized void log(");
  });

  it("records schedule mode + permission snapshot, and restore armed-state before re-arming", () => {
    expect(scheduler).toContain('AlarmDiag.log(context, "scheduled"');
    expect(scheduler).toContain("AlarmDiag.snapshot(context, this)");
    const restore = scheduler.slice(scheduler.indexOf("void restoreAll(String source)"));
    // The armed snapshot must be taken before the re-arm loop schedules anything.
    expect(restore.indexOf("armedBefore=")).toBeGreaterThan(-1);
    expect(restore.indexOf("armedBefore=")).toBeLessThan(restore.indexOf("schedule(alarm, true)"));
    expect(restore).toContain("AlarmDiag.lastExit(context)");
  });

  it("names the boot/restore source and keeps reminder diagnostics in device-protected storage", () => {
    expect(boot).toContain('restoreAll("boot:" + action)');
    expect(reminder).toContain("AlarmDiag.storageContext(context).getSharedPreferences(DIAG_PREFS");
    expect(reminder).toContain('AlarmDiag.log(context, "reminder"');
  });
});

describe("two-phase delivery: backup retries undelivered occurrences", () => {
  it("receiver records an attempt, never a claim, and does not finalize on FGS request", () => {
    expect(receiver).toContain("AlarmDiag.beginAttempt(context, id, storedAt");
    expect(receiver).not.toContain("ReminderNotifier.claimFire");
    expect(reminder).not.toContain("claimFire");
    const fgs = receiver.slice(receiver.indexOf("startForegroundService(service)"));
    // Finalizing here (the old onFired) deleted undelivered one-shots.
    expect(fgs.indexOf("fgs-start-requested")).toBeLessThan(fgs.indexOf("onFiredOccurrence"));
    expect(receiver).toContain("finalizeUndelivered(id, storedAt)");
  });

  it("only confirmed delivery finalizes, guarded on the occurrence time", () => {
    expect(service).toContain("confirmDelivered(activeId, at,");
    expect(scheduler).toContain("void onFiredOccurrence(String id, long at)");
    expect(scheduler).toContain('alarm.optLong("scheduledAt", 0L) != at');
    // Undelivered one-shot stays stored for the missed path; repeat advances.
    expect(scheduler).toContain('"kept-for-missed"');
    expect(scheduler).toContain("void finalizeUndelivered(String id, long at)");
  });

  it("beginAttempt blocks only delivered or looping occurrences", () => {
    expect(diag).toContain("if (STATE_DELIVERED.equals(occ[1])) return false;");
    expect(diag).toContain("attempts >= 3");
  });

  it("reminder delivery is native and confirmed by the post result", () => {
    expect(reminder).toContain("static String post(Context context, String id, JSONObject reminder)");
    expect(receiver).toContain('"shown".equals(result)');
    expect(receiver).toContain('markDelivered(context, id, storedAt, "reminder-notification")');
  });

  it("FGS refusal and fallback failure are recorded, not swallowed", () => {
    expect(receiver).toContain('"fgs-start-refused"');
    expect(receiver).toContain("exactGranted=");
    expect(receiver).toContain('"fallback-blocked"');
    expect(service).toContain('"fgs-refused-in-service"');
    expect(service).not.toContain("catch (Exception ignored) {}\n        try {\n            Uri sound");
  });

  it("audio tries alarm/notification/ringtone, verifies playback, records volume", () => {
    expect(service).toContain("TYPE_ALARM, RingtoneManager.TYPE_NOTIFICATION, RingtoneManager.TYPE_RINGTONE");
    expect(service).toContain("candidate.isPlaying()");
    expect(service).toContain("setOnErrorListener");
    expect(service).toContain("alarmVolume=");
    expect(service).toContain('"audio-failed-fallback-posted"');
    // Fallback shares the FGS notification id: detach, never remove.
    expect(service).toContain("STOP_FOREGROUND_DETACH");
  });

  it("sticky restart resumes ringing from the persisted record", () => {
    expect(service).toContain("START_STICKY");
    expect(service).toContain("AlarmDiag.ringing(this)");
    expect(service).toContain('"service-resume"');
    expect(diag).toContain("static void setRinging(");
  });
});

describe("cold / locked-boot storage", () => {
  it("alarm store is device-protected with legacy migration and mirror, never deletion", () => {
    expect(scheduler).toContain("AlarmDiag.storageContext(context).getSharedPreferences(PREFS");
    expect(scheduler).toContain('"store-migrated"');
    expect(scheduler).not.toContain(".remove(KEY)");
    // Mirror write to the credential-encrypted copy keeps rollback safe.
    expect(scheduler).toContain("context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, root.toString()).commit()");
  });

  it("alarm components are directBootAware and boot re-arms before first unlock", () => {
    for (const name of ["AlarmActivity", "AlarmService", "AlarmReceiver", "AlarmActionReceiver", "BootReceiver"]) {
      const at = manifest.indexOf(name);
      expect(at, name).toBeGreaterThan(-1);
      expect(manifest.slice(at, at + 320), name).toContain('android:directBootAware="true"');
    }
    expect(manifest).toContain("android.intent.action.LOCKED_BOOT_COMPLETED");
    expect(boot).toContain("ACTION_LOCKED_BOOT_COMPLETED");
    expect(manifest).toContain('android:stopWithTask="false"');
    expect(manifest).toContain('android:foregroundServiceType="mediaPlayback"');
  });
});

describe("diagnostics view/export wiring", () => {
  const plugin = read(JAVA + "NativeKitCustomPlugin.java");
  const bridge = read("bridge/nativekit.ts");
  const page = read("www/reminder.html");
  const dts = read("plugins/custom-native/index.d.ts");

  it("native exposes the log, bridge and types carry it", () => {
    expect(plugin).toContain("public void getAlarmDiagnostics(PluginCall call)");
    expect(plugin).toContain("AlarmDiag.entries(context)");
    expect(plugin).toContain("public void clearAlarmDiagnostics(PluginCall call)");
    expect(bridge).toContain("diagnostics: async () =>");
    expect(bridge).toContain("NativeKitCustom.getAlarmDiagnostics()");
    expect(dts).toContain("getAlarmDiagnostics()");
  });

  it("Reminder page can load, copy/export and clear the log", () => {
    expect(page).toContain('data-act="diag-load"');
    expect(page).toContain('data-act="diag-copy"');
    expect(page).toContain('data-act="diag-clear"');
    expect(page).toContain("function diagText(d)");
    expect(page).toContain("navigator.clipboard.writeText(text)");
    expect(page).toContain("armed=");
  });

  it("Clock-app integration is untouched by the delivery work", () => {
    expect(plugin).toContain("AlarmClock.ACTION_SET_ALARM");
    expect(bridge).toContain("setSystemAlarm");
    expect(receiver).not.toContain("ACTION_SET_ALARM");
    expect(scheduler).not.toContain("ACTION_SET_ALARM");
  });
});
