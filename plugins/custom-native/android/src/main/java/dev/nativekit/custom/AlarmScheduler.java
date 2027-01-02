package dev.nativekit.custom;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.List;

final class AlarmScheduler {
    static final String TAG = "NKAlarm";
    static final String ACTION_FIRE = "dev.nativekit.ALARM_FIRE";
    static final String ACTION_FIRE_BACKUP = "dev.nativekit.ALARM_FIRE_BACKUP";
    private static final int SALT_FIRE = 17;
    private static final int SALT_BACKUP = 18;
    /** The backup alarm fires shortly after the primary; the receiver drops it when the primary already ran. */
    private static final long BACKUP_DELAY_MS = 10_000L;
    private static final String PREFS = "nativekit_alarm_store";
    private static final String KEY = "alarms";
    static final String KIND_ALARM = "alarm";
    static final String KIND_REMINDER = "reminder";
    /** A reminder whose time passed while the phone was off is still shown after boot if it is this recent. */
    private static final long MISSED_REMINDER_WINDOW_MS = 6L * 60L * 60L * 1000L;
    /** A one-shot alarm that came due while the phone was off gets a "missed alarm" notification if it is this recent; older ones are just dropped. */
    private static final long MISSED_ALARM_WINDOW_MS = 24L * 60L * 60L * 1000L;
    private final Context context;
    private final AlarmManager alarmManager;

    AlarmScheduler(Context context) {
        this.context = context.getApplicationContext();
        this.alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
    }

    boolean canScheduleExact() {
        return Build.VERSION.SDK_INT < Build.VERSION_CODES.S || alarmManager.canScheduleExactAlarms();
    }

    JSONObject schedule(JSONObject alarm, boolean persist) throws Exception {
        String id = alarm.getString("id");
        long at = alarm.getLong("scheduledAt");
        if (at <= System.currentTimeMillis()) throw new IllegalArgumentException("Alarm time must be in the future");
        // Exact alarms need the user-granted SCHEDULE_EXACT_ALARM permission ("Alarms &
        // reminders"): for targetSdk 31+, setAlarmClock(), setExact() and
        // setExactAndAllowWhileIdle() ALL throw SecurityException without it, and Android 14+
        // denies it by default for new installs targeting 13+. (An earlier version of this code
        // wrongly claimed setAlarmClock() was exempt and relied on catching the throw.)
        // USE_EXACT_ALARM would auto-grant, but Play policy restricts it to apps whose core
        // function is an alarm clock/calendar; this is a super-app, so SCHEDULE_EXACT_ALARM is
        // the policy-safe route and the user is asked via requestExactAlarmAccess. Without the
        // grant the alarm is still placed, inexact (Doze may delay it), and reported as such.
        boolean exactGranted = canScheduleExact();
        String kind = alarm.optString("kind", KIND_ALARM);
        String previousMode = alarm.optString("platformMode", "");
        // Alarms and reminders use exactly the same path; only the stored "kind" differs.
        PendingIntent fire = fireIntent(id, at);
        String mode = exactGranted ? armExact(at, fire, id) : null;
        boolean exact = mode != null;
        if (!exact) mode = armInexact(at, fire);
        // Backup: a second alarm (own request code + action), exact when allowed, deduped in the receiver.
        armBackup(at + BACKUP_DELAY_MS, backupIntent(id, at), exactGranted);
        alarm.put("exact", exact);
        alarm.put("platformMode", mode);
        // Honest permission state: if the exact attempt failed anyway (permission revoked
        // between the check and the call, or an OEM refusal), re-read it instead of reporting
        // the stale value. exact=true is only ever reported when an exact alarm was placed.
        alarm.put("exactPermissionGranted", exact ? exactGranted : canScheduleExact());
        if (persist) put(alarm);
        if (KIND_REMINDER.equals(kind)) ReminderNotifier.markScheduled(context, id, at, mode);
        // Persisted delivery log: a fresh schedule (or a mode change, e.g. exact
        // access granted/revoked since) is evidence; restoreAll re-arming an
        // unchanged alarm on every app start is not, and would flood the log.
        if (!mode.equals(previousMode)) {
            AlarmDiag.log(context, "scheduled", id, "kind=" + kind + " at=" + at + " mode=" + mode
                + " exact=" + exact + " " + AlarmDiag.snapshot(context, this));
        }
        Log.i(TAG, "scheduled id=" + id + " kind=" + kind + " at=" + at + " inMs=" + (at - System.currentTimeMillis()) + " mode=" + mode + " exactPermissionGranted=" + alarm.optBoolean("exactPermissionGranted"));
        return alarm;
    }

