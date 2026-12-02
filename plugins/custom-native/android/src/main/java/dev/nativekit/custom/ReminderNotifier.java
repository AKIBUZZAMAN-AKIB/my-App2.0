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
import android.os.Build;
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

    private ReminderNotifier() {}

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

    static void post(Context context, String id, JSONObject reminder) {
        try {
            ensureChannel(context);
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
            if (manager != null) manager.notify(notificationId(id), builder.build());
        } catch (RuntimeException ignored) {
            // Notifications blocked (POST_NOTIFICATIONS denied): nothing more a receiver can do.
        }
    }

    private static int smallIcon(Context context) {
        int icon = context.getResources().getIdentifier("ic_stat_nativekit", "drawable", context.getPackageName());
        return icon != 0 ? icon : context.getApplicationInfo().icon;
    }
}
