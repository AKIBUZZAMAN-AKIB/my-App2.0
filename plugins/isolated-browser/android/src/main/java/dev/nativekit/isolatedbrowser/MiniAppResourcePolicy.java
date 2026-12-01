package dev.nativekit.isolatedbrowser;

/**
 * Pure decision logic for the mini-app resource watchdog (no Android types, so it is
 * unit-testable on the JVM). {@link MiniAppResourceWatchdog} feeds it one sample per
 * slot process per interval; this class turns the samples into NONE / WARN / KILL.
 *
 * Rules:
 * - a sample is "over budget" when its memory is above the slot's memory budget or
 *   its CPU use over the last interval is above the CPU budget. The budget depends on
 *   whether the system currently ranks the slot as visible (foreground) or not;
 * - over-budget samples must be CONSECUTIVE: one sample back under budget resets the
 *   count, so a short spike (page load, GC, image decode) never kills an app;
 * - after {@code warnAfterSamples} the host gets one WARN for that streak, after
 *   {@code killAfterSamples} a KILL;
 * - a new pid in the slot (the process was recycled or restarted) starts a fresh
 *   state: the first sample of a process has no CPU baseline, so only memory counts.
 */
final class MiniAppResourcePolicy {
    enum Action { NONE, WARN, KILL }

    static final class Budgets {
        boolean enabled = true;
        long sampleIntervalMs = 5_000L;
        int foregroundMemoryBudgetMb = 512;
        int backgroundMemoryBudgetMb = 192;
        /** Percent of ONE core, averaged over one sample interval (200 = two full cores). */
        int foregroundCpuBudgetPercent = 90;
        int backgroundCpuBudgetPercent = 25;
        int warnAfterSamples = 3;
        int killAfterSamples = 6;

        /** Clamps every value to the ranges in app.config.schema.json; kill never comes before warn. */
        Budgets normalized() {
            Budgets out = new Budgets();
            out.enabled = enabled;
            out.sampleIntervalMs = clamp(sampleIntervalMs, 1_000L, 60_000L);
            out.foregroundMemoryBudgetMb = (int) clamp(foregroundMemoryBudgetMb, 64, 4_096);
            out.backgroundMemoryBudgetMb = (int) clamp(backgroundMemoryBudgetMb, 32, 4_096);
            out.foregroundCpuBudgetPercent = (int) clamp(foregroundCpuBudgetPercent, 10, 800);
            out.backgroundCpuBudgetPercent = (int) clamp(backgroundCpuBudgetPercent, 1, 800);
            out.warnAfterSamples = (int) clamp(warnAfterSamples, 1, 60);
            out.killAfterSamples = (int) clamp(Math.max(killAfterSamples, out.warnAfterSamples), 1, 120);
            return out;
        }
    }

    /** Host-side memory of one slot, kept between samples. Never fed by the slot itself. */
    static final class SlotState {
        int pid = -1;
        long lastCpuTicks = -1L;
        long lastSampleUptimeMs = -1L;
        int overBudgetSamples;
        boolean warned;

        void reset(int nextPid) {
            pid = nextPid;
            lastCpuTicks = -1L;
            lastSampleUptimeMs = -1L;
            overBudgetSamples = 0;
            warned = false;
        }
    }

    static final class Verdict {
        final Action action;
        final String reason;
        final long memoryMb;
        /** Negative when no CPU figure was available for this sample. */
        final double cpuPercent;
        final boolean overBudget;

        Verdict(Action action, String reason, long memoryMb, double cpuPercent, boolean overBudget) {
            this.action = action;
            this.reason = reason;
            this.memoryMb = memoryMb;
            this.cpuPercent = cpuPercent;
            this.overBudget = overBudget;
        }
    }

    private MiniAppResourcePolicy() {}

