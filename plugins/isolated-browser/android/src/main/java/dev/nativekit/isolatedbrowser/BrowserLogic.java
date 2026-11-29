package dev.nativekit.isolatedbrowser;

import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/** Pure (Android-free) browser logic: omnibox resolution, search engines, translate, auto-delete. */
final class BrowserLogic {
    private BrowserLogic() {}

    /**
     * id, display name, query template (%s = encoded query), suggestion endpoint
     * (%s = encoded query, see {@link SearchSuggestions}). Every engine here is
     * free and needs no API key: a plain results URL plus, where the engine has
     * one, its public autocomplete endpoint (the same one desktop browsers use).
     * Engines without a public endpoint borrow DuckDuckGo's (privacy-friendly).
     */
    static final String[][] SEARCH_ENGINES = {
        {"google", "Google", "https://www.google.com/search?q=%s",
            "https://suggestqueries.google.com/complete/search?client=firefox&ie=utf-8&oe=utf-8&q=%s"},
        {"bing", "Bing", "https://www.bing.com/search?q=%s",
            "https://www.bing.com/osjson.aspx?query=%s"},
        {"duckduckgo", "DuckDuckGo", "https://duckduckgo.com/?q=%s",
            "https://duckduckgo.com/ac/?type=list&q=%s"},
        {"brave", "Brave Search", "https://search.brave.com/search?q=%s",
            "https://search.brave.com/api/suggest?q=%s"},
        {"yahoo", "Yahoo", "https://search.yahoo.com/search?p=%s",
            "https://sugg.search.yahoo.net/sg/?output=fxjson&command=%s"},
        {"ecosia", "Ecosia", "https://www.ecosia.org/search?q=%s",
            "https://ac.ecosia.org/autocomplete?type=list&q=%s"},
        {"startpage", "Startpage", "https://www.startpage.com/do/search?q=%s",
            "https://duckduckgo.com/ac/?type=list&q=%s"},
        {"qwant", "Qwant", "https://www.qwant.com/?q=%s",
            "https://api.qwant.com/v3/suggest?q=%s"},
        {"mojeek", "Mojeek", "https://www.mojeek.com/search?q=%s",
            "https://duckduckgo.com/ac/?type=list&q=%s"},
        {"yandex", "Yandex", "https://yandex.com/search/?text=%s",
            "https://suggest.yandex.com/suggest-ff.cgi?part=%s"},
        {"wikipedia", "Wikipedia", "https://en.wikipedia.org/w/index.php?search=%s",
            "https://en.wikipedia.org/w/api.php?action=opensearch&limit=8&search=%s"},
        {"youtube", "YouTube", "https://m.youtube.com/results?search_query=%s",
            "https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&ie=utf-8&oe=utf-8&q=%s"},
        {"amazon", "Amazon", "https://www.amazon.com/s?k=%s",
            "https://duckduckgo.com/ac/?type=list&q=%s"},
        {"ebay", "eBay", "https://www.ebay.com/sch/i.html?_nkw=%s",
            "https://duckduckgo.com/ac/?type=list&q=%s"},
    };

    static boolean isEngine(String id) {
        if (id == null) return false;
        for (String[] engine : SEARCH_ENGINES) if (engine[0].equals(id)) return true;
        return false;
    }

    /** Autocomplete endpoint for the query on this engine, or null for an empty query. */
    static String suggestUrl(String query, String engineId) {
        if (query == null || query.trim().isEmpty()) return null;
        return String.format(Locale.ROOT, engine(engineId)[3], encode(query.trim()));
    }

    /** code, label — languages offered by "Translate page". */
    static final String[][] TRANSLATE_LANGUAGES = {
        {"bn", "Bangla (বাংলা)"}, {"en", "English"}, {"hi", "Hindi"}, {"ar", "Arabic"},
        {"ur", "Urdu"}, {"es", "Spanish"}, {"fr", "French"}, {"de", "German"},
        {"zh-CN", "Chinese (Simplified)"}, {"ja", "Japanese"}, {"ko", "Korean"},
        {"ru", "Russian"}, {"pt", "Portuguese"}, {"tr", "Turkish"}, {"id", "Indonesian"},
    };

    static final long DAY_MS = 24L * 60L * 60L * 1000L;

