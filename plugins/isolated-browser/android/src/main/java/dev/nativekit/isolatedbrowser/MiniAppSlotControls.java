package dev.nativekit.isolatedbrowser;

import android.app.Activity;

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

    MiniAppSlotControls(Activity activity, EventSink events) {
        this.activity = activity;
        this.events = events;
    }

    void handle(String action, JSONObject args, Result result) {
        try {
            switch (action) {
                default:
                    result.error("NOT_SUPPORTED");
            }
        } catch (Throwable error) {
            result.error("FAILED");
        }
    }

    /** Undo every window-level state (activity destroyed or session closed). */
    void release() {
    }

    void emit(String event, JSONObject data) {
        if (events != null) events.emit(event, data == null ? new JSONObject() : data);
    }

    Activity activity() { return activity; }
}