    /**
     * @param memoryKb      PSS (or RSS fallback) of the slot process in KiB; negative = unknown
     * @param cpuTicks      utime + stime of the process in clock ticks; negative = unknown
     * @param ticksPerSecond the kernel's USER_HZ (sysconf _SC_CLK_TCK), usually 100
     * @param foreground    true while the system ranks the slot process as visible
     */
    static Verdict evaluate(SlotState state, Budgets budgets, int pid, long memoryKb, long cpuTicks,
                            long ticksPerSecond, long uptimeMs, boolean foreground) {
        if (state.pid != pid) state.reset(pid);
        double cpuPercent = -1d;
        if (cpuTicks >= 0 && state.lastCpuTicks >= 0 && state.lastSampleUptimeMs >= 0 && ticksPerSecond > 0) {
            long elapsedMs = uptimeMs - state.lastSampleUptimeMs;
            long deltaTicks = cpuTicks - state.lastCpuTicks;
            if (elapsedMs > 0 && deltaTicks >= 0) cpuPercent = (deltaTicks * 1000d / ticksPerSecond) * 100d / elapsedMs;
        }
        if (cpuTicks >= 0) state.lastCpuTicks = cpuTicks;
        state.lastSampleUptimeMs = uptimeMs;

        long memoryMb = memoryKb < 0 ? -1L : memoryKb / 1024L;
        int memoryBudget = foreground ? budgets.foregroundMemoryBudgetMb : budgets.backgroundMemoryBudgetMb;
        int cpuBudget = foreground ? budgets.foregroundCpuBudgetPercent : budgets.backgroundCpuBudgetPercent;
        boolean memoryOver = memoryMb >= 0 && memoryMb > memoryBudget;
        boolean cpuOver = cpuPercent >= 0 && cpuPercent > cpuBudget;
        boolean over = memoryOver || cpuOver;

        if (!over) {
            state.overBudgetSamples = 0;
            state.warned = false;
            return new Verdict(Action.NONE, "", memoryMb, cpuPercent, false);
        }
        state.overBudgetSamples++;
        StringBuilder reason = new StringBuilder();
        if (memoryOver) reason.append("memory ").append(memoryMb).append(" MB > ").append(memoryBudget).append(" MB");
        if (cpuOver) {
            if (reason.length() > 0) reason.append(", ");
            reason.append("CPU ").append(Math.round(cpuPercent)).append("% > ").append(cpuBudget).append('%');
        }
        reason.append(foreground ? " (foreground)" : " (background)")
            .append(" for ").append(state.overBudgetSamples).append(" samples");
        if (state.overBudgetSamples >= budgets.killAfterSamples) {
            return new Verdict(Action.KILL, reason.toString(), memoryMb, cpuPercent, true);
        }
        if (state.overBudgetSamples >= budgets.warnAfterSamples && !state.warned) {
            state.warned = true;
            return new Verdict(Action.WARN, reason.toString(), memoryMb, cpuPercent, true);
        }
        return new Verdict(Action.NONE, reason.toString(), memoryMb, cpuPercent, true);
    }

    /**
     * utime + stime (fields 14 and 15) from a /proc/&lt;pid&gt;/stat line, in clock ticks.
     * The command name (field 2) is in parentheses and may contain spaces or ')', so
     * parsing starts after the LAST ')'. Returns -1 for anything malformed.
     */
    static long parseCpuTicks(String statLine) {
        if (statLine == null) return -1L;
        int close = statLine.lastIndexOf(')');
        if (close < 0 || close + 2 > statLine.length()) return -1L;
        String[] fields = statLine.substring(close + 2).trim().split("\\s+");
        // fields[0] is field 3 (state), so field N is fields[N - 3].
        if (fields.length < 13) return -1L;
        try {
            long utime = Long.parseLong(fields[11]);
            long stime = Long.parseLong(fields[12]);
            return utime < 0 || stime < 0 ? -1L : utime + stime;
        } catch (NumberFormatException malformed) {
            return -1L;
        }
    }

    /** VmRSS in KiB from /proc/&lt;pid&gt;/status, or -1. Used only when PSS is unavailable. */
    static long parseVmRssKb(String status) {
        if (status == null) return -1L;
        for (String line : status.split("\n")) {
            if (!line.startsWith("VmRSS:")) continue;
            String[] parts = line.substring(6).trim().split("\\s+");
            try { return parts.length > 0 ? Long.parseLong(parts[0]) : -1L; }
            catch (NumberFormatException malformed) { return -1L; }
        }
        return -1L;
    }

    private static long clamp(long value, long minimum, long maximum) {
        return Math.max(minimum, Math.min(maximum, value));
    }
}