    static String[] engine(String id) {
        for (String[] engine : SEARCH_ENGINES) if (engine[0].equals(id)) return engine;
        return SEARCH_ENGINES[0];
    }

    static String searchUrl(String query, String engineId) {
        return String.format(Locale.ROOT, engine(engineId)[2], encode(query.trim()));
    }

    /** True when the text reads as an address rather than a search query. */
    static boolean looksLikeAddress(String raw) {
        if (raw == null) return false;
        String value = raw.trim();
        if (value.isEmpty() || value.contains(" ")) return false;
        String lower = value.toLowerCase(Locale.ROOT);
        if (lower.startsWith("https://") || lower.startsWith("http://")) return true;
        String host = value;
        int cut = indexOfAny(host, "/?#");
        if (cut >= 0) host = host.substring(0, cut);
        int colon = host.lastIndexOf(':');
        if (colon > 0) host = host.substring(0, colon);
        if (!host.contains(".") || host.startsWith(".") || host.endsWith(".")) return false;
        String tld = host.substring(host.lastIndexOf('.') + 1);
        if (tld.matches("[0-9]+")) return host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}");
        return tld.length() >= 2 && tld.matches("[A-Za-z][A-Za-z0-9-]*");
    }

    /** Omnibox: an https URL for an address (http is upgraded), otherwise a search URL. */
    static String resolveInput(String raw, String engineId) {
        if (raw == null) return null;
        String value = raw.trim();
        if (value.isEmpty()) return null;
        if (looksLikeAddress(value)) {
            String lower = value.toLowerCase(Locale.ROOT);
            if (lower.startsWith("http://")) return "https://" + value.substring(7);
            if (lower.startsWith("https://")) return value;
            return "https://" + value;
        }
        return searchUrl(stripBang(value), bangEngine(value, engineId));
    }

    /** Shortcuts like the start page: "!yt rajshahi", "!b", "!d", "!w", "!a" (Amazon), "!e" (eBay). */
    static final String[][] BANGS = {
        {"g", "google"}, {"google", "google"}, {"b", "bing"}, {"bing", "bing"}, {"d", "duckduckgo"}, {"ddg", "duckduckgo"},
        {"br", "brave"}, {"brave", "brave"}, {"y", "yahoo"}, {"yahoo", "yahoo"}, {"e", "ecosia"}, {"ecosia", "ecosia"},
        {"sp", "startpage"}, {"startpage", "startpage"}, {"q", "qwant"}, {"qwant", "qwant"}, {"m", "mojeek"}, {"mojeek", "mojeek"},
        {"ya", "yandex"}, {"yandex", "yandex"}, {"w", "wikipedia"}, {"wiki", "wikipedia"}, {"yt", "youtube"}, {"youtube", "youtube"},
        {"a", "amazon"}, {"amazon", "amazon"}, {"eb", "ebay"}, {"ebay", "ebay"},
    };

    private static String bangOf(String raw) {
        if (raw == null) return null;
        String value = raw.trim();
        if (!value.startsWith("!") || value.indexOf(' ') < 2) return null;
        String key = value.substring(1, value.indexOf(' ')).toLowerCase(Locale.ROOT);
        for (String[] bang : BANGS) if (bang[0].equals(key)) return bang[1];
        return null;
    }

    static String bangEngine(String raw, String engineId) {
        String bang = bangOf(raw);
        return bang != null ? bang : engineId;
    }

    static String stripBang(String raw) {
        if (bangOf(raw) == null) return raw == null ? "" : raw.trim();
        String value = raw.trim();
        return value.substring(value.indexOf(' ') + 1).trim();
    }

    static String translateUrl(String pageUrl, String lang) {
        return "https://translate.google.com/translate?sl=auto&tl=" + encode(lang) + "&hl=" + encode(lang) + "&u=" + encode(pageUrl);
    }

    static boolean isTranslatedHost(String host) {
        return host != null && (host.endsWith(".translate.goog") || host.equals("translate.google.com"));
    }

    /** Auto-delete: true when something last used at lastActive is older than the retention window. */
    static boolean isExpired(long lastActive, long now, int days) {
        return days > 0 && lastActive > 0 && now - lastActive > days * DAY_MS;
    }

    static String host(String url) {
        try {
            String host = new URI(url).getHost();
            return host == null ? "" : host.toLowerCase(Locale.ROOT);
        } catch (Exception ignored) { return ""; }
    }

    static String displayHost(String url) {
        String host = host(url);
        return host.startsWith("www.") ? host.substring(4) : host;
    }

    /** If url is a results page of a known engine, the query it searched for, else null. */
    static String searchQueryOf(String url) {
        try {
            URI uri = new URI(url);
            String host = uri.getHost() == null ? "" : uri.getHost().toLowerCase(Locale.ROOT);
            String path = uri.getPath() == null ? "" : uri.getPath();
            String key = host.contains("yandex.") ? "text"
                : host.contains("yahoo.") ? "p"
                : host.contains("wikipedia.") ? "search"
                : host.contains("youtube.") ? "search_query"
                : host.contains("amazon.") ? "k"
                : host.contains("ebay.") ? "_nkw" : "q";
            boolean engine = host.contains("google.") || host.contains("duckduckgo.") || host.contains("bing.")
                || host.contains("search.brave.") || host.contains("startpage.") || host.contains("yandex.")
                || host.contains("search.yahoo.") || host.contains("ecosia.") || host.contains("qwant.")
                || host.contains("mojeek.")
                || (host.contains("wikipedia.") && path.startsWith("/w/index.php"))
                || (host.contains("youtube.") && path.startsWith("/results"))
                || (host.contains("amazon.") && path.startsWith("/s"))
                || (host.contains("ebay.") && path.startsWith("/sch/"));
            if (!engine || uri.getRawQuery() == null) return null;
            for (String part : uri.getRawQuery().split("&")) {
                int eq = part.indexOf('=');
                if (eq > 0 && part.substring(0, eq).equals(key)) {
                    String q = URLDecoder.decode(part.substring(eq + 1), StandardCharsets.UTF_8.name());
                    return q.isEmpty() ? null : q;
                }
            }
        } catch (Exception ignored) { }
        return null;
    }

    static String prettyUrl(String url) {
        if (url == null) return "";
        String query = searchQueryOf(url);
        if (query != null) return query;
        try {
            URI uri = new URI(url);
            String host = uri.getHost() == null ? url : uri.getHost();
            host = host.startsWith("www.") ? host.substring(4) : host;
            String path = uri.getRawPath();
            if (path == null || path.isEmpty() || "/".equals(path)) return host;
            String shown = host + path;
            return shown.length() > 64 ? shown.substring(0, 63) + "\u2026" : shown;
        } catch (Exception ignored) { return url; }
    }

    private static final Set<String> SECOND_LEVEL_SUFFIXES = new HashSet<>(Arrays.asList(
        "com", "net", "org", "gov", "edu", "co", "ac", "or", "ne", "gv", "info", "biz", "name", "web"));

    /** Common second-level suffixes where the registrable domain is 3 labels (com.bd, co.uk, ...). */
    static String registrableSite(String host) {
        if (host == null) return null;
        String[] labels = host.toLowerCase(Locale.ROOT).split("\\.");
        if (labels.length <= 2) return host;
        String middle = labels[labels.length - 2];
        if (SECOND_LEVEL_SUFFIXES.contains(middle)) {
            return labels[labels.length - 3] + "." + middle + "." + labels[labels.length - 1];
        }
        return middle + "." + labels[labels.length - 1];
    }

    /** Desktop-site UA built from the device's Chrome version. */
    static String desktopUserAgent(String mobileUa) {
        String version = "131.0.0.0";
        if (mobileUa != null) {
            int at = mobileUa.indexOf("Chrome/");
            if (at >= 0) {
                int end = mobileUa.indexOf(' ', at);
                version = mobileUa.substring(at + 7, end < 0 ? mobileUa.length() : end);
            }
        }
        return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + version + " Safari/537.36";
    }

    static String encode(String value) {
        try { return URLEncoder.encode(value, StandardCharsets.UTF_8.name()); }
        catch (Exception error) { return value; }
    }

    private static int indexOfAny(String value, String chars) {
        int best = -1;
        for (char c : chars.toCharArray()) {
            int at = value.indexOf(c);
            if (at >= 0 && (best < 0 || at < best)) best = at;
        }
        return best;
    }
}
