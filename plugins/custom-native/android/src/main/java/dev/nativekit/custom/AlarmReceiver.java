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

        Intent service = new Intent(context, AlarmService.class)
            .setAction(AlarmService.ACTION_START)
            .putExtra("alarmId", id)
            .putExtra("title", alarm.optString("title", "Alarm"))
            .putExtra("body", alarm.optString("body", ""))
            .putExtra("fullScreen", alarm.optBoolean("fullScreen", false));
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
            if (alarm.optBoolean("fullScreen", false)) builder.setFullScreenIntent(launchPending, true);
            Notification notification = builder.build();
            // Repeat the alarm sound until the user opens or dismisses it, like a real alarm.
            notification.flags |= Notification.FLAG_INSISTENT;
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) manager.notify(AlarmScheduler.requestCode(id, 41), notification);
        } catch (RuntimeException ignored) {
            // Notifications blocked: nothing more a receiver can do.
        }
    }
}
