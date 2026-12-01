package dev.nativekit.isolatedbrowser;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public final class MiniAppResourcePolicyTest {
    private static final long HZ = 100L;
    private static final long MB = 1024L;

    private static MiniAppResourcePolicy.Budgets budgets() {
        MiniAppResourcePolicy.Budgets budgets = new MiniAppResourcePolicy.Budgets();
        budgets.foregroundMemoryBudgetMb = 512;
        budgets.backgroundMemoryBudgetMb = 192;
        budgets.foregroundCpuBudgetPercent = 90;
        budgets.backgroundCpuBudgetPercent = 25;
        budgets.warnAfterSamples = 2;
        budgets.killAfterSamples = 4;
        return budgets.normalized();
    }

    private static MiniAppResourcePolicy.Action step(MiniAppResourcePolicy.SlotState state, long memoryMb, long cpuTicks, long uptimeMs, boolean foreground) {
        return MiniAppResourcePolicy.evaluate(state, budgets(), 42, memoryMb * MB, cpuTicks, HZ, uptimeMs, foreground).action;
    }

    @Test public void underBudgetNeverActs() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        for (int i = 0; i < 20; i++) assertEquals(MiniAppResourcePolicy.Action.NONE, step(state, 100, i * 10L, i * 5_000L, true));
    }

    @Test public void warnsOnceThenKillsAfterConsecutiveOverMemory() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        assertEquals(MiniAppResourcePolicy.Action.NONE, step(state, 600, -1, 0, true));
        assertEquals(MiniAppResourcePolicy.Action.WARN, step(state, 600, -1, 5_000, true));
        assertEquals(MiniAppResourcePolicy.Action.NONE, step(state, 600, -1, 10_000, true));
        assertEquals(MiniAppResourcePolicy.Action.KILL, step(state, 600, -1, 15_000, true));
    }

    @Test public void oneSampleUnderBudgetResetsTheStreak() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        step(state, 600, -1, 0, true);
        step(state, 600, -1, 5_000, true);
        step(state, 600, -1, 10_000, true);
        assertEquals(MiniAppResourcePolicy.Action.NONE, step(state, 100, -1, 15_000, true));
        assertEquals(0, state.overBudgetSamples);
        assertEquals(MiniAppResourcePolicy.Action.NONE, step(state, 600, -1, 20_000, true));
        assertEquals(MiniAppResourcePolicy.Action.WARN, step(state, 600, -1, 25_000, true));
    }

    @Test public void backgroundUsesTheStricterBudget() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        MiniAppResourcePolicy.Verdict verdict = MiniAppResourcePolicy.evaluate(state, budgets(), 42, 300 * MB, -1, HZ, 0, false);
        assertTrue(verdict.overBudget);
        assertTrue(verdict.reason.contains("background"));
        MiniAppResourcePolicy.SlotState foreground = new MiniAppResourcePolicy.SlotState();
        assertFalse(MiniAppResourcePolicy.evaluate(foreground, budgets(), 42, 300 * MB, -1, HZ, 0, true).overBudget);
    }

    @Test public void cpuPercentComesFromTickDeltas() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        MiniAppResourcePolicy.Verdict first = MiniAppResourcePolicy.evaluate(state, budgets(), 42, 50 * MB, 1_000, HZ, 0, false);
        assertTrue(first.cpuPercent < 0);
        // 250 ticks at 100 Hz = 2.5 s of CPU in 5 s = 50% of one core (> 25% background budget).
        MiniAppResourcePolicy.Verdict second = MiniAppResourcePolicy.evaluate(state, budgets(), 42, 50 * MB, 1_250, HZ, 5_000, false);
        assertEquals(50d, second.cpuPercent, 0.01);
        assertTrue(second.overBudget);
        assertTrue(second.reason.contains("CPU"));
    }

    @Test public void aNewPidStartsAFreshState() {
        MiniAppResourcePolicy.SlotState state = new MiniAppResourcePolicy.SlotState();
        step(state, 600, 1_000, 0, true);
        step(state, 600, 2_000, 5_000, true);
        MiniAppResourcePolicy.Verdict verdict = MiniAppResourcePolicy.evaluate(state, budgets(), 77, 600 * MB, 10, HZ, 10_000, true);
        assertEquals(MiniAppResourcePolicy.Action.NONE, verdict.action);
        assertEquals(1, state.overBudgetSamples);
        assertTrue(verdict.cpuPercent < 0);
    }

    @Test public void normalizationClampsAndKeepsKillAfterWarn() {
        MiniAppResourcePolicy.Budgets raw = new MiniAppResourcePolicy.Budgets();
        raw.sampleIntervalMs = 10L;
        raw.backgroundMemoryBudgetMb = 1;
        raw.warnAfterSamples = 5;
        raw.killAfterSamples = 2;
        MiniAppResourcePolicy.Budgets normalized = raw.normalized();
        assertEquals(1_000L, normalized.sampleIntervalMs);
        assertEquals(32, normalized.backgroundMemoryBudgetMb);
        assertEquals(5, normalized.killAfterSamples);
    }

    @Test public void parsesProcStatEvenWithSpacesInTheCommandName() {
        String stat = "1234 (dev.app:native kit) S 1 2 3 4 5 6 7 8 9 10 150 75 0 0 20 0 30 0 100 2000 300";
        assertEquals(225L, MiniAppResourcePolicy.parseCpuTicks(stat));
        assertEquals(-1L, MiniAppResourcePolicy.parseCpuTicks("garbage"));
        assertEquals(-1L, MiniAppResourcePolicy.parseCpuTicks(null));
    }

    @Test public void parsesVmRss() {
        assertEquals(204800L, MiniAppResourcePolicy.parseVmRssKb("Name:\tx\nVmPeak:\t9 kB\nVmRSS:\t  204800 kB\n"));
        assertEquals(-1L, MiniAppResourcePolicy.parseVmRssKb("Name:\tx\n"));
    }
}
