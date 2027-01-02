package dev.nativekit.custom;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import org.json.JSONObject;

/**
 * Shows a calendar reminder: a normal high-importance notification (heads-up banner, sound,
 * vibration, lock screen) on its own channel. Tapping it opens the app and carries the route and
 * event id as intent extras. It never rings like an alarm and never starts a full-screen activity.
 */
final class ReminderNotifier {
    static final String CHANNEL_ID = "nativekit_event_reminders";
    static final String EXTRA_ROUTE = "nkRoute";
    static final String EXTRA_EVENT_ID = "nkEventId";

    private static final String TAG = "NKReminder";
    private static final String DIAG_PREFS = "nativekit_reminder_diag";

    private ReminderNotifier() {}

    /** Diagnostics prefs in device-protected storage: writable from a cold/locked-boot process. */
    private static SharedPreferences diagPrefs(Context context) {
        return AlarmDiag.storageContext(context).getSharedPreferences(DIAG_PREFS, Context.MODE_PRIVATE);
    }

    /** What happened the last time a reminder fired, so the Reminder status panel can show it. */
    private static void record(Context context, String id, String result) {
        Log.i(TAG, "reminder " + id + ": " + result);
        AlarmDiag.log(context, "reminder", id, result);
        try {
            SharedPreferences.Editor edit = diagPrefs(context).edit();
            edit.putString("lastResult", result).putString("lastId", id).putLong("lastAt", System.currentTimeMillis()).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    /** The receiver started (proves AlarmManager delivered the broadcast, before anything can fail). */
    static void markReceiver(Context context, String id) {
        try {
            diagPrefs(context).edit()
                .putLong("receiverAt", System.currentTimeMillis()).putString("receiverId", id == null ? "(no id)" : id).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    /** A reminder was handed to AlarmManager (what mode, for when). */
    static void markScheduled(Context context, String id, long at, String mode) {
        try {
            diagPrefs(context).edit()
                .putString("schedId", id).putLong("schedAt", at).putString("schedMode", mode)
                .putLong("schedMadeAt", System.currentTimeMillis()).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    static JSONObject lastResult(Context context) {
        JSONObject out = new JSONObject();
        try {
            SharedPreferences prefs = diagPrefs(context);
            out.put("result", prefs.getString("lastResult", ""));
            out.put("id", prefs.getString("lastId", ""));
            out.put("at", prefs.getLong("lastAt", 0L));
            out.put("receiverId", prefs.getString("receiverId", ""));
            out.put("receiverAt", prefs.getLong("receiverAt", 0L));
            out.put("schedId", prefs.getString("schedId", ""));
            out.put("schedAt", prefs.getLong("schedAt", 0L));
            out.put("schedMode", prefs.getString("schedMode", ""));
            out.put("schedMadeAt", prefs.getLong("schedMadeAt", 0L));
        } catch (Throwable ignored) { /* empty */ }
        return out;
    }

    /** Notifications allowed for the app (the Android 13+ permission, or the app switch before) and the channel not blocked. */
    static boolean notificationsAllowed(Context context) {
        try {
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            return manager != null && manager.areNotificationsEnabled();
        } catch (Throwable error) { return true; }
    }

    static boolean channelEnabled(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true;
        try {
            ensureChannel(context);
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            NotificationChannel channel = manager == null ? null : manager.getNotificationChannel(CHANNEL_ID);
            return channel != null && channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
        } catch (Throwable error) { return false; }
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (manager == null || manager.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Event reminders", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Reminders for calendar events");
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[] { 0, 250, 200, 250 });
        channel.enableLights(true);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        channel.setSound(sound, new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        manager.createNotificationChannel(channel);
    }

    static int notificationId(String id) {
        return AlarmScheduler.requestCode(id, 43);
    }

    /**
     * Posts the reminder notification natively (no WebView/JS), returning
     * "shown" only when it was actually posted. The caller uses that to
     * confirm delivery; anything else leaves the occurrence open for the
     * backup alarm / missed-reminder path instead of silently losing it.
     */
    static String post(Context context, String id, JSONObject reminder) {
        try {
            ensureChannel(context);
            if (!notificationsAllowed(context)) {
                // POST_NOTIFICATIONS denied (Android 13+) or notifications switched off for the app: notify() would be dropped silently.
                record(context, id, "blocked: notifications are off for this app");
                return "blocked: notifications are off for this app";
            }
            if (!channelEnabled(context)) {
                record(context, id, "blocked: the Event reminders channel is off");
                return "blocked: the Event reminders channel is off";
            }
            String title = reminder.optString("title", "Reminder");
            String body = reminder.optString("body", "");
            JSONObject extra = reminder.optJSONObject("extra");
            String route = extra != null ? extra.optString("route", "") : "";
            String eventId = extra != null ? extra.optString("calendarEventId", "") : "";

            Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
            if (launch == null) launch = new Intent(context, AlarmActivity.class).putExtra("title", title).putExtra("body", body);
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            if (!route.isEmpty()) launch.putExtra(EXTRA_ROUTE, route);
            if (!eventId.isEmpty()) launch.putExtra(EXTRA_EVENT_ID, eventId);
            PendingIntent open = PendingIntent.getActivity(context, AlarmScheduler.requestCode(id, 47), launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(context, CHANNEL_ID)
                : new Notification.Builder(context);
            builder.setSmallIcon(smallIcon(context))
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_REMINDER)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setShowWhen(true)
                .setWhen(System.currentTimeMillis())
                .setContentIntent(open);
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                builder.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
            }
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) { record(context, id, "failed: no NotificationManager"); return "failed: no NotificationManager"; }
            manager.notify(notificationId(id), builder.build());
            record(context, id, "shown");
            return "shown";
        } catch (Throwable error) {
            Log.e(TAG, "reminder notification failed", error);
            record(context, id, "failed: " + error);
            return "failed: " + error;
        }
    }

    private static int smallIcon(Context context) {
        int icon = context.getResources().getIdentifier("ic_stat_nativekit", "drawable", context.getPackageName());
        return icon != 0 ? icon : context.getApplicationInfo().icon;
    }
}
