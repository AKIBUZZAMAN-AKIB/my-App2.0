package dev.nativekit.custom;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;
import androidx.annotation.Nullable;
import org.json.JSONObject;

public class AlarmService extends Service {
    public static final String ACTION_START = "dev.nativekit.ALARM_START";
    public static final String ACTION_STOP = "dev.nativekit.ALARM_STOP";
    private MediaPlayer player;
    private Vibrator vibrator;
    private PowerManager.WakeLock wakeLock;
    private String activeId;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable autoStop = this::stopRinging;

    @Override public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || ACTION_STOP.equals(intent.getAction())) {
            stopRinging();
            return START_NOT_STICKY;
        }
        activeId = intent.getStringExtra("alarmId");
        String title = intent.getStringExtra("title");
        String body = intent.getStringExtra("body");
        boolean fullScreen = intent.getBooleanExtra("fullScreen", false);
        try {
            Notification notification = createNotification(title == null ? "Alarm" : title, body == null ? "" : body, fullScreen);
            if (Build.VERSION.SDK_INT >= 29) startForeground(AlarmScheduler.requestCode(activeId, 41), notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(AlarmScheduler.requestCode(activeId, 41), notification);
        } catch (RuntimeException error) {
            // Android 12+ can refuse startForeground() here (ForegroundServiceStartNotAllowedException,
            // or a missing foreground-service permission). The receiver's try/catch cannot see this
            // because it happens inside the service. Ring from a high-priority alarm notification
            // instead, built from the intent extras: the receiver has already run
            // scheduler.onFired(id), which deletes a one-shot from the store (and rewrites a
            // repeat to its next occurrence), so re-reading the store here found nothing for
            // one-shots and the fallback notification never posted — the alarm was silent.
            Log.e(AlarmScheduler.TAG, "startForeground refused for alarm " + activeId + ", posting fallback notification", error);
            if (activeId != null) AlarmReceiver.postFallbackNotification(this, activeId, alarmFromExtras(intent, title, body, fullScreen));
            // If another alarm is already ringing in this service, keep it ringing; only
            // stop when this failed start is all there is.
            if (player == null) stopSelf();
            return START_NOT_STICKY;
        }
        beginRinging();
        // Like a clock app, stop ringing by itself after 10 minutes (the wake lock ends then too).
        handler.removeCallbacks(autoStop);
        handler.postDelayed(autoStop, 10 * 60_000L);
        return START_NOT_STICKY;
    }

    private Notification createNotification(String title, String body, boolean fullScreen) {
        Intent stop = new Intent(this, AlarmActionReceiver.class).setAction(ACTION_STOP).putExtra("alarmId", activeId);
        PendingIntent stopPending = PendingIntent.getBroadcast(this, AlarmScheduler.requestCode(activeId, 23), stop, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Intent launch = new Intent(this, AlarmActivity.class).putExtra("alarmId", activeId).putExtra("title", title).putExtra("body", body)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent launchPending = PendingIntent.getActivity(this, AlarmScheduler.requestCode(activeId, 31), launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, NativeConfig.alarmChannel(this))
            : new Notification.Builder(this);
        builder.setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(title)
            .setContentText(body)
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setContentIntent(launchPending)
            .addAction(new Notification.Action.Builder(null, getString(R.string.nativekit_alarm_stop), stopPending).build());
        if (fullScreen && canUseFullScreenIntent(this)) builder.setFullScreenIntent(launchPending, true);
        return builder.build();
    }

    /** The fired occurrence as the receiver snapshotted it into the start intent (see onStartCommand). */
    private static JSONObject alarmFromExtras(Intent intent, String title, String body, boolean fullScreen) {
        String json = intent.getStringExtra("alarmJson");
        if (json != null) {
            try { return new JSONObject(json); } catch (Exception ignored) { /* fall through to the plain extras */ }
        }
        JSONObject alarm = new JSONObject();
        try {
            alarm.put("title", title == null ? "Alarm" : title);
            alarm.put("body", body == null ? "" : body);
            alarm.put("fullScreen", fullScreen);
        } catch (Exception ignored) {}
        return alarm;
    }

    /**
     * Android 14+: USE_FULL_SCREEN_INTENT is auto-granted only to calling/alarm-clock apps;
     * every other app must check canUseFullScreenIntent() and may need the user to grant it
     * in Settings (requestFullScreenIntentAccess). Before Android 14 the declared permission
     * is enough. Shared by the ringing notification and AlarmReceiver's fallback.
     */
    static boolean canUseFullScreenIntent(Context context) {
        if (Build.VERSION.SDK_INT < 34) return true;
        NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        return manager != null && manager.canUseFullScreenIntent();
    }

    private void createChannel() {
        ensureChannel(this);
    }

    /** Creates the alarm channel; also used by AlarmReceiver's fallback notification. */
    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        NotificationChannel channel = new NotificationChannel(NativeConfig.alarmChannel(context), context.getString(R.string.nativekit_alarm_channel_name), NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("User scheduled alarms");
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[]{0, 700, 350, 700});
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.setSound(null, null); // MediaPlayer owns looping alarm audio.
        context.getSystemService(NotificationManager.class).createNotificationChannel(channel);
    }

    /**
     * Channel for the notification posted when the ringing service could not be started
     * (AlarmReceiver's fallback). The main alarm channel is silent on purpose (the service's
     * MediaPlayer plays the alarm), so a fallback posted there made no sound at all. This one
     * plays the phone's alarm tone itself, on the alarm audio stream, so it rings even with the
     * ringer on silent / vibrate (like the Clock app). Channel sound cannot be changed after a
     * channel exists, which is why this is a separate id.
     */
    static String ensureRingChannel(Context context) {
        String id = NativeConfig.alarmChannel(context) + "_ring";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return id;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager.getNotificationChannel(id) != null) return id;
        NotificationChannel channel = new NotificationChannel(id, context.getString(R.string.nativekit_alarm_channel_name) + " (sound)", NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Alarms that ring from a notification");
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[]{0, 700, 350, 700});
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        channel.setBypassDnd(true);
        Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
        if (sound == null) sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        channel.setSound(sound, new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        manager.createNotificationChannel(channel);
        return id;
    }

    /**
     * Channel for "missed alarm" notifications (AlarmReceiver.postMissedNotification): an
     * alarm that came due while the phone was off. Deliberately separate from the ring
     * channel — normal notification sound on the notification stream, no DND bypass — since
     * it is late information, not a ringing alarm.
     */
    static String ensureMissedChannel(Context context) {
        String id = NativeConfig.alarmChannel(context) + "_missed";
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return id;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || manager.getNotificationChannel(id) != null) return id;
        NotificationChannel channel = new NotificationChannel(id, context.getString(R.string.nativekit_missed_alarm_channel_name), NotificationManager.IMPORTANCE_HIGH);
        channel.setDescription("Alarms that came due while the phone was off");
        channel.enableVibration(true);
        channel.setVibrationPattern(new long[]{0, 250, 200, 250});
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
        channel.setSound(sound, new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build());
        manager.createNotificationChannel(channel);
        return id;
    }

    private void beginRinging() {
        try {
            PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NativeKit:Alarm");
            wakeLock.acquire(10 * 60_000L);
        } catch (Exception ignored) {}
        try {
            Uri sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            if (sound == null) sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION);
            player = new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
            player.setDataSource(this, sound);
            player.setLooping(true);
            player.prepare();
            player.start();
        } catch (Exception ignored) {}
        try {
            vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            long[] pattern = {0, 700, 350, 700};
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            else vibrator.vibrate(pattern, 0);
        } catch (Exception ignored) {}
    }

    private void stopRinging() {
        handler.removeCallbacks(autoStop);
        if (player != null) { try { player.stop(); } catch (Exception ignored) {} player.release(); player = null; }
        if (vibrator != null) vibrator.cancel();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() { stopRinging(); super.onDestroy(); }
    @Nullable @Override public IBinder onBind(Intent intent) { return null; }
}
