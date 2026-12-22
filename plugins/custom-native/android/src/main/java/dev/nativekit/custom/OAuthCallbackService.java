package dev.nativekit.custom;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.app.PendingIntent;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

/**
 * Keep-alive while a loopback OAuth callback listener waits for the browser.
 *
 * Without this, opening the system browser/Custom Tab backgrounds the app and
 * Android's cached-app freezer (and OEM battery managers) can freeze the
 * process: the listening socket still completes the TCP handshake in the
 * kernel, but nobody accepts/answers, so Chrome spins forever on the
 * localhost redirect and the code never arrives (build-196 report). A
 * foreground service keeps the process unfrozen for the few minutes sign-in
 * takes; it stops itself on callback, cancel, or timeout.
 */
public class OAuthCallbackService extends Service {
    static final String CHANNEL_ID = "nativekit_oauth_signin";
    private static final int NOTIFICATION_ID = 0x0A17;
    private PowerManager.WakeLock wakeLock;

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        long timeoutMs = intent == null ? 180000L : intent.getLongExtra("timeoutMs", 180000L);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID, "Sign-in in progress", NotificationManager.IMPORTANCE_LOW);
                channel.setDescription("Keeps sign-in capture alive while the browser is open");
                channel.setShowBadge(false);
                getSystemService(NotificationManager.class).createNotificationChannel(channel);
            }
            Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                ? new Notification.Builder(this, CHANNEL_ID)
                : new Notification.Builder(this);
            Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
            PendingIntent launchPending = launch == null ? null : PendingIntent.getActivity(
                this, 0, launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
            if (launchPending != null) builder.setContentIntent(launchPending);
            Notification notification = builder
                .setSmallIcon(getApplicationInfo().icon)
                .setContentTitle("Waiting for sign-in")
                .setContentText("Finish sign-in in the browser; this app will capture the result.")
                .setOngoing(true)
                .setCategory(Notification.CATEGORY_SERVICE)
                .build();
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, notification, 0);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
        } catch (RuntimeException error) {
            // FGS refused (permission/OEM policy): the listener still runs,
            // just without the anti-freeze guarantee. Never crash sign-in.
            Log.w("OAuthCallback", "foreground keep-alive refused", error);
            stopSelf();
            return START_NOT_STICKY;
        }
        try {
            PowerManager manager = (PowerManager) getSystemService(POWER_SERVICE);
            if (manager != null) {
                wakeLock = manager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "NativeKit:OAuthCallback");
                wakeLock.acquire(Math.max(30000L, Math.min(600000L, timeoutMs)) + 30000L);
            }
        } catch (Exception ignored) {}
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Exception ignored) {}
        wakeLock = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
