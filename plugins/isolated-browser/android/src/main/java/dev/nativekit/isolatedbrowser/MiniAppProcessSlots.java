package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.os.SystemClock;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.List;

/**
 * Per-app process model for installed mini apps (host side).
 *
 * Android only creates processes that are declared statically in the manifest
 * ({@code android:process}); an app cannot spawn an arbitrary number of named
 * processes at runtime, and WebView cannot run in an {@code isolatedProcess}
 * service (it needs a data directory). So the strongest feasible model is a fixed
 * set of WebView-capable process slots, {@code :nativekit_app0..N}, each with its
 * own activity class, its own WebView data directory and therefore its own
 * Chromium browser + sandboxed renderer process. The rules the host enforces:
 *
 * - an app id always maps to the same slot (stable SHA-256 bucket), so its
 *   WebView profile always lives in the same data directory;
 * - a slot process only ever holds ONE app id. Before a different app id may use
 *   a slot, the host kills whatever process currently runs there and waits for the
 *   kernel to reap it, so no memory, renderer, JS heap, cache or binder state from
 *   the previous app survives into the next one;
 * - the slot is chosen and recorded by the host from its own session record; the
 *   mini app never names its slot or its app id.
 *
 * Ownership is held in host memory only. After a host restart every slot is
 * "unknown" and is recycled before first use.
 */
final class MiniAppProcessSlots {
    static final int SLOT_COUNT = 4;
    static final String PROCESS_PREFIX = ":nativekit_app";
    static final String DATA_DIRECTORY_PREFIX = "nativekit-app-slot-";
    static final long RECYCLE_TIMEOUT_MS = 3_000L;

    private static final Object LOCK = new Object();
    private static final String[] owners = new String[SLOT_COUNT];

    private MiniAppProcessSlots() {}

    /** Stable slot for an app id. Pure function: identical on every launch and every host restart. */
    static int slotFor(String appId) {
        if (appId == null || appId.isEmpty()) throw new IllegalArgumentException("Missing app id");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(appId.getBytes(StandardCharsets.UTF_8));
            int value = ((digest[0] & 0xff) << 24) | ((digest[1] & 0xff) << 16) | ((digest[2] & 0xff) << 8) | (digest[3] & 0xff);
            return Math.floorMod(value, SLOT_COUNT);
        } catch (Exception impossible) {
            throw new IllegalStateException("SHA-256 is unavailable", impossible);
        }
    }

    static String processSuffix(int slot) { return PROCESS_PREFIX + checked(slot); }

    static String processName(Context context, int slot) { return context.getPackageName() + processSuffix(slot); }

    /** WebView data directory suffix: one per slot process (Android 9+ forbids sharing one across processes). */
    static String dataDirectorySuffix(int slot) { return DATA_DIRECTORY_PREFIX + checked(slot); }

    static Class<? extends Activity> activityClass(int slot) {
        switch (checked(slot)) {
            case 0: return IsolatedBrowserActivity.Slot0.class;
            case 1: return IsolatedBrowserActivity.Slot1.class;
            case 2: return IsolatedBrowserActivity.Slot2.class;
            default: return IsolatedBrowserActivity.Slot3.class;
        }
    }

    static Class<? extends IsolatedStorageCleanupService> cleanupServiceClass(int slot) {
        switch (checked(slot)) {
            case 0: return IsolatedStorageCleanupService.Slot0.class;
            case 1: return IsolatedStorageCleanupService.Slot1.class;
            case 2: return IsolatedStorageCleanupService.Slot2.class;
            default: return IsolatedStorageCleanupService.Slot3.class;
        }
    }

    /**
     * Makes {@code slot} safe to host {@code appId}: reuses a warm process only when it
     * already belongs to the same app id, otherwise kills the slot's process and waits
     * until it is gone. Returns false when the old process could not be reaped in time,
     * in which case the caller must not launch (fail closed rather than share a process).
     * Must not be called on the main thread.
     */
    static boolean prepare(Context context, int slot, String appId) {
        synchronized (LOCK) {
            checked(slot);
            if (appId.equals(owners[slot])) return true;
            owners[slot] = null;
            String name = processName(context, slot);
            int pid = findPid(context, name);
            if (pid > 0) {
                // Same-UID processes may be killed by their own app; the kernel refuses others.
                android.os.Process.killProcess(pid);
                long deadline = SystemClock.uptimeMillis() + RECYCLE_TIMEOUT_MS;
                while (findPid(context, name) == pid) {
                    if (SystemClock.uptimeMillis() > deadline) return false;
                    try { Thread.sleep(25L); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return false; }
                }
            }
            owners[slot] = appId;
            return true;
        }
    }

    /** Forgets ownership after the slot's process died or misbehaved, forcing a recycle before reuse. */
    static void forget(int slot, String appId) {
        synchronized (LOCK) {
            if (slot < 0 || slot >= SLOT_COUNT) return;
            if (appId == null || appId.equals(owners[slot])) owners[slot] = null;
        }
    }

    /** Kills the slot's process now (policy violation or explicit kill). Safe from any thread. */
    static void kill(Context context, int slot) {
        synchronized (LOCK) {
            if (slot < 0 || slot >= SLOT_COUNT) return;
            owners[slot] = null;
            int pid = findPid(context, processName(context, slot));
            if (pid > 0) android.os.Process.killProcess(pid);
        }
    }

    static String ownerOf(int slot) {
        synchronized (LOCK) { return slot >= 0 && slot < SLOT_COUNT ? owners[slot] : null; }
    }

    /** Resolves a process id from the system's own process table, never from anything a slot reports. */
    private static int findPid(Context context, String processName) {
        ActivityManager manager = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
        if (manager == null) return -1;
        List<ActivityManager.RunningAppProcessInfo> processes = manager.getRunningAppProcesses();
        if (processes == null) return -1;
        int myUid = android.os.Process.myUid();
        for (ActivityManager.RunningAppProcessInfo process : processes) {
            if (process != null && process.uid == myUid && processName.equals(process.processName)) return process.pid;
        }
        return -1;
    }

    private static int checked(int slot) {
        if (slot < 0 || slot >= SLOT_COUNT) throw new IllegalArgumentException("Invalid mini-app process slot");
        return slot;
    }
}
