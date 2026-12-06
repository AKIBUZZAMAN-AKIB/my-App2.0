package dev.nativekit.isolatedbrowser;

import android.app.Activity;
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

    /** The slot window came on screen or left it (onStart / onStop). */
    void onVisibilityChanged(boolean visible) {
        // A hidden document holds no wake lock (spec); the host drops its sentinels on this event.
        if (!visible && keepScreenOn) setKeepScreenOn(false);
        try { emit("visibility.changed", new JSONObject().put("visible", visible)); } catch (Throwable ignored) {}
    }

    /** Undo every window-level state (activity destroyed or session closed). */
    void release() {
        try { if (keepScreenOn) setKeepScreenOn(false); } catch (Throwable ignored) {}
    }

    void emit(String event, JSONObject data) {
        if (events != null) events.emit(event, data == null ? new JSONObject() : data);
    }

    Activity activity() { return activity; }
}
