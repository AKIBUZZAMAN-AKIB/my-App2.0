package dev.nativekit.custom;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Durable alarm/reminder delivery diagnostics.
 *
 * Two things live here, both in device-protected storage so a cold process (and,
 * after a reboot, a not-yet-unlocked phone) can read and write them:
 *
 * 1. A capped, persisted event log (schedule / receiver / service / audio /
 *    notification / restore / boot). Logcat is gone after a swipe-kill and the
 *    user cannot read it anyway; this log is what the Reminder page shows and
 *    copies out, so a failed alarm leaves evidence instead of silence.
 *
 * 2. The per-occurrence delivery state (attempting / delivered / failed).
 *    Delivery is two-phase: an attempt is recorded when the receiver runs,
 *    and only a confirmed delivery (ringing service up, or a notification
 *    actually posted) marks the occurrence delivered. The backup alarm
 *    therefore retries an occurrence whose primary attempt failed, instead of
 *    being dropped as a "duplicate" of an attempt that never rang.
 */
final class AlarmDiag {
    private static final String PREFS = "nativekit_alarm_diag";
    private static final String KEY_LOG = "log";
    private static final int MAX_ENTRIES = 200;

    static final String STATE_ATTEMPTING = "attempting";
    static final String STATE_DELIVERED = "delivered";
    static final String STATE_FAILED = "failed";

    private AlarmDiag() {}

    /** Device-protected context: readable before first unlock after a reboot (minSdk 24 has the API). */
    static Context storageContext(Context context) {
        try {
            return context.createDeviceProtectedStorageContext();
        } catch (Throwable ignored) {
            return context.getApplicationContext();
        }
    }

