package dev.nativekit.isolatedbrowser;

import android.net.Uri;
import android.net.http.HttpResponseCache;
import android.webkit.WebResourceResponse;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.CookieHandler;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.Inet6Address;
import java.net.InetAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.URL;
import java.net.UnknownHostException;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocketFactory;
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
 * Cross-origin isolation (COOP same-origin + COEP require-corp, item 21) is opt-in per app; when
 * it is on, a cross-origin image, font, media file or script only loads when its response carries
 * Cross-Origin-Resource-Policy (or passes CORS). Most servers send neither. For every external
 * GET subresource the host fetches the URL itself, from the device, WITHOUT cookies (no cookie
 * handler, no Cookie / Origin / Referer header forwarded), and answers the WebView with:
 * - Access-Control-Allow-Origin: the app origin, unless the user turned off reading external
 *   data (then only for allowed hosts and web fonts) (credentials allowed: none are ever sent),
 * - Cross-Origin-Resource-Policy: cross-origin,
 * - X-Content-Type-Options: nosniff (a script must be served as a script).
 *
 * What may load stays decided by the page CSP first (img/font/media-src https: in `full` mode,
 * only the allowed hosts in `hosts` mode; script-src only the app's allowed hosts). The proxy enforces the same rule on the response it gets back, so a
 * redirect or a CSP-less service-worker document cannot widen it:
 * - a script (JavaScript MIME) only from an allowed host, on every hop;
 * - in `hosts` mode, no hop to a host outside allowedHosts at all, refused before the request
 *   is sent (a passive URL could otherwise carry data out);
 * - every hop must be https and not on the user's blocked list.
 *
 * CORS (docs/MINI-APP-WEB-RUNTIME.md): a readable CORS answer (Access-Control-Allow-Origin) is
 * given for every non-blocked host while the user's per-app switch "allow reading data from
 * external sites" is on (the default, setOpenCors). With it off, only the app's allowed hosts
 * and web fonts (CSS fonts always load in CORS mode) get CORS; every other host gets CORP only:
 * it still loads as an image, media file or no-cors resource, but page script cannot read it.
 * Blocked hosts are never proxied (the same firewall rule as every other load).
 *
 * Responses go through a per-app HTTP cache (installCache) that honours Cache-Control / ETag, so
 * the same image or font is not fetched again on every load.
 *
 * Not proxied (the WebView loads them itself, as before): request bodies (POST/PUT/PATCH/DELETE,
 * because shouldInterceptRequest never sees a body; use NativeKit.http.fetch for servers without
 * CORS), frame documents, and WebSockets (they never pass shouldInterceptRequest).
 */
final class ExternalResourceProxy {
    static final int MAX_REDIRECTS = 5;
    static final int CONNECT_TIMEOUT_MS = 15_000;
    static final int READ_TIMEOUT_MS = 30_000;
    static final long CACHE_BYTES = 32L * 1024 * 1024;
    private static volatile boolean cacheInstalled;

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
    private final boolean allowedHostsOnly;
    private volatile boolean openCors = true;

    ExternalResourceProxy(String appOrigin, Predicate<Uri> blocked, Predicate<Uri> allowed, boolean allowedHostsOnly) {
        this.appOrigin = appOrigin;
        this.blocked = blocked;
        this.allowed = allowed;
        this.allowedHostsOnly = allowedHostsOnly;
        // The isolated activity runs in its own slot process: no cookie jar may ever attach the
        // user's cookies to a proxied request (or keep a server's Set-Cookie).
        if (CookieHandler.getDefault() != null) CookieHandler.setDefault(null);
    }

    /** The user's per-app switch "allow reading data from external sites" (default on). */
    void setOpenCors(boolean open) { this.openCors = open; }

    /** Installs (or moves) the process-wide HTTP cache the proxy uses; failure leaves caching off. */
    static synchronized void installCache(File dir) {
        try {
            if (!dir.isDirectory() && !dir.mkdirs()) { cacheInstalled = false; return; }
            HttpResponseCache.install(dir, CACHE_BYTES);
            cacheInstalled = true;
        } catch (Exception error) {
            cacheInstalled = false;
        }
    }

    /** Web fonts are always fetched in CORS mode by CSS, so they need a CORS answer to load at all. */
    static boolean isFontMime(String mime) {
        return mime.startsWith("font/") || mime.startsWith("application/font-") || mime.startsWith("application/x-font-")
            || mime.equals("application/vnd.ms-fontobject");
    }

    /** Whether the answer for this host and type may carry CORS headers (readable by page script). */
    boolean corsAllowed(boolean hostAllowed, String mime) {
        return openCors || hostAllowed || isFontMime(mime);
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

    /**
     * Policy + SSRF check for one hop (the first request and every redirect): https only, not a
     * blocked host, not a local name, and EVERY address the name resolves to is public. The
     * connection itself is then checked again on the address it really connected to
     * (PublicOnlySocketFactory), so a DNS answer that changes between this lookup and the
     * connect (DNS rebinding) cannot reach a private address.
     */
    private boolean hopPermitted(Uri url) {
        if (url == null || !"https".equalsIgnoreCase(url.getScheme()) || url.getHost() == null || blocked.test(url)) return false;
        return hostResolvesPublic(url.getHost());
    }

    /** Local names are refused before any lookup; every resolved address must be public. */
    static boolean hostResolvesPublic(String rawHost) {
        String host = rawHost.trim().toLowerCase(Locale.US);
        if (host.startsWith("[") && host.endsWith("]")) host = host.substring(1, host.length() - 1);
        while (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        if (host.isEmpty() || host.equals("localhost") || host.endsWith(".localhost") || host.endsWith(".local")
            || host.endsWith(".internal") || host.endsWith(".home.arpa") || host.equals("localhost.localdomain")) return false;
        try {
            InetAddress[] addresses = InetAddress.getAllByName(host);
            if (addresses == null || addresses.length == 0) return false;
            for (InetAddress address : addresses) {
                if (!isPublicAddress(address)) return false;
            }
            return true;
        } catch (UnknownHostException | SecurityException unresolved) {
            return false;
        }
    }

    /**
     * False for every address a web page must not reach through the host: unspecified, loopback,
     * private (RFC 1918), shared CGNAT (100.64/10), link-local, multicast, broadcast, reserved and
     * documentation ranges, IPv6 ULA (fc00::/7), link- and site-local, and IPv6 forms that embed
     * an IPv4 address (IPv4-mapped, IPv4-compatible, NAT64 64:ff9b::/96, 6to4 2002::/16), which are
     * judged by the IPv4 address inside them.
     */
    static boolean isPublicAddress(InetAddress address) {
        if (address == null) return false;
        if (address.isAnyLocalAddress() || address.isLoopbackAddress() || address.isLinkLocalAddress()
            || address.isSiteLocalAddress() || address.isMulticastAddress()) return false;
        byte[] raw = address.getAddress();
        if (address instanceof Inet4Address || raw.length == 4) return isPublicIpv4(raw, 0);
        if (address instanceof Inet6Address && raw.length == 16) return isPublicIpv6(raw);
        return false;
    }

    static boolean isPublicIpv4(byte[] raw, int at) {
        int a = raw[at] & 0xff, b = raw[at + 1] & 0xff, c = raw[at + 2] & 0xff;
        if (a == 0) return false;                                  // 0.0.0.0/8 "this network"
        if (a == 10) return false;                                 // 10/8
        if (a == 127) return false;                                // loopback 127/8
        if (a == 100 && (b & 0xc0) == 64) return false;            // 100.64/10 shared CGNAT
        if (a == 169 && b == 254) return false;                    // link-local 169.254/16
        if (a == 172 && (b & 0xf0) == 16) return false;            // 172.16/12
        if (a == 192 && b == 168) return false;                    // 192.168/16
        if (a == 192 && b == 0 && c == 0) return false;            // 192.0.0/24 IETF protocol assignments
        if (a == 192 && b == 0 && c == 2) return false;            // TEST-NET-1
        if (a == 198 && (b == 18 || b == 19)) return false;        // 198.18/15 benchmarking
        if (a == 198 && b == 51 && c == 100) return false;         // TEST-NET-2
        if (a == 203 && b == 0 && c == 113) return false;          // TEST-NET-3
        if (a >= 224) return false;                                // multicast 224/4, reserved 240/4, broadcast
        return true;
    }

    static boolean isPublicIpv6(byte[] raw) {
        boolean firstTenZero = true;
        for (int i = 0; i < 10; i++) if (raw[i] != 0) { firstTenZero = false; break; }
        // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible, includes :: and ::1).
        if (firstTenZero && (raw[10] & 0xff) == 0xff && (raw[11] & 0xff) == 0xff) return isPublicIpv4(raw, 12);
        if (firstTenZero && raw[10] == 0 && raw[11] == 0) return false;
        int first = raw[0] & 0xff, second = raw[1] & 0xff;
        if ((first & 0xfe) == 0xfc) return false;                  // fc00::/7 unique local
        if (first == 0xfe && (second & 0xc0) == 0x80) return false; // fe80::/10 link-local
        if (first == 0xfe && (second & 0xc0) == 0xc0) return false; // fec0::/10 site-local (deprecated)
        if (first == 0xff) return false;                           // ff00::/8 multicast
        if (first == 0x20 && second == 0x01 && (raw[2] & 0xff) == 0x0d && (raw[3] & 0xff) == 0xb8) return false; // 2001:db8::/32 documentation
        if (first == 0x00 && second == 0x64 && (raw[2] & 0xff) == 0xff && (raw[3] & 0xff) == 0x9b) {
            boolean wellKnown = true;                              // 64:ff9b::/96 NAT64 -> embedded IPv4
            for (int i = 4; i < 12; i++) if (raw[i] != 0) { wellKnown = false; break; }
            if (wellKnown) return isPublicIpv4(raw, 12);
            return false;                                          // 64:ff9b:1::/48 local-use NAT64
        }
        if (first == 0x20 && second == 0x02) return isPublicIpv4(raw, 2); // 2002::/16 6to4 -> embedded IPv4
        if (first == 0x01 && second == 0x00 && raw[2] == 0 && raw[3] == 0 && raw[4] == 0 && raw[5] == 0 && raw[6] == 0 && raw[7] == 0) return false; // 100::/64 discard
        return true;
    }

    /**
     * TLS socket factory that refuses a connection whose peer address is not public. The HTTPS
     * stack connects the TCP socket first and then layers TLS through
     * createSocket(Socket, host, port, autoClose), so the address checked here is the one really
     * connected to, after the stack's own DNS lookup: a rebinding answer is caught at connect time.
     */
    static final class PublicOnlySocketFactory extends SSLSocketFactory {
        private final SSLSocketFactory delegate;

        PublicOnlySocketFactory(SSLSocketFactory delegate) { this.delegate = delegate; }

        private static Socket checked(Socket socket) throws IOException {
            InetAddress peer = socket == null ? null : socket.getInetAddress();
            if (peer == null || !isPublicAddress(peer)) {
                if (socket != null) { try { socket.close(); } catch (IOException ignored) {} }
                throw new IOException("Blocked a connection to a non-public address");
            }
            return socket;
        }

        @Override public String[] getDefaultCipherSuites() { return delegate.getDefaultCipherSuites(); }
        @Override public String[] getSupportedCipherSuites() { return delegate.getSupportedCipherSuites(); }

        @Override public Socket createSocket(Socket socket, String host, int port, boolean autoClose) throws IOException {
            checked(socket);
            return delegate.createSocket(socket, host, port, autoClose);
        }

        @Override public Socket createSocket(String host, int port) throws IOException {
            return checked(delegate.createSocket(host, port));
        }

        @Override public Socket createSocket(String host, int port, InetAddress localHost, int localPort) throws IOException {
            return checked(delegate.createSocket(host, port, localHost, localPort));
        }

        @Override public Socket createSocket(InetAddress host, int port) throws IOException {
            if (!isPublicAddress(host)) throw new IOException("Blocked a connection to a non-public address");
            return checked(delegate.createSocket(host, port));
        }

        @Override public Socket createSocket(InetAddress address, int port, InetAddress localAddress, int localPort) throws IOException {
            if (!isPublicAddress(address)) throw new IOException("Blocked a connection to a non-public address");
            return checked(delegate.createSocket(address, port, localAddress, localPort));
        }
    }

    private static volatile SSLSocketFactory publicOnlyFactory;

    private static SSLSocketFactory publicOnlyFactory() {
        SSLSocketFactory factory = publicOnlyFactory;
        if (factory == null) {
            factory = new PublicOnlySocketFactory(HttpsURLConnection.getDefaultSSLSocketFactory());
            publicOnlyFactory = factory;
        }
        return factory;
    }

    /** Fetches one external GET subresource. Runs on the WebView's IO thread (never the UI thread). */
    WebResourceResponse fetch(Uri url, Map<String, String> requestHeaders) {
        HttpURLConnection connection = null;
        try {
            Uri current = url;
            int status = 0;
            for (int hop = 0; ; hop++) {
                if (!hopPermitted(current)) return refused("External request blocked by NativeKit policy", requestHeaders);
                if (allowedHostsOnly && !allowed.test(current)) return refused("Only the app's allowed hosts load in hosts mode", requestHeaders);
                // Direct connection (no system HTTP proxy, which would do its own DNS out of our
                // sight) through the public-only TLS factory: the connected address is checked.
                connection = (HttpURLConnection) new URL(current.toString()).openConnection(Proxy.NO_PROXY);
                if (!(connection instanceof HttpsURLConnection)) return refused("External request blocked by NativeKit policy", requestHeaders);
                ((HttpsURLConnection) connection).setSSLSocketFactory(publicOnlyFactory());
                connection.setInstanceFollowRedirects(false);
                connection.setUseCaches(cacheInstalled);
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
            if (status < 100 || status > 599 || (status >= 300 && status <= 399)) {
                connection.disconnect();
                return refused("Unsupported upstream status " + status, requestHeaders);
            }
            InputStream body = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            if (body == null) body = new ByteArrayInputStream(new byte[0]);
            Map<String, String> headers = corsAllowed(hostAllowed, mime) ? corsHeaders(requestHeaders) : passiveHeaders();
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

    /** No CORS: the resource still loads (CORP) as an image, media or no-cors load, but script cannot read it. */
    static Map<String, String> passiveHeaders() {
        Map<String, String> headers = new HashMap<>();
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
