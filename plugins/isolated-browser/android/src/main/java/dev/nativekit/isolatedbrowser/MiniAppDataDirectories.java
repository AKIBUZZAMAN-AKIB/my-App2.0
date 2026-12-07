package dev.nativekit.isolatedbrowser;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;

/**
 * One Chromium data directory per mini-app id (not per slot).
 *
 * WebView.setDataDirectorySuffix(s) makes the WebView of a process keep all of its
 * state under two directories (Chromium AwBrowserProcess / PathUtils):
 *   data:  &lt;dataDir&gt;/app_webview_&lt;s&gt;   (cookies, Local Storage, IndexedDB, service workers, code cache, profiles)
 *   cache: &lt;cacheDir&gt;/webview_&lt;s&gt;      (HTTP cache)
 * A slot process is bound to exactly one app id for its whole life and sets that
 * app's suffix before WebView starts, so whatever slot an app lands in it opens
 * only its own directories, and the next app in that slot (a new process, after the
 * old one is killed and reaped) opens only its own. Nothing of one app is ever in a
 * directory another app's WebView opens, so dynamic slots need no wipe between
 * apps, and an app keeps its data across evictions and slot moves.
 *
 * Chromium also refuses two processes on one data directory at once (Android 9+);
 * the host keeps that true by giving an app id at most one slot, and by killing and
 * reaping every slot process it cannot account for before it launches anything.
 *
 * Pure java.io/java.nio (no Android types) so the javac harness can test it.
 */
final class MiniAppDataDirectories {
    private MiniAppDataDirectories() {}

    /** Distinct from the legacy per-slot prefix "nativekit-app-slot-" (hex never contains "slot"). */
    static final String APP_SUFFIX_PREFIX = "nativekit-appdata-";
    static final String LEGACY_SLOT_SUFFIX_PREFIX = "nativekit-app-slot-";
    /** Slots ever shipped with per-slot data directories (0..3), plus room for the current count. */
    static final int LEGACY_SLOT_SCAN = 8;

    static String suffixFor(String appId) {
        if (appId == null || appId.isEmpty()) throw new IllegalArgumentException("Missing appId");
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(appId.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder(APP_SUFFIX_PREFIX);
            for (int i = 0; i < 16; i++) hex.append(String.format("%02x", digest[i] & 0xff));
            return hex.toString();
        } catch (Exception e) {
            throw new IllegalStateException("SHA-256 unavailable", e);
        }
    }

    static String legacySlotSuffix(int slot) { return LEGACY_SLOT_SUFFIX_PREFIX + slot; }

    static File dataDirectory(File dataDir, String suffix) { return new File(dataDir, "app_webview_" + suffix); }

    static File cacheDirectory(File cacheDir, String suffix) { return new File(cacheDir, "webview_" + suffix); }

    static File[] directoriesFor(File dataDir, File cacheDir, String suffix) {
        return new File[] { dataDirectory(dataDir, suffix), cacheDirectory(cacheDir, suffix) };
    }

    /**
     * Deletes every WebView file of one app. The caller guarantees no process has
     * this app's directories open (its slot process was killed and reaped). Fails
     * closed: throws unless both directories are confirmed gone afterwards.
     */
    /**
     * The real on-disk size of one app's WebView profile: { data (IndexedDB, localStorage,
     * cookies, service workers), cache (HTTP cache, Cache Storage temp) } in bytes.
     */
    static long[] usage(File dataDir, File cacheDir, String appId) {
        String suffix = suffixFor(appId);
        return new long[] { treeSize(dataDirectory(dataDir, suffix)), treeSize(cacheDirectory(cacheDir, suffix)) };
    }

    /** Bytes under a directory (symlinks are not followed); 0 when it does not exist. */
    static long treeSize(File root) {
        if (root == null || !Files.exists(root.toPath(), LinkOption.NOFOLLOW_LINKS)) return 0;
        if (!Files.isDirectory(root.toPath(), LinkOption.NOFOLLOW_LINKS)) return root.length();
        long total = 0;
        java.util.ArrayDeque<File> pending = new java.util.ArrayDeque<>();
        pending.add(root);
        while (!pending.isEmpty()) {
            File[] children = pending.poll().listFiles();
            if (children == null) continue;
            for (File child : children) {
                if (Files.isSymbolicLink(child.toPath())) continue;
                if (child.isDirectory()) pending.add(child);
                else total += child.length();
            }
        }
        return total;
    }

    static void deleteAppData(File dataDir, File cacheDir, String appId) throws IOException {
        deleteSuffix(dataDir, cacheDir, suffixFor(appId));
    }

    static void deleteSuffix(File dataDir, File cacheDir, String suffix) throws IOException {
        for (File dir : directoriesFor(dataDir, cacheDir, suffix)) deleteTree(dir.toPath());
        for (File dir : directoriesFor(dataDir, cacheDir, suffix)) {
            if (Files.exists(dir.toPath(), LinkOption.NOFOLLOW_LINKS)) throw new IOException("Mini-app WebView data still present: " + dir.getName());
        }
    }

    /** Removes the per-slot directories of the previous scheme; returns true when none is left. */
    static boolean purgeLegacySlotDirectories(File dataDir, File cacheDir) {
        boolean clean = true;
        for (int slot = 0; slot < LEGACY_SLOT_SCAN; slot++) {
            try { deleteSuffix(dataDir, cacheDir, legacySlotSuffix(slot)); }
            catch (IOException e) { clean = false; }
        }
        return clean;
    }

    /** Recursive delete that never follows a symbolic link out of the tree. */
    static void deleteTree(Path root) throws IOException {
        if (!Files.exists(root, LinkOption.NOFOLLOW_LINKS)) return;
        if (Files.isSymbolicLink(root) || !Files.isDirectory(root, LinkOption.NOFOLLOW_LINKS)) {
            Files.deleteIfExists(root);
            return;
        }
        Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
            @Override public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) throws IOException {
                Files.deleteIfExists(file);
                return FileVisitResult.CONTINUE;
            }
            @Override public FileVisitResult postVisitDirectory(Path dir, IOException error) throws IOException {
                if (error != null) throw error;
                Files.deleteIfExists(dir);
                return FileVisitResult.CONTINUE;
            }
        });
    }
}