    private static SharedPreferences prefs(Context context) {
        return storageContext(context).getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    /** Appends one event to the persisted log. Never throws: diagnostics must not break delivery. */
    static synchronized void log(Context context, String event, String id, String detail) {
        Log.i(AlarmScheduler.TAG, event + " id=" + id + " " + detail);
        try {
            SharedPreferences prefs = prefs(context);
            JSONArray entries;
            try {
                entries = new JSONArray(prefs.getString(KEY_LOG, "[]"));
            } catch (Exception ignored) {
                entries = new JSONArray();
            }
            JSONObject entry = new JSONObject();
            entry.put("ts", System.currentTimeMillis());
            entry.put("event", event);
            entry.put("id", id == null ? "" : id);
            entry.put("detail", detail == null ? "" : detail);
            entries.put(entry);
            while (entries.length() > MAX_ENTRIES) entries.remove(0);
            // commit(), not apply(): the process may be killed right after this.
            prefs.edit().putString(KEY_LOG, entries.toString()).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    static JSONArray entries(Context context) {
        try {
            return new JSONArray(prefs(context).getString(KEY_LOG, "[]"));
        } catch (Throwable ignored) {
            return new JSONArray();
        }
    }

    static void clear(Context context) {
        try {
            prefs(context).edit().remove(KEY_LOG).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    // --- Per-occurrence delivery state: "at|state|attempts|lastAttemptAt|via" ---

    private static String occKey(String id) {
        return "occ:" + id;
    }

    private static String[] readOcc(Context context, String id, long at) {
        try {
            String raw = prefs(context).getString(occKey(id), null);
            if (raw == null) return null;
            String[] parts = raw.split("\\|", -1);
            if (parts.length < 5 || Long.parseLong(parts[0]) != at) return null;
            return parts;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static void writeOcc(Context context, String id, long at, String state, int attempts, long lastAttemptAt, String via) {
        try {
            String raw = at + "|" + state + "|" + attempts + "|" + lastAttemptAt + "|" + (via == null ? "" : via.replace('|', '/'));
            prefs(context).edit().putString(occKey(id), raw).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    /** State for this occurrence, or "" when nothing was recorded for it. */
    static String state(Context context, String id, long at) {
        String[] occ = readOcc(context, id, at);
        return occ == null ? "" : occ[1];
    }

    static long lastAttemptAt(Context context, String id, long at) {
        String[] occ = readOcc(context, id, at);
        if (occ == null) return 0L;
        try { return Long.parseLong(occ[3]); } catch (Exception ignored) { return 0L; }
    }

    /**
     * Records a delivery attempt for this occurrence. Returns false only when
     * the occurrence is already confirmed delivered (the backup alarm must
     * then do nothing) or when attempts are looping (3+ attempts inside a
     * minute, which no legitimate primary/backup/restore sequence produces).
     * A previous attempt that failed, or whose process died before confirming,
     * does NOT block this attempt: that is the whole point of the backup.
     */
    static synchronized boolean beginAttempt(Context context, String id, long at, String source) {
        String[] occ = readOcc(context, id, at);
        long now = System.currentTimeMillis();
        if (occ != null) {
            if (STATE_DELIVERED.equals(occ[1])) return false;
            int attempts = 0;
            long last = 0L;
            try { attempts = Integer.parseInt(occ[2]); } catch (Exception ignored) {}
            try { last = Long.parseLong(occ[3]); } catch (Exception ignored) {}
            if (attempts >= 3 && now - last < 60_000L) return false;
            writeOcc(context, id, at, STATE_ATTEMPTING, attempts + 1, now, source);
        } else {
            writeOcc(context, id, at, STATE_ATTEMPTING, 1, now, source);
        }
        return true;
    }

    /** Delivery confirmed: the service is ringing, or a notification was actually posted. */
    static synchronized void markDelivered(Context context, String id, long at, String via) {
        String[] occ = readOcc(context, id, at);
        int attempts = 1;
        long last = System.currentTimeMillis();
        if (occ != null) {
            try { attempts = Integer.parseInt(occ[2]); } catch (Exception ignored) {}
            try { last = Long.parseLong(occ[3]); } catch (Exception ignored) {}
        }
        writeOcc(context, id, at, STATE_DELIVERED, attempts, last, via);
        log(context, "delivered", id, "at=" + at + " via=" + via);
    }

    /** This attempt delivered nothing. A later backup/restore attempt may still retry. */
    static synchronized void markFailed(Context context, String id, long at, String reason) {
        String[] occ = readOcc(context, id, at);
        if (occ != null && STATE_DELIVERED.equals(occ[1])) return;
        int attempts = 1;
        long last = System.currentTimeMillis();
        if (occ != null) {
            try { attempts = Integer.parseInt(occ[2]); } catch (Exception ignored) {}
            try { last = Long.parseLong(occ[3]); } catch (Exception ignored) {}
        }
        writeOcc(context, id, at, STATE_FAILED, attempts, last, reason);
        log(context, "delivery-failed", id, "at=" + at + " reason=" + reason);
    }

    /** Drops the occurrence state for an id (cancelled / cleaned up), so keys do not accumulate. */
    static void forget(Context context, String id) {
        try {
            prefs(context).edit().remove(occKey(id)).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    // --- Ringing record, so a sticky service restart can resume the alarm ---

    private static final String KEY_RINGING = "ringing";

    static void setRinging(Context context, JSONObject record) {
        try {
            prefs(context).edit().putString(KEY_RINGING, record == null ? null : record.toString()).commit();
        } catch (Throwable ignored) { /* diagnostics only */ }
    }

    static JSONObject ringing(Context context) {
        try {
            String raw = prefs(context).getString(KEY_RINGING, null);
            return raw == null ? null : new JSONObject(raw);
        } catch (Throwable ignored) {
            return null;
        }
    }

    static void clearRinging(Context context) {
        setRinging(context, null);
    }

    /** One-line device/permission snapshot recorded with schedule and restore events. */
    static String snapshot(Context context, AlarmScheduler scheduler) {
        StringBuilder out = new StringBuilder();
        out.append("sdk=").append(Build.VERSION.SDK_INT);
        out.append(" maker=").append(Build.MANUFACTURER);
        out.append(" exactGranted=").append(scheduler.canScheduleExact());
        out.append(" notifications=").append(ReminderNotifier.notificationsAllowed(context));
        try {
            android.os.PowerManager power = (android.os.PowerManager) context.getSystemService(Context.POWER_SERVICE);
            out.append(" batteryOptimized=").append(power != null && !power.isIgnoringBatteryOptimizations(context.getPackageName()));
        } catch (Throwable ignored) {}
        return out.toString();
    }

    /** Why the previous process died (force stop / swipe-kill evidence), or "" when unavailable. */
    static String lastExit(Context context) {
        if (Build.VERSION.SDK_INT < 30) return "";
        try {
            android.app.ActivityManager manager = (android.app.ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
            java.util.List<android.app.ApplicationExitInfo> exits = manager.getHistoricalProcessExitReasons(null, 0, 1);
            if (exits.isEmpty()) return "";
            android.app.ApplicationExitInfo exit = exits.get(0);
            // Reason 10 = REASON_USER_REQUESTED (force stop; some OEM swipe-kills report it too).
            return " lastExitReason=" + exit.getReason() + " lastExitAt=" + exit.getTimestamp()
                + " lastExitDesc=" + String.valueOf(exit.getDescription());
        } catch (Throwable ignored) {
            return "";
        }
    }
}
