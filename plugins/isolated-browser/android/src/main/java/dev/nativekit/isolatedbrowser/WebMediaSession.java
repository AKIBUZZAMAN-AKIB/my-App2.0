package dev.nativekit.isolatedbrowser;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Base64;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PluginCall;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Item 9: navigator.mediaSession mirrored to a framework MediaSession plus a MediaStyle
 * notification in the host process. One native session per `mediaSession.actions`
 * subscription (random id host JS chose); presses on the system controls go back as
 * webPlatformEvent { channel: 'mediaSession', id, type: 'action', data: { action, seekTime?, seekOffset? } }.
 */
final class WebMediaSession {
    private static final String CHANNEL_ID = "nativekit_mini_app_media";
    private static final String ACTION_PRESS = "dev.nativekit.isolatedbrowser.MEDIA_SESSION_ACTION";
    private static final double SEEK_OFFSET_SECONDS = 10.0;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final Map<String, Entry> SESSIONS = new HashMap<>();
    private static BroadcastReceiver receiver;
    private static int nextNotificationId = 0x4d530000;

    private static final class Entry {
        final String id; final String sessionId; final String appName; final MediaSession media; final int notificationId;
        String title = ""; String artist = ""; String album = ""; Bitmap artwork;
        String state = "none"; double duration; double position; double rate = 1; long positionAt = SystemClock.elapsedRealtime();
        Set<String> actions = new HashSet<>();
        Entry(String id, String sessionId, String appName, MediaSession media, int notificationId) {
            this.id = id; this.sessionId = sessionId; this.appName = appName; this.media = media; this.notificationId = notificationId;
        }
    }

    private WebMediaSession() {}

    static void start(Context context, PluginCall call, WebSpeech.Emitter emitter) {
        String id = call.getString("id", "");
        String sessionId = call.getString("sessionId", "");
        String appName = call.getString("appName", "Mini app");
        if (id == null || id.isEmpty() || id.length() > 64) { NativeKitWebPlatformPlugin.fail(call, "TYPE", "Invalid id"); return; }
        MAIN.post(() -> {
            try {
                if (SESSIONS.containsKey(id)) { NativeKitWebPlatformPlugin.fail(call, "INVALID_STATE", "Media session already started"); return; }
                ensureReceiver(context.getApplicationContext(), emitter);
                MediaSession media = new MediaSession(context.getApplicationContext(), "nativekit-" + id);
                Entry entry = new Entry(id, sessionId == null ? "" : sessionId, appName == null ? "Mini app" : appName, media, nextNotificationId++);
                media.setCallback(new MediaSession.Callback() {
                    @Override public void onPlay() { press(emitter, entry, "play", null, null); }
                    @Override public void onPause() { press(emitter, entry, "pause", null, null); }
                    @Override public void onStop() { press(emitter, entry, "stop", null, null); }
                    @Override public void onSkipToNext() { press(emitter, entry, "nexttrack", null, null); }
                    @Override public void onSkipToPrevious() { press(emitter, entry, "previoustrack", null, null); }
                    @Override public void onFastForward() { press(emitter, entry, "seekforward", null, SEEK_OFFSET_SECONDS); }
                    @Override public void onRewind() { press(emitter, entry, "seekbackward", null, SEEK_OFFSET_SECONDS); }
                    @Override public void onSeekTo(long pos) { press(emitter, entry, "seekto", pos / 1000.0, null); }
                }, MAIN);
                media.setActive(true);
                SESSIONS.put(id, entry);
                apply(context.getApplicationContext(), entry);
                call.resolve();
            } catch (Throwable error) {
                NativeKitWebPlatformPlugin.fail(call, "NOT_SUPPORTED", "Media session unavailable: " + error.getMessage());
            }
        });
    }

