package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Context;
import android.os.SystemClock;
import java.io.File;
import java.io.IOException;
import java.util.List;

/**
 * Per-app process model for installed mini apps (host side).
 *
 * Android only creates processes that are declared statically in the manifest
 * ({@code android:process}); an app cannot spawn an arbitrary number of named
 * processes at runtime, and WebView cannot run in an {@code isolatedProcess}
 * service (it needs a data directory). So the strongest feasible model is a fixed
 * set of WebView-capable process slots, {@code :nativekit_app0..5}, each with its
 * own activity class and therefore its own Chromium browser + sandboxed renderer
 * process. The rules the host enforces:
 *
 * - slots are assigned dynamically by the host (MiniAppSlotAllocator): an app that
 *   already owns a slot keeps it, a new app takes a free slot first, and only when
 *   all slots are taken is the least-recently-used slot recycled; a slot whose app
 *   is on screen (per the system process table) or that the host protects for an
 *   active messaging exchange is never taken;
 * - a slot process only ever holds ONE app id for its whole life. Before a
 *   different app id may use a slot, the host kills whatever process runs there and
 *   waits for the kernel to reap it, so no memory, renderer, JS heap or binder state
 *   of the previous app survives into the next one;
 * - WebView data is kept per app id, not per slot (MiniAppDataDirectories): the
 *   slot process sets its app's data-directory suffix before WebView starts, so an
 *   app's cookies, storage, IndexedDB, cache and service workers follow it to any
 *   slot and are never in a directory another app's WebView opens. An app id owns at
 *   most one slot, and every slot process the host cannot account for is reaped
 *   before a launch, so no two processes ever open one app's directory at once;
 * - the slot is chosen and recorded by the host from its own session record; the
 *   mini app never names its slot or its app id.
 *
 * Ownership is held in host memory only. After a host restart every running slot
 * process is "unknown" and is killed and reaped before the next launch.
 */
final class MiniAppProcessSlots {
    static final int SLOT_COUNT = 6;
    static final String PROCESS_PREFIX = ":nativekit_app";
    static final long RECYCLE_TIMEOUT_MS = 3_000L;

    private static final Object LOCK = new Object();
    private static final MiniAppSlotAllocator allocator = new MiniAppSlotAllocator(SLOT_COUNT);
    private static boolean legacyPurged;

    private MiniAppProcessSlots() {}

    /** The outcome of {@link #acquire}: the slot to launch in, and whom it displaced. */
    static final class Lease {
        final int slot;
        final boolean reused;
        final String evictedOwner;
        final boolean evictedSession;

        Lease(int slot, boolean reused, String evictedOwner, boolean evictedSession) {
            this.slot = slot;
            this.reused = reused;
            this.evictedOwner = evictedOwner;
            this.evictedSession = evictedSession;
        }
    }

    static String processSuffix(int slot) { return PROCESS_PREFIX + checked(slot); }

    static String processName(Context context, int slot) { return context.getPackageName() + processSuffix(slot); }

    /** WebView data directory suffix for an app id (the same in every slot). */
    static String dataDirectorySuffix(String appId) { return MiniAppDataDirectories.suffixFor(appId); }

    static Class<? extends Activity> activityClass(int slot) {
        switch (checked(slot)) {
            case 0: return IsolatedBrowserActivity.Slot0.class;
            case 1: return IsolatedBrowserActivity.Slot1.class;
            case 2: return IsolatedBrowserActivity.Slot2.class;
            case 3: return IsolatedBrowserActivity.Slot3.class;
            case 4: return IsolatedBrowserActivity.Slot4.class;
            default: return IsolatedBrowserActivity.Slot5.class;
        }
    }

