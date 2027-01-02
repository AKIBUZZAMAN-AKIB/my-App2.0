package dev.nativekit.custom;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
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

    void cancel(String id) {
        boolean existed = get(id) != null;
        PendingIntent p = existing(ACTION_FIRE, SALT_FIRE, id);
        if (p != null) { alarmManager.cancel(p); p.cancel(); }
        PendingIntent b = existing(ACTION_FIRE_BACKUP, SALT_BACKUP, id);
        if (b != null) { alarmManager.cancel(b); b.cancel(); }
        remove(id);
        Log.i(TAG, "cancelled id=" + id);
        if (existed) AlarmDiag.log(context, "cancelled", id, "");
    }

    /** False after a force stop / OEM "clean": Android drops the app's PendingIntents together with its alarms. */
    boolean isArmed(String id) {
        return existing(ACTION_FIRE, SALT_FIRE, id) != null;
    }

    void onFired(String id) {
        JSONObject alarm = get(id);
        if (alarm == null) return;
        long interval = alarm.optLong("repeatIntervalMinutes", 0L);
        if (interval > 0) {
            try {
                long next = Math.max(System.currentTimeMillis() + 1000L, alarm.getLong("scheduledAt") + interval * 60_000L);
                while (next <= System.currentTimeMillis()) next += interval * 60_000L;
                alarm.put("scheduledAt", next);
                schedule(alarm, true);
            } catch (Exception ignored) {}
        } else {
            remove(id);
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
                    while (at <= now) at += repeat * 60_000L;
                    alarm.put("scheduledAt", at);
                }
                if (at > now) {
                    schedule(alarm, true);
                } else {
                    // A one-shot item that came due while the phone was off (or the app was
                    // updated / exact-alarm access was off and Doze held the inexact fallback):
                    // surface it late instead of silently losing it. claimFire dedupes against
                    // a late primary/backup delivery and against restoreAll running twice
                    // (boot + app start) before the removal below lands.
                    String id = alarm.getString("id");
                    if (KIND_REMINDER.equals(alarm.optString("kind", KIND_ALARM))) {
                        if (now - at <= MISSED_REMINDER_WINDOW_MS && ReminderNotifier.claimFire(context, id, at)) {
                            Log.w(TAG, "missed reminder " + id + " (due " + (now - at) + " ms ago): showing it late");
                            ReminderNotifier.post(context, id, alarm);
                        }
                    } else if (now - at <= MISSED_ALARM_WINDOW_MS) {
                        if (ReminderNotifier.claimFire(context, id, at)) {
                            Log.w(TAG, "missed alarm " + id + " (due " + (now - at) + " ms ago): posting missed-alarm notification");
                            AlarmReceiver.postMissedNotification(context, id, alarm, at);
                        }
                    } else {
                        Log.w(TAG, "missed alarm " + id + " (due " + (now - at) + " ms ago): too old, dropping without notification");
                    }
                    // cancel(), not remove(): also disarm any primary/backup PendingIntent
                    // still queued in AlarmManager (e.g. an inexact fallback Doze has not
                    // delivered yet) so it cannot fire as a zombie later.
                    cancel(id);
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

    private JSONObject readRoot() {
        String raw = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, "{}");
        try { return new JSONObject(raw); } catch (Exception ignored) { return new JSONObject(); }
    }

    private void writeRoot(JSONObject root) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(KEY, root.toString()).commit(); // commit: the process may be killed right after an alarm fires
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
