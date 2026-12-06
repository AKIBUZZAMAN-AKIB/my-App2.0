package dev.nativekit.isolatedbrowser;

import android.net.Uri;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

/**
 * Host proxy for a mini app's external subresources (WEB_API_TODO.md item 22).
 *
 * The isolated renderer is cross-origin isolated (COOP same-origin + COEP require-corp, item 21),
 * so a cross-origin image, font, media file or script only loads when its response carries
 * Cross-Origin-Resource-Policy (or passes CORS). Most servers send neither. For every external
 * GET subresource the host fetches the URL itself, from the device, WITHOUT cookies (no cookie
 * handler, no Cookie / Origin / Referer header forwarded), and answers the WebView with:
 * - Access-Control-Allow-Origin: the app origin (credentials allowed: none are ever sent),
 * - Cross-Origin-Resource-Policy: cross-origin,
 * - X-Content-Type-Options: nosniff (a script must be served as a script).
 *
 * What may load stays decided by the page CSP first (img/font/media-src https:, script-src only
 * the app's allowed hosts). The proxy enforces the same rule on the response it gets back, so a
 * redirect or a CSP-less service-worker document cannot widen it:
 * - a script (JavaScript MIME) only from an allowed host, on every hop;
 * - in `hosts` mode, a host outside allowedHosts only for passive types (image, font, audio,
 *   video, media manifests, octet-stream);
 * - every hop must be https and not on the user's blocked list.
 *
 * Not proxied (the WebView loads them itself, as before): request bodies (POST/PUT/PATCH/DELETE,
 * because shouldInterceptRequest never sees a body; use NativeKit.http.fetch for servers without
 * CORS), frame documents, and WebSockets (they never pass shouldInterceptRequest).
 */
final class ExternalResourceProxy {
    static final int MAX_REDIRECTS = 5;
    static final int CONNECT_TIMEOUT_MS = 15_000;
    static final int READ_TIMEOUT_MS = 30_000;

    /** Request headers never forwarded: cookies, identity of the page, transport and conditionals. */
    static final Set<String> DROPPED_REQUEST_HEADERS = Collections.unmodifiableSet(new HashSet<>(Arrays.asList(
        "cookie", "cookie2", "host", "connection", "origin", "referer", "accept-encoding", "content-length",
        "if-none-match", "if-modified-since", "if-match", "if-unmodified-since", "if-range",
        "upgrade", "te", "trailer", "transfer-encoding", "keep-alive", "x-requested-with")));

    /** Response headers copied from the remote server (never Set-Cookie, CSP or framing headers). */
    static final String[] COPIED_RESPONSE_HEADERS = {
        "Cache-Control", "Expires", "ETag", "Last-Modified", "Content-Language", "Content-Range", "Accept-Ranges",
    };

    static final String EXPOSED_HEADERS = "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Content-Language, Cache-Control, Expires";

    private final String appOrigin;
    private final Predicate<Uri> blocked;
    private final Predicate<Uri> allowed;
    private final boolean passiveOnlyOutsideAllowed;

    ExternalResourceProxy(String appOrigin, Predicate<Uri> blocked, Predicate<Uri> allowed, boolean passiveOnlyOutsideAllowed) {
        this.appOrigin = appOrigin;
        this.blocked = blocked;
        this.allowed = allowed;
        this.passiveOnlyOutsideAllowed = passiveOnlyOutsideAllowed;
        // The isolated activity runs in its own slot process: no cookie jar may ever attach the
        // user's cookies to a proxied request (or keep a server's Set-Cookie).
        if (CookieHandler.getDefault() != null) CookieHandler.setDefault(null);
    }

    /** A navigation-style request (iframe document): left to the WebView, never proxied. */
    static boolean isDocumentRequest(Map<String, String> headers) {
        String accept = header(headers, "Accept");
        return accept != null && accept.toLowerCase(Locale.US).contains("text/html");
    }

