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
        // setAlarmClock() needs no exact-alarm permission, so it is always tried first. Gating it on
        // canScheduleExactAlarms() used to push every alarm to an inexact (Doze-delayed) fallback
        // whenever "Alarms & reminders" was off.
        String kind = alarm.optString("kind", KIND_ALARM);
        // Alarms and reminders use exactly the same path; only the stored "kind" differs.
        PendingIntent fire = fireIntent(id, at);
        String mode = armExact(at, fire, id);
        boolean exact = mode != null;
        if (!exact) mode = armInexact(at, fire);
        // Backup: a second alarm (own request code + action) via setExactAndAllowWhileIdle, deduped in the receiver.
        armBackup(at + BACKUP_DELAY_MS, backupIntent(id, at));
        alarm.put("exact", exact);
        alarm.put("platformMode", mode);
        if (persist) put(alarm);
        if (KIND_REMINDER.equals(kind)) ReminderNotifier.markScheduled(context, id, at, mode);
        Log.i(TAG, "scheduled id=" + id + " kind=" + kind + " at=" + at + " inMs=" + (at - System.currentTimeMillis()) + " mode=" + mode);
        return alarm;
    }

    void cancel(String id) {
        PendingIntent p = existing(ACTION_FIRE, SALT_FIRE, id);
        if (p != null) { alarmManager.cancel(p); p.cancel(); }
        PendingIntent b = existing(ACTION_FIRE_BACKUP, SALT_BACKUP, id);
        if (b != null) { alarmManager.cancel(b); b.cancel(); }
        remove(id);
        Log.i(TAG, "cancelled id=" + id);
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
        long now = System.currentTimeMillis();
        for (JSONObject alarm : list()) {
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
                    // A one-shot reminder that came due while the phone was off (or the app was
                    // updated): show it now, late, instead of silently losing it.
                    String id = alarm.getString("id");
                    if (KIND_REMINDER.equals(alarm.optString("kind", KIND_ALARM)) && now - at <= MISSED_REMINDER_WINDOW_MS
                            && ReminderNotifier.claimFire(context, id, at)) {
                        Log.w(TAG, "missed reminder " + id + " (due " + (now - at) + " ms ago): showing it late");
                        ReminderNotifier.post(context, id, alarm);
                    }
                    remove(id);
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

    private void armBackup(long at, PendingIntent backup) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, backup);
            else alarmManager.setExact(AlarmManager.RTC_WAKEUP, at, backup);
        } catch (SecurityException e) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, backup);
            else alarmManager.set(AlarmManager.RTC_WAKEUP, at, backup);
        }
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
