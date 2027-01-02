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
        String action = intent == null ? null : intent.getAction();
        boolean backup = AlarmScheduler.ACTION_FIRE_BACKUP.equals(action);
        long firedFor = intent == null ? 0L : intent.getLongExtra("at", 0L);
        Log.i(AlarmScheduler.TAG, "onReceive action=" + action + " id=" + id + " at=" + firedFor + " now=" + System.currentTimeMillis());
        AlarmDiag.log(context, "receiver", id, "action=" + action + " at=" + firedFor
            + " notifications=" + ReminderNotifier.notificationsAllowed(context));
        if (id == null) return;
        AlarmScheduler scheduler = new AlarmScheduler(context);
        JSONObject alarm = scheduler.get(id);
        if (alarm == null) {
            // Already delivered and cleaned up by the primary, or cancelled by the user.
            AlarmDiag.log(context, "receiver-no-store", id, "backup=" + backup + " at=" + firedFor);
            return;
        }
        long storedAt = alarm.optLong("scheduledAt", 0L);
        if (firedFor != 0L && storedAt != 0L && firedFor != storedAt) {
            AlarmDiag.log(context, "receiver-stale", id, "firedFor=" + firedFor + " storedAt=" + storedAt);
            return;
        }
        // Two-phase claim: this records an ATTEMPT, not a delivery. The old
        // claimFire() marked the occurrence handled here, before anything had
        // rung, so when the primary attempt then failed (foreground service
        // refused, fallback notification blocked, process killed) the backup
        // alarm was dropped as a duplicate and onFired had already deleted
        // the one-shot: silent, unrecoverable, and invisible. Now only a
        // confirmed delivery (service ringing / notification posted) closes
        // the occurrence; the backup retries anything unconfirmed.
        if (!AlarmDiag.beginAttempt(context, id, storedAt, backup ? "backup" : "primary")) {
            AlarmDiag.log(context, "receiver-duplicate", id, "backup=" + backup + " at=" + storedAt
                + " state=" + AlarmDiag.state(context, id, storedAt));
            return;
        }

        // A calendar "Reminder": same exact AlarmManager path as an alarm, but only a normal
        // high-importance notification (no ringing service, no full-screen activity).
        // Posted natively here, with no WebView/JS involved, so it works with the process dead.
        if (AlarmScheduler.KIND_REMINDER.equals(alarm.optString("kind", AlarmScheduler.KIND_ALARM))) {
            String result;
            try {
                result = ReminderNotifier.post(context, id, alarm);
            } catch (Throwable error) {
                Log.e("NKReminder", "reminder receiver failed", error);
                result = "failed: " + error;
            }
            if ("shown".equals(result)) {
                AlarmDiag.markDelivered(context, id, storedAt, "reminder-notification");
                context.sendBroadcast(new Intent(FIRED_BROADCAST).setPackage(context.getPackageName()).putExtra("alarmId", id));
                scheduler.onFiredOccurrence(id, storedAt);
            } else {
                AlarmDiag.markFailed(context, id, storedAt, "reminder " + result);
                // Primary failed: leave the item stored for the backup retry.
                // Backup failed too: a repeat advances; a one-shot stays stored
                // so restoreAll can surface it as missed instead of losing it.
                if (backup) scheduler.finalizeUndelivered(id, storedAt);
            }
            return;
        }

        // Carry the full fired-occurrence alarm in the intent, not just id/title/body:
        // the store entry is only deleted/advanced after delivery is confirmed,
        // but a repeat's scheduledAt may already have moved by the time a late
        // backup attempt runs, so the service still cannot rely on re-reading
        // this occurrence from the store. The snapshot is taken now.
        Intent service = new Intent(context, AlarmService.class)
            .setAction(AlarmService.ACTION_START)
            .putExtra("alarmId", id)
            .putExtra("title", alarm.optString("title", "Alarm"))
            .putExtra("body", alarm.optString("body", ""))
            .putExtra("fullScreen", alarm.optBoolean("fullScreen", false))
            .putExtra("at", storedAt)
            .putExtra("source", backup ? "backup" : "primary")
            .putExtra("alarmJson", alarm.toString());
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(service);
            else context.startService(service);
            AlarmDiag.log(context, "fgs-start-requested", id, "backup=" + backup + " at=" + storedAt
                + " mode=" + alarm.optString("platformMode", ""));
            context.sendBroadcast(new Intent(FIRED_BROADCAST).setPackage(context.getPackageName()).putExtra("alarmId", id));
            // Deliberately no onFired here: AlarmService confirms delivery and
            // finalizes the occurrence. If it never confirms (refused, killed),
            // the backup alarm retries with the store entry still intact.
        } catch (RuntimeException error) {
            // Android 12+ refuses a foreground-service start from the background
            // unless an exemption applies. An exact alarm (setAlarmClock /
            // setExactAndAllowWhileIdle) is an exemption; the inexact fallback
            // used without the "Alarms & reminders" grant is NOT, so in that
            // mode a swiped-away app lands here every time. Ring from the
            // insistent fallback notification instead, and record why.
            AlarmDiag.log(context, "fgs-start-refused", id, "backup=" + backup + " at=" + storedAt
                + " mode=" + alarm.optString("platformMode", "")
                + " exactGranted=" + scheduler.canScheduleExact() + " error=" + error);
            if (postFallbackNotification(context, id, alarm)) {
                AlarmDiag.markDelivered(context, id, storedAt, "fallback-notification");
                context.sendBroadcast(new Intent(FIRED_BROADCAST).setPackage(context.getPackageName()).putExtra("alarmId", id));
                scheduler.onFiredOccurrence(id, storedAt);
            } else {
                AlarmDiag.markFailed(context, id, storedAt, "fgs refused (" + error.getClass().getSimpleName()
                    + ") and fallback notification not posted");
                if (backup) scheduler.finalizeUndelivered(id, storedAt);
            }
        }
    }

    /** True only when the insistent fallback notification was actually posted. */
    static boolean postFallbackNotification(Context context, String id, JSONObject alarm) {
        try {
            if (!ReminderNotifier.notificationsAllowed(context)) {
                // POST_NOTIFICATIONS denied (Android 13+) or notifications off:
                // notify() would be dropped silently, so say so in the log.
                AlarmDiag.log(context, "fallback-blocked", id, "notifications are off for this app");
                return false;
            }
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
            if (manager == null) {
                AlarmDiag.log(context, "fallback-blocked", id, "no NotificationManager");
                return false;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                android.app.NotificationChannel channel = manager.getNotificationChannel(channelId);
                if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                    AlarmDiag.log(context, "fallback-blocked", id, "ring channel is blocked");
                    return false;
                }
            }
            manager.notify(AlarmScheduler.requestCode(id, 41), notification);
            AlarmDiag.log(context, "fallback-posted", id, "channel=" + channelId);
            return true;
        } catch (RuntimeException error) {
            AlarmDiag.log(context, "fallback-failed", id, "error=" + error);
            return false;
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
    static boolean postMissedNotification(Context context, String id, JSONObject alarm, long at) {
        try {
            if (!ReminderNotifier.notificationsAllowed(context)) {
                Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": notifications are off for this app, cannot show missed-alarm notification");
                AlarmDiag.log(context, "missed-blocked", id, "notifications are off for this app");
                return false;
            }
            String channelId = AlarmService.ensureMissedChannel(context);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager channels = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
                android.app.NotificationChannel channel = channels == null ? null : channels.getNotificationChannel(channelId);
                if (channel != null && channel.getImportance() == NotificationManager.IMPORTANCE_NONE) {
                    Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": missed-alarms channel is blocked, cannot show missed-alarm notification");
                    AlarmDiag.log(context, "missed-blocked", id, "missed-alarms channel is blocked");
                    return false;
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
            if (manager == null) return false;
            manager.notify(AlarmScheduler.requestCode(id, 59), builder.build());
            AlarmDiag.log(context, "missed-posted", id, "at=" + at);
            return true;
        } catch (RuntimeException error) {
            Log.w(AlarmScheduler.TAG, "missed alarm " + id + ": missed-alarm notification failed", error);
            AlarmDiag.log(context, "missed-failed", id, "error=" + error);
            return false;
        }
    }
}
