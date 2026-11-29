package dev.nativekit.isolatedbrowser;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Keyword suggestions for the address bar (pure Java, Android-free, so it is
 * unit-testable). Uses the engines' free, key-less autocomplete endpoints.
 *
 * Two response shapes are understood:
 *  - OpenSearch suggestions: ["query", ["s1", "s2", ...], ...]
 *    (Google, Bing, DuckDuckGo, Brave, Yahoo, Ecosia, Yandex, Wikipedia)
 *  - Qwant: {"data": {"items": [{"value": "s1"}, ...]}}
 *
 * Native code is not bound by CORS, so every endpoint works here; the call is
 * made off the main thread by the caller.
 */
final class SearchSuggestions {
    private SearchSuggestions() {}

    static final int MAX = 8;
    private static final int TIMEOUT_MS = 4000;
    private static final int MAX_BYTES = 256 * 1024;

    static final String FALLBACK_ENGINE = "duckduckgo";

    /**
     * Blocking fetch: call from a background thread. Never throws; returns [] on any error.
     * When the engine's own endpoint answers with nothing (Bing sometimes replies
     * 204, endpoints can rate-limit), DuckDuckGo's endpoint is tried once.
     */
    static List<String> fetch(String query, String engineId, String userAgent) {
        List<String> out = fetchFrom(BrowserLogic.suggestUrl(query, engineId), query, userAgent);
        if (out.isEmpty() && !BrowserLogic.engine(engineId)[3].equals(BrowserLogic.engine(FALLBACK_ENGINE)[3])) {
            out = fetchFrom(BrowserLogic.suggestUrl(query, FALLBACK_ENGINE), query, userAgent);
        }
        return out;
    }

    private static List<String> fetchFrom(String url, String query, String userAgent) {
        if (url == null) return new ArrayList<>();
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setInstanceFollowRedirects(true);
            connection.setRequestProperty("Accept", "application/json, text/javascript, */*");
            if (userAgent != null && !userAgent.isEmpty()) connection.setRequestProperty("User-Agent", userAgent);
            if (connection.getResponseCode() != 200) return new ArrayList<>();
            try (InputStream in = connection.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int read;
                while ((read = in.read(buffer)) > 0 && out.size() < MAX_BYTES) out.write(buffer, 0, read);
                return parse(new String(out.toByteArray(), StandardCharsets.UTF_8), query);
            }
        } catch (Throwable ignored) {
            return new ArrayList<>();
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    /** Suggestions from a response body, de-duplicated, without the typed text itself. */
    static List<String> parse(String body, String typed) {
        List<String> out = new ArrayList<>();
        if (body == null) return out;
        Object root;
        try { root = new Json(body.trim()).value(); } catch (Throwable error) { return out; }
        List<Object> raw = new ArrayList<>();
        if (root instanceof List) {
            List<?> list = (List<?>) root;
            if (list.size() > 1 && list.get(1) instanceof List) raw.addAll((List<?>) list.get(1));
        } else if (root instanceof Map) {
            Object data = ((Map<?, ?>) root).get("data");
            Object items = data instanceof Map ? ((Map<?, ?>) data).get("items") : null;
            if (items instanceof List) {
                for (Object item : (List<?>) items) if (item instanceof Map) raw.add(((Map<?, ?>) item).get("value"));
            }
        }
        String self = typed == null ? "" : typed.trim().toLowerCase(Locale.ROOT);
        for (Object item : raw) {
            if (!(item instanceof String)) continue;
            String text = ((String) item).trim();
            if (text.isEmpty() || text.toLowerCase(Locale.ROOT).equals(self)) continue;
            boolean dup = false;
            for (String seen : out) if (seen.equalsIgnoreCase(text)) { dup = true; break; }
            if (!dup) out.add(text);
            if (out.size() >= MAX) break;
        }
        return out;
    }

    /** Minimal JSON reader (objects, arrays, strings, numbers, literals). */
    private static final class Json {
        private final String s;
        private int i;
        Json(String s) { this.s = s; }

        Object value() {
            skip();
            if (i >= s.length()) throw new IllegalStateException("eof");
            char c = s.charAt(i);
            if (c == '[') return array();
            if (c == '{') return object();
            if (c == '"') return string();
            if (s.startsWith("true", i)) { i += 4; return Boolean.TRUE; }
            if (s.startsWith("false", i)) { i += 5; return Boolean.FALSE; }
            if (s.startsWith("null", i)) { i += 4; return null; }
            int start = i;
            while (i < s.length() && "+-0123456789.eE".indexOf(s.charAt(i)) >= 0) i++;
            if (start == i) throw new IllegalStateException("bad token at " + i);
            return Double.valueOf(s.substring(start, i));
        }

        private List<Object> array() {
            List<Object> list = new ArrayList<>();
            i++; skip();
            if (peek() == ']') { i++; return list; }
            while (true) {
                list.add(value()); skip();
                char c = s.charAt(i++);
                if (c == ']') return list;
                if (c != ',') throw new IllegalStateException("expected , in array");
            }
        }

        private Map<String, Object> object() {
            Map<String, Object> map = new LinkedHashMap<>();
            i++; skip();
            if (peek() == '}') { i++; return map; }
            while (true) {
                skip();
                String key = string(); skip();
                if (s.charAt(i++) != ':') throw new IllegalStateException("expected :");
                map.put(key, value()); skip();
                char c = s.charAt(i++);
                if (c == '}') return map;
                if (c != ',') throw new IllegalStateException("expected , in object");
            }
        }

        private String string() {
            if (s.charAt(i) != '"') throw new IllegalStateException("expected string");
            i++;
            StringBuilder out = new StringBuilder();
            while (true) {
                char c = s.charAt(i++);
                if (c == '"') return out.toString();
                if (c != '\\') { out.append(c); continue; }
                char e = s.charAt(i++);
                switch (e) {
                    case 'n': out.append('\n'); break;
                    case 't': out.append('\t'); break;
                    case 'r': out.append('\r'); break;
                    case 'b': out.append('\b'); break;
                    case 'f': out.append('\f'); break;
                    case 'u': out.append((char) Integer.parseInt(s.substring(i, i + 4), 16)); i += 4; break;
                    default: out.append(e); break;
                }
            }
        }

        private char peek() { return i < s.length() ? s.charAt(i) : 0; }
        private void skip() { while (i < s.length() && Character.isWhitespace(s.charAt(i))) i++; }
    }
}
