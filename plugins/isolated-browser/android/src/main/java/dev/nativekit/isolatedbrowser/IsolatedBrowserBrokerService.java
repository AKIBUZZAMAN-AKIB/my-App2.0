package dev.nativekit.isolatedbrowser;

import android.app.Service;
import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.os.Process;
import android.os.RemoteException;
import android.os.SystemClock;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Host-process broker between the trusted host bridge and mini-app slot processes.
 *
 * Channel binding (Chromium-style per-renderer pipe): every session gets its own
 * Messenger created here, in the host, when the host registers the session. Its
 * Handler is closed over that one SessionRecord, so the app id, bridge token and
 * slot of anything arriving on it come from the host's record and never from the
 * message. The channel binder travels only in the launch intent of the slot
 * activity the host started for that app id; binders cannot be forged or guessed,
 * so another slot process cannot speak for this session. The service's own
 * onBind() returns a liveness-only binder that accepts no messages at all.
 *
 * Host-only grants: the slot channel carries RPC requests, status and eval replies,
 * and a payload-free "please open the panel" ask. It has no message that grants,
 * revokes or answers a permission prompt. The retired grant-capable message types
 * (permission result, panel request/response) are treated as a policy violation:
 * the session is reported and the host kills the slot process.
 */
public final class IsolatedBrowserBrokerService extends Service {
    static final int MSG_REGISTER = 1;
    static final int MSG_STATUS = 4;
    static final int MSG_CLOSE = 5;
    static final int MSG_REQUEST_CHUNK = 6;
    static final int MSG_RESPONSE_CHUNK = 7;
    /** RETIRED: prompts are shown by MiniAppTrustedUiActivity in the host process. Never sent. */
    static final int MSG_PERMISSION_PROMPT = 8;
    /** RETIRED grant path: a permission decision arriving from a slot process is a policy violation. */
    static final int MSG_PERMISSION_RESULT = 9;
    /** RETIRED: never sent. */
    static final int MSG_PERMISSION_DISMISS = 10;
    static final int MSG_EVAL_REQUEST = 11;
    static final int MSG_EVAL_RESPONSE = 12;
    /** RETIRED grant path: panel actions (setCapability, setMethod, ...) from a slot process are a policy violation. */
    static final int MSG_PANEL_REQUEST = 13;
    /** RETIRED: never sent. */
    static final int MSG_PANEL_RESPONSE = 14;
    /** Slot -> host: the user tapped the info button; asks the host to show its own trusted panel. Carries no payload. */
    static final int MSG_PANEL_OPEN = 15;
    static final String STATUS_POLICY_VIOLATION = "policyViolation";
    private static final long PANEL_OPEN_MIN_INTERVAL_MS = 750L;

    static final int MAX_MESSAGE_CHARS = 2_800_000;
    static final int MAX_IPC_CHUNK_CHARS = 120_000;
    private static final int MAX_TRANSFER_CHUNKS = 32;
    private static final int MAX_ACTIVE_TRANSFERS = 8;
    private static final int MAX_ORIGIN_CHARS = 512;
    private static final long TRANSFER_TIMEOUT_MS = 30_000L;

    interface Listener {
        void onRequest(String sessionId, String appId, String token, String origin, String request);
        void onStatus(String sessionId, String appId, String state, String reason);
        /** The slot asked the host to open its trusted panel. appId/sessionId come from the host record. */
        default void onPanelOpen(String sessionId, String appId) {}
    }

    private static final class SessionRecord {
        final String sessionId;
        final String appId;
        final String token;
        final String rendererToken;
        final int slot;
        final Messenger channel;
        long lastPanelOpen;
        final OrderedChunkAccumulator incoming = new OrderedChunkAccumulator(
            MAX_IPC_CHUNK_CHARS, MAX_MESSAGE_CHARS, MAX_TRANSFER_CHUNKS,
            MAX_ACTIVE_TRANSFERS, MAX_ORIGIN_CHARS, TRANSFER_TIMEOUT_MS
        );
        volatile Messenger client;
        volatile IBinder clientBinder;
        volatile IBinder.DeathRecipient deathRecipient;

        SessionRecord(String sessionId, String appId, String token, String rendererToken, int slot) {
            this.sessionId = sessionId;
            this.appId = appId;
            this.token = token;
            this.rendererToken = rendererToken;
            this.slot = slot;
            // The handler is bound to THIS record: nothing in an inbound message can
            // redirect it to another session or app id.
            this.channel = new Messenger(new Handler(Looper.getMainLooper(), message -> handleSessionMessage(this, message)));
        }
    }

