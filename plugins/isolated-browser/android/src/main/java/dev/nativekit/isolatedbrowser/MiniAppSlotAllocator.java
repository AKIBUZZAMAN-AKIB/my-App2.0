package dev.nativekit.isolatedbrowser;

/**
 * Pure slot-assignment policy for the mini-app process slots. It has no Android
 * types so the javac harness in tests/ can run it directly; MiniAppProcessSlots
 * feeds it the system process table and holds the lock (this class is not
 * thread-safe on its own).
 *
 * Slots are assigned dynamically, never by hashing the app id: an app that already
 * owns a slot keeps it, a new app takes a free slot first, and only when every slot
 * is taken is the least-recently-used unprotected slot recycled. A slot is
 * protected while its app is on screen (per the system process table) or while the
 * host says it is part of an active messaging exchange; a protected slot is never
 * chosen, so running apps no longer kill each other while free slots exist.
 */
final class MiniAppSlotAllocator {
    static final int NONE = -1;

    /** Cheapest first: what is lost by taking a slot in this state. */
    static final int TIER_FREE = 0;          // no owner, no process
    static final int TIER_DEAD_RECORD = 1;   // owner recorded but its process is gone, no session
    static final int TIER_LEFTOVER = 2;      // a process with no known owner (e.g. after a host restart)
    static final int TIER_IDLE_WARM = 3;     // a closed app's warm process, no session
    static final int TIER_BACKGROUND = 4;    // an open session that is not on screen and not protected
    static final int TIER_UNAVAILABLE = 99;  // protected: never chosen

    static final class Decision {
        final int slot;
        /** The slot already belongs to this app id: keep its process, nothing is killed. */
        final boolean reuse;
        /** App id that owned the slot before (its process must be killed and reaped), or null. */
        final String evictedOwner;
        /** True when the evicted owner still had an open session that the host must close. */
        final boolean evictsSession;

        Decision(int slot, boolean reuse, String evictedOwner, boolean evictsSession) {
            this.slot = slot;
            this.reuse = reuse;
            this.evictedOwner = evictedOwner;
            this.evictsSession = evictsSession;
        }

        @Override public String toString() {
            return slot + "|" + (reuse ? "reuse" : "new") + "|" + (evictedOwner == null ? "-" : evictedOwner) + "|" + (evictsSession ? "session" : "-");
        }
    }

    private final String[] owners;
    private final long[] lastUsed;
    private long clock;

    MiniAppSlotAllocator(int count) {
        if (count < 1) throw new IllegalArgumentException("count");
        owners = new String[count];
        lastUsed = new long[count];
    }

    int count() { return owners.length; }

    String ownerOf(int slot) { return slot >= 0 && slot < owners.length ? owners[slot] : null; }

    int slotOf(String appId) {
        if (appId == null) return NONE;
        for (int i = 0; i < owners.length; i++) if (appId.equals(owners[i])) return i;
        return NONE;
    }

    long lastUsed(int slot) { return lastUsed[slot]; }

    /** Marks a slot as just used (opened, or seen on screen by the host). */
    void touch(int slot) {
        if (slot >= 0 && slot < owners.length && owners[slot] != null) lastUsed[slot] = ++clock;
    }

    void assign(int slot, String appId) {
        if (appId == null || appId.isEmpty()) throw new IllegalArgumentException("appId");
        int existing = slotOf(appId);
        // One app id never owns two slots: two processes would share its data directory.
        if (existing != NONE && existing != slot) throw new IllegalStateException("App already owns another slot");
        owners[slot] = appId;
        lastUsed[slot] = ++clock;
    }

    /** Forgets the owner of a slot (only if it still is appId, when appId is not null). */
    void release(int slot, String appId) {
        if (slot < 0 || slot >= owners.length) return;
        if (appId == null || appId.equals(owners[slot])) {
            owners[slot] = null;
            lastUsed[slot] = 0;
        }
    }

    int tier(int slot, boolean live, boolean hasSession, boolean isProtected) {
        if (isProtected) return TIER_UNAVAILABLE;
        String owner = owners[slot];
        if (hasSession) return owner == null ? TIER_UNAVAILABLE : TIER_BACKGROUND;
        if (owner == null) return live ? TIER_LEFTOVER : TIER_FREE;
        return live ? TIER_IDLE_WARM : TIER_DEAD_RECORD;
    }

    /**
     * @param live         the system process table shows a process in slot i
     * @param hasSession   slot i hosts an open mini-app session
     * @param isProtected  slot i must not be taken (on screen, or in an active exchange)
     */
    Decision choose(String appId, boolean[] live, boolean[] hasSession, boolean[] isProtected) {
        if (appId == null || appId.isEmpty()) throw new IllegalArgumentException("appId");
        int n = owners.length;
        if (live.length != n || hasSession.length != n || isProtected.length != n) throw new IllegalArgumentException("length");
        int own = slotOf(appId);
        if (own != NONE) return new Decision(own, true, null, false);
        int best = NONE;
        int bestTier = TIER_UNAVAILABLE;
        for (int i = 0; i < n; i++) {
            int t = tier(i, live[i], hasSession[i], isProtected[i]);
            if (t == TIER_UNAVAILABLE) continue;
            if (best == NONE || t < bestTier || (t == bestTier && lastUsed[i] < lastUsed[best])) {
                best = i;
                bestTier = t;
            }
        }
        if (best == NONE) return new Decision(NONE, false, null, false);
        return new Decision(best, false, owners[best], bestTier == TIER_BACKGROUND);
    }
}
