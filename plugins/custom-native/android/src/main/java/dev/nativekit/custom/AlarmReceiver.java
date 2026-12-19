package dev.nativekit.custom;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;
import org.json.JSONObject;

public class AlarmReceiver extends BroadcastReceiver {
    static final String FIRED_BROADCAST = "dev.nativekit.custom.ALARM_FIRED";

    @Override
    public void onReceive(Context context, Intent intent) {
        // FIRST statement: prove AlarmManager delivered the broadcast, before any parsing or condition.
        ReminderNotifier.markReceiver(context, intent == null ? null : intent.getStringExtra("alarmId"));
        String id = intent == null ? null : intent.getStringExtra("alarmId");
        long firedFor = intent == null ? 0L : intent.getLongExtra("at", 0L);
        Log.i(AlarmScheduler.TAG, "onReceive action=" + (intent == null ? null : intent.getAction()) + " id=" + id + " at=" + firedFor + " now=" + System.currentTimeMillis());
        if (id == null) return;
        AlarmScheduler scheduler = new AlarmScheduler(context);
        JSONObject alarm = scheduler.get(id);
        if (alarm == null) {
            Log.i(AlarmScheduler.TAG, "no stored item for " + id + " (already handled by primary/backup, or cancelled)");
            return;
        }
        long storedAt = alarm.optLong("scheduledAt", 0L);
        if (firedFor != 0L && storedAt != 0L && firedFor != storedAt) { Log.i(AlarmScheduler.TAG, "stale fire for " + id); return; }
        // Primary and backup alarm: only the first one for this id + time does anything.
        if (!ReminderNotifier.claimFire(context, id, storedAt)) { Log.i(AlarmScheduler.TAG, "duplicate fire dropped " + id); return; }

        // A calendar "Reminder": same exact AlarmManager path as an alarm, but only a normal
        // high-importance notification (no ringing service, no full-screen activity).
        if (AlarmScheduler.KIND_REMINDER.equals(alarm.optString("kind", AlarmScheduler.KIND_ALARM))) {
            try {
                ReminderNotifier.post(context, id, alarm);
                context.sendBroadcast(new Intent(FIRED_BROADCAST).setPackage(context.getPackageName()).putExtra("alarmId", id));
            } catch (Throwable error) {
                Log.e("NKReminder", "reminder receiver failed", error);
            }
            scheduler.onFired(id);
            return;
        }

        // Carry the full fired-occurrence alarm in the intent, not just id/title/body:
        // scheduler.onFired(id) below deletes a one-shot from the store (or rewrites a
        // repeat's scheduledAt to the next occurrence) before AlarmService.onStartCommand
        // runs, so the service cannot re-read this occurrence from the store. If
        // startForeground() throws inside the service, its fallback notification is built
        // from these extras. The snapshot is taken now, before onFired mutates anything.
        Intent service = new Intent(context, AlarmService.class)
            .setAction(AlarmService.ACTION_START)
            .putExtra("alarmId", id)
            .putExtra("title", alarm.optString("title", "Alarm"))
            .putExtra("body", alarm.optString("body", ""))
            .putExtra("fullScreen", alarm.optBoolean("fullScreen", false))
            .putExtra("at", storedAt)
            .putExtra("alarmJson", alarm.toString());
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(service);
            else context.startService(service);
        } catch (RuntimeException error) {
            // Android 12+ may refuse a foreground-service start from the background: post a notification instead.
            postFallbackNotification(context, id, alarm);
        }

