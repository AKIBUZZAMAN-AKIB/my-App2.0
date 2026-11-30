package dev.nativekit.isolatedbrowser;

import android.app.Activity;
import android.os.Handler;
import android.os.Looper;

import java.lang.ref.WeakReference;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * Host-process registry for trusted consent UI (permission prompts and the mini-app
 * control panel).
 *
 * This is the only place a user decision can enter the policy path on Android. It
 * lives in static memory of the HOST process, so it is unreachable from a mini-app
 * slot process (a different Linux process with its own address space; there is no
 * binder or message type that reaches it). A ticket is created by the plugin for a
 * session the host itself opened, and MiniAppTrustedUiActivity is launched with
 * nothing but the ticket's random nonce: an intent forged by another process of
 * this app (whose only lever would be startActivity) names no live ticket, carries
 * no decision and is finished immediately. Decisions come only from taps on
 * that host activity and are handed back in-process to the plugin.
 */
final class TrustedUiRegistry {
    static final String KIND_CONSENT = "consent";
    static final String KIND_PANEL = "panel";

    interface ConsentCallback {
        /** Exactly once: allow_once / allow_always / block_once / block_always, or null when cancelled. */
        void settled(String action, String reason);
    }

    /** Implemented by the plugin (host process): forwards panel actions to the host bridge. */
    interface PanelBridge {
        void request(String sessionId, String appId, String action, String payloadJson, MiniAppControlPanel.Callback callback);
        void closeApp(String sessionId);
    }

    private static PanelBridge panelBridge;

    static synchronized void setPanelBridge(PanelBridge bridge) { panelBridge = bridge; }

    static synchronized PanelBridge panelBridge() { return panelBridge; }

    static final class Ticket {
        final String nonce;
        final String kind;
        final String sessionId;
        final String appId;
        final String title;
        final String capability;
        final String method;
        final String argumentSummary;
        final long timeoutMs;
        final ConsentCallback callback;
        WeakReference<Activity> activity;
        boolean settled;

        Ticket(String nonce, String kind, String sessionId, String appId, String title, String capability, String method, String argumentSummary, long timeoutMs, ConsentCallback callback) {
            this.nonce = nonce;
            this.kind = kind;
            this.sessionId = sessionId;
            this.appId = appId;
            this.title = title;
            this.capability = capability;
            this.method = method;
            this.argumentSummary = argumentSummary;
            this.timeoutMs = timeoutMs;
            this.callback = callback;
        }
    }

    private static final SecureRandom RANDOM = new SecureRandom();
    private static final Map<String, Ticket> tickets = new HashMap<>();
    private static final Handler main = new Handler(Looper.getMainLooper());

    private TrustedUiRegistry() {}

    static synchronized Ticket issueConsent(String sessionId, String appId, String appName, String capability, String method, String argumentSummary, long timeoutMs, ConsentCallback callback) {
        Ticket ticket = new Ticket(newNonce(), KIND_CONSENT, sessionId, appId, appName, capability, method, argumentSummary, timeoutMs, callback);
        tickets.put(ticket.nonce, ticket);
        return ticket;
    }

    /** One panel per session; returns null when one is already open. */
    static synchronized Ticket issuePanel(String sessionId, String appId, String title) {
        for (Ticket existing : tickets.values()) {
            if (KIND_PANEL.equals(existing.kind) && existing.sessionId.equals(sessionId)) return null;
        }
        Ticket ticket = new Ticket(newNonce(), KIND_PANEL, sessionId, appId, title, "", "", "", 0L, null);
        tickets.put(ticket.nonce, ticket);
        return ticket;
    }

    /** Binds a live ticket to the host activity that renders it. A nonce can be claimed once. */
    static synchronized Ticket claim(String nonce, Activity activity) {
        Ticket ticket = nonce == null ? null : tickets.get(nonce);
        if (ticket == null || ticket.settled || ticket.activity != null) return null;
        ticket.activity = new WeakReference<>(activity);
        return ticket;
    }

    static synchronized boolean isLive(String nonce) {
        Ticket ticket = nonce == null ? null : tickets.get(nonce);
        return ticket != null && !ticket.settled;
    }

    /** Records the user's tap. Only MiniAppTrustedUiActivity (host process) calls this. */
    static void decide(String nonce, String action) { settle(nonce, action, null); }

    /** Ends a ticket without a decision (dismissed, timed out, session gone). */
    static void cancel(String nonce, String reason) { settle(nonce, null, reason); }

    static void cancelSession(String sessionId, String reason) {
        List<String> nonces = new ArrayList<>();
        synchronized (TrustedUiRegistry.class) {
            for (Ticket ticket : tickets.values()) if (ticket.sessionId.equals(sessionId)) nonces.add(ticket.nonce);
        }
        for (String nonce : nonces) settle(nonce, null, reason);
    }

    /** Bridge requestId -> nonce, so the host bridge can dismiss a prompt it asked for. */
    private static final Map<String, String> requestIndex = new HashMap<>();

    static synchronized void indexRequest(String sessionId, String requestId, String nonce) {
        requestIndex.put(requestKey(sessionId, requestId), nonce);
    }

    static synchronized String nonceForRequest(String sessionId, String requestId) {
        return requestIndex.get(requestKey(sessionId, requestId));
    }

    private static String requestKey(String sessionId, String requestId) { return sessionId + "\n" + requestId; }

    private static void settle(String nonce, String action, String reason) {
        Ticket ticket;
        synchronized (TrustedUiRegistry.class) {
            ticket = nonce == null ? null : tickets.remove(nonce);
            if (ticket == null || ticket.settled) return;
            ticket.settled = true;
            requestIndex.values().removeIf(nonce::equals);
        }
        Activity activity = ticket.activity == null ? null : ticket.activity.get();
        if (activity != null) main.post(() -> { if (!activity.isFinishing()) activity.finish(); });
        if (ticket.callback != null) ticket.callback.settled(action, reason);
    }

    private static String newNonce() {
        byte[] bytes = new byte[24];
        RANDOM.nextBytes(bytes);
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) out.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
        return out.toString();
    }
}
