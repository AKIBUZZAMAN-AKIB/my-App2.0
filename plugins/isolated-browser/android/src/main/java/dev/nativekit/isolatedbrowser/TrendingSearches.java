package dev.nativekit.isolatedbrowser;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * "Trending searches" for the search view, from free sources that need no key:
 * Google Trends' public daily RSS for the country (default BD), then the older
 * Trends RSS path, then Wikipedia's most-read articles as a last fallback.
 * Results are cached for 30 minutes. Call {@link #fetch} off the UI thread.
 */
final class TrendingSearches {
    private static final long TTL_MS = 30 * 60 * 1000L;
    private static List<String> cache = new ArrayList<>();
    private static long cachedAt;
    private static String cachedGeo = "";

    private TrendingSearches() {}

    static synchronized List<String> cached(String geo) {
        return geo.equals(cachedGeo) && System.currentTimeMillis() - cachedAt < TTL_MS ? new ArrayList<>(cache) : null;
    }

    static List<String> fetch(String geo) {
        String country = geo == null || !geo.matches("[A-Z]{2}") ? "BD" : geo;
        List<String> hit = cached(country);
        if (hit != null) return hit;
        List<String> out = new ArrayList<>();
        String[] rss = {
            "https://trends.google.com/trending/rss?geo=" + country,
            "https://trends.google.com/trends/trendingsearches/daily/rss?geo=" + country,
        };
        for (String url : rss) {
            try { out = parseRss(get(url)); } catch (Exception ignored) { out = new ArrayList<>(); }
            if (!out.isEmpty()) break;
        }
        if (out.isEmpty()) {
            try { out = parseWikipedia(get("https://en.wikipedia.org/api/rest_v1/feed/featured/" + yesterday())); }
            catch (Exception ignored) { out = new ArrayList<>(); }
        }
        synchronized (TrendingSearches.class) {
            if (!out.isEmpty()) { cache = new ArrayList<>(out); cachedAt = System.currentTimeMillis(); cachedGeo = country; }
        }
        return out;
    }

    static List<String> parseRss(String xml) {
        List<String> out = new ArrayList<>();
        Matcher item = Pattern.compile("<item>(.*?)</item>", Pattern.DOTALL).matcher(xml);
        Pattern title = Pattern.compile("<title>(?:<!\\[CDATA\\[)?(.*?)(?:\\]\\]>)?</title>", Pattern.DOTALL);
        while (item.find() && out.size() < 12) {
            Matcher t = title.matcher(item.group(1));
            if (t.find()) {
                String text = unescape(t.group(1).trim());
                if (!text.isEmpty() && !out.contains(text)) out.add(text);
            }
        }
        return out;
    }

    static List<String> parseWikipedia(String json) throws org.json.JSONException {
        List<String> out = new ArrayList<>();
        org.json.JSONObject root = new org.json.JSONObject(json);
        org.json.JSONObject mostRead = root.optJSONObject("mostread");
        org.json.JSONArray articles = mostRead == null ? null : mostRead.optJSONArray("articles");
        if (articles == null) return out;
        for (int i = 0; i < articles.length() && out.size() < 12; i++) {
            org.json.JSONObject a = articles.optJSONObject(i);
            if (a == null) continue;
            String text = a.optJSONObject("titles") != null ? a.optJSONObject("titles").optString("normalized", "") : "";
            if (!text.isEmpty() && !text.startsWith("Special:") && !text.equals("Main Page")) out.add(text);
        }
        return out;
    }

    private static String yesterday() {
        java.util.Calendar c = java.util.Calendar.getInstance(java.util.TimeZone.getTimeZone("UTC"));
        c.add(java.util.Calendar.DAY_OF_MONTH, -1);
        return String.format(java.util.Locale.ROOT, "%04d/%02d/%02d", c.get(java.util.Calendar.YEAR), c.get(java.util.Calendar.MONTH) + 1, c.get(java.util.Calendar.DAY_OF_MONTH));
    }

    private static String unescape(String text) {
        return text.replace("&amp;", "&").replace("&quot;", "\"").replace("&#39;", "'").replace("&apos;", "'").replace("&lt;", "<").replace("&gt;", ">");
    }

    private static String get(String address) throws Exception {
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(6000);
        connection.setRequestProperty("User-Agent", "Mozilla/5.0 (Android) NativeKitBrowser");
        try {
            if (connection.getResponseCode() != 200) throw new java.io.IOException("HTTP " + connection.getResponseCode());
            try (InputStream in = connection.getInputStream()) {
                ByteArrayOutputStream buffer = new ByteArrayOutputStream();
                byte[] chunk = new byte[8192];
                int read;
                while ((read = in.read(chunk)) > 0 && buffer.size() < 512 * 1024) buffer.write(chunk, 0, read);
                return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
            }
        } finally { connection.disconnect(); }
    }
}