    static void update(Context context, PluginCall call) {
        String id = call.getString("id", "");
        MAIN.post(() -> {
            Entry entry = SESSIONS.get(id);
            if (entry == null) { NativeKitWebPlatformPlugin.fail(call, "NOT_FOUND", "Media session is not active"); return; }
            try {
                entry.title = call.getString("title", "");
                entry.artist = call.getString("artist", "");
                entry.album = call.getString("album", "");
                String artwork = call.getString("artwork", "");
                entry.artwork = null;
                if (artwork != null && !artwork.isEmpty()) {
                    byte[] bytes = Base64.decode(artwork, Base64.DEFAULT);
                    BitmapFactory.Options options = new BitmapFactory.Options();
                    options.inJustDecodeBounds = true;
                    BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
                    int sample = 1;
                    while (options.outWidth / sample > 1024 || options.outHeight / sample > 1024) sample *= 2;
                    options = new BitmapFactory.Options();
                    options.inSampleSize = sample;
                    entry.artwork = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
                }
                entry.state = call.getString("state", "none");
                entry.duration = call.getDouble("duration", 0.0);
                entry.position = call.getDouble("position", 0.0);
                entry.rate = call.getDouble("rate", 1.0);
                entry.positionAt = SystemClock.elapsedRealtime();
                Set<String> actions = new HashSet<>();
                JSArray list = call.getArray("actions", new JSArray());
                for (int i = 0; i < list.length(); i++) actions.add(list.optString(i, ""));
                entry.actions = actions;
                apply(context.getApplicationContext(), entry);
                call.resolve();
            } catch (Throwable error) {
                NativeKitWebPlatformPlugin.fail(call, "OPERATION", "Media session update failed: " + error.getMessage());
            }
        });
    }

    static void stop(Context context, PluginCall call) {
        String id = call.getString("id", "");
        MAIN.post(() -> {
            Entry entry = SESSIONS.remove(id);
            if (entry != null) close(context.getApplicationContext(), entry);
            call.resolve();
        });
    }

    /** Session closed (sessionId) or plugin destroyed (null). */
    static void release(Context context, String sessionId) {
        MAIN.post(() -> {
            Iterator<Entry> it = SESSIONS.values().iterator();
            while (it.hasNext()) {
                Entry entry = it.next();
                if (sessionId != null && !sessionId.equals(entry.sessionId)) continue;
                it.remove();
                close(context.getApplicationContext(), entry);
            }
        });
    }

    private static void close(Context context, Entry entry) {
        try { entry.media.setActive(false); entry.media.release(); } catch (Throwable ignored) {}
        try { manager(context).cancel(entry.notificationId); } catch (Throwable ignored) {}
    }

    private static void press(WebSpeech.Emitter emitter, Entry entry, String action, Double seekTime, Double seekOffset) {
        if (!SESSIONS.containsKey(entry.id)) return;
        if (!entry.actions.contains(action)) return;
        JSObject data = new JSObject();
        data.put("action", action);
        if (seekTime != null) data.put("seekTime", seekTime);
        if (seekOffset != null) data.put("seekOffset", seekOffset);
        emitter.emit("mediaSession", entry.id, "action", data);
    }