        context.sendBroadcast(new Intent(FIRED_BROADCAST).setPackage(context.getPackageName()).putExtra("alarmId", id));
        scheduler.onFired(id);
    }

    static void postFallbackNotification(Context context, String id, JSONObject alarm) {
        try {
            String channelId = AlarmService.ensureRingChannel(context);
            String title = alarm.optString("title", "Alarm");
            String body = alarm.optString("body", "");
            Intent launch = new Intent(context, AlarmActivity.class).putExtra("alarmId", id).putExtra("title", title).putExtra("body", body)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent launchPending = PendingIntent.getActivity(context, AlarmScheduler.requestCode(id, 31), launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(context, channelId)
                : new Notification.Builder(context);
            Intent stop = new Intent(context, AlarmActionReceiver.class).setAction(AlarmService.ACTION_STOP).putExtra("alarmId", id);
            PendingIntent stopPending = PendingIntent.getBroadcast(context, AlarmScheduler.requestCode(id, 23), stop,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            builder.setSmallIcon(context.getApplicationInfo().icon)
                .setContentTitle(title)
                .setContentText(body)
                .setCategory(Notification.CATEGORY_ALARM)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setContentIntent(launchPending)
                .setDeleteIntent(stopPending)
                .addAction(new Notification.Action.Builder(null, context.getString(R.string.nativekit_alarm_stop), stopPending).build());
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                builder.setPriority(Notification.PRIORITY_MAX).setDefaults(Notification.DEFAULT_ALL);
            }
            // Android 14+: USE_FULL_SCREEN_INTENT is only auto-granted to calling/alarm-clock
            // apps; other apps must check canUseFullScreenIntent() (same check AlarmService
            // makes) instead of attaching a full-screen intent the system will not honour.
            if (alarm.optBoolean("fullScreen", false) && AlarmService.canUseFullScreenIntent(context)) builder.setFullScreenIntent(launchPending, true);
            Notification notification = builder.build();
            // Repeat the alarm sound until the user opens or dismisses it, like a real alarm.
            notification.flags |= Notification.FLAG_INSISTENT;
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(AlarmScheduler.requestCode(id, 41), notification);
        } catch (RuntimeException ignored) {
            // Notifications blocked: nothing more a receiver can do.
        }
    }

    /**
     * A one-shot alarm whose time passed while the phone was off (found by
     * AlarmScheduler.restoreAll on boot / app start / exact-alarm grant). It is too late to
     * ring, so post an honest, dismissible "missed alarm" notification naming the original
     * time and title, on its own channel (normal notification sound, no insistent ringing,
     * no full-screen intent, no DND bypass). If notifications are denied for the app
     * (POST_NOTIFICATIONS on Android 13+, or the app switch) or the channel is blocked, the
     * notification cannot show: log it and let restoreAll drop the alarm as before.
     */
    static void postMissedNotification(Context context, String id, JSONObject alarm, long at) {
        try {
            if (!ReminderNotifier.notificationsAllowed(context)) {
                Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": notifications are off for this app, cannot show missed-alarm notification");
                return;
            }
            String channelId = AlarmService.ensureMissedChannel(context);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager channels = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                android.app.NotificationChannel channel = channels == null ? null : channels.getNotificationChannel(channelId);
                if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                    Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": missed-alarms channel is blocked, cannot show missed-alarm notification");
                    return;
                }
            }
            String title = alarm.optString("title", "Alarm");
            String body = alarm.optString("body", "");
            String when = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT)
                .format(new java.util.Date(at));
            String text = "Was set for " + when + "." + (body.isEmpty() ? "" : " " + body);
            Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
            if (launch == null) launch = new Intent(context, AlarmActivity.class).putExtra("alarmId", id).putExtra("title", title).putExtra("body", body);
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent launchPending = PendingIntent.getActivity(context, AlarmScheduler.requestCode(id, 61), launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(context, channelId)
                : new Notification.Builder(context);
            builder.setSmallIcon(context.getApplicationInfo().icon)
                .setContentTitle("Missed alarm: " + title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setCategory(Notification.CATEGORY_ALARM)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setShowWhen(true)
                .setWhen(at)
                .setContentIntent(launchPending);
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                builder.setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
            }
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(AlarmScheduler.requestCode(id, 59), builder.build());
        } catch (RuntimeException error) {
            Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": missed-alarm notification failed", error);
        }
    }
}