    static String header(Map<String, String> headers, String name) {
        if (headers == null) return null;
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() != null && entry.getKey().equalsIgnoreCase(name)) return entry.getValue();
        }
        return null;
    }

    static boolean forwardable(String name) {
        if (name == null) return false;
        String lower = name.toLowerCase(Locale.US);
        return !DROPPED_REQUEST_HEADERS.contains(lower) && !lower.startsWith("sec-") && !lower.startsWith("proxy-");
    }

    /** "text/javascript; charset=utf-8" -> "text/javascript". */
    static String mimeOf(String contentType) {
        if (contentType == null || contentType.trim().isEmpty()) return "application/octet-stream";
        int semicolon = contentType.indexOf(';');
        return (semicolon < 0 ? contentType : contentType.substring(0, semicolon)).trim().toLowerCase(Locale.US);
    }

    static String charsetOf(String contentType) {
        if (contentType == null) return null;
        for (String part : contentType.split(";")) {
            String trimmed = part.trim();
            if (trimmed.toLowerCase(Locale.US).startsWith("charset=")) {
                String value = trimmed.substring(8).trim().replace("\"", "");
                return value.isEmpty() ? null : value;
            }
        }
        return null;
    }

    static boolean isScriptMime(String mime) {
        return mime.contains("javascript") || mime.contains("ecmascript") || mime.equals("text/jscript") || mime.equals("text/livescript");
    }

    /** Types the `hosts` mode accepts from any https host (images, fonts, media). */
    static boolean isPassiveMime(String mime) {
        return mime.startsWith("image/") || mime.startsWith("audio/") || mime.startsWith("video/") || mime.startsWith("font/")
            || mime.startsWith("application/font-") || mime.startsWith("application/x-font-")
            || mime.equals("application/vnd.ms-fontobject") || mime.equals("application/octet-stream")
            || mime.equals("application/vnd.apple.mpegurl") || mime.equals("application/x-mpegurl")
            || mime.equals("application/dash+xml") || mime.equals("application/ogg");
    }

    /** The page's own origin, or "null" for an opaque (data:) worker; anything else gets the app origin. */
    String allowOrigin(Map<String, String> requestHeaders) {
        String requested = header(requestHeaders, "Origin");
        if (appOrigin.equals(requested) || "null".equals(requested)) return requested;
        return appOrigin;
    }

    private boolean hopPermitted(Uri url) {
        return url != null && "https".equalsIgnoreCase(url.getScheme()) && url.getHost() != null && !blocked.test(url);
    }

    /** Fetches one external GET subresource. Runs on the WebView's IO thread (never the UI thread). */
    WebResourceResponse fetch(Uri url, Map<String, String> requestHeaders) {
        HttpURLConnection connection = null;
        try {
            Uri current = url;
            int status = 0;
            for (int hop = 0; ; hop++) {
                if (!hopPermitted(current)) return refused("External request blocked by NativeKit policy", requestHeaders);
                connection = (HttpURLConnection) new URL(current.toString()).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(false);
                connection.setConnectTimeout(CONNECT_TIMEOUT_MS);
                connection.setReadTimeout(READ_TIMEOUT_MS);
                connection.setRequestMethod("GET");
                if (requestHeaders != null) {
                    for (Map.Entry<String, String> entry : requestHeaders.entrySet()) {
                        if (forwardable(entry.getKey()) && entry.getValue() != null) connection.setRequestProperty(entry.getKey(), entry.getValue());
                    }
                }
                status = connection.getResponseCode();
                if (status < 300 || status > 399 || status == 304) break;
                String location = connection.getHeaderField("Location");
                connection.disconnect();
                connection = null;
                if (location == null || hop + 1 >= MAX_REDIRECTS) return refused("Too many or invalid redirects", requestHeaders);
                current = Uri.parse(new URL(new URL(current.toString()), location).toString());
            }
            String contentType = connection.getContentType();
            String mime = mimeOf(contentType);
            boolean hostAllowed = allowed.test(current);
            if (isScriptMime(mime) && !hostAllowed) {
                connection.disconnect();
                return refused("Scripts load only from the app's allowed hosts", requestHeaders);
            }
            if (passiveOnlyOutsideAllowed && !hostAllowed && !isPassiveMime(mime)) {
                connection.disconnect();
                return refused("Only images, fonts and media load from hosts outside the app's allowed hosts", requestHeaders);
            }
            if (status < 100 || status > 599 || (status >= 300 && status <= 399)) {
                connection.disconnect();
                return refused("Unsupported upstream status " + status, requestHeaders);
            }
            InputStream body = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (body == null) body = new ByteArrayInputStream(new byte[0]);
            Map<String, String> headers = corsHeaders(requestHeaders);
            for (String name : COPIED_RESPONSE_HEADERS) {
                String value = connection.getHeaderField(name);
                if (value != null) headers.put(name, value);
            }
            String length = connection.getHeaderField("Content-Length");
            if (length != null && connection.getHeaderField("Content-Encoding") == null) headers.put("Content-Length", length);
            String reason = connection.getResponseMessage();
            if (reason == null || reason.trim().isEmpty()) reason = status < 400 ? "OK" : "Error";
            String encoding = charsetOf(contentType);
            if (encoding == null && (mime.startsWith("text/") || isScriptMime(mime) || mime.contains("json"))) encoding = "utf-8";
            return new WebResourceResponse(mime, encoding, status, reason, headers, new ConnectionStream(body, connection));
        } catch (Exception error) {
            if (connection != null) connection.disconnect();
            return textResponse(502, "Bad Gateway", "External resource could not be loaded", corsHeaders(requestHeaders));
        }
    }

    /** Headers that let the isolated page use the response: CORS for the app origin + CORP. */
    Map<String, String> corsHeaders(Map<String, String> requestHeaders) {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", allowOrigin(requestHeaders));
        headers.put("Access-Control-Allow-Credentials", "true");
        headers.put("Access-Control-Expose-Headers", EXPOSED_HEADERS);
        headers.put("Vary", "Origin");
        headers.put("Cross-Origin-Resource-Policy", "cross-origin");
        headers.put("X-Content-Type-Options", "nosniff");
        return headers;
    }

    private WebResourceResponse refused(String message, Map<String, String> requestHeaders) {
        return textResponse(403, "Forbidden", message, corsHeaders(requestHeaders));
    }

    static WebResourceResponse textResponse(int status, String reason, String body, Map<String, String> headers) {
        Map<String, String> all = new HashMap<>(headers);
        all.put("Cache-Control", "no-store");
        all.put("X-Content-Type-Options", "nosniff");
        return new WebResourceResponse("text/plain", "utf-8", status, reason, all, new ByteArrayInputStream(body.getBytes(StandardCharsets.UTF_8)));
    }

    /** Closes the connection when the WebView is done with the body. */
    private static final class ConnectionStream extends FilterInputStream {
        private final HttpURLConnection connection;

        ConnectionStream(InputStream in, HttpURLConnection connection) {
            super(in);
            this.connection = connection;
        }

        @Override public void close() throws IOException {
            try { super.close(); } finally { connection.disconnect(); }
        }
    }
}