    private static final Map<String, SessionRecord> sessions = new ConcurrentHashMap<>();
    private static final Map<String, PendingEval> pendingEvals = new ConcurrentHashMap<>();

    interface EvalCallback {
        void onResult(String result, String error);
    }

    private static final class PendingEval {
        final String sessionId;
        final EvalCallback callback;
        PendingEval(String sessionId, EvalCallback callback) { this.sessionId = sessionId; this.callback = callback; }
    }
    private static final Handler mainHandler = new Handler(Looper.getMainLooper());
    private static volatile Listener listener;

    static void setListener(Listener next) { listener = next; }

    /**
     * Registers a host-opened session and returns its private channel. The caller puts
     * the channel only into the launch intent of the slot activity for this app id.
     */
    static Messenger registerSession(String sessionId, String appId, String token, String rendererToken, int slot) {
        SessionRecord next = new SessionRecord(sessionId, appId, token, rendererToken, slot);
        SessionRecord previous = sessions.put(sessionId, next);
        if (previous != null) retire(previous, true);
        return next.channel;
    }

    static void unregisterSession(String sessionId, boolean closeClient) {
        SessionRecord record = sessions.remove(sessionId);
        if (record != null) retire(record, closeClient);
        cancelEvals(sessionId, "The isolated app session was closed");
    }

    static boolean isRegistered(String sessionId, String appId) {
        SessionRecord record = sessions.get(sessionId);
        return record != null && record.appId.equals(appId);
    }

    static int slotOf(String sessionId) {
        SessionRecord record = sessions.get(sessionId);
        return record == null ? -1 : record.slot;
    }

    /** The open session running in {@code slot}, or null (host-side lookup for the resource watchdog). */
    static String sessionInSlot(int slot) {
        for (SessionRecord record : sessions.values()) if (record.slot == slot) return record.sessionId;
        return null;
    }

    /** The app id bound to an open session, or null. */
    static String appIdOf(String sessionId) {
        SessionRecord record = sessions.get(sessionId);
        return record == null ? null : record.appId;
    }

    static boolean requestEval(String sessionId, String evalId, String script, EvalCallback callback) {
        SessionRecord record = sessions.get(sessionId);
        if (record == null || evalId.length() > 100 || script.length() > 200_000) return false;
        Messenger client;
        IBinder clientBinder;
        synchronized (record) {
            client = record.client;
            clientBinder = record.clientBinder;
            if (sessions.get(sessionId) != record || client == null || clientBinder == null) return false;
        }
        PendingEval pending = new PendingEval(sessionId, callback);
        if (pendingEvals.putIfAbsent(evalId, pending) != null) return false;
        Bundle data = identityBundle(record);
        data.putString("evalId", evalId);
        data.putString("script", script);
        Message output = Message.obtain(null, MSG_EVAL_REQUEST);
        output.setData(data);
        try {
            client.send(output);
            mainHandler.postDelayed(() -> {
                PendingEval expired = pendingEvals.remove(evalId);
                if (expired == pending) expired.callback.onResult(null, "Eval timed out");
            }, 15_000L);
            return true;
        } catch (RemoteException error) {
            pendingEvals.remove(evalId, pending);
            reportProcessGone(record, clientBinder, "eval transport failed");
            return false;
        }
    }

    static boolean deliver(String sessionId, String value) {
        SessionRecord record = sessions.get(sessionId);
        Messenger client;
        IBinder clientBinder;
        if (record == null || value == null || value.length() > MAX_MESSAGE_CHARS) return false;
        synchronized (record) {
            client = record.client;
            clientBinder = record.clientBinder;
            if (sessions.get(sessionId) != record || client == null || clientBinder == null) return false;
        }
        String transferId = java.util.UUID.randomUUID().toString();
        int count = Math.max(1, (value.length() + MAX_IPC_CHUNK_CHARS - 1) / MAX_IPC_CHUNK_CHARS);
        try {
            for (int index = 0; index < count; index++) {
                int start = index * MAX_IPC_CHUNK_CHARS;
                int end = Math.min(value.length(), start + MAX_IPC_CHUNK_CHARS);
                Bundle data = identityBundle(record);
                data.putString("transferId", transferId);
                data.putInt("index", index);
                data.putInt("count", count);
                data.putString("chunk", value.substring(start, end));
                Message output = Message.obtain(null, MSG_RESPONSE_CHUNK);
                output.setData(data);
                synchronized (record) {
                    if (sessions.get(sessionId) != record || record.clientBinder != clientBinder || record.client != client) return false;
                }
                client.send(output);
            }
            return true;
        } catch (RemoteException error) {
            reportProcessGone(record, clientBinder, "response transport failed");
            return false;
        }
    }