    /**
     * Chooses and prepares a slot for {@code appId}. Reuses the app's own warm process
     * when it has one; otherwise takes a free slot, else recycles the least-recently-used
     * slot that is not protected. Before returning it kills and reaps (a) every slot
     * process the host has no owner for and (b) the chosen slot's previous process, so
     * the new launch starts a fresh process bound to this app id only.
     *
     * @param hasSession slot i hosts an open mini-app session
     * @param hostProtected slot i must not be taken (the host's own reasons: the opener
     *        of this launch, a pending messaging request); slots on screen per the
     *        system process table are protected here as well
     * @return the lease, or null when every slot is protected (nothing was killed)
     * @throws IllegalStateException when a process could not be reaped in time (fail closed)
     * Must not be called on the main thread.
     */
    static Lease acquire(Context context, String appId, boolean[] hasSession, boolean[] hostProtected) {
        synchronized (LOCK) {
            int[] pids = new int[SLOT_COUNT];
            boolean[] live = new boolean[SLOT_COUNT];
            boolean[] isProtected = new boolean[SLOT_COUNT];
            List<ActivityManager.RunningAppProcessInfo> table = processTable(context);
            for (int i = 0; i < SLOT_COUNT; i++) {
                ActivityManager.RunningAppProcessInfo info = find(table, processName(context, i));
                pids[i] = info == null ? -1 : info.pid;
                live[i] = pids[i] > 0;
                boolean onScreen = info != null && info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE;
                isProtected[i] = (hostProtected != null && hostProtected[i]) || (onScreen && allocator.ownerOf(i) != null && !appId.equals(allocator.ownerOf(i)));
            }
            MiniAppSlotAllocator.Decision decision = allocator.choose(appId, live, hasSession, isProtected);
            if (decision.slot == MiniAppSlotAllocator.NONE) return null;
            // Reap processes nobody owns (left over from before a host restart, or forgotten
            // after a crash). One of them may still hold some app's data directory.
            for (int i = 0; i < SLOT_COUNT; i++) {
                if (live[i] && allocator.ownerOf(i) == null && !killAndReap(context, i, pids[i])) {
                    throw new IllegalStateException("A previous mini-app process could not be stopped");
                }
            }
            if (!decision.reuse) {
                allocator.release(decision.slot, null);
                if (live[decision.slot] && !killAndReap(context, decision.slot, pids[decision.slot])) {
                    throw new IllegalStateException("The previous app in this process slot could not be stopped");
                }
                allocator.assign(decision.slot, appId);
            } else {
                allocator.touch(decision.slot);
            }
            purgeLegacyOnce(context);
            return new Lease(decision.slot, decision.reuse, decision.evictedOwner, decision.evictsSession);
        }
    }

    /** Marks a slot as just used, for least-recently-used eviction. */
    static void touch(int slot) {
        synchronized (LOCK) { allocator.touch(slot); }
    }

    /** Forgets ownership after the slot's process died or misbehaved, forcing a recycle before reuse. */
    static void forget(int slot, String appId) {
        synchronized (LOCK) { allocator.release(slot, appId); }
    }

    /** Kills the slot's process now (policy violation or explicit kill). Safe from any thread. */
    static void kill(Context context, int slot) {
        synchronized (LOCK) {
            if (slot < 0 || slot >= SLOT_COUNT) return;
            allocator.release(slot, null);
            ActivityManager.RunningAppProcessInfo info = find(processTable(context), processName(context, slot));
            if (info != null) android.os.Process.killProcess(info.pid);
        }
    }

    static String ownerOf(int slot) {
        synchronized (LOCK) { return allocator.ownerOf(slot); }
    }

    static int slotOf(String appId) {
        synchronized (LOCK) { return allocator.slotOf(appId); }
    }