    /** Disarms the primary+backup alarms without touching the store. */
    private void disarm(String id) {
        PendingIntent p = existing(ACTION_FIRE, SALT_FIRE, id);
        if (p != null) { alarmManager.cancel(p); p.cancel(); }
        PendingIntent b = existing(ACTION_FIRE_BACKUP, SALT_BACKUP, id);
        if (b != null) { alarmManager.cancel(b); b.cancel(); }
    }

    void cancel(String id) {
        boolean existed = get(id) != null;
        disarm(id);
        remove(id);
        AlarmDiag.forget(context, id);
        Log.i(TAG, "cancelled id=" + id);
        if (existed) AlarmDiag.log(context, "cancelled", id, "");
    }

    /** False after a force stop / OEM "clean": Android drops the app's PendingIntents together with its alarms. */
    boolean isArmed(String id) {
        return existing(ACTION_FIRE, SALT_FIRE, id) != null;
    }

    /**
     * Finalizes one occurrence AFTER delivery was confirmed: a repeat advances
     * to its next occurrence, a one-shot leaves the store. Guarded on the
     * occurrence time so a late backup attempt (or a service confirming twice)
     * cannot delete a rescheduled item or skip a repeat occurrence. This must
     * never run on mere attempt: that deleted undelivered one-shots and made
     * the missed-alarm path unreachable for exactly the failures it exists for.
     */
    void onFiredOccurrence(String id, long at) {
        JSONObject alarm = get(id);
        if (alarm == null) return;
        if (alarm.optLong("scheduledAt", 0L) != at) {
            AlarmDiag.log(context, "finalize-skipped", id, "occurrence " + at + " already advanced to "
                + alarm.optLong("scheduledAt", 0L));
            return;
        }
        long interval = alarm.optLong("repeatIntervalMinutes", 0L);
        if (interval > 0) {
            try {
                long next = Math.max(System.currentTimeMillis() + 1000L, at + interval * 60_000L);
                while (next <= System.currentTimeMillis()) next += interval * 60_000L;
                alarm.put("scheduledAt", next);
                schedule(alarm, true);
                AlarmDiag.log(context, "repeat-advanced", id, "from=" + at + " next=" + next);
            } catch (Exception error) {
                AlarmDiag.log(context, "repeat-advance-failed", id, "at=" + at + " error=" + error);
            }
        } else {
            remove(id);
        }
    }

    /**
     * The last attempt (backup) delivered nothing. A repeat still advances so
     * one bad occurrence cannot kill the series; a one-shot stays stored so
     * restoreAll can surface it as a missed alarm/reminder on boot/app start
     * (and the delivery log shows why), instead of vanishing silently.
     */
    void finalizeUndelivered(String id, long at) {
        JSONObject alarm = get(id);
        if (alarm == null || alarm.optLong("scheduledAt", 0L) != at) return;
        if (alarm.optLong("repeatIntervalMinutes", 0L) > 0) {
            AlarmDiag.log(context, "occurrence-missed", id, "at=" + at + " repeat advances anyway");
            onFiredOccurrence(id, at);
        } else {
            // Both alarms already fired; disarm so armed-state reporting stays
            // honest while the item waits for the missed path.
            disarm(id);
            AlarmDiag.log(context, "kept-for-missed", id, "at=" + at);
        }
    }

    /** Re-arms every stored item. Called on boot, package replace, time change AND every app start. */
    void restoreAll() {
        restoreAll("app-start");
    }