    /**
     * Liveness/importance only: slot activities bind this so the host process stays at
     * their priority and they notice host death. It is a bare Binder with no transaction
     * handler, so nothing sent to it reaches the broker; traffic uses the per-session
     * channel.
     */
    private final IBinder liveness = new Binder();

    @Override public IBinder onBind(Intent intent) { return liveness; }

    private static boolean handleSessionMessage(SessionRecord record, Message message) {
        if (message.sendingUid != Process.myUid() && message.sendingUid != 0) return true;
        if (sessions.get(record.sessionId) != record) return true;
        Bundle data = message.getData();
        // Defense in depth: the channel already identifies the session; the stamped ids
        // must still match the host record or the message is dropped.
        if (!record.sessionId.equals(data.getString("sessionId", "")) || !constantTimeEquals(record.rendererToken, data.getString("rendererToken", ""))) return true;

        switch (message.what) {
            case MSG_REGISTER: {
                if (message.replyTo == null) return true;
                synchronized (record) {
                    if (sessions.get(record.sessionId) != record) return true;
                    unlinkDeath(record);
                    record.client = message.replyTo;
                    IBinder binder = message.replyTo.getBinder();
                    record.clientBinder = binder;
                    record.deathRecipient = () -> reportProcessGone(record, binder, "mini-app process exited");
                    try { binder.linkToDeath(record.deathRecipient, 0); }
                    catch (RemoteException error) {
                        reportProcessGone(record, binder, "mini-app process was already dead");
                        return true;
                    }
                    notifyStatus(record, "connected", "");
                }
                return true;
            }
            case MSG_REQUEST_CHUNK:
                acceptRequestChunk(record, data);
                return true;
            case MSG_STATUS: {
                String state = data.getString("state", "unknown");
                // A slot cannot forge host-only states.
                if (STATUS_POLICY_VIOLATION.equals(state) || "processGone".equals(state)) return true;
                notifyStatus(record, state, data.getString("reason", ""));
                return true;
            }
            case MSG_PANEL_OPEN: {
                long now = SystemClock.elapsedRealtime();
                if (now - record.lastPanelOpen < PANEL_OPEN_MIN_INTERVAL_MS) return true;
                record.lastPanelOpen = now;
                Listener active = listener;
                if (active != null) active.onPanelOpen(record.sessionId, record.appId);
                return true;
            }
            case MSG_EVAL_RESPONSE: {
                String evalId = data.getString("evalId", "");
                String result = data.getString("result", "");
                String error = data.getString("error", "");
                PendingEval pending = pendingEvals.get(evalId);
                if (pending != null && pending.sessionId.equals(record.sessionId) && pendingEvals.remove(evalId, pending)) {
                    if (error != null && !error.isEmpty()) pending.callback.onResult(null, error);
                    else pending.callback.onResult(result, null);
                }
                return true;
            }
            case MSG_PERMISSION_RESULT:
            case MSG_PANEL_REQUEST:
            case MSG_PERMISSION_PROMPT:
            case MSG_PERMISSION_DISMISS:
            case MSG_PANEL_RESPONSE:
                // Only the host grants. A legitimate slot never sends these, so this is a
                // compromised or impersonating process: reject and report it.
                rejectGrantAttempt(record, message.what);
                return true;
            default:
                return true;
        }
    }

    /** Visible for tests: the decision for a message type arriving on a slot channel. */
    static boolean isGrantMessage(int what) {
        return what == MSG_PERMISSION_RESULT || what == MSG_PANEL_REQUEST || what == MSG_PERMISSION_PROMPT
            || what == MSG_PERMISSION_DISMISS || what == MSG_PANEL_RESPONSE;
    }

    private static void rejectGrantAttempt(SessionRecord record, int what) {
        synchronized (record) {
            if (sessions.get(record.sessionId) != record) return;
            record.incoming.clear();
        }
        notifyStatus(record, STATUS_POLICY_VIOLATION, "mini-app process sent a host-only permission message (" + what + "); grants are accepted only from the host");
    }

