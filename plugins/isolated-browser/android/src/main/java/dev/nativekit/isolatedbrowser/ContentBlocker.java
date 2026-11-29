package dev.nativekit.isolatedbrowser;

import android.content.Context;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/**
 * Ad Blocker / Tracker Blocker for the isolated WebView.
 *
 * Works by request interception (WebViewClient.shouldInterceptRequest): a
 * sub-resource whose host (or any parent domain) is on a host list gets an
 * empty response instead of the network. The lists are bundled assets:
 * assets/blocklist/ads.txt (Peter Lowe's free ad-server list) and
 * assets/blocklist/trackers.txt (common analytics / tracking hosts). Main-frame
 * navigations are never blocked, so a link the user taps always opens.
 */
final class ContentBlocker {
    static final int NONE = 0;
    static final int AD = 1;
    static final int TRACKER = 2;

    private static volatile ContentBlocker shared;

    private final Set<String> ads;
    private final Set<String> trackers;

    ContentBlocker(Set<String> ads, Set<String> trackers) {
        this.ads = ads;
        this.trackers = trackers;
    }

    static ContentBlocker get(Context context) {
        ContentBlocker local = shared;
        if (local != null) return local;
        synchronized (ContentBlocker.class) {
            if (shared == null) {
                shared = new ContentBlocker(load(context, "blocklist/ads.txt"), load(context, "blocklist/trackers.txt"));
            }
            return shared;
        }
    }

    static Set<String> parse(InputStream stream) throws java.io.IOException {
        Set<String> out = new HashSet<>();
        BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
        String line;
        while ((line = reader.readLine()) != null) {
            line = line.trim().toLowerCase(Locale.ROOT);
            if (line.isEmpty() || line.startsWith("#") || line.startsWith("!")) continue;
            // Accept both "host" and hosts-file "0.0.0.0 host" lines.
            int space = line.lastIndexOf(' ');
            if (space >= 0) line = line.substring(space + 1);
            if (line.indexOf('.') > 0) out.add(line);
        }
        return out;
    }

    private static Set<String> load(Context context, String asset) {
        try (InputStream stream = context.getAssets().open(asset)) {
            return parse(stream);
        } catch (Exception error) {
            return new HashSet<>();
        }
    }

    /** AD, TRACKER or NONE for a request host; trackers win so they count as trackers. */
    int classify(String host, boolean adBlock, boolean trackerBlock) {
        if (host == null || host.isEmpty() || (!adBlock && !trackerBlock)) return NONE;
        String h = host.toLowerCase(Locale.ROOT);
        if (h.endsWith(".")) h = h.substring(0, h.length() - 1);
        while (true) {
            if (trackerBlock && trackers.contains(h)) return TRACKER;
            if (adBlock && ads.contains(h)) return AD;
            int dot = h.indexOf('.');
            if (dot < 0 || h.indexOf('.', dot + 1) < 0) return NONE;
            h = h.substring(dot + 1);
        }
    }
}