    /**
     * Deletes all WebView data of one app id. If the app owns a slot, its process is
     * killed and reaped first so nothing has the directories open. Fails closed: throws
     * unless the directories are confirmed gone. Must not be called on the main thread.
     */
    static void deleteAppData(Context context, String appId) throws IOException {
        synchronized (LOCK) {
            int slot = allocator.slotOf(appId);
            if (slot != MiniAppSlotAllocator.NONE) {
                allocator.release(slot, appId);
                ActivityManager.RunningAppProcessInfo info = find(processTable(context), processName(context, slot));
                if (info != null && !killAndReap(context, slot, info.pid)) throw new IOException("The app's process could not be stopped");
            }
            // A leftover process with no known owner could still be this app.
            List<ActivityManager.RunningAppProcessInfo> table = processTable(context);
            for (int i = 0; i < SLOT_COUNT; i++) {
                if (allocator.ownerOf(i) != null) continue;
                ActivityManager.RunningAppProcessInfo info = find(table, processName(context, i));
                if (info != null && !killAndReap(context, i, info.pid)) throw new IOException("A previous mini-app process could not be stopped");
            }
            MiniAppDataDirectories.deleteAppData(dataDir(context), context.getCacheDir(), appId);
        }
    }

    /**
     * Deletes only the app's WebView HTTP cache (and its host proxy cache). Its process is
     * stopped first so Chromium never has the cache open; saved site data is kept.
     */
    static void deleteAppCache(Context context, String appId) throws IOException {
        synchronized (LOCK) {
            int slot = allocator.slotOf(appId);
            if (slot != MiniAppSlotAllocator.NONE) {
                allocator.release(slot, appId);
                ActivityManager.RunningAppProcessInfo info = find(processTable(context), processName(context, slot));
                if (info != null && !killAndReap(context, slot, info.pid)) throw new IOException("The app's process could not be stopped");
            }
            String suffix = MiniAppDataDirectories.suffixFor(appId);
            MiniAppDataDirectories.deleteTree(MiniAppDataDirectories.cacheDirectory(context.getCacheDir(), suffix).toPath());
            MiniAppDataDirectories.deleteTree(new File(context.getCacheDir(), "proxy-http/" + suffix).toPath());
        }
    }

    static File dataDir(Context context) {
        return new File(context.getApplicationInfo().dataDir);
    }

    /** Per-slot directories of the previous scheme. After an app update no process can have them open. */
    private static void purgeLegacyOnce(Context context) {
        if (legacyPurged) return;
        legacyPurged = MiniAppDataDirectories.purgeLegacySlotDirectories(dataDir(context), context.getCacheDir());
    }

    private static boolean killAndReap(Context context, int slot, int pid) {
        if (pid <= 0) return true;
        // Same-UID processes may be killed by their own app; the kernel refuses others.
        android.os.Process.killProcess(pid);
        String name = processName(context, slot);
        long deadline = SystemClock.uptimeMillis() + RECYCLE_TIMEOUT_MS;
        while (true) {
            ActivityManager.RunningAppProcessInfo info = find(processTable(context), name);
            if (info == null || info.pid != pid) return true;
            if (SystemClock.uptimeMillis() > deadline) return false;
            try { Thread.sleep(25L); } catch (InterruptedException interrupted) { Thread.currentThread().interrupt(); return false; }
        }
    }

    private static List<ActivityManager.RunningAppProcessInfo> processTable(Context context) {
        ActivityManager manager = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
        return manager == null ? null : manager.getRunningAppProcesses();
    }

    /** Resolves a process from the system's own process table, never from anything a slot reports. */
    private static ActivityManager.RunningAppProcessInfo find(List<ActivityManager.RunningAppProcessInfo> processes, String processName) {
        if (processes == null) return null;
        int myUid = android.os.Process.myUid();
        for (ActivityManager.RunningAppProcessInfo process : processes) {
            if (process != null && process.uid == myUid && process.pid > 0 && processName.equals(process.processName)) return process;
        }
        return null;
    }

    private static int checked(int slot) {
        if (slot < 0 || slot >= SLOT_COUNT) throw new IllegalArgumentException("Invalid mini-app process slot");
        return slot;
    }
}
