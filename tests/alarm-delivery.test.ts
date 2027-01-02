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
