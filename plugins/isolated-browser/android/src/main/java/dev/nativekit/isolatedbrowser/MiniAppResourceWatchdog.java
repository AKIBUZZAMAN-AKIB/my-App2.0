package dev.nativekit.isolatedbrowser;

import android.app.ActivityManager;
import android.content.Context;
import android.os.Debug;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Looper;
import android.os.Process;
import android.os.SystemClock;
import android.system.Os;
import android.system.OsConstants;

import java.io.BufferedReader;
import java.io.FileInputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * HOST-process watchdog for the per-app process slots (:nativekit_app0..3).
 *
 * Every {@code sampleIntervalMs} it looks each slot process up in the system's own
 * process table (never in anything a slot reports), samples
 * - memory: total PSS from {@link ActivityManager#getProcessMemoryInfo} (VmRSS from
 *   /proc/&lt;pid&gt;/status when PSS is unavailable). On Android 10+ the system may return a
 *   cached figure for calls that come close together, so a kill can lag by that window;
 * - CPU: utime + stime from /proc/&lt;pid&gt;/stat, turned into percent of one core over the
 *   interval;
 * and hands the figures to {@link MiniAppResourcePolicy}. A slot that stays over its
 * budget first gets a WARN (the host bridge sees a {@code resourceWarning} status), then
 * a KILL: the plugin ends the session, closes the slot's host consent UI/panel and kills
 * the process, the same cleanup as the crash and policy-violation paths.
 *
 * The thread runs only while a session is open or a slot process is alive, at
 * background priority. Android gives an app no hard per-process memory or CPU caps
 * (no cgroup control for apps), so this is enforcement by sampling, not a hard limit.
 */
final class MiniAppResourceWatchdog {
    interface Listener {
        /** Main thread. {@code owner} is the app id the slot was prepared for, or null. */
        void onSlotResourceWarning(int slot, String owner, String reason);
        /** Main thread. The listener must end the session and kill the slot. */
        void onSlotOverBudget(int slot, String owner, String reason);
        /** True while the host has a mini-app session open (keeps the watchdog running). */
        boolean hasActiveSession();
    }

