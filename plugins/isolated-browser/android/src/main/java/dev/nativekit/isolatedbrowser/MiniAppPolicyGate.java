package dev.nativekit.isolatedbrowser;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Classifies a mini-app RPC envelope natively, before host JavaScript sees it, so the
 * native policy store can decide it. The method -> capability mapping comes from the
 * generated MiniAppMethodCapabilities table, never from host JS or the page.
 */
final class MiniAppPolicyGate {
    static final String CHANNEL = "nativekit-app-browser-v1";

    /**
     * HANDLE: a follow-up call on something the user granted in this session through an
     * entry call (MiniAppMethodCapabilities.HANDLE). No prompt, but refused natively while
     * its capability is blocked or the app is disabled; host JS checks the handle itself.
     */
    enum Kind { CONTROL, CALL, HANDLE, UNKNOWN, MALFORMED }

    static final class Classified {
        final Kind kind;
        final Object id;
        final String method;
        final String policyMethod;
        final String capability;
        final String summary;

        Classified(Kind kind, Object id, String method, String policyMethod, String capability, String summary) {
            this.kind = kind;
            this.id = id;
            this.method = method;
            this.policyMethod = policyMethod;
            this.capability = capability;
            this.summary = summary;
        }
    }

    private MiniAppPolicyGate() {}

    /** Classifies without a session app id; keyed message/share calls are then UNKNOWN (denied). */
    static Classified classify(String requestJson) { return classify(requestJson, null); }

    static Classified classify(String requestJson, String appId) {
        JSONObject message;
        try {
            message = new JSONObject(requestJson);
        } catch (Exception error) {
            return new Classified(Kind.MALFORMED, null, "", "", "", "");
        }
        Object id = message.opt("id");
        String method = message.optString("method", "");
        if (!CHANNEL.equals(message.optString("channel")) || !"request".equals(message.optString("direction")) || method.isEmpty() || method.length() > 200) {
            return new Classified(Kind.MALFORMED, id, method, "", "", "");
        }
        JSONArray args = message.optJSONArray("args");
        if (MiniAppMethodCapabilities.CONTROL.contains(method)) {
            return new Classified(Kind.CONTROL, id, method, method, "broker", "");
        }
        String keyedKind = MiniAppMethodCapabilities.KEYED.get(method);
        if (keyedKind != null) {
            String capability = MiniAppMethodCapabilities.METHODS.get(method);
            String first = args == null || !(args.opt(0) instanceof String) ? null : args.optString(0);
            String second = args == null || !(args.opt(1) instanceof String) ? null : args.optString(1);
            String key = MiniAppPolicyKeys.keyFor(keyedKind, appId, first, second);
            if (key == null || capability == null) return new Classified(Kind.UNKNOWN, id, method, method, "", "");
            String summary = "identity".equals(keyedKind) ? "Sign in to service: " + first
                : "share".equals(keyedKind) ? "Read \"" + second + "\" shared by " + first
                : "sread".equals(keyedKind) ? "Read the \"" + second + "\" storage shared by " + first
                : "swrite".equals(keyedKind) ? "Write to the \"" + second + "\" storage shared by " + first
                : "Send to " + first + " (topic " + second + ")";
            return new Classified(Kind.CALL, id, method, key, capability, summary);
        }
        if ("@subscribe".equals(method)) {
            String eventName = args == null ? "" : args.optString(0, "");
            String capability = MiniAppMethodCapabilities.SUBSCRIPTIONS.get(eventName);
            if (capability == null) return new Classified(Kind.UNKNOWN, id, method, method, "", "");
            String policyMethod = "location.watch".equals(eventName) || "http.stream".equals(eventName) ? eventName : "events." + eventName;
            return new Classified(kindFor(policyMethod), id, method, policyMethod, capability, promptText(policyMethod, "Subscribe to " + eventName));
        }
        String capability = MiniAppMethodCapabilities.METHODS.get(method);
        if (capability == null) return new Classified(Kind.UNKNOWN, id, method, method, "", "");
        return new Classified(kindFor(method), id, method, method, capability, promptText(method, summarize(args)));
    }

    private static Kind kindFor(String policyMethod) {
        return MiniAppMethodCapabilities.HANDLE.contains(policyMethod) ? Kind.HANDLE : Kind.CALL;
    }

    /** Web-platform entry calls show a fixed, readable prompt text instead of an argument summary. */
    private static String promptText(String policyMethod, String fallback) {
        String text = MiniAppMethodCapabilities.PROMPTS.get(policyMethod);
        return text != null ? text : fallback;
    }

    /**
     * Origin check for web-platform capabilities: the request must come from the app's own
     * origin (https://<app-host>), never from a page the app navigated to. Other capabilities
     * keep the transport's own origin rule.
     */
    static boolean originAllowed(Classified call, String origin, String expectedOrigin) {
        if (call == null || !MiniAppMethodCapabilities.WEB_API.contains(call.capability)) return true;
        return origin != null && expectedOrigin != null && !expectedOrigin.isEmpty() && expectedOrigin.equals(origin);
    }

    /** Broker calls that reach a remote server for the app. A sandboxed session may use none of them. */
    static final java.util.Set<String> NETWORK_METHODS = java.util.Collections.unmodifiableSet(new java.util.HashSet<>(java.util.Arrays.asList(
        "http.request", "http.get", "http.post", "http.stream", "transfer.download", "transfer.upload", "browser.open")));

    /** True when a sandboxed session must be refused this call natively, before host JS sees it. */
    static boolean deniedBySandbox(String networkMode, Classified call) {
        return "sandboxed".equals(networkMode) && call != null && call.kind == Kind.CALL && NETWORK_METHODS.contains(call.policyMethod);
    }

    /** A short, non-sensitive description of the arguments for the consent prompt. */
    static String summarize(JSONArray args) {
        if (args == null || args.length() == 0) return "No arguments";
        Object first = args.opt(0);
        if (first instanceof JSONObject) {
            JSONObject object = (JSONObject) first;
            String url = object.optString("url", "");
            if (!url.isEmpty()) {
                try {
                    String host = android.net.Uri.parse(url).getHost();
                    if (host != null && !host.isEmpty()) return "Host: " + host;
                } catch (Exception ignored) { /* fall through */ }
            }
            JSONArray names = object.names();
            if (names != null && names.length() > 0) {
                StringBuilder fields = new StringBuilder("Fields: ");
                for (int i = 0; i < Math.min(names.length(), 6); i++) {
                    if (i > 0) fields.append(", ");
                    String name = names.optString(i);
                    fields.append(name.length() > 40 ? name.substring(0, 40) : name);
                }
                return fields.toString();
            }
        }
        return args.length() == 1 ? "1 argument" : args.length() + " arguments";
    }

    /** The response envelope the in-app broker client expects for a natively denied call. */
    static String denial(String token, Object id, String code, String message) {
        try {
            JSONObject error = new JSONObject();
            error.put("message", message);
            error.put("code", code);
            JSONObject response = new JSONObject();
            response.put("channel", CHANNEL);
            response.put("token", token);
            response.put("direction", "response");
            response.put("id", id == null ? JSONObject.NULL : id);
            response.put("ok", false);
            response.put("error", error);
            return response.toString();
        } catch (Exception error) {
            return "{}";
        }
    }
}