    void restoreAll(String source) {
        long now = System.currentTimeMillis();
        java.util.List<JSONObject> stored = list();
        // Snapshot the armed state BEFORE re-arming anything. A swipe-kill /
        // force stop / OEM "clean" drops the PendingIntents together with the
        // alarms; re-arming first (the old behaviour) destroyed exactly the
        // evidence that distinguishes "AlarmManager lost it" from "the
        // receiver ran and delivery failed". The persisted log keeps it.
        int armed = 0;
        StringBuilder disarmed = new StringBuilder();
        for (JSONObject alarm : stored) {
            String itemId = alarm.optString("id");
            if (isArmed(itemId)) armed++;
            else disarmed.append(disarmed.length() == 0 ? "" : ",").append(itemId);
        }
        AlarmDiag.log(context, "restore", "", "source=" + source + " stored=" + stored.size()
            + " armedBefore=" + armed + " disarmedBefore=[" + disarmed + "]"
            + " " + AlarmDiag.snapshot(context, this) + AlarmDiag.lastExit(context));
        for (JSONObject alarm : stored) {
            try {
                long at = alarm.getLong("scheduledAt");
                long repeat = alarm.optLong("repeatIntervalMinutes", 0L);
                if (at <= now && repeat > 0) {
                    long missedAt = at;
                    while (at <= now) at += repeat * 60_000L;
                    alarm.put("scheduledAt", at);
                    if (!AlarmDiag.STATE_DELIVERED.equals(AlarmDiag.state(context, alarm.optString("id"), missedAt))) {
                        AlarmDiag.log(context, "occurrence-missed", alarm.optString("id"),
                            "at=" + missedAt + " found past-due on restore (" + source + "), next=" + at);
                    }
                }
                if (at > now) {
                    schedule(alarm, true);
                } else {
                    // A one-shot item that came due while the phone was off (app
                    // stopped/swiped by an OEM cleaner, updated, or Doze held the
                    // inexact fallback), or whose primary+backup attempts both
                    // failed to deliver: surface it late instead of silently
                    // losing it. The occurrence state dedupes against a delivery
                    // that did happen and against restoreAll running twice
                    // (boot + app start).
                    String id = alarm.getString("id");
                    String state = AlarmDiag.state(context, id, at);
                    long lastAttempt = AlarmDiag.lastAttemptAt(context, id, at);
                    if (AlarmDiag.STATE_DELIVERED.equals(state)) {
                        // Delivered but cleanup never landed (process died between
                        // confirm and finalize): just disarm and drop it.
                        cancel(id);
                    } else if (AlarmDiag.STATE_ATTEMPTING.equals(state) && now - lastAttempt < 2 * 60_000L) {
                        // Delivery is in flight right now (restore raced the
                        // receiver/service): leave it; a later restore settles it.
                        AlarmDiag.log(context, "restore-deferred", id, "at=" + at + " attempt in flight");
                    } else {
                        boolean reminder = KIND_REMINDER.equals(alarm.optString("kind", KIND_ALARM));
                        long window = reminder ? MISSED_REMINDER_WINDOW_MS : MISSED_ALARM_WINDOW_MS;
                        if (now - at > window) {
                            AlarmDiag.log(context, "missed-too-old", id, "at=" + at + " kind=" + alarm.optString("kind", KIND_ALARM));
                            cancel(id);
                        } else if (!AlarmDiag.beginAttempt(context, id, at, "restore:" + source)) {
                            // Attempt cap (primary+backup+restore inside a minute):
                            // keep the item; a later restore posts the missed note.
                            AlarmDiag.log(context, "restore-deferred", id, "at=" + at + " attempt cap, retry on next restore");
                        } else {
                            boolean shown = reminder
                                ? "shown".equals(ReminderNotifier.post(context, id, alarm))
                                : AlarmReceiver.postMissedNotification(context, id, alarm, at);
                            if (shown) {
                                AlarmDiag.markDelivered(context, id, at, reminder ? "missed-reminder" : "missed-alarm");
                                // cancel(), not remove(): also disarm any primary/backup
                                // PendingIntent still queued in AlarmManager (e.g. an
                                // inexact fallback Doze has not delivered yet) so it
                                // cannot fire as a zombie later.
                                cancel(id);
                            } else {
                                AlarmDiag.markFailed(context, id, at, "missed notification not posted on restore");
                                // Keep it stored: a later restore retries within the
                                // missed window (notifications may be re-enabled).
                            }
                        }
                    }
                }
            } catch (Exception error) { Log.e(TAG, "restore failed", error); }
        }
    }

    List<JSONObject> list() {
        List<JSONObject> result = new ArrayList<>();
        JSONObject root = readRoot();
        Iterator<String> keys = root.keys();
        while (keys.hasNext()) {
            JSONObject value = root.optJSONObject(keys.next());
            if (value != null) result.add(value);
        }
        return result;
    }

    JSONArray listJson() {
        JSONArray result = new JSONArray();
        for (JSONObject alarm : list()) {
            try { alarm.put("armed", isArmed(alarm.optString("id"))); } catch (Exception ignored) {}
            result.put(alarm);
        }
        return result;
    }

    JSONObject get(String id) {
        return readRoot().optJSONObject(id);
    }

    private void put(JSONObject alarm) throws Exception {
        JSONObject root = readRoot();
        alarm.remove("armed");
        root.put(alarm.getString("id"), alarm);
        writeRoot(root);
    }

    private void remove(String id) {
        JSONObject root = readRoot();
        root.remove(id);
        writeRoot(root);
    }