    private static final Object LOCK = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());
    private static final int IDLE_TICKS_BEFORE_STOP = 2;

    private static HandlerThread thread;
    private static Handler handler;
    private static Context appContext;
    private static Listener listener;
    private static MiniAppResourcePolicy.Budgets budgets = new MiniAppResourcePolicy.Budgets().normalized();
    private static final MiniAppResourcePolicy.SlotState[] states = new MiniAppResourcePolicy.SlotState[MiniAppProcessSlots.SLOT_COUNT];
    private static int idleTicks;

    static {
        for (int slot = 0; slot < states.length; slot++) states[slot] = new MiniAppResourcePolicy.SlotState();
    }

    private MiniAppResourceWatchdog() {}

    /** Applies new budgets (from app.config.json via the open call) and makes sure sampling runs. */
    static void start(Context context, Listener next, MiniAppResourcePolicy.Budgets nextBudgets) {
        synchronized (LOCK) {
            appContext = context.getApplicationContext();
            listener = next;
            budgets = (nextBudgets == null ? new MiniAppResourcePolicy.Budgets() : nextBudgets).normalized();
            idleTicks = 0;
            if (!budgets.enabled) { stopLocked(); return; }
            if (thread == null) {
                thread = new HandlerThread("nativekit-miniapp-watchdog", Process.THREAD_PRIORITY_BACKGROUND);
                thread.start();
                handler = new Handler(thread.getLooper());
            }
            handler.removeCallbacksAndMessages(null);
            handler.postDelayed(MiniAppResourceWatchdog::tick, budgets.sampleIntervalMs);
        }
    }

    static void stop() {
        synchronized (LOCK) {
            listener = null;
            stopLocked();
        }
    }

    /** Forget a slot's streak (its process was killed or recycled by the host). */
    static void resetSlot(int slot) {
        synchronized (LOCK) {
            if (slot >= 0 && slot < states.length) states[slot].reset(-1);
        }
    }

    private static void stopLocked() {
        if (handler != null) handler.removeCallbacksAndMessages(null);
        if (thread != null) thread.quitSafely();
        thread = null;
        handler = null;
        for (MiniAppResourcePolicy.SlotState state : states) state.reset(-1);
    }

    private static void tick() {
        Context context;
        Listener active;
        MiniAppResourcePolicy.Budgets current;
        synchronized (LOCK) {
            context = appContext;
            active = listener;
            current = budgets;
        }
        if (context == null || active == null || !current.enabled) return;
        boolean anyAlive = false;
        try {
            ActivityManager manager = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
            List<ActivityManager.RunningAppProcessInfo> processes = manager == null ? null : manager.getRunningAppProcesses();
            long ticksPerSecond = clockTicksPerSecond();
            int myUid = Process.myUid();
            for (int slot = 0; slot < MiniAppProcessSlots.SLOT_COUNT; slot++) {
                ActivityManager.RunningAppProcessInfo info = find(processes, MiniAppProcessSlots.processName(context, slot), myUid);
                if (info == null) { synchronized (LOCK) { states[slot].reset(-1); } continue; }
                anyAlive = true;
                long memoryKb = memoryKb(manager, info.pid);
                long cpuTicks = MiniAppResourcePolicy.parseCpuTicks(readFirstLine("/proc/" + info.pid + "/stat"));
                boolean foreground = info.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE;
                // On screen per the system: most recently used, for slot eviction order.
                if (foreground) MiniAppProcessSlots.touch(slot);
                MiniAppResourcePolicy.Verdict verdict;
                synchronized (LOCK) {
                    verdict = MiniAppResourcePolicy.evaluate(states[slot], current, info.pid, memoryKb, cpuTicks,
                        ticksPerSecond, SystemClock.uptimeMillis(), foreground);
                    if (verdict.action == MiniAppResourcePolicy.Action.KILL) states[slot].reset(-1);
                }
                final int target = slot;
                final String owner = MiniAppProcessSlots.ownerOf(slot);
                if (verdict.action == MiniAppResourcePolicy.Action.WARN) {
                    MAIN.post(() -> active.onSlotResourceWarning(target, owner, verdict.reason));
                } else if (verdict.action == MiniAppResourcePolicy.Action.KILL) {
                    MAIN.post(() -> active.onSlotOverBudget(target, owner, verdict.reason));
                }
            }
        } catch (RuntimeException ignored) {
            // A failed sample never kills anything; try again next interval.
        }
        synchronized (LOCK) {
            if (handler == null || listener != active) return;
            idleTicks = anyAlive || active.hasActiveSession() ? 0 : idleTicks + 1;
            if (idleTicks >= IDLE_TICKS_BEFORE_STOP) { stopLocked(); return; }
            handler.postDelayed(MiniAppResourceWatchdog::tick, budgets.sampleIntervalMs);
        }
    }

    private static ActivityManager.RunningAppProcessInfo find(List<ActivityManager.RunningAppProcessInfo> processes, String name, int uid) {
        if (processes == null) return null;
        for (ActivityManager.RunningAppProcessInfo process : processes) {
            if (process != null && process.uid == uid && process.pid > 0 && name.equals(process.processName)) return process;
        }
        return null;
    }

    private static long memoryKb(ActivityManager manager, int pid) {
        try {
            if (manager != null) {
                Debug.MemoryInfo[] info = manager.getProcessMemoryInfo(new int[] { pid });
                if (info != null && info.length > 0 && info[0] != null && info[0].getTotalPss() > 0) return info[0].getTotalPss();
            }
        } catch (RuntimeException ignored) {}
        return MiniAppResourcePolicy.parseVmRssKb(readAll("/proc/" + pid + "/status"));
    }

    private static long clockTicksPerSecond() {
        try {
            long value = Os.sysconf(OsConstants._SC_CLK_TCK);
            return value > 0 ? value : 100L;
        } catch (RuntimeException ignored) {
            return 100L;
        }
    }

    private static String readFirstLine(String path) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(new FileInputStream(path), StandardCharsets.US_ASCII))) {
            return reader.readLine();
        } catch (Exception ignored) {
            return null;
        }
    }

    private static String readAll(String path) {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(new FileInputStream(path), StandardCharsets.US_ASCII))) {
            StringBuilder out = new StringBuilder();
            String line;
            while ((line = reader.readLine()) != null && out.length() < 16_384) out.append(line).append('\n');
            return out.toString();
        } catch (Exception ignored) {
            return null;
        }
    }
}
