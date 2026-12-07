package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.ActivityManager;
import android.app.PictureInPictureParams;
import android.content.Context;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.os.Build;
import android.util.Rational;
import android.view.Surface;
import android.view.WindowManager;

import org.json.JSONObject;

/**
 * Slot-process side of MSG_SLOT_CONTROL: applies window-level web-platform state the HOST
 * already decided and authorized (its policy gate + trusted prompt ran in the host process).
 * The slot never decides policy here; it only applies the action to its own window and
 * reports the result. Every action is undone when the activity is destroyed.
 */
final class MiniAppSlotControls {
    interface Result {
        void ok(JSONObject result);
        void error(String code);
    }

    interface EventSink {
        void emit(String event, JSONObject data);
    }

    private final Activity activity;
    private final EventSink events;
    private boolean keepScreenOn;
    private boolean orientationLocked;
    private boolean inPictureInPicture;
    private WebNfc nfc;

    MiniAppSlotControls(Activity activity, EventSink events) {
        this.activity = activity;
        this.events = events;
    }

    void handle(String action, JSONObject args, Result result) {
        if (activity.isFinishing() || activity.isDestroyed()) { result.error("NOT_ALLOWED"); return; }
        activity.runOnUiThread(() -> dispatch(action, args == null ? new JSONObject() : args, result));
    }

    private void dispatch(String action, JSONObject args, Result result) {
        try {
            switch (action) {
                case "wakeLock.set":
                    setKeepScreenOn(args.optBoolean("on", false));
                    result.ok(new JSONObject().put("on", keepScreenOn));
                    return;
                case "orientation.lock": {
                    int requested = orientationFor(args.optString("type", ""));
                    if (requested == Integer.MIN_VALUE) { result.error("TYPE"); return; }
                    activity.setRequestedOrientation(requested);
                    orientationLocked = true;
                    result.ok(new JSONObject().put("type", args.optString("type", "")));
                    return;
                }
                case "orientation.unlock":
                    unlockOrientation();
                    result.ok(new JSONObject());
                    return;
                case "pip.supported":
                    result.ok(new JSONObject().put("supported", pipSupported()));
                    return;
                case "pip.enter": {
                    if (!pipSupported()) { result.error("NOT_SUPPORTED"); return; }
                    int width = Math.max(1, args.optInt("width", 16));
                    int height = Math.max(1, args.optInt("height", 9));
                    // Android accepts aspect ratios between 1:2.39 and 2.39:1.
                    double ratio = Math.max(1 / 2.39, Math.min(2.39, width / (double) height));
                    Rational aspect = new Rational((int) Math.round(ratio * 1000), 1000);
                    boolean entered = activity.enterPictureInPictureMode(new PictureInPictureParams.Builder().setAspectRatio(aspect).build());
                    if (!entered) { result.error("NOT_ALLOWED"); return; }
                    result.ok(new JSONObject().put("width", width).put("height", height));
                    return;
                }
                case "pip.exit":
                    exitPictureInPicture();
                    result.ok(new JSONObject());
                    return;
                case "nfc.scanStart":
                case "nfc.scanStop":
                case "nfc.write":
                case "nfc.makeReadOnly":
                case "nfc.cancel":
                    if (nfc == null) nfc = new WebNfc(activity, this::emit);
                    nfc.handle(action, args, result);
                    return;
                default:
                    result.error("NOT_SUPPORTED");
            }
        } catch (Throwable error) {
            result.error("FAILED");
        }
    }

    /** Screen Wake Lock: FLAG_KEEP_SCREEN_ON on this slot's window only. */
    private void setKeepScreenOn(boolean on) {
        keepScreenOn = on;
        if (on) activity.getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        else activity.getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    /** Screen Orientation: maps an OrientationLockType to setRequestedOrientation. */
    private int orientationFor(String type) {
        switch (type) {
            case "any": return ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR;
            case "natural": return naturalIsPortrait() ? ActivityInfo.SCREEN_ORIENTATION_PORTRAIT : ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE;
            case "portrait": return ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT;
            case "landscape": return ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE;
            case "portrait-primary": return ActivityInfo.SCREEN_ORIENTATION_PORTRAIT;
            case "portrait-secondary": return ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT;
            case "landscape-primary": return ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE;
            case "landscape-secondary": return ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE;
            default: return Integer.MIN_VALUE;
        }
    }

    private boolean naturalIsPortrait() {
        int rotation = activity.getWindowManager().getDefaultDisplay().getRotation();
        boolean portrait = activity.getResources().getConfiguration().orientation == Configuration.ORIENTATION_PORTRAIT;
        boolean quarter = rotation == Surface.ROTATION_90 || rotation == Surface.ROTATION_270;
        return quarter != portrait;
    }

    private void unlockOrientation() {
        if (!orientationLocked) return;
        orientationLocked = false;
        activity.setRequestedOrientation(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
    }

    private boolean pipSupported() {
        return Build.VERSION.SDK_INT >= 26 && activity.getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    /** Brings the slot task back to full screen (no API leaves PiP directly). */
    private void exitPictureInPicture() {
        if (!inPictureInPicture) return;
        ActivityManager manager = (ActivityManager) activity.getSystemService(Context.ACTIVITY_SERVICE);
        if (manager == null) return;
        for (ActivityManager.AppTask task : manager.getAppTasks()) {
            try {
                if (Build.VERSION.SDK_INT >= 29 ? task.getTaskInfo().taskId == activity.getTaskId() : task.getTaskInfo().persistentId == activity.getTaskId()) { task.moveToFront(); return; }
            } catch (Throwable ignored) {}
        }
    }

    /** Activity.onPictureInPictureModeChanged. */
    void onPictureInPictureModeChanged(boolean inPip) {
        inPictureInPicture = inPip;
        try { emit("pip.changed", new JSONObject().put("active", inPip)); } catch (Throwable ignored) {}
    }

    /** Activity.onResume / onPause: NFC reader mode needs the resumed activity. */
    void onResumed(boolean resumed) {
        if (nfc != null) nfc.onResumed(resumed);
    }

    /** The slot window came on screen or left it (onStart / onStop). */
    void onVisibilityChanged(boolean visible) {
        // A hidden document holds no wake lock (spec); the host drops its sentinels on this event.
        if (!visible && keepScreenOn) setKeepScreenOn(false);
        try { emit("visibility.changed", new JSONObject().put("visible", visible)); } catch (Throwable ignored) {}
    }

    /** Undo every window-level state (activity destroyed or session closed). */
    void release() {
        try { if (keepScreenOn) setKeepScreenOn(false); } catch (Throwable ignored) {}
        try { unlockOrientation(); } catch (Throwable ignored) {}
        try { if (nfc != null) nfc.release(); nfc = null; } catch (Throwable ignored) {}
    }

    void emit(String event, JSONObject data) {
        if (events != null) events.emit(event, data == null ? new JSONObject() : data);
    }

    Activity activity() { return activity; }
}