    private static void acceptRequestChunk(SessionRecord record, Bundle data) {
        String transferId = data.getString("transferId", "");
        String origin = data.getString("origin", "");
        int index = data.getInt("index", -1);
        try {
            OrderedChunkAccumulator.Result result;
            synchronized (record) {
                if (sessions.get(record.sessionId) != record) return;
                result = record.incoming.accept(
                    transferId,
                    origin,
                    index,
                    data.getInt("count", -1),
                    data.getString("chunk"),
                    SystemClock.elapsedRealtime()
                );
            }
            if (result.complete) {
                dispatchRequest(record, origin, result.value);
            } else if (index == 0) {
                mainHandler.postDelayed(() -> {
                    synchronized (record) {
                        if (sessions.get(record.sessionId) == record && record.incoming.pruneExpired(SystemClock.elapsedRealtime()) > 0) {
                            notifyStatus(record, "protocolError", "request transfer timed out");
                        }
                    }
                }, TRANSFER_TIMEOUT_MS + 1L);
            }
        } catch (IllegalArgumentException error) {
            notifyStatus(record, "protocolError", error.getMessage() == null ? "invalid request transfer" : error.getMessage());
        }
    }

    private static void dispatchRequest(SessionRecord record, String origin, String request) {
        if (request.length() < 2 || request.length() > MAX_MESSAGE_CHARS) {
            notifyStatus(record, "protocolError", "request exceeded the IPC envelope limit");
            return;
        }
        synchronized (record) {
            if (sessions.get(record.sessionId) != record) return;
            Listener active = listener;
            if (active != null) active.onRequest(record.sessionId, record.appId, record.token, origin, request);
        }
    }

    private static Bundle identityBundle(SessionRecord record) {
        Bundle data = new Bundle();
        data.putString("sessionId", record.sessionId);
        data.putString("rendererToken", record.rendererToken);
        return data;
    }

    private static void notifyStatus(SessionRecord record, String state, String reason) {
        if (sessions.get(record.sessionId) != record) return;
        Listener active = listener;
        if (active != null) active.onStatus(record.sessionId, record.appId, state, reason);
    }

    private static void reportProcessGone(SessionRecord record, IBinder expectedBinder, String reason) {
        synchronized (record) {
            if (sessions.get(record.sessionId) != record || expectedBinder == null || record.clientBinder != expectedBinder) return;
            unlinkDeath(record);
            record.client = null;
            record.incoming.clear();
            notifyStatus(record, "processGone", reason);
        }
        cancelEvals(record.sessionId, reason);
    }

    private static void cancelEvals(String sessionId, String reason) {
        for (Map.Entry<String, PendingEval> entry : pendingEvals.entrySet()) {
            PendingEval pending = entry.getValue();
            if (pending.sessionId.equals(sessionId) && pendingEvals.remove(entry.getKey(), pending)) pending.callback.onResult(null, reason);
        }
    }

    /** Host-initiated close (e.g. the trusted panel's Close button): the slot closes and reports "closed". */
    static boolean requestClientClose(String sessionId) {
        SessionRecord record = sessions.get(sessionId);
        if (record == null) return false;
        Messenger client;
        synchronized (record) { client = record.client; }
        if (client == null) return false;
        Message close = Message.obtain(null, MSG_CLOSE);
        close.setData(identityBundle(record));
        try { client.send(close); return true; } catch (RemoteException ignored) { return false; }
    }

    private static void retire(SessionRecord record, boolean closeClient) {
        Messenger client;
        synchronized (record) {
            client = record.client;
            unlinkDeath(record);
            record.client = null;
            record.incoming.clear();
        }
        if (closeClient && client != null) {
            Message close = Message.obtain(null, MSG_CLOSE);
            close.setData(identityBundle(record));
            try { client.send(close); } catch (RemoteException ignored) {}
        }
    }

    private static void unlinkDeath(SessionRecord record) {
        synchronized (record) {
            IBinder binder = record.clientBinder;
            IBinder.DeathRecipient recipient = record.deathRecipient;
            if (binder != null && recipient != null) {
                try { binder.unlinkToDeath(recipient, 0); } catch (Exception ignored) {}
            }
            record.clientBinder = null;
            record.deathRecipient = null;
        }
    }

    static boolean constantTimeEquals(String left, String right) {
        if (left == null || right == null) return false;
        int difference = left.length() ^ right.length();
        int maximum = Math.max(left.length(), right.length());
        for (int index = 0; index < maximum; index++) {
            char a = index < left.length() ? left.charAt(index) : 0;
            char b = index < right.length() ? right.charAt(index) : 0;
            difference |= a ^ b;
        }
        return difference == 0;
    }
}