    private static void ensureReceiver(Context context, WebSpeech.Emitter emitter) {
        if (receiver != null) return;
        receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context c, Intent intent) {
                String id = intent.getStringExtra("id");
                String action = intent.getStringExtra("action");
                Entry entry = id == null ? null : SESSIONS.get(id);
                if (entry == null || action == null) return;
                Double offset = action.equals("seekforward") || action.equals("seekbackward") ? SEEK_OFFSET_SECONDS : null;
                press(emitter, entry, action, null, offset);
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_PRESS);
        // Not exported on every Android version (ContextCompat adds a signature permission below 13).
        androidx.core.content.ContextCompat.registerReceiver(context, receiver, filter, androidx.core.content.ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    private static NotificationManager manager(Context context) {
        return (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
    }

    private static long playbackActions(Set<String> actions) {
        long out = 0;
        if (actions.contains("play")) out |= PlaybackState.ACTION_PLAY;
        if (actions.contains("pause")) out |= PlaybackState.ACTION_PAUSE;
        if (actions.contains("play") && actions.contains("pause")) out |= PlaybackState.ACTION_PLAY_PAUSE;
        if (actions.contains("stop")) out |= PlaybackState.ACTION_STOP;
        if (actions.contains("previoustrack")) out |= PlaybackState.ACTION_SKIP_TO_PREVIOUS;
        if (actions.contains("nexttrack")) out |= PlaybackState.ACTION_SKIP_TO_NEXT;
        if (actions.contains("seekbackward")) out |= PlaybackState.ACTION_REWIND;
        if (actions.contains("seekforward")) out |= PlaybackState.ACTION_FAST_FORWARD;
        if (actions.contains("seekto")) out |= PlaybackState.ACTION_SEEK_TO;
        return out;
    }

    private static void apply(Context context, Entry entry) {
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, entry.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, entry.artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, entry.album);
        if (entry.duration > 0) meta.putLong(MediaMetadata.METADATA_KEY_DURATION, (long) (entry.duration * 1000));
        if (entry.artwork != null) meta.putBitmap(MediaMetadata.METADATA_KEY_ART, entry.artwork);
        entry.media.setMetadata(meta.build());

        int state = "playing".equals(entry.state) ? PlaybackState.STATE_PLAYING : "paused".equals(entry.state) ? PlaybackState.STATE_PAUSED : PlaybackState.STATE_NONE;
        entry.media.setPlaybackState(new PlaybackState.Builder()
            .setActions(playbackActions(entry.actions))
            .setState(state, (long) (entry.position * 1000), (float) (state == PlaybackState.STATE_PLAYING ? entry.rate : 0f), entry.positionAt)
            .build());

        NotificationManager nm = manager(context);
        if (state == PlaybackState.STATE_NONE && entry.title.isEmpty()) { nm.cancel(entry.notificationId); return; }
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL_ID) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Mini-app media", NotificationManager.IMPORTANCE_LOW);
            channel.setShowBadge(false);
            nm.createNotificationChannel(channel);
        }
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(context, CHANNEL_ID) : new Notification.Builder(context);
        builder.setSmallIcon(context.getApplicationInfo().icon)
            .setContentTitle(entry.title.isEmpty() ? entry.appName : entry.title)
            .setContentText(entry.artist.isEmpty() ? entry.appName : entry.artist)
            .setSubText(entry.appName)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(state == PlaybackState.STATE_PLAYING);
        if (entry.artwork != null) builder.setLargeIcon(entry.artwork);
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch != null) builder.setContentIntent(PendingIntent.getActivity(context, entry.notificationId, launch, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        List<Integer> compact = new ArrayList<>();
        int index = 0;
        String[][] buttons = {
            { "previoustrack", "Previous", String.valueOf(android.R.drawable.ic_media_previous) },
            { "seekbackward", "Rewind", String.valueOf(android.R.drawable.ic_media_rew) },
            { state == PlaybackState.STATE_PLAYING ? "pause" : "play", state == PlaybackState.STATE_PLAYING ? "Pause" : "Play", String.valueOf(state == PlaybackState.STATE_PLAYING ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play) },
            { "seekforward", "Fast forward", String.valueOf(android.R.drawable.ic_media_ff) },
            { "nexttrack", "Next", String.valueOf(android.R.drawable.ic_media_next) },
        };
        for (String[] button : buttons) {
            if (!entry.actions.contains(button[0])) continue;
            Intent press = new Intent(ACTION_PRESS).setPackage(context.getPackageName()).putExtra("id", entry.id).putExtra("action", button[0]);
            PendingIntent pending = PendingIntent.getBroadcast(context, (entry.notificationId + button[0]).hashCode(), press, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            builder.addAction(new Notification.Action.Builder(Icon.createWithResource(context, Integer.parseInt(button[2])), button[1], pending).build());
            if (compact.size() < 3 && (button[0].equals("play") || button[0].equals("pause") || button[0].equals("previoustrack") || button[0].equals("nexttrack"))) compact.add(index);
            index++;
        }
        int[] compactIndexes = new int[compact.size()];
        for (int i = 0; i < compactIndexes.length; i++) compactIndexes[i] = compact.get(i);
        builder.setStyle(new Notification.MediaStyle().setMediaSession(entry.media.getSessionToken()).setShowActionsInCompactView(compactIndexes));
        try { nm.notify(entry.notificationId, builder.build()); } catch (SecurityException ignored) { /* POST_NOTIFICATIONS not granted: the session still drives the system controls. */ }
    }
}
