package dev.nativekit.isolatedbrowser;

import java.util.regex.Pattern;

/**
 * Argument-derived policy keys for keyed broker methods, mirroring
 * bridge/mini-app-native-policy.ts (the parity test runs the same vectors against both).
 *
 *   identity.getToken / identity.request  ->  identity:&lt;service&gt;
 *   apps.send / apps.request              ->  msg:&lt;fromApp&gt;&gt;&lt;toApp&gt;:&lt;topic&gt;
 *
 * The sender id always comes from the authenticated session (the broker service's record of
 * the renderer), never from the page, so a page cannot ask for another app's route.
 */
final class MiniAppPolicyKeys {
    static final int MAX_ID_LENGTH = 120;
    static final int MAX_TOPIC_LENGTH = 64;
    static final int MAX_POLICY_KEY_LENGTH = 320;
    private static final Pattern ID = Pattern.compile("^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$");
    private static final Pattern TOPIC = Pattern.compile("^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$");
    private static final Pattern SERVICE = Pattern.compile("^[a-z][a-z0-9-]{0,39}$");

    private MiniAppPolicyKeys() {}

    static boolean isAppId(String value) { return value != null && value.length() <= MAX_ID_LENGTH && ID.matcher(value).matches(); }
    static boolean isTopic(String value) { return value != null && value.length() <= MAX_TOPIC_LENGTH && TOPIC.matcher(value).matches(); }
    static boolean isService(String value) { return value != null && SERVICE.matcher(value).matches(); }

    /** The key for a keyed call, or null when the arguments are malformed (callers deny). */
    static String keyFor(String kind, String appId, String first, String second) {
        if ("identity".equals(kind)) return isService(first) ? "identity:" + first : null;
        if ("message".equals(kind)) {
            if (!isAppId(appId) || !isAppId(first) || !isTopic(second)) return null;
            return "msg:" + appId + ">" + first + ":" + second;
        }
        return null;
    }

    /** Capability for a keyed key, or null when the key is not a well-formed keyed key. */
    static String capabilityFor(String key) {
        if (key == null || key.length() > MAX_POLICY_KEY_LENGTH) return null;
        if (key.startsWith("identity:")) return isService(key.substring(9)) ? "identity" : null;
        if (key.startsWith("msg:")) {
            String body = key.substring(4);
            int arrow = body.indexOf('>');
            int colon = arrow < 0 ? -1 : body.indexOf(':', arrow + 1);
            if (arrow <= 0 || colon <= arrow + 1) return null;
            String from = body.substring(0, arrow);
            String to = body.substring(arrow + 1, colon);
            String topic = body.substring(colon + 1);
            return isAppId(from) && isAppId(to) && isTopic(topic) ? "messaging" : null;
        }
        return null;
    }

    static boolean isKeyed(String key) { return capabilityFor(key) != null; }
}