    /**
     * The alarm store lives in device-protected storage so a cold process --
     * and, after a reboot, a not-yet-unlocked phone -- can read it. The old
     * credential-encrypted copy is migrated on first read and mirrored on
     * every write (never deleted), so no stored alarm is lost by the move
     * and rolling back to an older build still finds its store.
     */
    private SharedPreferences storePrefs() {
        return AlarmDiag.storageContext(context).getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private JSONObject readRoot() {
        try {
            String raw = storePrefs().getString(KEY, null);
            if (raw != null) return new JSONObject(raw);
        } catch (Exception ignored) { /* fall through to the legacy copy */ }
        try {
            String legacy = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null);
            if (legacy != null) {
                JSONObject root = new JSONObject(legacy);
                storePrefs().edit().putString(KEY, legacy).commit();
                AlarmDiag.log(context, "store-migrated", "", "alarms=" + root.length()
                    + " credential-encrypted -> device-protected (legacy copy kept)");
                return root;
            }
        } catch (Exception ignored) { /* locked phone: legacy copy unreadable, device-protected is authoritative */ }
        return new JSONObject();
    }

    private void writeRoot(JSONObject root) {
        // commit: the process may be killed right after an alarm fires
        storePrefs().edit().putString(KEY, root.toString()).commit();
        try {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, root.toString()).commit();
        } catch (Exception ignored) { /* locked phone: mirror catches up on the next unlocked write */ }
    }

    /**
     * The real "alarm clock" path. setAlarmClock() is the AlarmManager API meant for alarms the
     * user set: it is never deferred by Doze or App Standby (the device leaves idle shortly before
     * it), it shows the alarm icon in the status bar and the next alarm on the lock screen, OEM
     * battery savers leave it alone far more often than setExactAndAllowWhileIdle(), and its
     * broadcast may start the ringing foreground service from the background. Falls back to
     * setExactAndAllowWhileIdle() if the OEM build refuses it. Returns null when no exact
     * alarm could be set (permission revoked meanwhile).
     *
     * Like every exact-alarm API, setAlarmClock() requires SCHEDULE_EXACT_ALARM on
     * targetSdk 31+ and throws SecurityException without it; callers must check
     * canScheduleExact() first (schedule() does) rather than relying on the throw.
     */
    private String armExact(long at, PendingIntent fire, String id) {
        try {
            alarmManager.setAlarmClock(new AlarmManager.AlarmClockInfo(at, showIntent(id)), fire);
            return "alarm-clock";
        } catch (RuntimeException error) {
            // SecurityException or an OEM quirk: fall through to setExactAndAllowWhileIdle
            Log.w(TAG, "setAlarmClock refused", error);
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, fire);
            else alarmManager.setExact(AlarmManager.RTC_WAKEUP, at, fire);
            return "exact-and-allow-while-idle";
        } catch (SecurityException error) {
            Log.w(TAG, "exact alarm refused", error);
            return null;
        }
    }

    private String armInexact(long at, PendingIntent fire) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, fire);
        else alarmManager.set(AlarmManager.RTC_WAKEUP, at, fire);
        return "inexact-fallback";
    }

    private void armBackup(long at, PendingIntent backup, boolean exactGranted) {
        // Same permission rule as the primary: only attempt exact when granted (the catch
        // covers the permission being revoked between the check and this call).
        if (exactGranted) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, backup);
                else alarmManager.setExact(AlarmManager.RTC_WAKEUP, at, backup);
                return;
            } catch (SecurityException e) {
                Log.w(TAG, "exact backup alarm refused, placing inexact backup", e);
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, backup);
        else alarmManager.set(AlarmManager.RTC_WAKEUP, at, backup);
    }

    /** What opens when the user taps the alarm shown on the lock screen / in quick settings. */
    private PendingIntent showIntent(String id) {
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) launch = new Intent(context, AlarmActivity.class);
        launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(context, requestCode(id, 53), launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent fireIntent(String id, long at) {
        Intent intent = new Intent(context, AlarmReceiver.class).setAction(ACTION_FIRE).putExtra("alarmId", id).putExtra("at", at);
        return PendingIntent.getBroadcast(context, requestCode(id, SALT_FIRE), intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent backupIntent(String id, long at) {
        Intent intent = new Intent(context, AlarmReceiver.class).setAction(ACTION_FIRE_BACKUP).putExtra("alarmId", id).putExtra("at", at);
        return PendingIntent.getBroadcast(context, requestCode(id, SALT_BACKUP), intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /** PendingIntent matching ignores extras, so action + component + request code find it. */
    private PendingIntent existing(String action, int salt, String id) {
        Intent intent = new Intent(context, AlarmReceiver.class).setAction(action);
        return PendingIntent.getBroadcast(context, requestCode(id, salt), intent, PendingIntent.FLAG_NO_CREATE | PendingIntent.FLAG_IMMUTABLE);
    }

    static int requestCode(String id, int salt) {
        return (id + ":" + salt).hashCode() & 0x7fffffff;
    }
}
