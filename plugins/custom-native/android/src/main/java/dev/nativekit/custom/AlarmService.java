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
    private long activeAt;
    private boolean audioFallbackTried;
    private final android.os.Handler handler = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable autoStop = this::stopRinging;

    @Override public void onCreate() {
        super.onCreate();
        createChannel();
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            AlarmDiag.log(this, "stop-requested", intent.getStringExtra("alarmId"), "activeId=" + activeId);
            stopRinging();
            return START_NOT_STICKY;
        }
        if (intent == null) {
            // Sticky restart after the process was killed while ringing (OEM
            // cleaner, low memory): resume from the persisted ringing record
            // instead of going silent. A stale record (alarm long over, or
            // already stopped) is dropped.
            JSONObject record = AlarmDiag.ringing(this);
            long startedAt = record == null ? 0L : record.optLong("startedAt", 0L);
            if (record == null || System.currentTimeMillis() - startedAt > 10 * 60_000L) {
                AlarmDiag.clearRinging(this);
                stopRinging();
                return START_NOT_STICKY;
            }
            AlarmDiag.log(this, "service-resume", record.optString("id"), "sticky restart, resuming ringing");
            intent = new Intent(this, AlarmService.class).setAction(ACTION_START)
                .putExtra("alarmId", record.optString("id"))
                .putExtra("title", record.optString("title", "Alarm"))
                .putExtra("body", record.optString("body", ""))
                .putExtra("fullScreen", record.optBoolean("fullScreen", false))
                .putExtra("at", record.optLong("at", 0L))
                .putExtra("source", "sticky-resume")
                .putExtra("alarmJson", record.optString("alarmJson", ""));
        }
        String id = intent.getStringExtra("alarmId");
        long at = intent.getLongExtra("at", 0L);
        String source = intent.getStringExtra("source");
        boolean backup = "backup".equals(source);
        String title = intent.getStringExtra("title");
        String body = intent.getStringExtra("body");
        boolean fullScreen = intent.getBooleanExtra("fullScreen", false);

        // Backup retry while the primary is already ringing this occurrence:
        // confirm and leave the audio alone (restarting it would stutter and
        // leak the first MediaPlayer).
        if (id != null && id.equals(activeId) && at == activeAt && player != null) {
            AlarmDiag.log(this, "service-already-ringing", id, "source=" + source + " at=" + at);
            confirmDelivered(id, at, "foreground-service");
            return START_STICKY;
        }

        // A different alarm takes over: release the previous ring first.
        releaseRing();
        activeId = id;
        activeAt = at;
        audioFallbackTried = false;
        try {
            Notification notification = createNotification(title == null ? "Alarm" : title, body == null ? "" : body, fullScreen);
            if (Build.VERSION.SDK_INT >= 29) startForeground(AlarmScheduler.requestCode(activeId, 41), notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            else startForeground(AlarmScheduler.requestCode(activeId, 41), notification);
        } catch (RuntimeException error) {
            // Android 12+ can refuse startForeground() here (ForegroundServiceStartNotAllowedException,
            // or a missing foreground-service permission). The receiver's try/catch cannot see this
            // because it happens inside the service. Ring from a high-priority alarm notification
            // instead, built from the intent extras (the store entry may already have advanced).
            AlarmDiag.log(this, "fgs-refused-in-service", activeId, "source=" + source + " at=" + at + " error=" + error);
            Log.e(AlarmScheduler.TAG, "startForeground refused for alarm " + activeId + ", posting fallback notification", error);
            boolean posted = activeId != null
                && AlarmReceiver.postFallbackNotification(this, activeId, alarmFromExtras(intent, title, body, fullScreen));
            if (posted) {
                confirmDelivered(activeId, at, "fallback-notification");
            } else {
                AlarmDiag.markFailed(this, activeId, at, "startForeground refused (" + error.getClass().getSimpleName()
                    + ") and fallback notification not posted");
                if (backup) new AlarmScheduler(this).finalizeUndelivered(activeId, at);
            }
            activeId = null;
            if (player == null) stopSelf();
            return START_NOT_STICKY;
        }

        // Persist what is ringing before making noise, so a process kill can resume it.
        try {
            JSONObject record = new JSONObject();
            record.put("id", activeId);
            record.put("at", at);
            record.put("title", title == null ? "Alarm" : title);
            record.put("body", body == null ? "" : body);
            record.put("fullScreen", fullScreen);
            record.put("alarmJson", intent.getStringExtra("alarmJson"));
            record.put("startedAt", System.currentTimeMillis());
            AlarmDiag.setRinging(this, record);
        } catch (Exception ignored) {}

        boolean audio = beginRinging(intent, title, body, fullScreen);
        if (!audio && !audioFallbackTried) {
            // No sound could be played at all and the foreground notification
            // channel is silent by design (MediaPlayer owns the audio): without
            // this, the alarm would be vibration-only and read as "never fired".
            // The insistent fallback notification rings on the alarm stream.
            audioFallbackTried = true;
            if (AlarmReceiver.postFallbackNotification(this, activeId, alarmFromExtras(intent, title, body, fullScreen))) {
                AlarmDiag.log(this, "audio-failed-fallback-posted", activeId, "at=" + at);
                confirmDelivered(activeId, at, "fallback-notification-after-audio-failure");
                stopRinging(true);
                return START_NOT_STICKY;
            }
            AlarmDiag.log(this, "audio-failed-vibrate-only", activeId, "at=" + at
                + " fallback notification also not posted; foreground notification + vibration only");
        }
        confirmDelivered(activeId, at, audio ? "foreground-service" : "foreground-service-vibrate-only");
        // Like a clock app, stop ringing by itself after 10 minutes (the wake lock ends then too).
        handler.removeCallbacks(autoStop);
        handler.postDelayed(autoStop, 10 * 60_000L);
        return START_STICKY;
    }

    /** Marks the occurrence delivered and finalizes it (advance repeat / drop one-shot). */
    private void confirmDelivered(String id, long at, String via) {
        if (id == null) return;
        AlarmDiag.markDelivered(this, id, at, via);
        new AlarmScheduler(this).onFiredOccurrence(id, at);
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

    /**
     * Starts wake lock, looping alarm audio and vibration. Returns true only
     * when audio is actually playing. Every failure is recorded: the old code
     * swallowed them all, so a missing default alarm tone (or a MediaPlayer
     * error) produced a silent alarm on a silent notification channel.
     */
    private boolean beginRinging(Intent intent, String title, String body, boolean fullScreen) {
        try {
            PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
            wakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NativeKit:Alarm");
            wakeLock.acquire(10 * 60_000L);
        } catch (Exception error) {
            AlarmDiag.log(this, "wakelock-failed", activeId, "error=" + error);
        }
        boolean audio = startAudio(intent, title, body, fullScreen);
        try {
            vibrator = (Vibrator) getSystemService(VIBRATOR_SERVICE);
            long[] pattern = {0, 700, 350, 700};
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            else vibrator.vibrate(pattern, 0);
        } catch (Exception error) {
            AlarmDiag.log(this, "vibrate-failed", activeId, "error=" + error);
        }
        int alarmVolume = -1;
        int alarmVolumeMax = -1;
        try {
            android.media.AudioManager audioManager = (android.media.AudioManager) getSystemService(AUDIO_SERVICE);
            if (audioManager != null) {
                alarmVolume = audioManager.getStreamVolume(android.media.AudioManager.STREAM_ALARM);
                alarmVolumeMax = audioManager.getStreamMaxVolume(android.media.AudioManager.STREAM_ALARM);
            }
        } catch (Exception ignored) {}
        AlarmDiag.log(this, "ringing", activeId, "at=" + activeAt + " audio=" + audio
            + " alarmVolume=" + alarmVolume + "/" + alarmVolumeMax);
        return audio;
    }

    /** Tries the alarm tone, then notification, then ringtone; verifies playback actually started. */
    private boolean startAudio(Intent intent, String title, String body, boolean fullScreen) {
        int[] types = {RingtoneManager.TYPE_ALARM, RingtoneManager.TYPE_NOTIFICATION, RingtoneManager.TYPE_RINGTONE};
        String[] names = {"alarm", "notification", "ringtone"};
        for (int i = 0; i < types.length; i++) {
            Uri sound = null;
            try {
                sound = RingtoneManager.getDefaultUri(types[i]);
            } catch (Exception ignored) {}
            if (sound == null) {
                AlarmDiag.log(this, "audio-no-default-tone", activeId, "type=" + names[i]);
                continue;
            }
            MediaPlayer candidate = new MediaPlayer();
            try {
                candidate.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build());
                candidate.setDataSource(this, sound);
                candidate.setLooping(true);
                candidate.setOnErrorListener((mp, what, extra) -> {
                    AlarmDiag.log(this, "audio-error", activeId, "what=" + what + " extra=" + extra);
                    // Playback died mid-ring: fall back to the insistent
                    // notification once, on the main thread.
                    handler.post(() -> {
                        if (audioFallbackTried || activeId == null) return;
                        audioFallbackTried = true;
                        if (AlarmReceiver.postFallbackNotification(this, activeId, alarmFromExtras(intent, title, body, fullScreen))) {
                            AlarmDiag.log(this, "audio-error-fallback-posted", activeId, "at=" + activeAt);
                            stopRinging(true);
                        }
                    });
                    return true;
                });
                candidate.prepare();
                candidate.start();
                if (!candidate.isPlaying()) throw new IllegalStateException("MediaPlayer not playing after start()");
                player = candidate;
                AlarmDiag.log(this, "audio-started", activeId, "tone=" + names[i]);
                return true;
            } catch (Exception error) {
                AlarmDiag.log(this, "audio-start-failed", activeId, "tone=" + names[i] + " error=" + error);
                try { candidate.release(); } catch (Exception ignored) {}
            }
        }
        return false;
    }

    /** Releases player/vibrator/wake lock without stopping the service. */
    private void releaseRing() {
        if (player != null) { try { player.stop(); } catch (Exception ignored) {} player.release(); player = null; }
        if (vibrator != null) { try { vibrator.cancel(); } catch (Exception ignored) {} }
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        wakeLock = null;
    }

    private void stopRinging() {
        stopRinging(false);
    }

    private void stopRinging(boolean keepNotification) {
        handler.removeCallbacks(autoStop);
        if (activeId != null) AlarmDiag.log(this, "ringing-stopped", activeId, "at=" + activeAt);
        releaseRing();
        activeId = null;
        AlarmDiag.clearRinging(this);
        // DETACH keeps the notification: the fallback insistent notification
        // shares the foreground notification id, so REMOVE would delete the
        // very notification that is now ringing in the service's place.
        stopForeground(keepNotification ? STOP_FOREGROUND_DETACH : STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override public void onDestroy() { stopRinging(); super.onDestroy(); }
    @Nullable @Override public IBinder onBind(Intent intent) { return null; }
}
